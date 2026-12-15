// lib/db/outbox.ts — offline mode for the Firestore store: writes that can't
// reach Firestore are kept on disk and applied once the Mac is back online.
//
// One JSON file per write in <dataDir>/outbox/, named
// `<epoch-ms>-<pid>-<seq>.json` so a plain name sort is FIFO and two processes
// never collide. Every process that writes (the daemon, the backup/briefing
// CLIs, the board's server via its twin web/lib/outbox.ts — SAME file format)
// appends here; only the daemon flushes (it is always on).
//
// Rules:
//   - A write gets WRITE_TIMEOUT_MS. A network/availability failure (or the
//     timeout: firebase-admin retries offline until its own deadline instead of
//     failing fast) queues it; the caller sees success.
//   - While the outbox holds anything, every new write is queued too, so a late
//     flush of an old entry can't overwrite a newer write.
//   - Any other error (bad data) is thrown to the caller as before.
//   - The flusher folds the queue per document (a merge is folded into the
//     set or delete before it, and into the merge before it whenever one merge
//     can say both: lib/db/merge.ts composeMerge; else both stay, in order),
//     applies in batches, deletes each file once applied, stops at the first
//     network failure, and moves a file whose write is refused for any other
//     reason to outbox/failed/.
//   - A write that timed out may still land later (firebase-admin keeps
//     retrying it until its deadline), so nothing is flushed until the newest
//     timed-out entry is SETTLE_MS old: the late original can't then overwrite
//     the flushed, newer state.
//   - Every entry carries the data format (`schemaVersion`, lib/versioning.ts
//     SCHEMA_VERSION) of the code that queued it; one without is from before
//     that and counts as 1. The daemon tells the flusher the store's format
//     (`storeSchema`): an entry below it is never written but moved to
//     outbox/failed/ with the reason in it (old-format writes after the project
//     move would bring the old shape back). Until the store's format is known
//     (null) nothing is flushed.
//   - The write gate (`blocked`, lib/versioning.ts storeWriteBlock): while this
//     device is behind on the store's data format, or waits for the project
//     move, a write is DROPPED, not queued (replaying old-format writes after
//     the update would undo the new format), and the flusher holds what was
//     queued before. While the gate only WAITS for the daemon's first read of
//     meta/settings (`waits`, lib/versioning.ts storeWriteWaits: new code
//     starting, `settings-unread`; review round 26 M6), a write is QUEUED
//     (reason `held`): the flush waits for that read, and an entry the read
//     shows to be below the store's data format is parked (see above).
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_VERSION } from '../versioning.js';
import { applyMerge, composeMerge } from './merge.js';

export type OutboxOp = 'set' | 'delete' | 'merge';

/** One queued write. `path` is the full document path, e.g.
 * `reminders/<uid>` or `slack_names/<uid>`. */
export interface OutboxEntry {
  op: OutboxOp;
  path: string;
  data?: Record<string, unknown>;
  /** ISO time it was queued. */
  at: string;
  /** Why it was queued: the write timed out, failed on the network, or the
   * outbox was already non-empty, or the daemon has not read meta/settings yet (`held`). */
  reason: 'timeout' | 'network' | 'order' | 'held';
  /** A merge's fields written whole (StoreOp.replace). */
  replace?: string[];
  /** The data format of the code that queued it (absent: from before this field, counts as 1). */
  schemaVersion?: number;
}

export interface StoreOp {
  op: OutboxOp;
  path: string;
  data?: Record<string, unknown>;
  /**
   * `merge` only: top-level fields written whole instead of merged deep; one
   * named here but missing from `data` is deleted (lib/db/merge.ts). Plain
   * field names (no dots).
   */
  replace?: string[];
}

/** An entry's data format: one queued before entries carried it is from format 1. */
export function entrySchema(e: Pick<OutboxEntry, 'schemaVersion'>): number {
  return typeof e.schemaVersion === 'number' && Number.isFinite(e.schemaVersion) ? e.schemaVersion : 1;
}

/** What the outbox writes through: Firestore in production, a fake in tests. */
export interface DocStore {
  /** Apply the ops together (one batch when more than one). */
  apply(ops: StoreOp[]): Promise<void>;
}

export interface FlushResult {
  applied: number;
  failed: number;
  remaining: number;
  /** Stopped on a network failure (try again later, with backoff). */
  offline: boolean;
  /** Waiting for a timed-out write to settle (see SETTLE_MS). */
  settling: boolean;
  /** The documents this flush wrote (store paths), for work that waits on them (Desk references). */
  appliedPaths?: string[];
}

export const WRITE_TIMEOUT_MS = 8_000;
/** firebase-admin's own commit deadline is 60 s; wait a little longer. */
export const SETTLE_MS = 70_000;
const MAX_BATCH = 500;

class WriteTimeout extends Error {
  constructor(ms: number) {
    super(`write timed out after ${ms} ms`);
    this.name = 'WriteTimeout';
  }
}

const NET_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'UNAVAILABLE',
  'DEADLINE_EXCEEDED',
]);
const NET_TEXT =
  /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|getaddrinfo|socket hang up|UNAVAILABLE|DEADLINE_EXCEEDED|Could not refresh access token|network/i;

/** True when an error means "Firestore can't be reached", not "the write is bad".
 * gRPC: 14 UNAVAILABLE, 4 DEADLINE_EXCEEDED; Node: DNS / socket errors. */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof WriteTimeout) return true;
  const err = e as { code?: unknown; message?: unknown; cause?: unknown } | null;
  if (!err) return false;
  if (err.code === 14 || err.code === 4) return true;
  if (typeof err.code === 'string' && NET_CODES.has(err.code)) return true;
  if (typeof err.message === 'string' && NET_TEXT.test(err.message)) return true;
  return err.cause ? isNetworkError(err.cause) : false;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new WriteTimeout(ms)), ms);
  });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

export interface OutboxOptions {
  timeoutMs?: number;
  settleMs?: number;
  now?: () => number;
  log?: (...a: unknown[]) => void;
  /** Why writes are off now (null: allowed). A blocked write is dropped (queued while `waits`); flushing waits. */
  blocked?: () => string | null;
  /** The block only waits for the daemon's first meta/settings read: queue, don't drop (lib/versioning.ts storeWriteWaits). */
  waits?: () => boolean;
  /** The data format stamped on queued entries (default SCHEMA_VERSION; tests). */
  schemaVersion?: number;
  /**
   * The store's data format as last read (null: not known yet, nothing is
   * flushed). Absent: no check. The daemon sets it (setStoreSchema).
   */
  storeSchema?: () => number | null;
}

let seq = 0;

/** Log a dropped write at most this often (per outbox). */
const DROP_LOG_MS = 5 * 60_000;

export class Outbox {
  readonly dir: string;
  readonly failedDir: string;
  private timeoutMs: number;
  private settleMs: number;
  private now: () => number;
  private log: (...a: unknown[]) => void;
  private flushing: Promise<FlushResult> | null = null;
  private blocked: () => string | null;
  private waits: () => boolean;
  private schemaVersion: number;
  private storeSchema: (() => number | null) | null;
  /** Writes dropped by the gate (this process). */
  dropped = 0;
  private droppedUnlogged = 0;
  private droppedLoggedAt = 0;

  constructor(
    dir: string,
    private store: DocStore,
    opts: OutboxOptions = {},
  ) {
    this.dir = dir;
    this.failedDir = join(dir, 'failed');
    this.timeoutMs = opts.timeoutMs ?? WRITE_TIMEOUT_MS;
    this.settleMs = opts.settleMs ?? SETTLE_MS;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((...a) => console.error('[keel-board outbox]', ...a));
    this.blocked = opts.blocked ?? (() => null);
    this.waits = opts.waits ?? (() => false);
    this.schemaVersion = opts.schemaVersion ?? SCHEMA_VERSION;
    this.storeSchema = opts.storeSchema ?? null;
  }

  /** The daemon's view of the store's data format, for the flush (null from `fn`: not known yet). */
  setStoreSchema(fn: () => number | null): void {
    this.storeSchema = fn;
  }

  /** Why store writes are off now, or null. */
  writeBlock(): string | null {
    try {
      return this.blocked();
    } catch {
      return null;
    }
  }

  /** The block only waits (queue, don't drop); a failing check counts as no. */
  private waiting(): boolean {
    try {
      return this.waits();
    } catch {
      return false;
    }
  }

  private drop(n: number, why: string): void {
    this.dropped += n;
    this.droppedUnlogged += n;
    const now = this.now();
    if (this.droppedLoggedAt && now - this.droppedLoggedAt < DROP_LOG_MS) return;
    this.log(`dropped ${this.droppedUnlogged} write(s): ${why}`);
    this.droppedUnlogged = 0;
    this.droppedLoggedAt = now;
  }

  private heldUnlogged = 0;
  private heldLoggedAt = 0;
  /** Log writes held for the first settings read, at most every 5 minutes. */
  private held(n: number, why: string): void {
    this.heldUnlogged += n;
    const now = this.now();
    if (this.heldLoggedAt && now - this.heldLoggedAt < DROP_LOG_MS) return;
    this.log(`queued ${this.heldUnlogged} write(s) until meta/settings is read: ${why}`);
    this.heldUnlogged = 0;
    this.heldLoggedAt = now;
  }

  /** Queued file names, oldest first. */
  files(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith('.json'))
        .sort();
    } catch {
      return [];
    }
  }

  pending(): number {
    return this.files().length;
  }

  entries(): Array<{ file: string; entry: OutboxEntry }> {
    const out: Array<{ file: string; entry: OutboxEntry }> = [];
    for (const file of this.files()) {
      try {
        out.push({ file, entry: JSON.parse(readFileSync(join(this.dir, file), 'utf8')) as OutboxEntry });
      } catch {
        // half-written or corrupt: leave it to the flusher, which moves it aside
      }
    }
    return out;
  }

  private enqueue(ops: StoreOp[], reason: OutboxEntry['reason']): void {
    mkdirSync(this.dir, { recursive: true });
    const at = new Date(this.now()).toISOString();
    for (const o of ops) {
      const name = `${this.now()}-${String(process.pid).padStart(7, '0')}-${String(seq++).padStart(6, '0')}.json`;
      const entry: OutboxEntry = { op: o.op, path: o.path, at, reason, schemaVersion: this.schemaVersion };
      if (o.data !== undefined) entry.data = o.data;
      if (o.op === 'merge' && o.replace?.length) entry.replace = o.replace;
      // write-then-rename: a reader never sees a half-written entry
      const tmp = join(this.dir, `.${name}.tmp`);
      writeFileSync(tmp, JSON.stringify(entry));
      renameSync(tmp, join(this.dir, name));
    }
  }

  /** Write through to the store, or queue (see the rules at the top). */
  async write(ops: StoreOp[]): Promise<void> {
    if (ops.length === 0) return;
    const why = this.writeBlock();
    if (why && this.waiting()) {
      this.enqueue(ops, 'held');
      this.held(ops.length, why);
      return;
    }
    if (why) {
      this.drop(ops.length, why);
      return;
    }
    if (this.pending() > 0) {
      this.enqueue(ops, 'order');
      return;
    }
    try {
      await withTimeout(this.store.apply(ops), this.timeoutMs);
    } catch (e) {
      if (!isNetworkError(e)) throw e;
      this.enqueue(ops, e instanceof WriteTimeout ? 'timeout' : 'network');
      this.log(`offline: queued ${ops.length} write(s) (${(e as Error).message})`);
    }
  }

  /** Apply the queue (daemon only). Concurrent calls share one run. */
  flush(): Promise<FlushResult> {
    this.flushing ??= this.flushOnce().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private moveToFailed(file: string, why: string): void {
    mkdirSync(this.failedDir, { recursive: true });
    try {
      renameSync(join(this.dir, file), join(this.failedDir, file));
    } catch {
      /* already gone */
    }
    this.log(`write refused, moved to failed/${file}: ${why}`);
  }

  /** An entry that must never be written: to failed/, with the reason inside it. */
  private park(file: string, entry: OutboxEntry, why: string): void {
    mkdirSync(this.failedDir, { recursive: true });
    try {
      writeFileSync(join(this.failedDir, file), JSON.stringify({ ...entry, failedReason: why, failedAt: new Date(this.now()).toISOString() }));
      unlinkSync(join(this.dir, file));
    } catch {
      /* already gone */
    }
    this.log(`not written, moved to failed/${file}: ${why}`);
  }

  private remove(files: string[]): void {
    for (const f of files) {
      try {
        unlinkSync(join(this.dir, f));
      } catch {
        /* already gone */
      }
    }
  }

  private async flushOnce(): Promise<FlushResult> {
    const res: FlushResult = { applied: 0, failed: 0, remaining: 0, offline: false, settling: false, appliedPaths: [] };
    const files = this.files();
    if (files.length === 0) return res;
    // Behind on the data format: hold the queue (it is from before; the updated
    // daemon flushes it).
    if (this.writeBlock()) {
      res.remaining = files.length;
      return res;
    }
    // The store's data format not known yet (the daemon has not read meta/settings): hold.
    const storeSchema = this.storeSchema ? this.storeSchema() : undefined;
    if (storeSchema === null) {
      res.remaining = files.length;
      return res;
    }

    // Read; unreadable files are moved aside so they can't block the queue.
    const list: Array<{ file: string; entry: OutboxEntry }> = [];
    for (const file of files) {
      let entry: OutboxEntry;
      try {
        entry = JSON.parse(readFileSync(join(this.dir, file), 'utf8')) as OutboxEntry;
      } catch (e) {
        this.moveToFailed(file, `unreadable: ${(e as Error).message}`);
        res.failed++;
        continue;
      }
      // Queued by code older than the store's data format: never written.
      if (typeof storeSchema === 'number' && entrySchema(entry) < storeSchema) {
        this.park(file, entry, `queued in data format ${entrySchema(entry)}, the store is in ${storeSchema}`);
        res.failed++;
        continue;
      }
      list.push({ file, entry });
    }

    const lastTimeout = list
      .filter((x) => x.entry.reason === 'timeout')
      .reduce((m, x) => Math.max(m, Date.parse(x.entry.at) || 0), 0);
    if (lastTimeout && this.now() - lastTimeout < this.settleMs) {
      res.settling = true;
      res.remaining = list.length;
      return res;
    }

    // Fold per document, in queue order of each document's LAST entry.
    const folded = new Map<string, { ops: StoreOp[]; files: string[] }>();
    for (const { file, entry } of list) {
      const prev = folded.get(entry.path);
      const op: StoreOp = { op: entry.op, path: entry.path, data: entry.data };
      if (entry.op === 'merge' && entry.replace?.length) op.replace = entry.replace;
      const ops = foldInto(prev?.ops ?? [], op);
      folded.delete(entry.path); // re-insert: Map order = last-entry order
      folded.set(entry.path, { ops, files: [...(prev?.files ?? []), file] });
    }

    // Batches of whole documents, at most MAX_BATCH writes each.
    const groups = [...folded.values()];
    const batches: Array<typeof groups> = [];
    let cur: typeof groups = [];
    let size = 0;
    for (const g of groups) {
      if (cur.length && size + g.ops.length > MAX_BATCH) {
        batches.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(g);
      size += g.ops.length;
    }
    if (cur.length) batches.push(cur);

    for (const chunk of batches) {
      try {
        await this.applyOps(chunk.flatMap((g) => g.ops), this.timeoutMs * 2);
        this.remove(chunk.flatMap((g) => g.files));
        res.applied += chunk.length;
        for (const g of chunk) res.appliedPaths!.push(...new Set(g.ops.map((o) => o.path)));
        continue;
      } catch (e) {
        if (isNetworkError(e)) {
          res.offline = true;
          break;
        }
      }
      // A refused batch: apply one document at a time to find the bad write(s).
      for (const g of chunk) {
        try {
          await this.applyOps(g.ops, this.timeoutMs);
          this.remove(g.files);
          res.applied++;
          res.appliedPaths!.push(...new Set(g.ops.map((o) => o.path)));
        } catch (e) {
          if (isNetworkError(e)) {
            res.offline = true;
            break;
          }
          for (const f of g.files) this.moveToFailed(f, (e as Error).message);
          res.failed += g.files.length;
        }
      }
      if (res.offline) break;
    }
    res.remaining = this.pending();
    return res;
  }

  /** Apply `ops` in order: one call, or several of at most MAX_BATCH (one document's long run of merges). */
  private async applyOps(ops: StoreOp[], ms: number): Promise<void> {
    for (let i = 0; i < ops.length; i += MAX_BATCH) {
      await withTimeout(this.store.apply(ops.slice(i, i + MAX_BATCH)), ms);
    }
  }
}

/**
 * One document's queued writes with `op` added, as few as say the same: a set
 * or delete replaces everything before it; a merge after a set or delete makes
 * a set of the result; a merge after a merge becomes one merge when one can say
 * both (lib/db/merge.ts composeMerge), else both stay in order.
 */
export function foldInto(ops: StoreOp[], op: StoreOp): StoreOp[] {
  if (op.op !== 'merge' || ops.length === 0) return [op];
  const last = ops[ops.length - 1];
  const patch = { data: op.data, replace: op.replace };
  if (last.op === 'set' || last.op === 'delete') {
    const base = last.op === 'set' ? (last.data ?? {}) : null;
    return [...ops.slice(0, -1), { op: 'set', path: op.path, data: applyMerge(base, patch) }];
  }
  const both = composeMerge({ data: last.data, replace: last.replace }, patch);
  if (!both) return [...ops, op];
  const merged: StoreOp = { op: 'merge', path: op.path, data: both.data };
  if (both.replace?.length) merged.replace = both.replace;
  return [...ops.slice(0, -1), merged];
}

/** Ensure the dir exists (for status readers that count files). */
export function outboxCount(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => f.endsWith('.json')).length;
}
