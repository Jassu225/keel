// lib/peer/away-queue.ts — calls waiting for a device that is away.
//
// A change for something another device owns is a call to that device's door
// (lib/peer/net.ts `call`). When the device does not answer and the caller
// said `queue`, the call waits here, one file each, until the device is back:
//   peer-outbox/<deviceId>/<epoch-ms>-<pid>-<seq>.json
//     { v: 1, id, op, args, createdAt, expiresAt | null }   (times are ISO strings)
//   peer-outbox/failed/<deviceId>-<file>.json
//     the same plus { failedAt, error: { code, message } }: calls the other
//     device refused.
// A `person.write` is never refused for good because the device is not the
// master (`not_master`): the master changed, and the call is moved to the new
// master's folder, or applied by the device that became it (person-queue.ts).
// Nor is any call refused for good with `needs_update` (this device writes an
// older data format than the receiver): it stays, like an `away` one, and is sent
// after the update (the version banner and problem already say why; section 36, M4).
// A `person.write` the master answers `bad_request` is not refused for good either, while the master runs an
// older build than this device (the same data format, so no `needs_update`): it does not know what this
// device writes. It stays, like a `needs_update` one, and a quiet problem says the master is old (section 37, M3).
// The daemon, a CLI and the board all add files, so a file is written whole
// (temp file plus rename) and the order of delivery is the order of the names.
// Every op is safe to repeat (docs/ks-flow-links-spec.md section 4), so a call
// that was delivered but not yet deleted when this process died is sent again.
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { stampWriteTime } from '../person-rows.js';
import { FAILED_DIR, writeJsonAtomic } from './layout.js';
import { type Doc, PeerError, isAway, validDeviceId } from './protocol.js';

/** A posted command is worth running for this long; after that it is dropped (device-commands.ts). */
export const COMMAND_TTL_MS = 15 * 60_000;

export interface QueuedCall {
  v: 1;
  id: string;
  op: string;
  args: Doc;
  createdAt: string;
  expiresAt: string | null;
  /** A `person.write` the master dropped for `future`: not sent again before this time (ISO). */
  notBefore?: string;
}

export interface QueuedEntry extends QueuedCall {
  /** File name inside the device's folder. */
  file: string;
}

export interface FlushResult {
  delivered: number;
  expired: number;
  failed: number;
  /**
   * Why the flush ended early: the device is away again, `send` threw something
   * that is not a refusal, or the device said `not_master` to a `person.write`
   * (the call stays; the master has to be looked at again).
   */
  stopped: 'away' | 'error' | 'not_master' | 'needs_update' | 'bad_request' | null;
  /** `person.write` calls the master answered `future` to (their time is ahead of its clock): kept, skipped for FUTURE_RETRY_MS, then sent again. Set only when there are some. */
  held?: number;
}

/** How long a `person.write` the master dropped for a time ahead of its clock waits before it is sent again. */
export const FUTURE_RETRY_MS = 60_000;

/** The master's answer to a `person.write`: dropped for a time ahead of its clock. */
export function futureAnswer(op: string, answer: unknown): boolean {
  return op === 'person.write' && !!answer && typeof answer === 'object' && (answer as { applied?: unknown }).applied === false && (answer as { reason?: unknown }).reason === 'future';
}

/**
 * The row a `person.write` is for (`<collection>/<id>`), or null for any other call. A held `future` entry holds every
 * later entry of the same row behind it (section 35, D), so a patch is never applied to a row before the set it follows,
 * nor a delete before the edit it follows.
 */
export function personRowKey(op: string, args: Doc): string | null {
  return op === 'person.write' && typeof args.coll === 'string' && typeof args.id === 'string' ? `${args.coll}/${args.id}` : null;
}

/** A refusal that is not final for this call: it stays in the queue (a `person.write` to a device that is not the master). */
export function isHeldRefusal(op: string, e: unknown): boolean {
  return op === 'person.write' && e instanceof PeerError && e.code === 'not_master';
}

/** The receiver refuses changes from a device on an older data format: not final, the call waits for the update. */
export function isUpdateRefusal(e: unknown): boolean {
  return e instanceof PeerError && e.code === 'needs_update';
}

/**
 * A `person.write` the master answered `bad_request`: an older build (same data format) that does not know a field
 * this device writes. Whether it stays queued is the caller's to say (`keepBadRequest`: only while the master is known
 * to run an older build, or its build is not known; a call the same or a newer build refuses is final).
 */
export function isBadRequestRefusal(op: string, e: unknown): boolean {
  return op === 'person.write' && e instanceof PeerError && e.code === 'bad_request';
}

/** A flush that stopped for `needs_update` is tried again after this (the device is online, so it is not woken by its coming back). */
export const NEEDS_UPDATE_RETRY_MS = 60_000;

/** How long a call of this op may wait, or null for as long as it takes. */
export function ttlMs(op: string): number | null {
  return op === 'command.post' ? COMMAND_TTL_MS : null;
}

let seq = 0;

export const NAME = /^(\d+)-(\d+)-(\d+)\.json$/;

/** File order: time, then the sequence number, then the process. */
function byName(a: string, b: string): number {
  const x = NAME.exec(a);
  const y = NAME.exec(b);
  if (x && y) return Number(x[1]) - Number(y[1]) || Number(x[3]) - Number(y[3]) || Number(x[2]) - Number(y[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}

function parse(file: string, text: string): QueuedEntry | null {
  try {
    const j = JSON.parse(text) as Partial<QueuedCall> | null;
    if (!j || typeof j.op !== 'string' || !j.op || typeof j.id !== 'string') return null;
    return {
      v: 1,
      id: j.id,
      op: j.op,
      args: j.args && typeof j.args === 'object' && !Array.isArray(j.args) ? j.args : {},
      createdAt: typeof j.createdAt === 'string' ? j.createdAt : '',
      expiresAt: typeof j.expiresAt === 'string' ? j.expiresAt : null,
      ...(typeof j.notBefore === 'string' ? { notBefore: j.notBefore } : {}),
      file,
    };
  } catch {
    return null;
  }
}

/** The calls waiting for a device, in delivery order. Read-only; tolerant of missing or unreadable files. */
export function listQueue(outboxRoot: string, deviceId: string): QueuedEntry[] {
  if (!validDeviceId(deviceId)) return [];
  const dir = join(outboxRoot, deviceId);
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: QueuedEntry[] = [];
  for (const file of names.sort(byName)) {
    try {
      const e = parse(file, readFileSync(join(dir, file), 'utf8'));
      if (e) out.push(e);
    } catch {
      /* delivered and deleted while listing */
    }
  }
  return out;
}

/** The devices that have something waiting. */
export function queuedDevices(outboxRoot: string): string[] {
  try {
    return readdirSync(outboxRoot).filter((n) => validDeviceId(n) && listQueue(outboxRoot, n).length > 0);
  } catch {
    return [];
  }
}

export interface AwayQueueOptions {
  /** `<dataDir>/peer-outbox`. */
  dir: string;
  now?: () => number;
  log?: (msg: string) => void;
  /** A `person.write` the device answered `bad_request`: true keeps it queued (default), false moves it to `failed/` as any other refusal. */
  keepBadRequest?: (deviceId: string) => boolean;
}

export class AwayQueue {
  private running = new Map<string, Promise<FlushResult>>();
  private now: () => number;

  constructor(private opts: AwayQueueOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Add a call for a device. `expiresAt` defaults by op (`ttlMs`). */
  enqueue(deviceId: string, call: { op: string; args?: Doc; id?: string; expiresAt?: string | null; notBefore?: string }): QueuedEntry {
    if (!validDeviceId(deviceId)) throw new PeerError('bad_request', `not a device id: ${JSON.stringify(deviceId)}`, 400);
    const at = this.now();
    const ttl = ttlMs(call.op);
    const entry: QueuedCall = {
      v: 1,
      id: call.id ?? `${at}-${process.pid}-${seq}`,
      op: call.op,
      args: call.args ?? {},
      createdAt: new Date(at).toISOString(),
      expiresAt: call.expiresAt !== undefined ? call.expiresAt : ttl === null ? null : new Date(at + ttl).toISOString(),
      ...(call.notBefore ? { notBefore: call.notBefore } : {}),
    };
    const file = `${at}-${process.pid}-${seq++}.json`;
    writeJsonAtomic(join(this.opts.dir, deviceId, file), entry);
    return { ...entry, file };
  }

  list(deviceId: string): QueuedEntry[] {
    return listQueue(this.opts.dir, deviceId);
  }

  devices(): string[] {
    return queuedDevices(this.opts.dir);
  }

  /** How many `person.write` calls the master dropped for `future` and that wait for their time (the ones behind them are not counted). */
  heldForFuture(): number {
    let n = 0;
    for (const id of this.devices()) for (const e of this.list(id)) if (e.op === 'person.write' && e.notBefore) n++;
    return n;
  }

  /**
   * Drop what waits for a device (it was unlinked). A call for which `keep` says
   * true stays (a waiting `person.write` is a person's note: the device that is
   * the master by then takes it, person-queue.ts); the rest goes.
   */
  clear(deviceId: string, keep?: (call: QueuedEntry) => boolean): void {
    if (!validDeviceId(deviceId)) return;
    if (!keep) {
      rmSync(join(this.opts.dir, deviceId), { recursive: true, force: true });
      return;
    }
    for (const e of this.list(deviceId)) if (!keep(e)) this.remove(deviceId, e.file);
  }

  /** Delete one waiting call (it was delivered, applied elsewhere or dropped). */
  remove(deviceId: string, file: string): void {
    if (validDeviceId(deviceId) && NAME.test(file)) rmSync(join(this.opts.dir, deviceId, file), { force: true });
  }

  /**
   * Take over a call that waited for another device: written whole into this
   * device's folder under a name made from the time the call was made, so it
   * sorts among what is already there by that time. The call is kept as it was
   * (`id`, `createdAt`, `expiresAt`). A name that is taken gets a new sequence
   * number. The caller removes the old file after this returns; a stop between
   * the two leaves the call in both folders, so a call whose `id` (with its op
   * and arguments) is in this folder already is not written again: the entry that
   * is there comes back, and the caller removes the old file as before.
   */
  adopt(deviceId: string, entry: QueuedEntry): QueuedEntry {
    if (!validDeviceId(deviceId)) throw new PeerError('bad_request', `not a device id: ${JSON.stringify(deviceId)}`, 400);
    const m = NAME.exec(entry.file);
    const at = m ? Number(m[1]) : Date.parse(entry.createdAt) || this.now();
    const { file: _old, ...call } = entry;
    const there = this.list(deviceId).find((e) => e.id === call.id && e.op === call.op && JSON.stringify(e.args) === JSON.stringify(call.args));
    if (there) return there;
    let file = `${at}-${process.pid}-${seq++}.json`;
    while (existsSync(join(this.opts.dir, deviceId, file))) file = `${at}-${process.pid}-${seq++}.json`;
    writeJsonAtomic(join(this.opts.dir, deviceId, file), call);
    return { ...call, file };
  }

  /** A call that can never be applied (its arguments are wrong): moved to `failed/` with the reason. */
  fail(deviceId: string, entry: QueuedEntry, e: PeerError): void {
    this.moveToFailed(deviceId, entry, e);
  }

  /**
   * Deliver what waits for a device, oldest first, through `send`. A call that is
   * delivered is deleted; one past its `expiresAt` is dropped; an `away` answer
   * ends the flush and keeps the rest (so does `needs_update`); any other refusal moves that call to
   * `failed/` and goes on. A flush already running for the device is joined,
   * not doubled.
   */
  flush(deviceId: string, send: (call: QueuedEntry) => Promise<unknown>): Promise<FlushResult> {
    const running = this.running.get(deviceId);
    if (running) return running;
    const p = this.run(deviceId, send).finally(() => this.running.delete(deviceId));
    this.running.set(deviceId, p);
    return p;
  }

  private async run(deviceId: string, send: (call: QueuedEntry) => Promise<unknown>): Promise<FlushResult> {
    const result: FlushResult = { delivered: 0, expired: 0, failed: 0, stopped: null };
    const dir = join(this.opts.dir, deviceId);
    /** Calls this flush does not send again (kept for `future`, or behind one that is): they stay in the folder. */
    const skipped = new Set<string>();
    /** The rows (`personRowKey`) with a held entry: every later entry of the same row waits behind it; other rows go on. */
    const heldRows = new Set<string>();
    // Listed again after each pass: calls added while it was sending are sent in the same flush, in order.
    for (let list = this.list(deviceId); list.length; list = this.list(deviceId).filter((e) => !skipped.has(e.file))) {
      for (const entry of list) {
        if (skipped.has(entry.file)) continue;
        const rowKey = personRowKey(entry.op, entry.args);
        if (rowKey && heldRows.has(rowKey)) {
          skipped.add(entry.file);
          continue;
        }
        if (entry.notBefore && Date.parse(entry.notBefore) > this.now()) {
          skipped.add(entry.file);
          if (rowKey) heldRows.add(rowKey);
          continue;
        }
        if (entry.expiresAt && Date.parse(entry.expiresAt) <= this.now()) {
          rmSync(join(dir, entry.file), { force: true });
          result.expired++;
          this.opts.log?.(`away-queue: dropped ${entry.op} for ${deviceId}: it expired while the device was away`);
          continue;
        }
        try {
          // A write with no time of its own is sent with the time this entry was made (section 34, G).
          const answer = await send(entry.op === 'person.write' ? { ...entry, args: stampWriteTime(entry.args, entry.createdAt) } : entry);
          if (futureAnswer(entry.op, answer)) {
            // Its time is ahead of the master's clock (the clock problem says so): it stays, in the queue, and is sent again later.
            const { file, ...call } = entry;
            writeJsonAtomic(join(dir, file), { ...call, notBefore: new Date(this.now() + FUTURE_RETRY_MS).toISOString() });
            skipped.add(file);
            if (rowKey) heldRows.add(rowKey);
            result.held = (result.held ?? 0) + 1;
            continue;
          }
          rmSync(join(dir, entry.file), { force: true });
          result.delivered++;
        } catch (e) {
          if (isAway(e)) {
            result.stopped = 'away';
            return result;
          }
          if (isUpdateRefusal(e)) {
            // Not final: the receiver wants this device updated. The call stays, in order; every later call would be refused the same.
            result.stopped = 'needs_update';
            return result;
          }
          if (isBadRequestRefusal(entry.op, e) && (this.opts.keepBadRequest?.(deviceId) ?? true)) {
            // Not final: the master is an older build. The call stays, in order; every later call would be refused the same.
            result.stopped = 'bad_request';
            return result;
          }
          if (isHeldRefusal(entry.op, e)) {
            // Not final: the master changed. The call stays, in order, and the caller looks at who the master is.
            result.stopped = 'not_master';
            return result;
          }
          if (!(e instanceof PeerError)) {
            this.opts.log?.(`away-queue: sending ${entry.op} to ${deviceId} failed unexpectedly: ${(e as Error)?.message ?? e}`);
            result.stopped = 'error';
            return result;
          }
          this.moveToFailed(deviceId, entry, e);
          result.failed++;
        }
      }
    }
    return result;
  }

  private moveToFailed(deviceId: string, entry: QueuedEntry, e: PeerError): void {
    const { file, ...call } = entry;
    this.opts.log?.(`away-queue: ${deviceId} refused ${entry.op} (${e.code}: ${e.message})`);
    try {
      writeJsonAtomic(join(this.opts.dir, FAILED_DIR, `${deviceId}-${file}`), { ...call, failedAt: new Date(this.now()).toISOString(), error: { code: e.code, message: e.message } });
    } catch (err) {
      this.opts.log?.(`away-queue: could not keep the refused call: ${(err as Error)?.message ?? err}`);
    }
    rmSync(join(this.opts.dir, deviceId, file), { force: true });
  }
}
