// lib/peer/person-queue.ts — person-level writes that wait for a master device
// that is not the master any more (docs/ks-flow-links-spec.md section 23, part 1,
// finding 1).
//
// A `person.write` made on a device that is not the master, while the master is
// away, waits in `peer-outbox/<master>/`. When the master changes, those calls
// must not be lost, and must not be refused for good (`not_master`). What each
// device does, by who the settings name as the master now:
//
//   this device is the master      it applies its own waiting `person.write`
//                                  calls (in any folder: they were all addressed
//                                  to a master that is gone) to its own store, in
//                                  the order they were made, and removes them; each
//                                  wins or loses against the stored row by its time
//                                  (ops.ts applyPersonWrite). Never while it takes
//                                  the old master's rows over: the take-over itself
//                                  calls `applyOwn` once its merge is in, before it
//                                  is `done` (lib/master-takeover.ts).
//   another device is the master   its waiting `person.write` calls in the folders
//                                  of other devices move into the master's folder,
//                                  merged by the time they were made. A waiting
//                                  `master.request` for a device that is not the
//                                  master is dropped (it expires in 15 minutes and
//                                  names a session that is not there).
//
// A person-level write that waits in this device's own STORE outbox (lib/db/outbox.ts)
// when this device stops being the master is turned into the same kind of call:
// `fromStoreOutbox` writes it into the new master's folder under the time it
// was made, instead of letting the flusher move it to `outbox/failed/`.
//
// `reconcile()` does that and is safe to call at any time and as often as wanted.
// `onNotMaster(from)` is what the queue's flush calls when a device answered
// `not_master` to a `person.write`: the call stays where it is, and the master is
// looked at again. When the settings still name the device that refused, nothing
// moves (the settings have not converged yet) and the flush's own retry delay
// bounds how often it asks again.
import type { Refused } from '../db/outbox.js';
import { stampWriteTime } from '../person-rows.js';
import { type AwayQueue, type QueuedEntry, NAME, personRowKey } from './away-queue.js';
import { PERSON_COLLS } from './ops.js';
import { type Doc, PeerError, validDeviceId } from './protocol.js';

export interface PersonQueueDeps {
  /** The queue's folders (`<dataDir>/peer-outbox`): every device that has something waiting, linked or not. */
  queue: AwayQueue;
  self: string;
  /** The master device the settings name now (this device when none is known). */
  master: () => string;
  /** This device is taking the old master's rows over now: its own writes wait until that is done. */
  taking: () => boolean;
  /** The device is linked with this one. */
  linked: (deviceId: string) => boolean;
  /**
   * Write the call's arguments to this device's own store (ops.ts `applyPersonWrite`). Throws PeerError `bad_request`
   * for a call that can never be applied. Its answer says whether it applied and, when not, why: a write dropped for
   * `future` (its time is ahead of this Mac's clock) stays in the queue and is tried again at the next pass; any other
   * drop is removed.
   */
  apply: (args: Doc) => Promise<unknown>;
  /** Send what waits for a device now (when it is online). */
  kick: (deviceId: string) => void;
  /** A waiting write this device applied to its own store was dropped (not for `future`: those stay): told so the person can be (section 35, E). */
  onDropped?: (call: QueuedEntry & { from: string }, reason: string) => void;
  log?: (msg: string) => void;
}

export interface ReconcileResult {
  /** Calls applied to this device's own store. */
  applied: number;
  /** Calls moved to the new master's folder. */
  moved: number;
  /** `master.request` calls dropped. */
  dropped: number;
  /** Calls that could never be applied (kept in `failed/`). */
  failed: number;
}

/** When a call was made: the time in its file name, else its `createdAt`. */
function madeAt(e: QueuedEntry): number {
  const m = NAME.exec(e.file);
  return m ? Number(m[1]) : Date.parse(e.createdAt) || 0;
}

/** The answer of `person.write`: dropped because the write's time is ahead of the clock (it waits and is sent again). */
export function droppedForFuture(answer: unknown): boolean {
  return !!answer && typeof answer === 'object' && (answer as { applied?: unknown }).applied === false && (answer as { reason?: unknown }).reason === 'future';
}

/** The answer of `person.write` when it dropped the write for a reason that is final (`older`, `missing`, `deleted`, …): that reason. Null for an applied write and for `future` (that one waits). */
export function droppedReason(answer: unknown): string | null {
  if (!answer || typeof answer !== 'object' || (answer as { applied?: unknown }).applied !== false) return null;
  const reason = (answer as { reason?: unknown }).reason;
  if (reason === 'future') return null;
  return typeof reason === 'string' && reason ? reason : 'unknown';
}

/** Oldest first; ties by the file name's sequence, then its text, so the order is the same on every call. */
function byTime(a: QueuedEntry & { from: string }, b: QueuedEntry & { from: string }): number {
  const x = NAME.exec(a.file);
  const y = NAME.exec(b.file);
  return madeAt(a) - madeAt(b) || (x && y ? Number(x[3]) - Number(y[3]) || Number(x[2]) - Number(y[2]) : 0) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
}

/** What one pass of writing this device's own waiting notes did. */
export interface ApplyResult {
  applied: number;
  failed: number;
  /** Calls kept in the queue because their time is ahead of this Mac's clock (`future`); set only when there are some. */
  kept?: number;
  /** Why the pass stopped at a note that could not be written now (it and the ones after it stay queued, in order); null when none stopped it. */
  blocked: string | null;
}

export class PersonQueueKeeper {
  private running: Promise<ReconcileResult> | null = null;
  /** The writing passes in turn: a note is written, then removed, before the next pass looks at the folders. */
  private applying: Promise<unknown> = Promise.resolve();
  private again = false;
  /** The devices already named in the log as "the settings still name it" (said once, not at every retry). */
  private said = new Set<string>();
  /** Calls the last writing pass kept for `future` (their time is ahead of this Mac's clock), with the ones held behind them. */
  private heldNow = 0;

  constructor(private d: PersonQueueDeps) {}

  private log(msg: string): void {
    this.d.log?.(msg);
  }

  /** How many waiting calls the last writing pass of this device's own queue kept for `future` (or behind one that is). */
  heldForFuture(): number {
    return this.heldNow;
  }

  /** Every waiting call of the given op in the folders of devices other than `except`, oldest first. */
  private waiting(op: string, except: string): (QueuedEntry & { from: string })[] {
    const out: (QueuedEntry & { from: string })[] = [];
    for (const id of this.d.queue.devices()) {
      if (id === except || !validDeviceId(id)) continue;
      for (const e of this.d.queue.list(id)) if (e.op === op) out.push({ ...e, from: id });
    }
    return out.sort(byTime);
  }

  /**
   * Make the queues match who the master is. Calls to it while one runs are
   * joined: one more pass follows when something asked meanwhile.
   */
  reconcile(): Promise<ReconcileResult> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const p = (async (): Promise<ReconcileResult> => {
      let total: ReconcileResult = { applied: 0, moved: 0, dropped: 0, failed: 0 };
      do {
        this.again = false;
        const r = await this.once();
        total = { applied: total.applied + r.applied, moved: total.moved + r.moved, dropped: total.dropped + r.dropped, failed: total.failed + r.failed };
      } while (this.again);
      return total;
    })().finally(() => {
      this.running = null;
    });
    this.running = p;
    return p;
  }

  /**
   * A person-level write in this device's store outbox that this device may no
   * longer write, because it is not the master any more (the flusher's `refuse`):
   * turned into a `person.write` call to the master, keeping the time it was
   * made, and removed from the outbox by the caller when this answers `handed`.
   * `later`: the settings here still name this device as the master (they have
   * not converged yet), so it stays in the outbox and is asked again. Every
   * person-level collection is carried (section 36, H3): a `set` as a set, a
   * `merge` as a patch of its fields (each at the time the entry was made,
   * unless it carries its own), a reminder's delete as a delete, a Briefing
   * item's delete as a tombstone `set` at that time. `no`: what `person.write`
   * cannot carry: another collection, and a delete of a Briefing run or daily
   * log (those are never deleted by a person and get no tombstones: such an
   * entry is a store move's removal, which must not remove the new master's
   * row); the caller moves it to `failed/`, as before.
   * Safe to repeat: the call is keyed by the outbox file, so a stop between the
   * two steps does not make a second call.
   */
  fromStoreOutbox(w: { path: string; op: string; data?: Doc; at: string; file: string }): Refused {
    const m = /(?:^|\/)([A-Za-z]+)\/([^/]+)$/.exec(w.path);
    if (!m || !(PERSON_COLLS as readonly string[]).includes(m[1])) return 'no';
    const [, coll, id] = m;
    let args: Doc;
    // The time the write was made stands in for one it carries none of (section 34, G).
    if (w.op === 'set') args = stampWriteTime({ coll, op: 'set', id, doc: { ...(w.data ?? {}), uid: id } }, w.at);
    else if (w.op === 'merge') {
      // A merge adds its fields to the row: a patch of them (a field set to null is removed, as the patch rule says).
      const doc: Doc = { ...(w.data ?? {}) };
      delete doc.uid;
      args = stampWriteTime({ coll, op: 'patch', id, doc }, w.at);
    }
    // A delete an older build queued (a person's delete is a tombstone `set` now) keeps the time it was made: it wins or loses by it.
    else if (w.op === 'delete' && coll === 'reminders') args = { coll, op: 'delete', id, updatedAt: w.at };
    // A Briefing item is never deleted through the door: its delete travels as the tombstone it would leave.
    else if (w.op === 'delete' && coll === 'briefingItems') args = { coll, op: 'set', id, doc: { uid: id, deletedAt: w.at, fieldAt: { deletedAt: w.at }, updatedAt: w.at } };
    else return 'no';
    const master = this.d.master();
    if (master === this.d.self) return 'later';
    this.d.queue.adopt(master, { v: 1, id: `store-outbox:${w.file}`, op: 'person.write', args, createdAt: w.at, expiresAt: null, file: w.file });
    this.log(`person: a ${coll} write made here at ${w.at} now waits for the master device`);
    this.d.kick(master);
    return 'handed';
  }

  /** A device answered `not_master` to a `person.write`: look at who the master is now. */
  onNotMaster(from: string): void {
    const m = this.d.master();
    if (m === from) {
      if (!this.said.has(from)) {
        this.said.add(from);
        this.log(`person: ${from} says it is not the master device, but the settings here still name it; the waiting notes stay and are sent again`);
      }
      return;
    }
    this.said.delete(from);
    void this.reconcile().catch((e) => this.log(`person: the waiting notes were not moved: ${(e as Error)?.message ?? e}`));
  }

  /**
   * Write this device's own waiting `person.write` calls (the master's side of
   * a master change) to its store, in the order they were made, and remove each
   * once it is written. Passes run one after the other, so a call is never
   * written twice. The first call that cannot be written now stops the pass
   * (`blocked`); the ones after it stay, in order. `unlessTaking`: the pass does
   * nothing while this device takes the old master's rows over (checked when the
   * pass starts); the take-over itself calls it without, after its import.
   */
  applyOwn(o: { unlessTaking?: boolean } = {}): Promise<ApplyResult> {
    const p = this.applying.then(() => this.applyPass(o.unlessTaking === true));
    this.applying = p.catch(() => {});
    return p;
  }

  private async applyPass(unlessTaking: boolean): Promise<ApplyResult> {
    const r: ApplyResult = { applied: 0, failed: 0, blocked: null };
    if (unlessTaking && this.d.taking()) return r;
    /** The rows with a call kept for `future`: every later call for the same row waits behind it (section 35, D). */
    const heldRows = new Set<string>();
    for (const e of this.waiting('person.write', this.d.self)) {
      const rowKey = personRowKey(e.op, e.args);
      if (rowKey && heldRows.has(rowKey)) {
        r.kept = (r.kept ?? 0) + 1;
        continue;
      }
      let answer: unknown;
      try {
        // A write with no time of its own gets the time its entry was made, not the time it is applied here (section 34, G).
        answer = await this.d.apply(stampWriteTime(e.args, e.createdAt));
      } catch (err) {
        if (err instanceof PeerError && err.code === 'bad_request') {
          this.d.queue.fail(e.from, e, err);
          r.failed++;
          continue;
        }
        r.blocked = (err as Error)?.message ?? String(err);
        this.log(`person: a waiting note from ${e.from}'s queue was not written (${r.blocked}); it stays and is tried again`);
        break;
      }
      if (droppedForFuture(answer)) {
        r.kept = (r.kept ?? 0) + 1;
        if (rowKey) heldRows.add(rowKey);
        continue;
      }
      const why = droppedReason(answer);
      if (why) {
        try {
          this.d.onDropped?.(e, why);
        } catch (err) {
          this.log(`person: a dropped waiting note was not recorded: ${(err as Error)?.message ?? err}`);
        }
      }
      this.d.queue.remove(e.from, e.file);
      r.applied++;
    }
    if (!r.blocked) this.heldNow = r.kept ?? 0;
    if (r.applied) this.log(`person: wrote ${r.applied} note(s) and Briefing change(s) that waited for the old master device`);
    return r;
  }

  private async once(): Promise<ReconcileResult> {
    const r: ReconcileResult = { applied: 0, moved: 0, dropped: 0, failed: 0 };
    const master = this.d.master();
    const self = this.d.self;
    if (master === self) {
      const w = await this.applyOwn({ unlessTaking: true });
      r.applied = w.applied;
      r.failed = w.failed;
      return r;
    }
    // Another device is the master: nothing of this device's own queue is held for its clock here (the master's answers say so).
    this.heldNow = 0;
    // Waiting master requests for any other device are stale.
    for (const e of this.waiting('master.request', master)) {
      this.d.queue.remove(e.from, e.file);
      r.dropped++;
    }
    if (this.d.linked(master)) {
      for (const e of this.waiting('person.write', master)) {
        this.d.queue.adopt(master, e);
        this.d.queue.remove(e.from, e.file);
        r.moved++;
      }
      if (r.moved) {
        this.log(`person: ${r.moved} waiting note(s) and Briefing change(s) now wait for the new master device`);
        this.d.kick(master);
      }
    }
    return r;
  }
}
