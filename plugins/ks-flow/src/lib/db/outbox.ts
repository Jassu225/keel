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
//   - The flusher folds the queue per document (writes are whole-doc sets; a
//     merge is folded into the set before it), applies in batches, deletes each
//     file once applied, stops at the first network failure, and moves a file
//     whose write is refused for any other reason to outbox/failed/.
//   - A write that timed out may still land later (firebase-admin keeps
//     retrying it until its deadline), so nothing is flushed until the newest
//     timed-out entry is SETTLE_MS old: the late original can't then overwrite
//     the flushed, newer state.
//   - Paths are full document paths: on Firestore a write for this device's part
//     names it (`ksFlowDevices/<id>/reminders/<uid>`, lib/db/rooted.ts). An
//     entry without that prefix was queued by 0.9 and is applied as it is, to
//     the flat layout.
//   - `refuse` (the Firestore provider: a person-level write for this device's
//     part while this device is not the master device) is asked at flush time:
//     an entry it refuses is handed to the master device when the daemon wired
//     `onRefused` (a `person.write` call that keeps its time, in the waiting-note
//     queue, lib/peer/person-queue.ts; the entry is then removed here), kept here
//     until the next flush when that cannot be done yet (`later`), and otherwise
//     moved to outbox/failed/ and never applied.
//   - `sendOld` (the daemon, at start, before the check for 0.9 after the copy):
//     every entry with no `store` and a flat path, whenever it was written, is
//     sent to the old layout at once (no cutoff: one written after the part was
//     copied is the proof that 0.9 ran, and its heartbeat reaches the check),
//     so one start decides (lib/recopy.ts).
//   - The write gate (`blocked`, lib/versioning.ts storeWriteBlock): while this
//     device is behind on the store's data format, a write is DROPPED, not
//     queued (replaying old-format writes after the update would undo the new
//     format), and the flusher holds what was queued before. A 0.10 daemon never
//     sets it any more (a device's store is its own); the path is kept.
//   - The copy gate (`held`, lib/copy-gate.ts copyHold): while the first-start
//     copy into this device's part is not done, a write THROWS "not written
//     (<reason>)" in every process but the daemon, never dropped (a caller that
//     goes on as if it was written would lose its rows), never queued. While a
//     store move holds its lock (lib/move-lock.ts) the same gate throws for
//     every process but the move, the daemon's included.
//   - Every entry carries the identity of the store it was written for
//     (`store`: provider, project, mode and the part, lib/port-store.ts
//     storeIdentity; never a key). The flusher moves an entry that names
//     another store to outbox/failed/ (one log line per flush): a Mac that
//     moved to another store never sends an old write into the new one. An
//     entry with no identity (written before entries had one) is sent only
//     when no store move holds its lock and no move started after the entry
//     was written (store-switch.json `at`); else it goes to failed/ too
//     (`legacy`). Which store .env named when it was written cannot be known.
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

export type OutboxOp = 'set' | 'delete' | 'merge';

/** The store an entry was written for (lib/port-store.ts StoreIdentity: provider, project, mode, root). */
export type OutboxStore = { provider: string } & Record<string, string | null | undefined>;

/** The project an identity names; the emulator's own when a Firestore emulator identity names none (lib/db/providers/firestore.ts getApp). */
const projectOf = (s: OutboxStore): string | null => (s.project ?? null) || (s.provider === 'firestore' && s.mode === 'emulator' ? 'ks-flow-emulator' : null);

/** Two identities name the same store for the outbox: provider, project, mode and the part (the emulator's host is not compared). */
export function sameOutboxStore(a: OutboxStore, b: OutboxStore): boolean {
  return a.provider === b.provider && projectOf(a) === projectOf(b) && (a.mode ?? null) === (b.mode ?? null) && (a.root ?? null) === (b.root ?? null);
}

/** A store in words, for the log: "firestore, project p, part ksFlowDevices/dev". */
export function outboxStoreText(s: OutboxStore): string {
  return s.provider === 'firestore' ? `firestore, project ${projectOf(s) ?? '?'}${s.root ? `, part ${s.root}` : ', the flat layout'}` : s.provider;
}

/**
 * An entry with no identity (written before entries carried one): why it is
 * not sent, or null (sent). It is sent only when no store move holds its lock
 * and no move started after it was written; a time that cannot be read is
 * not sent. Pure.
 */
export function legacyEntryVerdict(entryAt: string, o: { lockThere: boolean; lastMoveAt: string | null }): string | null {
  if (o.lockThere) return 'written before outbox entries named their store, and a store move holds its lock';
  if (!o.lastMoveAt) return null;
  const e = Date.parse(entryAt);
  const m = Date.parse(o.lastMoveAt);
  if (!Number.isFinite(e) || !Number.isFinite(m)) return 'written before outbox entries named their store, and its time cannot be compared with the last store move';
  return e < m ? `written before outbox entries named their store, and before the store move of ${o.lastMoveAt}` : null;
}

/** The person-level collections (lib/db/rooted.ts PERSON_LEVEL; named here so the outbox imports nothing). */
const PERSON_COLLS = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'];

/**
 * A document path of a person-level collection at any depth of a part:
 * `ksFlowDevices/<id>/reminders/<uid>` (Firestore) or `reminders/<uid>` (0.9's flat path). Section 37, L6 and M2.
 */
export function isPersonPath(path: string): boolean {
  const seg = path.split('/');
  return seg.length >= 2 && PERSON_COLLS.includes(seg[seg.length - 2]);
}

/** One queued write. `path` is the full document path, e.g.
 * `ksFlowDevices/<deviceId>/reminders/<uid>` (0.9 queued `reminders/<uid>`). */
export interface OutboxEntry {
  op: OutboxOp;
  path: string;
  data?: Record<string, unknown>;
  /** ISO time it was queued. */
  at: string;
  /** Why it was queued: the write timed out, failed on the network, or the
   * outbox was already non-empty. */
  reason: 'timeout' | 'network' | 'order';
  /** The store it was written for (absent: written before entries named it). */
  store?: OutboxStore;
}

export interface StoreOp {
  op: OutboxOp;
  path: string;
  data?: Record<string, unknown>;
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
  /** A person-level document (reminders, Briefing items, runs, daily logs) was written by this flush (the daemon recounts its person-level digest: docs/ks-flow-links-spec.md section 37, M2). */
  person?: boolean;
  /** Stopped on a network failure (try again later, with backoff). */
  offline: boolean;
  /** Waiting for a timed-out write to settle (see SETTLE_MS). */
  settling: boolean;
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
  /** Why writes are off now (null: allowed). A blocked write is dropped; flushing waits. */
  blocked?: () => string | null;
  /** Asked at flush time for each entry: a reason moves it to failed/ instead of applying it. */
  refuse?: (entry: OutboxEntry) => string | null;
  /**
   * The copy gate: why a write into this device's part is held now (null:
   * allowed). A held write throws "not written (<reason>)" and flushing waits.
   * It may read the store (a part with no store-copy.json is looked up once).
   */
  held?: () => string | null | Promise<string | null>;
  /** The store this outbox writes to: stamped on every entry; an entry of another store is moved to failed/ at flush time. */
  store?: OutboxStore;
  /** An entry with no `store`: why it is not sent (moved to failed/), or null (sent). Default: sent. */
  legacy?: (entry: OutboxEntry) => string | null;
}

/**
 * What to do with an entry `refuse` turned down (a person-level write this
 * device may no longer write): `handed` (it was turned into a `person.write`
 * call to the master device: remove the entry), `later` (it cannot be handed on
 * yet: leave it, it is asked again at the next flush), `no` (move it to failed/).
 */
export type Refused = 'handed' | 'later' | 'no';

/** What `sendOld` did: entries sent, entries that could not be sent (`left`, with why and the oldest one's time). */
export interface SendOldResult {
  sent: number;
  left: number;
  why: string | null;
  oldestAt: string | null;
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
  private refuse: (entry: OutboxEntry) => string | null;
  private held: () => string | null | Promise<string | null>;
  private ownStore: OutboxStore | null;
  private legacy: (entry: OutboxEntry) => string | null;
  private refused: (entry: OutboxEntry, file: string) => Refused = () => 'no';
  private personFlushed: () => void = () => {};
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
    this.log = opts.log ?? ((...a) => console.error('[ks-flow outbox]', ...a));
    this.blocked = opts.blocked ?? (() => null);
    this.refuse = opts.refuse ?? (() => null);
    this.held = opts.held ?? (() => null);
    this.ownStore = opts.store ?? null;
    this.legacy = opts.legacy ?? (() => null);
  }

  /**
   * The daemon wires what happens to a person-level entry `refuse` turned down
   * (the waiting-note queue, lib/peer/person-queue.ts). Without it such an entry
   * is moved to failed/.
   */
  onRefused(fn: (entry: OutboxEntry, file: string) => Refused): void {
    this.refused = fn;
  }

  /**
   * The daemon wires what happens after a flush wrote a person-level document to the store (it recounts its
   * person-level digest, section 37, M2). Called once per flush that wrote one, whoever started the flush.
   */
  onPersonFlushed(fn: () => void): void {
    this.personFlushed = fn;
  }

  /** Why this write is held by the copy gate now, or null: the caller must not go on as if it was written. */
  async copyHold(): Promise<string | null> {
    try {
      return await this.held();
    } catch {
      return null;
    }
  }

  /** Why store writes are off now (behind on the data format: they are dropped), or null. The copy gate is `copyHold`. */
  writeBlock(): string | null {
    try {
      return this.blocked();
    } catch {
      return null;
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

  /** How many waiting entries are for a person-level document (the person import waits only for these: section 37, L6). */
  pendingPerson(): number {
    return this.entries().filter((e) => typeof e.entry.path === 'string' && isPersonPath(e.entry.path)).length;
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
      const entry: OutboxEntry = { op: o.op, path: o.path, at, reason };
      if (o.data !== undefined) entry.data = o.data;
      if (this.ownStore) entry.store = this.ownStore;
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
    if (why) {
      this.drop(ops.length, why);
      return;
    }
    const held = await this.copyHold();
    if (held) throw new Error(`not written (${held})`);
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

  private moveToFailed(file: string, why: string, quiet = false): void {
    mkdirSync(this.failedDir, { recursive: true });
    try {
      renameSync(join(this.dir, file), join(this.failedDir, file));
    } catch {
      /* already gone */
    }
    if (!quiet) this.log(`write refused, moved to failed/${file}: ${why}`);
  }

  /** Why an entry is not sent because of its store (another store, or none named and not safe to send), or null. */
  private storeVerdict(entry: OutboxEntry): string | null {
    if (entry.store && typeof entry.store === 'object' && typeof entry.store.provider === 'string') {
      if (!this.ownStore || sameOutboxStore(entry.store, this.ownStore)) return null;
      return `written for another store (${outboxStoreText(entry.store)}); this Mac runs on ${outboxStoreText(this.ownStore)}`;
    }
    try {
      return this.legacy(entry);
    } catch {
      return 'written before outbox entries named their store, and it could not be checked';
    }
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

  /**
   * Entries ks-flow 0.9 left (no `store`, a path outside `prefix`, so the old
   * layout's), whatever time they were written: sent to the old layout now, in
   * file order, the path applied as it is. An entry the `legacy` check would
   * move to failed/ (a store move is running or came after it) is left for the
   * flusher. Stops at the first entry that cannot be sent (the store does not
   * answer, or refuses it): the rest stay, `left` counts them.
   */
  async sendOld(prefix: string): Promise<SendOldResult> {
    const out: SendOldResult = { sent: 0, left: 0, why: null, oldestAt: null };
    const due: Array<{ file: string; entry: OutboxEntry }> = [];
    for (const file of this.files()) {
      let entry: OutboxEntry;
      try {
        entry = JSON.parse(readFileSync(join(this.dir, file), 'utf8')) as OutboxEntry;
      } catch {
        continue; // the flusher moves an unreadable file aside
      }
      if (entry.store && typeof entry.store === 'object') continue;
      if (typeof entry.path !== 'string' || (prefix && entry.path.startsWith(`${prefix}/`))) continue;
      let verdict: string | null = null;
      try {
        verdict = this.legacy(entry);
      } catch {
        verdict = 'it could not be checked';
      }
      if (verdict) continue;
      due.push({ file, entry });
    }
    if (due.length === 0) return out;
    const stop = (why: string, from: number): SendOldResult => ({ ...out, why, left: due.length - from, oldestAt: due[from].entry.at });
    const blocked = this.writeBlock();
    if (blocked) return stop(blocked, 0);
    for (let i = 0; i < due.length; i++) {
      const { file, entry } = due[i];
      try {
        await withTimeout(this.store.apply([{ op: entry.op, path: entry.path, ...(entry.data !== undefined ? { data: entry.data } : {}) }]), this.timeoutMs * 2);
      } catch (e) {
        return stop((e as Error)?.message ?? String(e), i);
      }
      this.remove([file]);
      out.sent++;
    }
    if (out.sent) this.log(`sent ${out.sent} write(s) ks-flow 0.9 left in the outbox to the old layout`);
    return out;
  }

  private async flushOnce(): Promise<FlushResult> {
    const res: FlushResult = { applied: 0, failed: 0, remaining: 0, offline: false, settling: false };
    const files = this.files();
    if (files.length === 0) return res;
    // Behind on the data format: hold the queue (it is from before; the updated
    // daemon flushes it).
    if (this.writeBlock() || (await this.copyHold())) {
      res.remaining = files.length;
      return res;
    }

    // Read; unreadable files are moved aside so they can't block the queue.
    const list: Array<{ file: string; entry: OutboxEntry }> = [];
    /** Entries not sent because of their store: one log line per reason per flush. */
    const elsewhere = new Map<string, number>();
    let handed = 0;
    for (const file of files) {
      let entry: OutboxEntry;
      try {
        entry = JSON.parse(readFileSync(join(this.dir, file), 'utf8')) as OutboxEntry;
      } catch (e) {
        this.moveToFailed(file, `unreadable: ${(e as Error).message}`);
        res.failed++;
        continue;
      }
      const notHere = this.storeVerdict(entry);
      if (notHere) {
        this.moveToFailed(file, notHere, true);
        elsewhere.set(notHere, (elsewhere.get(notHere) ?? 0) + 1);
        res.failed++;
        continue;
      }
      let why: string | null = null;
      try {
        why = this.refuse(entry);
      } catch {
        why = null;
      }
      if (why) {
        let fate: Refused = 'no';
        try {
          fate = this.refused(entry, file);
        } catch (e) {
          this.log(`could not hand ${file} to the master device (${(e as Error)?.message ?? e})`);
          fate = 'later';
        }
        if (fate === 'handed') {
          this.remove([file]);
          handed++;
          continue;
        }
        if (fate === 'later') continue;
        this.moveToFailed(file, why);
        res.failed++;
        continue;
      }
      list.push({ file, entry });
    }
    for (const [why, n] of elsewhere) this.log(`moved ${n} write(s) to failed/ and never sent them: ${why}`);
    if (handed) this.log(`handed ${handed} person-level write(s) to the master device: this device is not the master any more`);

    const lastTimeout = list
      .filter((x) => x.entry.reason === 'timeout')
      .reduce((m, x) => Math.max(m, Date.parse(x.entry.at) || 0), 0);
    if (lastTimeout && this.now() - lastTimeout < this.settleMs) {
      res.settling = true;
      res.remaining = list.length;
      return res;
    }

    // Fold per document, in queue order of each document's LAST entry.
    const folded = new Map<string, { op: StoreOp; files: string[] }>();
    for (const { file, entry } of list) {
      const prev = folded.get(entry.path);
      let op: StoreOp;
      if (entry.op === 'merge' && prev && prev.op.op === 'set') {
        op = { op: 'set', path: entry.path, data: { ...(prev.op.data ?? {}), ...(entry.data ?? {}) } };
      } else if (entry.op === 'merge' && prev && prev.op.op === 'merge') {
        op = { op: 'merge', path: entry.path, data: { ...(prev.op.data ?? {}), ...(entry.data ?? {}) } };
      } else {
        op = { op: entry.op, path: entry.path, data: entry.data };
      }
      const filesFor = [...(prev?.files ?? []), file];
      folded.delete(entry.path); // re-insert: Map order = last-entry order
      folded.set(entry.path, { op, files: filesFor });
    }

    const groups = [...folded.values()];
    for (let i = 0; i < groups.length; i += MAX_BATCH) {
      const chunk = groups.slice(i, i + MAX_BATCH);
      try {
        await withTimeout(this.store.apply(chunk.map((g) => g.op)), this.timeoutMs * 2);
        this.remove(chunk.flatMap((g) => g.files));
        res.applied += chunk.length;
        if (chunk.some((g) => isPersonPath(g.op.path))) res.person = true;
        continue;
      } catch (e) {
        if (isNetworkError(e)) {
          res.offline = true;
          break;
        }
      }
      // A refused batch: apply one by one to find the bad write(s).
      for (const g of chunk) {
        try {
          await withTimeout(this.store.apply([g.op]), this.timeoutMs);
          this.remove(g.files);
          res.applied++;
          if (isPersonPath(g.op.path)) res.person = true;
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
    if (res.person) {
      try {
        this.personFlushed();
      } catch (e) {
        this.log(`the person-level flush handler failed: ${(e as Error)?.message ?? e}`);
      }
    }
    return res;
  }
}

/** Ensure the dir exists (for status readers that count files). */
export function outboxCount(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => f.endsWith('.json')).length;
}
