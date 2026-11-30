// lib/peer/ops.ts — the daemon's fixed table of operations behind its door
// (docs/ks-flow-links-spec.md section 4, "Ops").
//
// `buildOps(deps)` returns the table PeerNet serves. Everything a call may
// touch comes in through `deps`, so a test builds the same table over the
// in-memory store and two PeerNets in one process. Every op checks its
// arguments (a refusal is a PeerError with a code the caller can act on) and
// is safe to repeat: a queued call can be delivered twice, so each one is
// keyed by `uid`, `id` or `unitId` and writes whole documents.
//
//   ping            → { version, name }
//   command.post    { doc }                       a command for this device: stored once, then run
//   master.request  { uid, trigger, from, createdAt }  the master device only, once per uid
//   person.write    { coll, op, id, doc?, updatedAt? }  the master device only: a reminder, Briefing item, Briefing run or daily log (op set | patch | delete; a delete only of a reminder), joined with the stored row field by field, each field by its time, an equal time by its value (lib/person-rows.ts applyWrite, section 37; a delete is the field `deletedAt`; a patch carries only the changed fields); answers { ok, applied, reason?, hidden? }, and 503 `busy` while this device takes the rows over
//   person.get      { coll, id }                  the master device only (a tombstone answers null)
//   person.export   { coll, after?, limit? }      every person-level row this device holds, tombstones included, in pages (a new master merges them in); every page carries `digest`, the personDigest of the four collections' rows the pages are cut from
//   device.rename   { name }                      this device's name
//   device.label    { label }                     this device's label, unless another device holds it
//   card.release    { unitId }                    forget a card another device takes over
import type { BriefingItemDoc, BriefingRunDoc, BriefingStore, DailyLogDoc, DeviceCommandDoc, MasterRequestDoc, ReminderDoc } from '../db/types.js';
import { FUTURE_MS, isCommandName } from '../device-commands.js';
import { isValidLabel, labelHolder, normalizeLabel, type LabelDevice } from '../device-label.js';
import { personDigest, type DigestRow } from '../person-digest.js';
import { withPersonLock } from '../person-lock.js';
import { type DropReason, type PersonRow, applyWrite, isDeleted, patchProblem, pendingRow, view, visible, withIdentity, withPending } from '../person-rows.js';
import type { Link } from './links.js';
import type { OpHandler } from './net.js';
import { type Doc, PeerError, validDocId } from './protocol.js';

/** The ops that change nothing: a device on an older data format may still call them. */
export const READ_ONLY_OPS = ['ping', 'person.get', 'person.export'];

/**
 * The person-level collections another device may change on the master device: all four (section 36, H3: an old
 * master's waiting daily logs and Briefing runs reach the new one the same way as its notes).
 */
export const PERSON_COLLS = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'] as const;
export type PersonColl = (typeof PERSON_COLLS)[number];

/** Every person-level collection: `person.export` hands out all four (the bundle's person.json). */
export const PERSON_EXPORT_COLLS = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'] as const;
export type PersonExportColl = (typeof PERSON_EXPORT_COLLS)[number];

/** A `person.export` page holds at most this many rows by default, and never more than EXPORT_LIMIT_MAX. */
export const EXPORT_LIMIT = 200;
export const EXPORT_LIMIT_MAX = 1_000;
/**
 * A page stops growing once its rows reach this many bytes of JSON (one row is
 * always sent): well under the door's 2 MB, whatever the rows hold.
 */
export const EXPORT_PAGE_BYTES = 512 * 1024;
/** How long a full read of a collection is reused for the pages after the first (a store read per page would read the whole collection again). */
export const EXPORT_CACHE_MS = 2 * 60_000;

/**
 * What `person.write` answers while the device takes the notes and Briefing
 * over: a refusal the caller counts as "away" (`isAway`, lib/peer/protocol.ts;
 * the board's twin in web/lib/peers.ts), so the call waits in its queue, in
 * order, and is sent again.
 */
export const BUSY_CODE = 'busy';
export const BUSY_STATUS = 503;
export const BUSY_MESSAGE = 'this Mac is taking over the notes and Briefing; the change waits and is sent again';

/** A device's name is at most this long. */
export const NAME_MAX = 40;

const MASTER_TRIGGERS = ['start', 'button', 'restart'] as const;
const REMINDER_KINDS = ['custom', 'pause', 'note'];
const ITEM_STATUSES = ['open', 'archived'];
const RUN_STATUSES = ['running', 'ok', 'failed'];
const COMMAND_STATUSES = ['queued', 'running', 'ok', 'failed', 'refused', 'expired'];

export interface OpsDeps {
  /** This device: its id, the name it goes by, its ks-flow version. */
  self: () => { deviceId: string; name: string; version: string };
  /** This device runs the master now. */
  isMaster: () => boolean;
  /** Store a command for this device unless its uid is there: true when added. */
  addCommand: (doc: DeviceCommandDoc) => Promise<boolean>;
  /** A command was posted (added or not): hand this device's commands to its queue. */
  commandPosted: (doc: DeviceCommandDoc, added: boolean) => void;
  /** A master request (lib/master-device.ts MasterRequestGate: once per uid). */
  masterRequest: (req: MasterRequestDoc) => Promise<unknown>;
  /**
   * While this device takes over the notes and Briefing from the old master:
   * the sentence the busy refusal carries; null otherwise. The rows are not
   * whole yet and the board's own writes are closed, so a write is not
   * accepted now: the caller counts the refusal as "away" and sends it again.
   */
  takingOver?: () => string | null;
  /**
   * Write a person-level document to this (the master) device's store and
   * topic: `doc` is the stored result of the write (for a `delete`, the row
   * with the delete applied: hidden when `fieldAt.deletedAt` is at least
   * `setAt`, else a live row a later set keeps). The row is written either way;
   * the topic entry then follows the stored row: removed when it is not
   * visible (`isDeleted`: deleted, or not created yet), else set to it.
   */
  personWrite: (coll: PersonColl, op: 'set' | 'delete', id: string, doc: Doc | null) => Promise<void>;
  /** The document a reader sees: null for none, and for a tombstone. */
  personGet: (coll: PersonColl, id: string) => Promise<Doc | null>;
  /** The stored row as it is, a tombstone included (what a `person.write` is compared with). */
  personRaw: (coll: PersonColl, id: string) => Promise<Doc | null>;
  /**
   * The row as this device's own pending store-outbox entries (Firestore, offline) will leave it once they are
   * flushed, when one waits for this row; undefined when none does or the store has no outbox. A `person.write` is
   * compared with the newer of this and the stored row (section 34, last low): a write older than a waiting entry
   * would be overwritten by it, one applied onto the older row would lose that entry's change.
   */
  personPending?: (coll: PersonColl, id: string) => Promise<Doc | undefined>;
  /**
   * Every row of a person-level collection this device's store holds (all of
   * them, not only the recent ones the topics carry), whether or not it is the
   * master now: a device that stopped being the master keeps its rows and hands
   * them to the new one. A store that never held any answers [].
   */
  personExport: (coll: PersonExportColl) => Promise<Doc[]>;
  /**
   * Told the digest `person.export` computed over a fresh read of the rows (once per export, at its first page):
   * the daemon republishes its record when the digest differs from the one the record carries (section 36, H1/H2 a).
   */
  onExportDigest?: (digest: string) => void;
  /** Where a dropped `person.write` is said (every field it carries lost to the stored row's, or another reason). */
  log?: (line: string) => void;
  /** Set this device's name (null: its default). */
  setName: (name: string | null) => Promise<void> | void;
  /** Set this device's label (null: none, the daemon picks one). */
  setLabel: (label: string | null) => Promise<void> | void;
  /** Every device this one knows (its own record and the linked ones'): a label must be free among them. */
  devices: () => readonly LabelDevice[];
  /** Why this device still uses the card (a live worktree, a live session), or null. */
  cardInUse: (unitId: string) => string | null;
  /** Forget the card: its row and its topic entry; `by` owns it from now on. */
  releaseCard: (unitId: string, by: string) => Promise<void>;
}

function bad(message: string): PeerError {
  return new PeerError('bad_request', message, 400);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** A command document as another device posts it, checked; throws `bad_request`. Its arguments are checked again before it runs (device-commands `refusal`). */
export function checkCommandDoc(v: unknown, self: string, now: number = Date.now()): DeviceCommandDoc {
  if (!isObject(v)) throw bad('command.post needs { doc }');
  if (!validDocId(v.uid) || !/^[A-Za-z0-9_.:-]+$/.test(v.uid)) throw bad('a command needs a plain uid');
  if (v.to !== self) throw bad(`the command is for ${String(v.to)}, not this device (${self})`);
  if (!isObject(v.from) || !str(v.from.deviceId) || typeof v.from.by !== 'string') throw bad('a command needs from: { deviceId, by }');
  if (!isCommandName(v.command)) throw bad(`unknown command ${JSON.stringify(v.command)}`);
  if (v.args !== undefined && !isObject(v.args)) throw bad('a command’s args are an object');
  if (!str(v.createdAt) || !Number.isFinite(Date.parse(v.createdAt))) throw bad('a command needs createdAt');
  // A time ahead of this device's clock never runs out: it counts as expired here, at the door too.
  if (Date.parse(v.createdAt) > now + FUTURE_MS) throw bad('the command’s time is ahead of this device’s clock (check the clocks)');
  if (!COMMAND_STATUSES.includes(String(v.status))) throw bad('a command needs a status');
  if (v.note != null && typeof v.note !== 'string') throw bad('a command’s note is text');
  const doc: DeviceCommandDoc = {
    uid: v.uid,
    to: self,
    from: { deviceId: v.from.deviceId, by: v.from.by },
    command: v.command,
    args: (v.args ?? {}) as DeviceCommandDoc['args'],
    note: (v.note as string | null | undefined) ?? null,
    createdAt: v.createdAt,
    // A posted command starts queued, whatever the sender wrote.
    status: 'queued',
  };
  return doc;
}

function checkPerson(coll: unknown, id: unknown): { coll: PersonColl; id: string } {
  if (!PERSON_COLLS.includes(coll as PersonColl)) throw bad(`coll is one of ${PERSON_COLLS.join(', ')}`);
  if (!validDocId(id) || id.includes('/')) throw bad('a plain id is needed');
  return { coll: coll as PersonColl, id };
}

/**
 * A person-level document to write, checked; `uid` is the id. A Briefing item's tombstone (a `deletedAt`, an old
 * master's queued item delete, section 36, H3) is named by its id alone.
 */
export function checkPersonDoc(coll: PersonColl, id: string, v: unknown): Doc {
  if (!isObject(v)) throw bad('person.write set needs a doc');
  if (v.uid !== undefined && v.uid !== id) throw bad('the doc’s uid is not its id');
  if (coll === 'reminders') {
    const r = v as Partial<ReminderDoc>;
    if (!REMINDER_KINDS.includes(String(r.kind))) throw bad(`a reminder's kind is one of ${REMINDER_KINDS.join(', ')}`);
    if (!str(r.createdAt)) throw bad('a reminder needs createdAt');
  } else if (coll === 'briefingItems') {
    const i = v as Partial<BriefingItemDoc>;
    // A tombstone sent as a set (a delete mark) is named by its id alone.
    if (v.deletedAt === undefined || v.deletedAt === null || v.deletedAt === '') {
      if (!ITEM_STATUSES.includes(String(i.status))) throw bad(`an item's status is one of ${ITEM_STATUSES.join(', ')}`);
      if (!str(i.key)) throw bad('an item needs its key');
    }
  } else if (coll === 'briefingRuns') {
    const r = v as Partial<BriefingRunDoc>;
    if (!RUN_STATUSES.includes(String(r.status))) throw bad(`a Briefing run's status is one of ${RUN_STATUSES.join(', ')}`);
    if (!str(r.startedAt)) throw bad('a Briefing run needs startedAt');
  } else {
    const l = v as Partial<DailyLogDoc>;
    if (!str(l.date)) throw bad('a daily log needs its date');
  }
  if (v.fieldAt !== undefined && (!isObject(v.fieldAt) || Object.values(v.fieldAt).some((t) => typeof t !== 'string'))) throw bad('fieldAt maps a field to its time (text)');
  return { ...v, uid: id };
}

/** A patch's fields, checked: an object with only the fields its collection lets a patch change; `uid` is the id. */
export function checkPatchDoc(coll: PersonColl, id: string, v: unknown): Doc {
  if (!isObject(v)) throw bad('person.write patch needs a doc');
  if (v.uid !== undefined && v.uid !== id) throw bad('the doc’s uid is not its id');
  const problem = patchProblem(coll, v);
  if (problem) throw bad(problem);
  return { ...v };
}

/**
 * What `person.write` answers: `applied: false` says why with `reason` (every field it carries lost: `older`; a time
 * ahead of the clock: `future`). `hidden: true` when a patch was stored but the row is not visible after it
 * (deleted, or not created yet): the board says "not found" for an edit (section 37, item 5).
 */
export interface PersonWriteResult {
  ok: true;
  applied: boolean;
  reason?: DropReason;
  hidden?: true;
}

/**
 * One `person.write` call's arguments, checked and written to this device's own
 * store (`personWrite` of the deps). The door's op runs it after the master and
 * busy checks; a device that has become the master runs it on its own waiting
 * calls (lib/peer/person-queue.ts). Throws `bad_request` for a call that can
 * never be applied.
 *
 * The join of section 37 (lib/person-rows.ts applyWrite, the rule the master's
 * board uses too): each field by its time, an equal time by its value; a write
 * with no times (an older Mac) is stamped now. The stored row is the store's
 * joined with this device's own pending outbox row. A write that changes
 * nothing (an empty patch, a repeat) writes nothing. A patch of a row that is
 * deleted or not created yet is stored, hidden (`hidden: true`). Dropped with a
 * log line and `applied: false`, `reason`: `older` (every field it carries
 * lost: it changes nothing), `future` (a time ahead of this Mac's clock); the
 * caller removes a dropped call from its queue, except one dropped for
 * `future`, which waits and is sent again. A reminder's delete is the field
 * `deletedAt` (the row is hidden iff `fieldAt.deletedAt` is at least its
 * `setAt`, the time of its last create or set; a later set keeps it live); the other
 * collections take no delete (an old master's Briefing item delete comes as a
 * tombstone `set`, lib/peer/person-queue.ts fromStoreOutbox).
 *
 * The read, the decision and the write run under the daemon's person lock
 * (lib/person-lock.ts, section 36, M2): no pull or take-over import writes the
 * row in between.
 */
export async function applyPersonWrite(
  d: Pick<OpsDeps, 'personWrite' | 'personRaw' | 'personPending' | 'log'>,
  args: Doc,
  now: () => number = Date.now,
): Promise<PersonWriteResult> {
  const { coll, id } = checkPerson(args.coll, args.id);
  let w: Doc;
  if (args.op === 'delete') {
    if (coll === 'briefingItems') throw bad('a Briefing item is archived, never deleted');
    if (coll !== 'reminders') throw bad('a Briefing run or daily log is never deleted');
    w = { coll, op: 'delete', id, ...(args.updatedAt !== undefined ? { updatedAt: args.updatedAt } : {}) };
  } else if (args.op === 'set') w = { coll, op: 'set', id, doc: checkPersonDoc(coll, id, args.doc) };
  else if (args.op === 'patch') w = { coll, op: 'patch', id, doc: checkPatchDoc(coll, id, args.doc) };
  else throw bad('op is set, patch or delete');
  return withPersonLock(() => decideAndWrite(d, coll, id, w, now));
}

/** applyPersonWrite's read → decide → write, under the person lock. */
async function decideAndWrite(d: Pick<OpsDeps, 'personWrite' | 'personRaw' | 'personPending' | 'log'>, coll: PersonColl, id: string, w: Doc, now: () => number): Promise<PersonWriteResult> {
  const nowMs = now();
  const raw = await d.personRaw(coll, id);
  const pending = await d.personPending?.(coll, id);
  const stored = withPending(coll, raw as PersonRow | null, pending as PersonRow | undefined, nowMs) as Doc | null;
  const r = applyWrite(coll, stored as PersonRow | null, w, nowMs);
  if ('dropped' in r) {
    const at = w.op === 'delete' ? w.updatedAt : (w.doc as Doc).updatedAt;
    const why = r.dropped === 'future' ? 'its time is ahead of this Mac’s clock' : `the copy here (${String(stored?.updatedAt ?? 'no time')}) is newer in every field it changes`;
    d.log?.(`person: a ${w.op === 'set' ? 'change' : w.op} of ${coll}/${id} made at ${String(at ?? 'no time')} was dropped (${r.dropped}): ${why}`);
    return { ok: true, applied: false, reason: r.dropped };
  }
  if (r.changed) await d.personWrite(coll, w.op === 'delete' ? 'delete' : 'set', id, r.row as Doc);
  // A patch stored on a row that is not visible (deleted, or not created yet): said, so the board answers "not found".
  return w.op === 'patch' && !visible(r.row) ? { ok: true, applied: true, hidden: true } : { ok: true, applied: true };
}

/** A page of `person.export`: the rows after `after` (by uid), and the uid to ask after next when there are more. */
export interface ExportPage {
  rows: Doc[];
  next?: string;
  /** On every page the door serves: the digest of the rows of all four collections the pages are cut from (exportDigest). */
  digest?: string;
}

/**
 * The digest (lib/person-digest.ts) of the person-level rows an export hands
 * out: each row's collection, uid, `updatedAt` (the largest field time) and
 * `deletedAt`, the same lines lib/person-pull.ts rowsDigest makes for a record.
 */
export function exportDigest(rows: Partial<Record<PersonExportColl, readonly Doc[]>>): string {
  const all: DigestRow[] = [];
  for (const coll of PERSON_EXPORT_COLLS) {
    for (const r of rows[coll] ?? []) {
      all.push({ coll, uid: String(r.uid ?? ''), updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null, deletedAt: typeof r.deletedAt === 'string' ? r.deletedAt : null, fieldAt: (r as { fieldAt?: unknown }).fieldAt });
    }
  }
  return personDigest(all);
}

/**
 * One page of rows sorted by `uid`: those after `after`, at most `limit`, and
 * no more than `maxBytes` of JSON (at least one row, so a page always moves
 * on). `next` is the last uid of the page while more rows follow.
 */
export function exportPage(rows: readonly Doc[], after: string | undefined, limit: number, maxBytes: number = EXPORT_PAGE_BYTES): ExportPage {
  const uid = (r: Doc): string => String(r.uid ?? '');
  const sorted = [...rows].filter((r) => uid(r)).sort((a, b) => (uid(a) < uid(b) ? -1 : uid(a) > uid(b) ? 1 : 0));
  const start = after === undefined ? 0 : sorted.findIndex((r) => uid(r) > after);
  if (start < 0) return { rows: [] };
  const out: Doc[] = [];
  let bytes = 0;
  let i = start;
  for (; i < sorted.length && out.length < limit; i++) {
    const size = Buffer.byteLength(JSON.stringify(sorted[i]));
    if (out.length > 0 && bytes + size > maxBytes) break;
    out.push(sorted[i]);
    bytes += size;
  }
  return i < sorted.length && out.length ? { rows: out, next: uid(out[out.length - 1]) } : { rows: out };
}

/** The op table. */
export function buildOps(d: OpsDeps, o: { now?: () => number; pageBytes?: number } = {}): Record<string, OpHandler> {
  const notMaster = (): PeerError => new PeerError('not_master', `${d.self().name} is not the master device`, 409);
  const now = o.now ?? Date.now;
  // The full read behind the pages of one export: all four collections, read fresh for the first page of the first
  // collection (or when older than EXPORT_CACHE_MS), reused for every other page, with the digest of exactly those rows.
  let snapshot: { at: number; rows: Record<PersonExportColl, Doc[]>; digest: string } | null = null;
  return {
    ping: () => ({ version: d.self().version, name: d.self().name }),

    'command.post': async (from: Link, args: Doc) => {
      // The asking device is the caller, as in master.request: the sender's own word for it is not trusted (`from.by` is only a label).
      const checked = checkCommandDoc(args.doc, d.self().deviceId, now());
      const doc: DeviceCommandDoc = { ...checked, from: { deviceId: from.deviceId, by: checked.from.by } };
      const added = await d.addCommand(doc);
      d.commandPosted(doc, added);
      return { uid: doc.uid, added };
    },

    'master.request': async (from: Link, args: Doc) => {
      if (!d.isMaster()) throw notMaster();
      if (!str(args.uid) || !validDocId(args.uid)) throw bad('a master request needs a uid');
      if (!MASTER_TRIGGERS.includes(args.trigger as (typeof MASTER_TRIGGERS)[number])) throw bad(`trigger is one of ${MASTER_TRIGGERS.join(', ')}`);
      if (!str(args.createdAt)) throw bad('a master request needs createdAt');
      // The asking device is the caller: its own word for it is not needed.
      const req: MasterRequestDoc = { uid: args.uid, trigger: args.trigger as MasterRequestDoc['trigger'], from: from.deviceId, createdAt: args.createdAt };
      return (await d.masterRequest(req)) ?? null;
    },

    'person.write': async (_from: Link, args: Doc) => {
      if (!d.isMaster()) throw notMaster();
      if (d.takingOver?.()) throw new PeerError(BUSY_CODE, BUSY_MESSAGE, BUSY_STATUS);
      return applyPersonWrite(d, args, now);
    },

    'person.get': async (_from: Link, args: Doc) => {
      if (!d.isMaster()) throw notMaster();
      const { coll, id } = checkPerson(args.coll, args.id);
      return { doc: await d.personGet(coll, id) };
    },

    'person.export': async (_from: Link, args: Doc) => {
      // A read: any linked device may ask, whichever device is the master now (the door has already checked the link).
      const coll = args.coll as PersonExportColl;
      if (!PERSON_EXPORT_COLLS.includes(coll)) throw bad(`coll is one of ${PERSON_EXPORT_COLLS.join(', ')}`);
      if (args.after !== undefined && typeof args.after !== 'string') throw bad('after is a uid');
      const limit = args.limit === undefined ? EXPORT_LIMIT : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1) throw bad('limit is a whole number above 0');
      const after = args.after as string | undefined;
      if ((after === undefined && coll === PERSON_EXPORT_COLLS[0]) || !snapshot || now() - snapshot.at > EXPORT_CACHE_MS) {
        const rows = {} as Record<PersonExportColl, Doc[]>;
        for (const c of PERSON_EXPORT_COLLS) rows[c] = await d.personExport(c);
        snapshot = { at: now(), rows, digest: exportDigest(rows) };
        try {
          d.onExportDigest?.(snapshot.digest);
        } catch {
          /* a failed hand-over of the digest never fails the export */
        }
      }
      return { ...exportPage(snapshot.rows[coll], after, Math.min(limit, EXPORT_LIMIT_MAX), o.pageBytes), digest: snapshot.digest };
    },

    'device.rename': async (_from: Link, args: Doc) => {
      if (args.name !== null && typeof args.name !== 'string') throw bad('name is text or null');
      const name = typeof args.name === 'string' ? args.name.trim().slice(0, NAME_MAX).trim() || null : null;
      await d.setName(name);
      return { name };
    },

    'device.label': async (_from: Link, args: Doc) => {
      if (args.label !== null && typeof args.label !== 'string') throw bad('label is text or null');
      const label = typeof args.label === 'string' ? normalizeLabel(args.label) || null : null;
      if (label !== null) {
        if (!isValidLabel(label)) throw bad('a label is 1 to 3 characters, A–Z and 0–9, starting with a letter');
        const holder = labelHolder(d.devices(), d.self().deviceId, label);
        if (holder) throw new PeerError('taken', `${label} is held by ${holder.name || holder.deviceId}`, 409);
      }
      await d.setLabel(label);
      return { label };
    },

    'card.release': async (from: Link, args: Doc) => {
      if (!str(args.unitId) || !validDocId(args.unitId) || args.unitId.includes('/')) throw bad('card.release needs a unitId');
      const why = d.cardInUse(args.unitId);
      if (why) throw new PeerError('in_use', `${args.unitId} is still in use on ${d.self().name}: ${why}`, 409);
      await d.releaseCard(args.unitId, from.deviceId);
      return { released: true };
    },
  };
}

// ── what the daemon passes in (kept here so the tests run the same code) ──────

/**
 * `personWrite` / `personGet` / `personRaw` over this (the master) device's own
 * store: a reminder through the SessionWriter, a Briefing item, run or daily
 * log through the BriefingStore, and the topic patched at once so the asking device sees it
 * (the store's listener, or the next read, says the same a moment later). The
 * topic follows the stored result for every op: the entry goes when the row is
 * not visible now (`isDeleted`: deleted, or not created yet), else it is set to
 * the stored row, so a delete older than a later set leaves the row live in the
 * topic. A reminder with no project or kind gets this device's project and the
 * kind its id says (lib/person-rows.ts withIdentity, section 37 L3). A delete
 * writes the delete mark; no row is removed here.
 */
export function personAccess(o: {
  projectId: string;
  writer: { getReminder(projectId: string, uid: string): Promise<ReminderDoc | null>; getReminders(projectId: string): Promise<ReminderDoc[]>; upsertReminder(projectId: string, doc: ReminderDoc): Promise<void> };
  briefing: Pick<BriefingStore, 'getBriefingItem' | 'upsertBriefingItem' | 'getBriefingItems' | 'getBriefingRuns' | 'getDailyLogs' | 'getBriefingRun' | 'upsertBriefingRun' | 'getDailyLog' | 'upsertDailyLog'>;
  topics: { set(topic: string, id: string, doc: Doc): boolean; delete(topic: string, id: string): boolean };
  /**
   * This device's store outbox (Firestore, `provider.outbox?.()`; null or absent: the store has none, as PocketBase).
   * Asked only when a `person.write` is compared (`entries()` reads the waiting files, none when the outbox is empty).
   */
  outbox?: () => { entries(): Array<{ file: string; entry: { op: string; path: string; data?: Record<string, unknown>; at: string } }> } | null | undefined;
  log?: (line: string) => void;
}): Pick<OpsDeps, 'personWrite' | 'personGet' | 'personRaw' | 'personPending' | 'personExport' | 'log'> {
  const raw = async (coll: PersonColl, id: string): Promise<Doc | null> => {
    if (coll === 'reminders') return ((await o.writer.getReminder(o.projectId, id)) as unknown as Doc | null) ?? null;
    if (coll === 'briefingRuns') return ((await o.briefing.getBriefingRun(o.projectId, id)) as unknown as Doc | null) ?? null;
    // A daily log's id is its date.
    if (coll === 'dailyLogs') return ((await o.briefing.getDailyLog(o.projectId, id)) as unknown as Doc | null) ?? null;
    return ((await o.briefing.getBriefingItem(o.projectId, id)) as unknown as Doc | null) ?? null;
  };
  return {
    ...(o.log ? { log: o.log } : {}),
    async personPending(coll, id) {
      // The waiting entries for this row, in the order they will be flushed (file names sort by time): lib/person-rows.ts pendingRow, as the board's master path reads its own.
      const entries = (o.outbox?.()?.entries() ?? []).map((e) => e.entry);
      const suffix = `/${coll}/${id}`;
      if (!entries.some((e) => e.path === `${coll}/${id}` || e.path.endsWith(suffix))) return undefined;
      return pendingRow(entries, coll, id, (await raw(coll, id)) as PersonRow | null) as Doc | undefined;
    },
    async personExport(coll) {
      const rows: unknown[] =
        coll === 'reminders'
          ? await o.writer.getReminders(o.projectId)
          : coll === 'briefingItems'
            ? await o.briefing.getBriefingItems(o.projectId)
            : coll === 'briefingRuns'
              ? await o.briefing.getBriefingRuns(o.projectId)
              : await o.briefing.getDailyLogs(o.projectId);
      return rows as Doc[];
    },
    async personWrite(coll, op, id, doc) {
      if (op === 'delete' && coll !== 'reminders') throw bad(coll === 'briefingItems' ? 'a Briefing item is archived, never deleted' : 'a Briefing run or daily log is never deleted');
      // A delete's doc is the row with the delete mark (applyPersonWrite); a reminder with no project of its own gets this device's.
      const row = withIdentity(coll, { ...(doc ?? {}), uid: id }, o.projectId) as Doc;
      if (coll === 'reminders') await o.writer.upsertReminder(o.projectId, row as unknown as ReminderDoc);
      else if (coll === 'briefingRuns') await o.briefing.upsertBriefingRun(o.projectId, row as unknown as BriefingRunDoc);
      else if (coll === 'dailyLogs') await o.briefing.upsertDailyLog(o.projectId, row as unknown as DailyLogDoc);
      else await o.briefing.upsertBriefingItem(o.projectId, row as unknown as BriefingItemDoc);
      // The topic follows the stored row: gone only when it is deleted now (a delete older than a later set leaves it live).
      if (isDeleted(row)) o.topics.delete(coll, id);
      else o.topics.set(coll, id, row);
    },
    async personGet(coll, id) {
      return view(await raw(coll, id));
    },
    personRaw: raw,
  };
}

/**
 * `releaseCard` over this device's own store: the row goes only while it is
 * still this device's (a queued release that arrives after the card was moved
 * in a store two Macs share must not delete the new owner's row), the topic
 * entry goes, and `owned(unitId, by)` records the new owner in memory.
 */
export function releaseCardIn(o: {
  self: string;
  store: { getWorkUnit(unitId: string): Promise<{ deviceId?: string | null } | null>; deleteWorkUnit(unitId: string): Promise<void> };
  topics: { delete(topic: string, id: string): boolean };
  owned: (unitId: string, by: string) => void;
}): OpsDeps['releaseCard'] {
  return async (unitId, by) => {
    const row = await o.store.getWorkUnit(unitId);
    if (row && (!row.deviceId || row.deviceId === o.self)) await o.store.deleteWorkUnit(unitId);
    o.topics.delete('cards', unitId);
    o.owned(unitId, by);
  };
}
