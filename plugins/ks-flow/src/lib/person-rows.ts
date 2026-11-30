// lib/person-rows.ts — the person-level rows' rules (docs/ks-flow-links-spec.md
// sections 33, 35 and 37):
//
//   One model in which every write commutes (section 37). Each field of a row
//   is a last-writer-wins register: its value and its time (`fieldAt`). A write
//   (a set, a patch, a delete) and a merge (a pull, a take-over, the pending
//   outbox row) are one operation, the join of two rows (`mergeFields`): each
//   field from the side with the later time, an equal time broken by the value
//   (the larger key-sorted JSON wins; `null` and absent are one value), then by
//   the time as written. Applying the same writes in any order, or merging the
//   same copies in any order, leaves the same stored row.
//
//   A create or `set` is the field `setAt` (its time), a delete the field
//   `deletedAt` (its time); both are registers like any other (the later time
//   wins). A field is valid only when its time is at least `setAt` (it was
//   written after the last create) and later than a `deletedAt` that hides the
//   row; a field that is not valid counts as absent and is pruned on every
//   write. A row is visible iff it has a `setAt` and no `deletedAt` at or after
//   it (`visible`). Readers see `view(row)`: the visible row with only its valid
//   fields, or null. Deletes are marks: nothing is ever removed outside a
//   store move's exact import, and no write is dropped but one with a time
//   ahead of the clock (`future`; `older` only says that a write changed
//   nothing because every field it carries lost).
//
//   Two lattices of their own on a Briefing item: `dueHistory` is the union of
//   its entries, and a pushed due time (`dueSetByYou: true`) wins its group
//   (`dueAt`, `dueSetByYou`, `pushedCount`) against a copy that is not pushed.
//
// Daily logs and Briefing runs are never deleted by a person: they keep their
// own retention and get no tombstones.
import type { ReminderDoc, SessionWriter } from './db/types.js';

/** How far ahead of the clock a time may be before it is not readable (a clock that is wrong, or a row written by one). */
export const FUTURE_TIME_MS = 5 * 60_000;

// ── the stamping clock (section 37, item 6) ──────────────────────────────────

/**
 * A clock whose stamps are strictly increasing: a stamp at or before the last
 * one it gave is the last + 1 ms, so two writes made in the same millisecond
 * keep their order. One per process (`stamp`); the Briefing CLI keeps one per
 * run (lib/briefing/cli.ts).
 */
export class StampClock {
  private last = -Infinity;
  /** The time to stamp a write made at `nowMs` (now by default), as ISO text. */
  next(nowMs: number = Date.now()): string {
    const t = Math.max(Math.floor(nowMs), this.last + 1);
    this.last = t;
    return new Date(t).toISOString();
  }
}

const processClock = new StampClock();

/** This process's stamp for a write made now (or at `nowMs`): strictly later than the last one it gave. */
export function stamp(nowMs?: number): string {
  return processClock.next(nowMs);
}

// ── reading a row ────────────────────────────────────────────────────────────

/** A person-level row as the merge sees it. */
export type PersonRow = Record<string, unknown>;

/** Not fields: the id, the row's own time (the largest field time), the field times. */
const ROW_META = new Set(['uid', 'updatedAt', 'fieldAt']);

/**
 * What names a row (kind, project, card or session, creation, Slack key): kept whatever the times say, never pruned
 * (a set with another identity is another row).
 */
export const KEPT_ON_DELETE = ['projectId', 'kind', 'unitId', 'sessionId', 'createdAt', 'key', 'groupKey'] as const;
const KEPT = new Set<string>(KEPT_ON_DELETE);

/** The fields of a Briefing item's archive: only the board's archive sets these (web/lib/briefingActions.ts applyArchive). */
export const ITEM_ARCHIVE_FIELDS = ['status', 'archivedAt', 'resolution', 'archiveNote'] as const;
/** The fields of a due time a person pushed (applyDue). */
export const ITEM_DUE_FIELDS = ['dueAt', 'dueSetByYou', 'dueHistory', 'pushedCount'] as const;
/** The fields a person's patch of a Briefing item may carry (the rest is a Briefing run's). */
export const ITEM_PERSON_FIELDS: readonly string[] = [...ITEM_ARCHIVE_FIELDS, ...ITEM_DUE_FIELDS];
/**
 * A pushed due time is sticky (docs/briefing.md: the master never changes a due time the person set):
 * between a copy whose `dueSetByYou` is true and one whose is not, these come from the first whatever
 * the times say (when both hold the field). Two pushed copies, or none, compare as every other field.
 * In a pushed row they are valid whatever `setAt` says (section 37, item 7: the lattice needs it, and a
 * push carries its due time: web/lib/briefingActions.ts itemPatch). `pushedCount` is not in the group:
 * it is derived (pushedCountOf), a stored one is an ordinary field.
 */
const STICKY_DUE = new Set(['dueAt', 'dueSetByYou']);

function isObj(v: unknown): v is PersonRow {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parseable(v: unknown): v is string {
  return typeof v === 'string' && v !== '' && Number.isFinite(Date.parse(v));
}

function hasValue(v: unknown): boolean {
  return v !== undefined && v !== null && v !== '';
}

/** A time as ms, or null when it cannot be read. No clock: no time ahead of it is ever stored (section 37, item 8). */
function ms(v: unknown): number | null {
  return parseable(v) ? Date.parse(v) : null;
}

/** JSON with the keys of every object sorted: two stores may keep a row's keys in another order. `null` and absent are one value (a key holding `null` is left out). */
function stable(v: unknown): string {
  if (v === undefined || v === null) return 'null';
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as PersonRow;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined && o[k] !== null)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(',')}}`;
}

/** Two values are the same (key order aside; `null` and absent are the same value, section 36, L1). */
export function sameValue(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b);
}

/** The time of a row with no time of any kind (no `fieldAt`, no readable `updatedAt` or `createdAt`): the start, older than anything timed. */
export const EPOCH = '1970-01-01T00:00:00.000Z';

/**
 * A row's field times as they stand: its `fieldAt` (text entries only); for a
 * row with none (from 0.9, which wrote every change as a whole row), every field
 * it holds and its set time (`setAt`) at the row's own `updatedAt`, else
 * `createdAt` (section 37, item 8), else EPOCH (a row with no time at all: made
 * at the start, older than anything timed). A `deletedAt` with no value is no delete.
 */
export function fieldTimes(row: PersonRow): Record<string, string> {
  const out: Record<string, string> = {};
  if (isObj(row.fieldAt)) {
    for (const [k, v] of Object.entries(row.fieldAt)) if (typeof v === 'string') out[k] = v;
    return out;
  }
  const own = parseable(row.updatedAt) ? row.updatedAt : parseable(row.createdAt) ? row.createdAt : EPOCH;
  for (const k of Object.keys(row)) if (!ROW_META.has(k) && row[k] !== undefined && (k !== 'deletedAt' || hasValue(row[k]))) out[k] = own;
  out.setAt = own;
  return out;
}

/** The registers' times: `fieldTimes`, and a delete mark's value as its time when it has none. */
function regTimes(row: PersonRow): Record<string, string> {
  const t = fieldTimes(row);
  if (t.deletedAt === undefined && parseable(row.deletedAt)) t.deletedAt = row.deletedAt;
  return t;
}

/** The largest of the times (as written), or undefined when none can be read. */
export function latestTime(times: Record<string, string>): string | undefined {
  let best: string | undefined;
  let bestMs = -Infinity;
  for (const v of Object.values(times)) {
    if (!parseable(v)) continue;
    const t = Date.parse(v);
    if (t > bestMs) {
      bestMs = t;
      best = v;
    }
  }
  return best;
}

/**
 * The row is visible (section 37, item 4): it has a set time (`fieldAt.setAt`) and no delete time
 * (`fieldAt.deletedAt`, else the value of `deletedAt`) at or after it. A row with no set time (patches
 * that arrived before the create) is hidden; so is a deleted one, with its later fields. A `deletedAt`
 * whose time cannot be read counts as a delete; a row with no time at all (no `fieldAt`, no
 * `updatedAt`) was made at EPOCH. No clock: no ahead time is ever stored.
 */
export function visible(row: unknown): boolean {
  if (!isObj(row)) return false;
  const t = regTimes(row);
  const s = ms(t.setAt);
  if (s === null) return false;
  if (t.deletedAt === undefined) return !hasValue(row.deletedAt);
  const d = ms(t.deletedAt);
  return d === null ? false : d < s;
}

/**
 * Whether field `k` of a row counts (section 37, item 3): its time is at least the row's set time and
 * later than a delete that hides the row. What names the row (KEPT_ON_DELETE), a Briefing item's
 * `dueHistory` (a union) and, in a pushed row, its pushed due group are always valid. A row with no
 * set time and no delete keeps every field (hidden anyway).
 */
function validAt(k: string, t: number | null, s: number | null, d: number | null, pushed: boolean): boolean {
  if (KEPT.has(k) || k === 'dueHistory' || (pushed && STICKY_DUE.has(k))) return true;
  const at = t ?? -Infinity;
  return (s === null || at >= s) && (d === null || at > d);
}

/** The set and delete times that decide validity: the delete counts only when it is not older than the set time. */
function thresholds(times: Record<string, string>): { s: number | null; d: number | null } {
  const s = ms(times.setAt);
  let d = ms(times.deletedAt);
  if (d !== null && s !== null && d < s) d = null;
  return { s, d };
}

/**
 * The row with only its valid fields (section 37, items 3 and 9): a field older than the row's last
 * create (or not later than a delete that hides it) is absent, with its time. The row itself when
 * every field is valid. Readers use `view`, which is this for a visible row.
 */
export function validFields<T>(row: T): T {
  if (!isObj(row)) return row;
  const times = regTimes(row);
  const { s, d } = thresholds(times);
  if (s === null && d === null) return row;
  const pushed = row.dueSetByYou === true;
  const drop: string[] = [];
  for (const k of new Set([...Object.keys(row), ...Object.keys(times)])) {
    if (ROW_META.has(k) || k === 'setAt' || k === 'deletedAt') continue;
    if (!validAt(k, ms(times[k]), s, d, pushed)) drop.push(k);
  }
  if (drop.length === 0) return row;
  const out: PersonRow = { ...row };
  const ft: Record<string, string> | undefined = isObj(row.fieldAt) ? { ...(row.fieldAt as Record<string, string>) } : undefined;
  for (const k of drop) {
    delete out[k];
    if (ft) delete ft[k];
  }
  if (ft) out.fieldAt = ft;
  return out as T;
}

/** What a reader sees of a row: the visible row with only its valid fields, or null (hidden: deleted, or not created yet). */
export function view<T>(row: T | null | undefined): T | null {
  return row && visible(row) ? validFields(row) : null;
}

/** The row is not visible (a tombstone, or patches with no create yet). Kept as the readers' word: `!visible(row)` for a row, false for anything else. */
export function isDeleted(row: unknown): boolean {
  return isObj(row) && !visible(row);
}

/** The rows a reader shows, lists, counts or fires: `view` of each, the hidden ones left out. */
export function liveRows<T>(rows: readonly T[]): T[] {
  const out: T[] = [];
  for (const r of rows) {
    const v = view(r);
    if (v !== null) out.push(v);
  }
  return out;
}

/** A time (a row's `updatedAt`, a field's time) as ms for the merge rules, or null when it is not readable (missing, unparsable, or more than five minutes ahead of `nowMs`). */
export function mergeTime(v: unknown, nowMs: number): number | null {
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  return t > nowMs + FUTURE_TIME_MS ? null : t;
}

/**
 * The merge rule of rows that are not person-level (lib/port-store.ts): whether a row with `incoming` as
 * its `updatedAt` replaces a stored row with `stored` as its own. `tieWins` decides two readable, equal
 * times. A time more than five minutes ahead of `nowMs` is not readable.
 */
export function mergeWins(incoming: unknown, stored: unknown, nowMs: number, tieWins = false): boolean {
  const x = mergeTime(incoming, nowMs);
  if (x === null) return false;
  const y = mergeTime(stored, nowMs);
  return y === null || x > y || (tieWins && x === y);
}

// ── identity ─────────────────────────────────────────────────────────────────

/**
 * A reminder's tombstone: what names it (kind, project, card or session, creation time, with their
 * times), its set time when the delete is not older than it, and the delete (`deletedAt`, its time).
 * With no row to start from (the delete reached a store that never held it), the kind is a pause for a
 * `pause:` id and a note otherwise: no reader looks at a hidden row's kind.
 */
export function reminderTombstone(prev: ReminderDoc | null | undefined, uid: string, projectId: string, at: string): ReminderDoc {
  const kind: ReminderDoc['kind'] = prev?.kind ?? (uid.startsWith('pause:') ? 'pause' : 'note');
  const row: ReminderDoc = {
    uid,
    projectId: prev?.projectId ?? projectId,
    kind,
    ...(prev?.unitId ? { unitId: prev.unitId } : {}),
    ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
    createdAt: prev?.createdAt ?? at,
    updatedAt: at,
    deletedAt: at,
  };
  const had = prev ? fieldTimes(prev as unknown as PersonRow) : {};
  const times: Record<string, string> = {};
  for (const k of KEPT_ON_DELETE) if ((row as unknown as PersonRow)[k] !== undefined && had[k] !== undefined) times[k] = had[k];
  // The set time it had, when the delete is not older than it: the tombstone reads deleted.
  if (parseable(had.setAt) && parseable(at) && Date.parse(had.setAt) <= Date.parse(at)) times.setAt = had.setAt;
  times.deletedAt = at;
  row.fieldAt = times;
  row.updatedAt = latestTime(times) ?? at;
  return row;
}

/**
 * A row as it is written to a store (section 37, L3): a reminder with no project gets `projectId` (the
 * store keys its rows by it), and one with no kind gets the kind its id says (a pause for `pause:`, else
 * a note), neither with a time (any timed value wins over them). Other rows come back as they are.
 */
export function withIdentity(coll: string, row: PersonRow, projectId: string): PersonRow {
  if (coll !== 'reminders') return row;
  const uid = String(row.uid ?? '');
  const add: PersonRow = {};
  if (!hasValue(row.projectId)) add.projectId = projectId;
  if (!hasValue(row.kind)) add.kind = uid.startsWith('pause:') ? 'pause' : 'note';
  return Object.keys(add).length ? { ...row, ...add } : row;
}

/**
 * The master device's own unpause of a pause row (the auto-unpause when its session resumed): a delete
 * at `at`, the time the decision was made, applied to the row read again just now with this device's own
 * pending store-outbox row for it laid over (`pending`, section 37 M1; `withPending`), as every write is
 * (`applyWrite`). A pause made again after the decision has a later set time and stays. `deleted`: the
 * row was hidden already (a later delete time is still written); `newer`: the row stays visible;
 * `written`: the row is hidden now. With no row in the store a tombstone is written from `prev`, so a later
 * merge carries the delete.
 */
export async function tombstoneIfStill(o: {
  projectId: string;
  writer: Pick<SessionWriter, 'getReminder' | 'upsertReminder'>;
  uid: string;
  prev: ReminderDoc | null;
  at: string;
  now: number;
  /** This device's pending store-outbox row for the reminder (ops.ts personAccess `personPending`), when one waits. */
  pending?: (uid: string) => Promise<PersonRow | undefined> | PersonRow | undefined;
}): Promise<'written' | 'newer' | 'deleted'> {
  const raw = (await o.writer.getReminder(o.projectId, o.uid)) as unknown as PersonRow | null;
  const cur = withPending('reminders', raw, await o.pending?.(o.uid), o.now);
  if (!cur) {
    await o.writer.upsertReminder(o.projectId, reminderTombstone(o.prev, o.uid, o.projectId, o.at));
    return 'written';
  }
  const wasHidden = !visible(cur);
  const r = applyWrite('reminders', cur, { coll: 'reminders', op: 'delete', id: o.uid, updatedAt: o.at }, o.now);
  if ('row' in r && r.changed) await o.writer.upsertReminder(o.projectId, withIdentity('reminders', r.row, o.projectId) as unknown as ReminderDoc);
  if (wasHidden) return 'deleted';
  return 'row' in r && !visible(r.row) ? 'written' : 'newer';
}

// ── the join (section 37) ────────────────────────────────────────────────────
//
// Every person-level row carries `fieldAt: { <field>: <ISO time> }`, the time
// each of its fields was last set (by a person, or by a Briefing run), its set
// time (`setAt`) and its delete time (`deletedAt`), and `updatedAt` = the
// largest of them. A row with no `fieldAt` (copied from 0.9): every field it
// holds and its set time at the row's own `updatedAt`.

/** A `dueHistory` entry's identity: its time, who made it and the due time it set (the same entry is copied, never made twice). */
export function dueEntryKey(e: unknown): string {
  return isObj(e) ? `${String(e.at ?? '')}|${String(e.by ?? '')}|${String(e.to ?? '')}` : stable(e);
}

/**
 * How many times the person pushed an item's due time later (section 36, L2): the `dueHistory` entries made by the
 * person (`by: 'you'`; a Briefing run's are `by: 'master'`) whose new due time (`to`) is later than the one before
 * (`from`), as the board's push counts them. Derived, never stored as a counter: a row with no `dueHistory` (an
 * older one) answers its stored `pushedCount`, else 0.
 */
export function pushedCountOf(item: { dueHistory?: unknown; pushedCount?: unknown }): number {
  if (!Array.isArray(item.dueHistory)) return typeof item.pushedCount === 'number' ? item.pushedCount : 0;
  let n = 0;
  for (const e of item.dueHistory) {
    if (!isObj(e) || e.by !== 'you') continue;
    const from = typeof e.from === 'string' ? Date.parse(e.from) : NaN;
    const to = typeof e.to === 'string' ? Date.parse(e.to) : NaN;
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) n++;
  }
  return n;
}

/**
 * The union of two `dueHistory` lists by entry (dueEntryKey; of two copies of one entry the one with the larger
 * key-sorted JSON), by time and then by that JSON: the same list whichever side is which.
 */
export function unionDueHistory(stored: unknown, incoming: unknown): unknown[] {
  const byKey = new Map<string, unknown>();
  for (const e of [...(Array.isArray(stored) ? stored : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    const k = dueEntryKey(e);
    const had = byKey.get(k);
    if (!byKey.has(k) || stable(e) > stable(had)) byKey.set(k, e);
  }
  const at = (e: unknown): string => (isObj(e) && typeof e.at === 'string' ? e.at : '');
  return [...byKey.values()].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : stable(a) < stable(b) ? -1 : stable(a) > stable(b) ? 1 : 0));
}

/** No row: no field and no time (`fieldAt: {}`, so it is not read as a row made at EPOCH). */
const NOTHING: PersonRow = { fieldAt: {} };

/** One register of a row: whether the row holds it, and its value and time. */
interface Reg {
  held: boolean;
  value: unknown;
  at: string | undefined;
}

function reg(row: PersonRow, times: Record<string, string>, k: string): Reg {
  const value = row[k];
  return { held: value !== undefined || times[k] !== undefined, value, at: times[k] };
}

/** The order of two registers (section 37, item 1): the later time, then the larger key-sorted JSON of the value, then the time as written. Positive when `a` wins. */
function order(a: Reg, b: Reg, valueOf: (r: Reg) => string = (r) => stable(r.value)): number {
  const x = ms(a.at) ?? -Infinity;
  const y = ms(b.at) ?? -Infinity;
  if (x !== y) return x > y ? 1 : -1;
  const va = valueOf(a);
  const vb = valueOf(b);
  if (va !== vb) return va > vb ? 1 : -1;
  const sa = a.at ?? '';
  const sb = b.at ?? '';
  return sa === sb ? 0 : sa > sb ? 1 : -1;
}

/** The later of two times by the register order (`setAt`, `deletedAt`: the value is the time). */
function laterTime(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return order({ held: true, value: null, at: a }, { held: true, value: null, at: b }, () => '') >= 0 ? a : b;
}

/**
 * The join of two rows, normalised: each register from the side that wins it, the item rules, then every
 * field that is not valid pruned (with its time), `deletedAt` written as the value of a delete that hides
 * the row, `updatedAt` the largest time. Commutative, associative and idempotent.
 */
function join(coll: string, a: PersonRow, b: PersonRow): PersonRow {
  const at = regTimes(a);
  const bt = regTimes(b);
  const out: PersonRow = {};
  const times: Record<string, string> = {};
  const item = coll === 'briefingItems';
  const aPushed = a.dueSetByYou === true;
  const bPushed = b.dueSetByYou === true;
  const keys = new Set<string>();
  for (const [row, t] of [[a, at], [b, bt]] as const) {
    for (const k of Object.keys(row)) if (!ROW_META.has(k) && row[k] !== undefined) keys.add(k);
    for (const k of Object.keys(t)) if (!ROW_META.has(k)) keys.add(k);
  }
  for (const k of keys) {
    if (k === 'setAt' || k === 'deletedAt') {
      const t = laterTime(at[k], bt[k]);
      if (t !== undefined) times[k] = t;
      continue;
    }
    if (item && k === 'dueHistory') {
      out.dueHistory = unionDueHistory(a.dueHistory, b.dueHistory);
      const t = laterTime(at.dueHistory, bt.dueHistory);
      if (t !== undefined) times.dueHistory = t;
      continue;
    }
    const x = reg(a, at, k);
    const y = reg(b, bt, k);
    let w: Reg;
    if (!x.held) w = y;
    else if (!y.held) w = x;
    else if (item && STICKY_DUE.has(k) && aPushed !== bPushed) w = aPushed ? x : y;
    else w = order(x, y) >= 0 ? x : y;
    // `null` and absent are one value: a removed field is stored absent, its time kept (section 36, L1).
    if (w.value !== undefined && w.value !== null) out[k] = w.value;
    if (w.at !== undefined) times[k] = w.at;
  }
  const uid = b.uid ?? a.uid;
  if (uid !== undefined) out.uid = uid;
  // Validity (section 37, item 3): fields older than the last create, or not later than a delete that hides the row, go.
  const { s, d } = thresholds(times);
  if (d === null) delete times.deletedAt;
  const pushed = out.dueSetByYou === true;
  for (const k of new Set([...Object.keys(out), ...Object.keys(times)])) {
    if (ROW_META.has(k) || k === 'setAt' || k === 'deletedAt') continue;
    if (validAt(k, ms(times[k]), s, d, pushed)) continue;
    delete out[k];
    delete times[k];
  }
  if (times.deletedAt !== undefined) out.deletedAt = times.deletedAt;
  out.fieldAt = times;
  const latest = latestTime(times) ?? laterTime(parseable(a.updatedAt) ? a.updatedAt : undefined, parseable(b.updatedAt) ? b.updatedAt : undefined);
  if (latest !== undefined) out.updatedAt = latest;
  return out;
}

/** What `mergeFields` made: the row, how many of its registers changed, and how many fields the incoming side carried that lost. */
export interface FieldMerge {
  row: PersonRow;
  won: number;
  lost: number;
}

/**
 * Merge `incoming` into `stored` (section 37): the join of the two, normalised. `won` counts the registers
 * of the stored row the join changed (0, and `row` is `stored` itself, when it changed nothing); `lost`
 * the fields the incoming side carried with another value than the result's (a `dueHistory` never
 * loses: it is a union). `coll`: only `briefingItems` has the two item rules. `nowMs` is not read: no
 * time ahead of the clock is ever stored (section 37, item 8; a write with one is dropped `future`, a
 * merge import skips the row).
 */
export function mergeFields(coll: string, incoming: PersonRow, stored: PersonRow, _nowMs?: number): FieldMerge {
  const row = join(coll, incoming, stored);
  const inTimes = regTimes(incoming);
  let lost = 0;
  for (const k of new Set([...Object.keys(incoming), ...Object.keys(inTimes)])) {
    if (ROW_META.has(k) || (coll === 'briefingItems' && k === 'dueHistory')) continue;
    if (k === 'setAt' || k === 'deletedAt') {
      if (inTimes[k] !== undefined && (row.fieldAt as Record<string, string>)[k] !== inTimes[k]) lost++;
    } else if (!sameValue(incoming[k], row[k])) lost++;
  }
  const base = join(coll, NOTHING, stored);
  if (sameValue(row, base)) return { row: stored, won: 0, lost };
  const rt = row.fieldAt as Record<string, string>;
  const bt = base.fieldAt as Record<string, string>;
  let won = 0;
  for (const k of new Set([...Object.keys(row), ...Object.keys(base), ...Object.keys(rt), ...Object.keys(bt)])) {
    if (k === 'uid' || k === 'updatedAt' || k === 'fieldAt') continue;
    if (!sameValue(row[k], base[k]) || rt[k] !== bt[k]) won++;
  }
  return { row, won: Math.max(won, 1), lost };
}

/**
 * Merge an incoming row into the stored one (a take-over, a pull: `mergeFields`). Null when the join
 * leaves the stored row as it is.
 */
export function mergeRow(coll: string, incoming: PersonRow, stored: PersonRow, nowMs?: number): PersonRow | null {
  const m = mergeFields(coll, incoming, stored, nowMs);
  return m.won > 0 ? m.row : null;
}

/** Why a write was not applied (section 37, item 5): every field it carries lost (`older`: it changes nothing), or a time ahead of the clock (`future`: the sender holds it and sends it again). */
export type DropReason = 'older' | 'future';

/** `future` when the time is more than five minutes ahead of the clock (the writer's clock is wrong: it may be sent again later), else `older`. */
export function dropReason(at: unknown, nowMs: number): 'older' | 'future' {
  const t = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(t) && t > nowMs + FUTURE_TIME_MS ? 'future' : 'older';
}

/** The fields a patch of a reminder may not carry. */
const REMINDER_PATCH_DENIED = new Set(['uid', 'projectId', 'kind', 'createdAt', 'deletedAt']);

/**
 * The fields a patch of a person-level row may carry; a reason (text) when it carries one it may not (or field
 * times that are not text), else null. A Briefing run's or daily log's patch (an old master's queued merge, section
 * 36, H3) may carry any field: those rows are only ever the master's own.
 */
export function patchProblem(coll: string, patch: PersonRow): string | null {
  if (patch.fieldAt !== undefined && (!isObj(patch.fieldAt) || Object.values(patch.fieldAt).some((v) => typeof v !== 'string'))) return 'fieldAt maps a field to its time (text)';
  if (coll !== 'reminders' && coll !== 'briefingItems') return null;
  for (const k of Object.keys(patch)) {
    if (k === 'updatedAt' || k === 'uid' || k === 'fieldAt') continue;
    if (coll === 'reminders' ? REMINDER_PATCH_DENIED.has(k) : !ITEM_PERSON_FIELDS.includes(k)) {
      return coll === 'reminders' ? `a reminder’s patch cannot change ${k}` : `a Briefing item’s patch carries only the person’s fields (${ITEM_PERSON_FIELDS.join(', ')}), not ${k}`;
    }
  }
  return null;
}

/** A patch's own fields: no id, and times only for the fields it carries (a time for a field it does not carry would remove that field). */
function patchOnly(doc: PersonRow): PersonRow {
  const p: PersonRow = { ...doc };
  delete p.uid;
  // Never a set time: a patch does not move it (a patch with no `fieldAt` is read as a 0.9 row, every field at its `updatedAt`).
  const times: Record<string, string> = {};
  for (const [k, v] of Object.entries(fieldTimes(doc))) if (k !== 'setAt' && p[k] !== undefined) times[k] = v;
  p.fieldAt = times;
  return p;
}

/**
 * A row or a write carries a time more than five minutes ahead of `nowMs` (a field's time, its `updatedAt`, or a
 * delete's time): such a time is never stored (section 36, M1). `applyWrite` drops the write as `future`; a merge
 * import skips the row.
 */
export function aheadOfClock(doc: PersonRow, nowMs: number): boolean {
  const ahead = (v: unknown): boolean => parseable(v) && Date.parse(v) > nowMs + FUTURE_TIME_MS;
  return Object.values(fieldTimes(doc)).some(ahead) || ahead(doc.updatedAt) || ahead(doc.deletedAt);
}

/** What a write does to the stored row: the row to write (`changed`: false when it is the stored row as it was), or why it was dropped. */
export type WriteOutcome = { row: PersonRow; changed: boolean } | { dropped: DropReason };

/** A tombstone sent as a set (an old master's queued item delete, section 36 H3): a delete mark and no set time of its own. It moves no set time. */
function tombstoneSet(row: PersonRow): boolean {
  return hasValue(row.deletedAt) && !parseable(fieldTimes(row).setAt);
}

/** A set's row with its set time (`fieldAt.setAt`): the one it carries, else the latest of its field times, else its `updatedAt`. */
function withSetAt(row: PersonRow): PersonRow {
  const times = fieldTimes(row);
  if (parseable(times.setAt)) return row;
  const at = latestTime(times) ?? (parseable(row.updatedAt) ? row.updatedAt : undefined);
  return at ? { ...row, fieldAt: { ...times, setAt: at } } : row;
}

/**
 * One `person.write` (`{ coll, op, id, doc?, updatedAt? }`) against the stored row: the one rule the
 * master's door (lib/peer/ops.ts applyPersonWrite), the master's board (web/lib/personRows.ts, its twin),
 * the Briefing CLI and the queue overlays use (section 37). A write with no times is stamped `nowMs`
 * first. The write is the join of the stored row and the row the write makes:
 *   set     the doc with its set time (`fieldAt.setAt`): the one it carries (a handed-over row: in
 *           effect a field-by-field merge), else its latest field time. A field the set does not carry
 *           is older than its set time and so no longer valid: a set removes it by its time alone. A
 *           tombstone sent as a set (a delete mark, no set time) is a delete.
 *   patch   its fields, each with its time (a `null` removes the field); never a set time, so a patch
 *           never brings a hidden row back. On a row not created yet, or deleted, it is stored, hidden.
 *   delete  the field `deletedAt` at the delete's time: the row is hidden iff no set is later.
 * Dropped only `future` (a time more than five minutes ahead of the clock: never stored, section 36 M1),
 * or `older` (the write changed nothing because every field it carries lost; answered ok).
 */
export function applyWrite(coll: string, stored: PersonRow | null | undefined, args: PersonRow, nowMs: number): WriteOutcome {
  const w = stampWriteTime(args, new Date(nowMs).toISOString());
  const id = String(w.id ?? '');
  let atom: PersonRow;
  if (w.op === 'delete') {
    const at = String(w.updatedAt ?? '');
    if (mergeTime(at, nowMs) === null) return { dropped: dropReason(at, nowMs) };
    atom = { uid: id, deletedAt: at, fieldAt: { deletedAt: at }, updatedAt: at };
  } else {
    const doc = isObj(w.doc) ? w.doc : {};
    if (w.op === 'patch') atom = { ...patchOnly(doc), ...(id ? { uid: id } : {}) };
    else {
      const given: PersonRow = { ...doc, ...(id ? { uid: id } : {}) };
      atom = tombstoneSet(given) ? given : withSetAt(given);
    }
    if (aheadOfClock(atom, nowMs)) return { dropped: 'future' };
  }
  const m = mergeFields(coll, atom, stored ?? { uid: id, fieldAt: {} });
  if (m.won === 0) return m.lost > 0 ? { dropped: 'older' } : { row: stored ?? m.row, changed: false };
  return { row: m.row, changed: true };
}

/** A new row's times: every field it holds set at `at`, and its set time (`fieldAt.setAt`; a create). */
export function stampAll<T extends object>(doc: T, at: string): T {
  const row: PersonRow = { ...(doc as PersonRow) };
  const times: Record<string, string> = {};
  for (const k of Object.keys(row)) if (!ROW_META.has(k) && row[k] !== undefined) times[k] = at;
  times.setAt = at;
  row.fieldAt = times;
  row.updatedAt = at;
  return row as T;
}

/** `next` with a new time (`at`) for each field whose value differs from `prev`'s (one it removed too); every other field keeps its time. */
export function stampChanged<T extends object>(prev: object | null | undefined, next: T, at: string): T {
  const p = (prev ?? {}) as PersonRow;
  const n: PersonRow = { ...(next as PersonRow) };
  const times = prev ? fieldTimes(p) : {};
  for (const k of new Set([...Object.keys(p), ...Object.keys(n)])) if (!ROW_META.has(k) && !sameValue(p[k], n[k])) times[k] = at;
  n.fieldAt = times;
  n.updatedAt = latestTime(times) ?? at;
  return n as T;
}

/**
 * A patch of the fields whose value differs between `prev` and `next` (only
 * `fields` when given), each at `at`: a removed field is `null`; `dueHistory`
 * carries only the entries `prev` lacks. Empty (no field) when nothing changed.
 */
export function patchOf(prev: object, next: object, at: string, fields?: readonly string[]): PersonRow {
  const p = prev as PersonRow;
  const n = next as PersonRow;
  const out: PersonRow = {};
  const times: Record<string, string> = {};
  for (const k of fields ?? [...new Set([...Object.keys(p), ...Object.keys(n)])]) {
    if (ROW_META.has(k) || sameValue(p[k], n[k])) continue;
    if (k === 'dueHistory' && Array.isArray(n[k])) {
      const had = new Set((Array.isArray(p[k]) ? (p[k] as unknown[]) : []).map(dueEntryKey));
      out[k] = (n[k] as unknown[]).filter((e) => !had.has(dueEntryKey(e)));
    } else out[k] = n[k] === undefined ? null : n[k];
    times[k] = at;
  }
  if (Object.keys(times).length === 0) return {};
  out.fieldAt = times;
  out.updatedAt = at;
  return out;
}

/** Whether a patch carries no field (it changes nothing and moves no time). */
export function emptyPatch(patch: PersonRow): boolean {
  return !Object.keys(patch).some((k) => !ROW_META.has(k) && patch[k] !== undefined);
}

/** An entry of a store outbox as far as the pending row reads it (src/lib/db/outbox.ts; web/lib/outbox.ts). */
export interface PendingEntry {
  op: string;
  path: string;
  data?: PersonRow;
  at: string;
}

/**
 * The row this device's own pending store-outbox entries for `coll/id` will
 * leave once they are flushed, in order (a set is the whole row, a merge adds
 * its fields to what is there, an old delete is a delete mark of its time);
 * undefined when none waits for that row.
 */
export function pendingRow(entries: readonly PendingEntry[], coll: string, id: string, raw: PersonRow | null): PersonRow | undefined {
  const suffix = `/${coll}/${id}`;
  let row: PersonRow | undefined;
  for (const e of entries) {
    if (e.path !== `${coll}/${id}` && !e.path.endsWith(suffix)) continue;
    if (e.op === 'set') row = { ...(e.data ?? {}) };
    else if (e.op === 'merge') row = { ...(row ?? raw ?? {}), ...(e.data ?? {}) };
    else if (e.op === 'delete') row = { uid: id, deletedAt: e.at, fieldAt: { deletedAt: e.at }, updatedAt: e.at };
  }
  return row;
}

/** The row a write is compared with: the stored row joined with this device's pending outbox row (section 37: the same join as every write). */
export function withPending(coll: string, raw: PersonRow | null, pending: PersonRow | undefined, nowMs?: number): PersonRow | null {
  if (pending === undefined) return raw;
  if (!raw) return join(coll, pending, NOTHING);
  return mergeFields(coll, pending, raw, nowMs).row;
}

/** A call waiting for the master in this Mac's queue (lib/peer/away-queue.ts QueuedEntry, as far as the overlay reads it). */
export interface QueuedWrite {
  op: string;
  args: PersonRow;
  createdAt?: string;
}

/**
 * Lay this Mac's own `person.write` calls, still waiting for the master, over the
 * master's last copy of one collection, in queue order, each by the rule the
 * master applies (`applyWrite`; a call with no times at the time its queue entry
 * was made, else `nowMs`): a write the master would drop changes nothing here
 * either. The rows come back as readers see them (`liveRows`). The same rule as
 * the board's `overlayPersonWrites` (web/lib/peerMerge.ts; a test holds the two
 * equal), so the daemon fires, re-nags, honours a pause and sends Briefing notices
 * from what the person sees on this Mac, not from a copy the master has not been
 * told about (section 34, D). A reader that filters further (open items only) does
 * it on the result.
 */
export function overlayQueued<T extends PersonRow>(docs: readonly T[], queue: readonly QueuedWrite[], coll: 'reminders' | 'briefingItems', idField = 'uid', nowMs: number = Date.now()): T[] {
  const relevant = queue.filter((q) => q.op === 'person.write' && q.args?.coll === coll && typeof q.args.id === 'string');
  if (relevant.length === 0) return liveRows(docs);
  const byId = new Map<string, T>();
  for (const d of docs) byId.set(String(d[idField] ?? ''), d);
  const nowIso = new Date(nowMs).toISOString();
  for (const q of relevant) {
    const id = q.args.id as string;
    if ((q.args.op === 'set' || q.args.op === 'patch') && !isObj(q.args.doc)) continue;
    if (q.args.op !== 'set' && q.args.op !== 'patch' && q.args.op !== 'delete') continue;
    const r = applyWrite(coll, byId.get(id) ?? null, stampWriteTime(q.args, parseable(q.createdAt) ? q.createdAt : nowIso), nowMs);
    if ('row' in r && r.changed) byId.set(id, r.row as T);
  }
  return liveRows([...byId.values()]);
}

/**
 * A `person.write`'s arguments with times: each field of a set or patch with
 * no readable time gets the write's `updatedAt` when it has one, else `at`,
 * the time its queue entry was made (section 34, G), not the time it is
 * applied, and a set so stamped its set time (`fieldAt.setAt`, the latest of
 * them); a delete with none gets `at`. Other arguments, and a write whose
 * fields all have times, come back as they are.
 */
export function stampWriteTime(args: PersonRow, at: string): PersonRow {
  if (!parseable(at)) return args;
  const doc = args.doc;
  if (args.op === 'delete') return parseable(args.updatedAt) ? args : { ...args, updatedAt: at };
  if ((args.op === 'set' || args.op === 'patch') && isObj(doc)) {
    const base = parseable(doc.updatedAt) ? doc.updatedAt : at;
    const times: Record<string, string> = {};
    if (isObj(doc.fieldAt)) for (const [k, v] of Object.entries(doc.fieldAt)) if (typeof v === 'string') times[k] = v;
    let stamped = false;
    for (const k of Object.keys(doc)) {
      if (ROW_META.has(k) || doc[k] === undefined || parseable(times[k])) continue;
      times[k] = base;
      stamped = true;
    }
    if (!stamped && parseable(doc.updatedAt)) return args;
    // A set stamped here gets its set time too (as stampAll gives a create), unless it is a tombstone (a delete moves no set time).
    if (args.op === 'set' && stamped && !parseable(times.setAt) && !hasValue(doc.deletedAt)) times.setAt = latestTime(times) ?? base;
    return { ...args, doc: { ...doc, fieldAt: times, updatedAt: latestTime(times) ?? base } };
  }
  return args;
}

/** A person-level row count with its hidden rows apart: "5" (none hidden) or "5 (3 live, 2 deleted)". */
export function countWithDeleted(total: number, deleted: number): string {
  return deleted > 0 ? `${total} (${total - deleted} live, ${deleted} deleted)` : String(total);
}
