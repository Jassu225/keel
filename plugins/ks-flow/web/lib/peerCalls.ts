// lib/peerCalls.ts — SERVER-only: the board's calls to another device's door
// (docs/ks-flow-links-spec.md section 4, "Ops").
//
// A change to something another device owns is a call to that device: the
// person-level data to the master device (`person.write`, `person.get`), a
// master request (`master.request`), a device's own name and label
// (`device.rename`, `device.label`). When that device does not answer, a call
// that may wait goes into the away queue (peer-outbox/<device>/), which its
// daemon delivers once the device is back; a call that must not wait fails
// with `away`. Calls already waiting go first: a new one that may wait is
// queued behind them, so the order of changes is kept (as the daemon's
// PeerNet.call with `queue`).
import {
  PeerError,
  callDoor,
  enqueueCall,
  isAway,
  listQueue,
  outboxDir,
  readLinks,
  readLinkSecret,
  readPeers,
  readSchemaVersion,
  readTopic,
  type Doc,
  type Fetch,
} from './peers';
import { MASTER_UNREACHABLE_HINT, briefingKeep, overlayPersonWrites } from './peerMerge';
import { view } from './tombstone';
import { ReadOnlyError } from './readonly';

export interface CallOptions {
  /** The call goes to the master device: a device that is not linked is refused with what to do about it (MASTER_UNREACHABLE_HINT). */
  master?: boolean;
  /** Queue the call when the device is away (or calls for it wait already). */
  queue?: boolean;
  /** For a queued call: drop it when it is still waiting then (ISO). */
  expiresAt?: string | null;
  fetchImpl?: Fetch;
  timeoutMs?: number;
  now?: number;
}

export interface CallOutcome {
  /** The call waits in the away queue: the device was away. */
  queued: boolean;
  result?: unknown;
}

/** The name this device knows another one by (its link's, else its id). */
export function peerName(dataDir: string, deviceId: string): string {
  const fromState = readPeers(dataDir).peers.find((p) => p.deviceId === deviceId);
  const n = fromState?.device?.name?.trim() || fromState?.state?.name || readLinks(dataDir).find((l) => l.deviceId === deviceId)?.name;
  return n || deviceId.slice(0, 8);
}

/** One call to a linked device. Throws PeerError (`not_linked`, `away` when it must not wait, or the device's refusal). */
export async function callPeer(
  dataDir: string,
  self: string,
  deviceId: string,
  op: string,
  args: Doc,
  o: CallOptions = {},
): Promise<CallOutcome> {
  const link = readLinkSecret(dataDir, deviceId);
  if (!link) {
    throw new PeerError(
      'not_linked',
      o.master
        ? `This Mac is not linked with ${peerName(dataDir, deviceId)}, the master device. ${MASTER_UNREACHABLE_HINT}`
        : `This Mac is not linked with ${peerName(dataDir, deviceId)}. Link them: run ks-flow link --offer on one Mac and ks-flow link <code> on the other.`,
      409,
    );
  }
  if (o.queue && listQueue(outboxDir(dataDir), deviceId).length > 0) {
    enqueueCall(dataDir, deviceId, { op, args, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}) }, o.now);
    return { queued: true };
  }
  try {
    const result = await callDoor(link, self, op, args, o.fetchImpl, o.timeoutMs, readSchemaVersion(dataDir));
    // The master dropped the write for a time ahead of its clock (this Mac's clock is fast): it waits in the queue and is sent again (src/lib/peer/away-queue.ts).
    if (o.queue && op === 'person.write' && droppedFor(result) === 'future') {
      enqueueCall(dataDir, deviceId, { op, args, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}) }, o.now);
      return { queued: true };
    }
    return { queued: false, result };
  } catch (e) {
    // A note for a device that says it is not the master (the master changed): it waits too, never an error.
    // Its daemon sends it again, and moves it to the new master or writes it itself (src/lib/peer/person-queue.ts).
    if (o.queue && (isAway(e) || (op === 'person.write' && e instanceof PeerError && e.code === 'not_master'))) {
      enqueueCall(dataDir, deviceId, { op, args, ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}) }, o.now);
      return { queued: true };
    }
    throw e;
  }
}

// ── person-level data on another master device ──────────────────────────────

export type PersonColl = 'reminders' | 'briefingItems';

export interface PersonWrite {
  coll: PersonColl;
  /** `set` a whole doc, `patch` only the changed fields (`doc` = the fields and `updatedAt`), `delete` (a tombstone). */
  op: 'set' | 'patch' | 'delete';
  id: string;
  doc?: Doc;
  /** A delete's time (when the person deleted it): the master writes a tombstone with it, if it wins over its copy's time. */
  updatedAt?: string;
}

/** The reason the master gave for not applying a `person.write` (`{ ok, applied: false, reason }`), or null when it applied it (or an older master said nothing). */
export function droppedFor(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const r = result as { applied?: unknown; reason?: unknown };
  return r.applied === false && typeof r.reason === 'string' ? r.reason : null;
}

/**
 * Write one person-level doc on the master device, whole (`set`), as a patch of the changed fields
 * (`patch`) or as a delete; queued while it is away. The routes give every write its time (`updatedAt`
 * in the doc, or of the delete); one that has none is stamped with the time of its queue entry when the
 * daemon sends it (src/lib/peer/away-queue.ts), and with the time it is applied when it is sent at once.
 */
export function personWrite(dataDir: string, self: string, master: string, w: PersonWrite, o: Omit<CallOptions, 'queue'> = {}): Promise<CallOutcome> {
  const args: Doc = { coll: w.coll, op: w.op, id: w.id };
  if (w.op === 'delete') {
    if (w.updatedAt) args.updatedAt = w.updatedAt;
  } else args.doc = w.doc ?? {};
  return callPeer(dataDir, self, master, 'person.write', args, { ...o, queue: true, master: true });
}

/**
 * The master device's person-level docs as this device has them: its last
 * copy from the link, with this device's waiting writes laid over it.
 */
export function mirroredPersonDocs<T extends Doc>(dataDir: string, master: string, coll: PersonColl, now: number = Date.now()): T[] {
  const base = Object.values(readTopic(dataDir, master, coll) ?? {}) as T[];
  const keep = coll === 'briefingItems' ? (briefingKeep(now) as unknown as (d: T) => boolean) : undefined;
  return overlayPersonWrites(base, listQueue(outboxDir(dataDir), master), coll, 'uid', keep, now);
}

/**
 * One person-level doc from the master device (`person.get`), or null when it
 * has none. While the master is away: its last copy, with the waiting writes.
 */
export async function personGet<T extends Doc>(dataDir: string, self: string, master: string, coll: PersonColl, id: string, o: CallOptions = {}): Promise<T | null> {
  // A write still waiting for the master is newer than anything it can answer.
  if (listQueue(outboxDir(dataDir), master).some((q) => q.op === 'person.write' && q.args?.coll === coll && q.args?.id === id)) {
    return mirroredPersonDocs<T>(dataDir, master, coll, o.now).find((d) => d.uid === id) ?? null;
  }
  try {
    const r = await callPeer(dataDir, self, master, 'person.get', { coll, id }, { ...o, queue: false, master: true });
    // The door answers { doc } (src/lib/peer/ops.ts); the document is null when the master has none.
    const doc = r.result && typeof r.result === 'object' ? (r.result as { doc?: unknown }).doc : null;
    return doc && typeof doc === 'object' ? view(doc as T) : null;
  } catch (e) {
    if (!isAway(e)) throw e;
    return mirroredPersonDocs<T>(dataDir, master, coll, o.now).find((d) => d.uid === id) ?? null;
  }
}

// ── answers for the routes ────────────────────────────────────────────────────

/** A request to the master is worth carrying out within this long (the old masterRequests rule). */
export const MASTER_REQUEST_TTL_MS = 15 * 60_000;

/**
 * A person-level route's failure as { status, error }: a refusal from the
 * master device in plain words, anything else as a 500 with its message.
 */
export function writeFailure(e: unknown, fallback: string): { status: number; error: string } {
  // Refused here (this device is still taking the notes and Briefing over, or is read-only): the sentence as it is.
  if (e instanceof ReadOnlyError) return { status: e.status, error: e.message };
  if (e instanceof PeerError) {
    const a = peerErrorAnswer(e, 'The master device');
    return { status: a.status, error: a.error };
  }
  return { status: 500, error: (e as Error)?.message ?? fallback };
}

/** The HTTP status and a plain sentence for a refusal from another device. */
export function peerErrorAnswer(e: unknown, name: string): { status: number; error: string; code: string } {
  if (!(e instanceof PeerError)) return { status: 500, error: (e as Error)?.message ?? 'the call failed', code: 'failed' };
  switch (e.code) {
    case 'away':
      return { status: 409, error: `${name} is away (asleep or offline). Try again when it is back.`, code: e.code };
    case 'busy':
      return { status: 409, error: `${name} is taking over the notes and Briefing. Try again in a moment.`, code: e.code };
    case 'not_linked':
      return { status: 409, error: e.message, code: e.code };
    case 'bad_token':
      return { status: 409, error: `${name} does not know this Mac any more. Link the two Macs again.`, code: e.code };
    case 'unknown_op':
      return { status: 409, error: `${name} runs an older ks-flow. Update it there (ks-flow update).`, code: e.code };
    case 'needs_update':
      return { status: 409, error: `${name} runs a newer ks-flow and takes no changes from this Mac. Update this Mac (ks-flow update).`, code: e.code };
    case 'not_master':
      return { status: 409, error: `${name} says it is not the master device. Check Settings → Devices.`, code: e.code };
    case 'taken':
      return { status: 409, error: e.message || `That label is taken.`, code: e.code };
    case 'bad_request':
      return { status: 400, error: e.message, code: e.code };
    default:
      return { status: 502, error: `${name}: ${e.message}`, code: e.code };
  }
}
