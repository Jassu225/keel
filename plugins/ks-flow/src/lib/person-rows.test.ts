// lib/person-rows.ts: tombstones and the merge rule (docs/ks-flow-links-spec.md
// section 33), a time per field (section 35), one model in which every write
// commutes (section 37), and the daemon's use of them (read from its source: the
// daemon is not importable in a test).
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ReminderDoc } from './db/types.js';
import {
  aheadOfClock,
  applyWrite,
  countWithDeleted,
  dropReason,
  emptyPatch,
  EPOCH,
  fieldTimes,
  FUTURE_TIME_MS,
  isDeleted,
  liveRows,
  mergeFields,
  mergeRow,
  mergeWins,
  patchOf,
  patchProblem,
  pendingRow,
  pushedCountOf,
  reminderTombstone,
  sameValue,
  stampAll,
  stampChanged,
  stamp,
  StampClock,
  stampWriteTime,
  tombstoneIfStill,
  unionDueHistory,
  validFields,
  view,
  visible,
  withIdentity,
  withPending,
  type PersonRow,
  type WriteOutcome,
} from './person-rows.js';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const DAY = 86_400_000;

test('isDeleted / liveRows: a row with deletedAt is a tombstone; one without (or with an empty one) is not', () => {
  assert.equal(isDeleted({ uid: 'a', deletedAt: ago(0) }), true);
  for (const r of [{ uid: 'a' }, { uid: 'a', deletedAt: '' }, { uid: 'a', deletedAt: null }, null, undefined, 'x']) assert.equal(isDeleted(r), false);
  assert.deepEqual(liveRows([{ uid: 'a' }, { uid: 'b', deletedAt: ago(0) }, { uid: 'c' }]).map((r) => r.uid), ['a', 'c']);
});

test('E: the merge rule, its four cases and a time ahead of the clock on either side', () => {
  // A readable incoming time against a stored row with none (or one that cannot be read): it wins.
  assert.equal(mergeWins(ago(60_000), undefined, NOW), true);
  assert.equal(mergeWins(ago(60_000), 'yesterday', NOW), true);
  // Both readable: the later wins; the same time does not (unless `tieWins`, below).
  assert.equal(mergeWins(ago(1_000), ago(2_000), NOW), true);
  assert.equal(mergeWins(ago(2_000), ago(1_000), NOW), false);
  assert.equal(mergeWins(ago(1_000), ago(1_000), NOW), false);
  // `tieWins` (person.write): the same time wins; nothing else changes.
  assert.equal(mergeWins(ago(1_000), ago(1_000), NOW, true), true);
  assert.equal(mergeWins(ago(2_000), ago(1_000), NOW, true), false);
  assert.equal(mergeWins(undefined, undefined, NOW, true), false);
  assert.equal(mergeWins(new Date(NOW + FUTURE_TIME_MS + 1_000).toISOString(), new Date(NOW + FUTURE_TIME_MS + 1_000).toISOString(), NOW, true), false);
  // An incoming row with no readable time never replaces.
  assert.equal(mergeWins(undefined, ago(1_000), NOW), false);
  assert.equal(mergeWins(undefined, undefined, NOW), false);
  assert.equal(mergeWins('garbled', undefined, NOW), false);
  // More than five minutes ahead of the clock is not readable: it never wins, and never shields.
  assert.equal(mergeWins(new Date(NOW + FUTURE_TIME_MS + 1_000).toISOString(), ago(DAY), NOW), false);
  assert.equal(mergeWins(new Date(NOW + FUTURE_TIME_MS - 1_000).toISOString(), ago(DAY), NOW), true, 'up to five minutes ahead is still readable');
  assert.equal(mergeWins(ago(DAY), new Date(NOW + FUTURE_TIME_MS + 1_000).toISOString(), NOW), true);
});

test('reminderTombstone keeps id, kind, project, card or session and creation time (with their times); clears the content; deletedAt = updatedAt = the delete’s time, the delete’s field time too', () => {
  const prev: ReminderDoc = { uid: 'r1', projectId: 'p', kind: 'custom', unitId: 'KAR-1', dueAt: ago(0), note: 'secret', lastFiredAt: ago(0), cleared: false, createdAt: ago(DAY), updatedAt: ago(1_000) };
  // A 0.9 row (no field times) has every field and its set time at its own time; the set time is kept too (not later than the delete).
  const kept = (t: string, keys: string[]): Record<string, string> => Object.fromEntries([...keys.map((k) => [k, t]), ['setAt', t], ['deletedAt', ago(0)]]);
  assert.deepEqual(reminderTombstone(prev, 'r1', 'other', ago(0)), { uid: 'r1', projectId: 'p', kind: 'custom', unitId: 'KAR-1', createdAt: ago(DAY), updatedAt: ago(0), deletedAt: ago(0), fieldAt: kept(ago(1_000), ['projectId', 'kind', 'unitId', 'createdAt']) });
  const note: ReminderDoc = { uid: 'n1', projectId: 'p', kind: 'note', text: 'my note', section: 'slack', sourceUrl: 'https://x', createdAt: ago(DAY) };
  assert.deepEqual(reminderTombstone(note, 'n1', 'p', ago(0)), { uid: 'n1', projectId: 'p', kind: 'note', createdAt: ago(DAY), updatedAt: ago(0), deletedAt: ago(0), fieldAt: kept(ago(DAY), ['projectId', 'kind', 'createdAt']) });
  // No row to start from: a pause by its id, else a note; this device's project.
  assert.deepEqual(reminderTombstone(null, 'pause:s1', 'p', ago(0)), { uid: 'pause:s1', projectId: 'p', kind: 'pause', createdAt: ago(0), updatedAt: ago(0), deletedAt: ago(0), fieldAt: { deletedAt: ago(0) } });
  assert.equal(reminderTombstone(null, 'x', 'p', ago(0)).kind, 'note');
  const pause: ReminderDoc = { uid: 'pause:s2', projectId: 'p', kind: 'pause', sessionId: 's2', unitId: 'KAR-2', pausedAt: ago(5), createdAt: ago(5) };
  assert.deepEqual(reminderTombstone(pause, 'pause:s2', 'p', ago(0)), { uid: 'pause:s2', projectId: 'p', kind: 'pause', unitId: 'KAR-2', sessionId: 's2', createdAt: ago(5), updatedAt: ago(0), deletedAt: ago(0), fieldAt: kept(ago(5), ['projectId', 'kind', 'unitId', 'sessionId', 'createdAt']) });
  // The delete of a stored row through applyWrite makes the same tombstone.
  const r = applyWrite('reminders', prev as unknown as PersonRow, { coll: 'reminders', op: 'delete', id: 'r1', updatedAt: ago(0) }, NOW) as { row: PersonRow };
  assert.deepEqual(r.row, reminderTombstone(prev, 'r1', 'p', ago(0)));
});

// ── the daemon (its source) ───────────────────────────────────────────────────

const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
const fn = (name: string): string => {
  const at = daemon.indexOf(`function ${name}(`);
  assert.ok(at > 0, name);
  return daemon.slice(at, daemon.indexOf('\n}\n', at));
};

test('the daemon’s readers skip tombstones: reminder firing, the Briefing notices, the published topics; its delete of a pause row writes a tombstone (or sends its time to the master)', () => {
  assert.match(fn('readReminders'), /liveRows\(all\)/);
  assert.match(fn('briefingNoticeTick'), /items = liveRows\(items\);/);
  const pub = fn('publishPersonTopics');
  assert.match(pub, /if \(reminders\) reminders = liveRows\(reminders\);/);
  assert.match(pub, /if \(items\) items = liveRows\(items\);/);
  const del = fn('deleteReminderEverywhere');
  // The master device re-reads the row just before it writes the tombstone (tombstoneIfStill), at the time the decision was made.
  assert.match(del, /tombstoneIfStill\(\{ projectId, writer: storeWriter, uid, prev, at, now: Date\.now\(\)(, pending: [^}]+)? \}\)/);
  assert.match(del, /op: 'delete', id: uid, updatedAt: at/);
  assert.ok(!/deleteReminder\(/.test(del), 'no real removal');
});

// ── section 35: a time per field ──────────────────────────────────────────────

/** A time `m` minutes after an hour before NOW. */
const T = (m: number): string => new Date(NOW - 60 * 60_000 + m * 60_000).toISOString();
const row = (r: WriteOutcome): PersonRow => {
  assert.ok('row' in r, JSON.stringify(r));
  return r.row;
};
const patch = (id: string, fields: PersonRow, at: string): PersonRow => ({ coll: 'reminders', op: 'patch', id, doc: { ...fields, fieldAt: Object.fromEntries(Object.keys(fields).map((k) => [k, at])), updatedAt: at } });
const itemPatchOf = (id: string, fields: PersonRow, at: string): PersonRow => ({ ...patch(id, fields, at), coll: 'briefingItems' });
/** A note made at T(0), every field stamped then. */
const noteAt0 = (): PersonRow => stampAll({ uid: 'n1', projectId: 'p', kind: 'note', text: 'first', done: false, dueAt: T(600), createdAt: T(0) }, T(0));
/** The writes applied in turn to `start` (applyWrite, as the door does), the final row. */
const applyAll = (coll: string, start: PersonRow | null, writes: PersonRow[]): PersonRow | null => {
  let cur = start;
  for (const w of writes) {
    const r = applyWrite(coll, cur, w, NOW);
    if ('row' in r && r.changed) cur = r.row;
  }
  return cur;
};
const item = (over: PersonRow = {}): PersonRow =>
  stampAll(
    {
      uid: 'i1',
      key: 'slack:C1:1',
      groupKey: 'slack:C1:1',
      kind: 'ask',
      title: 'Look at the report',
      why: 'asked',
      dueAt: T(600),
      dueRule: 'mention',
      dueSetByYou: false,
      dueHistory: [{ at: T(0), from: null, to: T(600), by: 'master' }],
      pushedCount: 0,
      evidence: [],
      links: [],
      status: 'open',
      archivedAt: null,
      resolution: null,
      archiveNote: null,
      createdAt: T(0),
      ...over,
    },
    T(0),
  );

test('35: two patches of different fields from two Macs land in both arrival orders; two patches of the same field: the later time wins in both orders', () => {
  const a = patch('n1', { done: true }, T(10));
  const b = patch('n1', { text: 'edited on B' }, T(20));
  for (const order of [[a, b], [b, a]]) {
    const r = applyAll('reminders', noteAt0(), order)!;
    assert.equal(r.done, true);
    assert.equal(r.text, 'edited on B');
    assert.deepEqual([r.fieldAt && (r.fieldAt as Record<string, string>).done, (r.fieldAt as Record<string, string>).text, r.updatedAt], [T(10), T(20), T(20)]);
  }
  const x = patch('n1', { text: 'from A' }, T(10));
  const y = patch('n1', { text: 'from B' }, T(20));
  assert.equal(applyAll('reminders', noteAt0(), [x, y])!.text, 'from B');
  assert.equal(applyAll('reminders', noteAt0(), [y, x])!.text, 'from B');
  // The later one arriving first: the earlier one is dropped as older, and says so.
  const first = row(applyWrite('reminders', noteAt0(), y, NOW));
  assert.deepEqual(applyWrite('reminders', first, x, NOW), { dropped: 'older' });
});

test('35: text edited on A at T1 and the due time changed on B at T2 both land; an archive queued on A at T1 and a due push from B at T2 landing first: archived, with the pushed due time', () => {
  const text = patch('n1', { text: 'A’s text' }, T(10));
  const due = patch('n1', { dueAt: T(900), lastFiredAt: null }, T(20));
  for (const order of [[text, due], [due, text]]) {
    const r = applyAll('reminders', noteAt0(), order)!;
    assert.equal(r.text, 'A’s text');
    assert.equal(r.dueAt, T(900));
  }
  const archive = itemPatchOf('i1', { status: 'archived', archivedAt: T(10), resolution: 'done' }, T(10));
  const push = itemPatchOf('i1', { dueAt: T(900), dueSetByYou: true, dueHistory: [{ at: T(20), from: T(600), to: T(900), by: 'you' }], pushedCount: 1 }, T(20));
  for (const order of [[push, archive], [archive, push]]) {
    const r = applyAll('briefingItems', item(), order)!;
    assert.equal(r.status, 'archived');
    assert.equal(r.resolution, 'done');
    assert.equal(r.dueAt, T(900));
    assert.equal(r.dueSetByYou, true);
    assert.equal((r.dueHistory as unknown[]).length, 2);
  }
});

test('35: a run that updates the evidence moves only the evidence’s time; a person’s later title wins over the run’s older one, the run’s later evidence stays', () => {
  const before = item();
  const run = stampChanged(before, { ...before, evidence: [{ at: T(30), text: 'looks done' }] }, T(30));
  const times = run.fieldAt as Record<string, string>;
  assert.equal(times.evidence, T(30));
  assert.equal(times.title, T(0), 'the title the run did not change keeps its time');
  assert.equal(run.updatedAt, T(30));
  // Another copy where the title was changed at T(40) (later than the run’s T(0) title), but with the old evidence.
  const edited = stampChanged(before, { ...before, title: 'clearer title' }, T(40));
  for (const [inc, st] of [[edited, run], [run, edited]] as const) {
    const m = mergeRow('briefingItems', inc as PersonRow, st as PersonRow, NOW) ?? (st as PersonRow);
    assert.equal(m.title, 'clearer title');
    assert.deepEqual(m.evidence, [{ at: T(30), text: 'looks done' }]);
  }
});

test('35: a pushed due time is sticky: a run’s later due time does not replace it, whichever copy arrives first; two pushed copies compare times', () => {
  const pushed = stampChanged(item(), { ...item(), dueAt: T(900), dueSetByYou: true, pushedCount: 1 }, T(10));
  const runDue = stampChanged(item(), { ...item(), dueAt: T(300) }, T(20));
  assert.equal((mergeRow('briefingItems', runDue, pushed, NOW) ?? pushed).dueAt, T(900));
  assert.equal(mergeRow('briefingItems', pushed, runDue, NOW)!.dueAt, T(900));
  const later = stampChanged(pushed, { ...pushed, dueAt: T(1200), pushedCount: 2 }, T(30));
  assert.equal(mergeRow('briefingItems', later, pushed, NOW)!.dueAt, T(1200));
  assert.equal(mergeRow('briefingItems', pushed, later, NOW), null);
});

test('35/37: deletedAt against field edits: hidden iff the delete is not older than the last set: a patch at any time leaves the row hidden in both orders (the same stored row); a patch later than the delete is stored, hidden; only a later set brings the row back', () => {
  const del = { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(20) };
  for (const at of [T(10), T(20), T(30)]) {
    const edit = patch('n1', { done: true }, at);
    const a = applyAll('reminders', noteAt0(), [del, edit])!;
    const b = applyAll('reminders', noteAt0(), [edit, del])!;
    assert.equal(isDeleted(a), true, `delete then edit at ${at}`);
    assert.deepEqual(a, b, `the same stored row in both orders (edit at ${at})`);
    assert.equal(a.text, undefined, 'a field not later than the delete goes');
    assert.equal(a.kind, 'note', 'what names the row is kept');
    assert.equal(a.done, at === T(30) ? true : undefined, 'a field later than the delete is kept, hidden');
  }
  // Section 37, item 5: the patch at T30 reaching a tombstone is stored (hidden), not dropped.
  const edit = patch('n1', { done: true }, T(30));
  const tombFirst = row(applyWrite('reminders', noteAt0(), del, NOW));
  const patched = applyWrite('reminders', tombFirst, edit, NOW);
  assert.ok('row' in patched && patched.changed && patched.row.done === true);
  assert.deepEqual(liveRows([tombFirst, row(patched)]), [], 'hidden all the same');
  assert.equal(mergeRow('reminders', noteAt0(), row(patched), NOW), null, 'an older copy brings nothing back');
  // Merges: hidden whichever copy is merged into which, and the same row.
  const ab = mergeRow('reminders', row(patched), tombFirst, NOW) ?? tombFirst;
  const ba = mergeRow('reminders', tombFirst, row(patched), NOW) ?? row(patched);
  assert.deepEqual(ab, ba);
  assert.equal(isDeleted(ab), true);
  // Only a set brings the row back; a field older than the set (the patch at T30) goes, by the set's time alone.
  const again = { coll: 'reminders', op: 'set', id: 'n1', doc: stampAll({ projectId: 'p', kind: 'note', text: 'made again', createdAt: T(40) }, T(40)) };
  for (const start of [tombFirst, row(patched)]) {
    const back = row(applyWrite('reminders', start, again, NOW));
    assert.equal(isDeleted(back), false);
    assert.equal(back.text, 'made again');
    assert.equal('done' in back, false, 'the patch older than the set is not valid');
  }
  // A set at the patch's very time keeps the patch (a field is valid when its time is at least the set's).
  const same = { ...again, doc: stampAll({ projectId: 'p', kind: 'note', text: 'made again', createdAt: T(30) }, T(30)) };
  assert.equal(row(applyWrite('reminders', row(patched), same, NOW)).done, true);
  // A delete older than the stored one changes nothing: `older`; the same delete again: applied, unchanged.
  assert.deepEqual(applyWrite('reminders', tombFirst, { ...del, updatedAt: T(5) }, NOW), { dropped: 'older' });
  assert.deepEqual(applyWrite('reminders', tombFirst, del, NOW), { row: tombFirst, changed: false });
});

test('37: a delete older than the row\'s set time changes nothing (`older`); a field older than the set time is not valid; the round 21 sequence gives the same row in both orders', () => {
  // The note is set at T10; a delete made at T5 and a copy's field (due, set at T3) arrive in either order.
  const live = stampAll({ uid: 'n1', projectId: 'p', kind: 'note', text: 'kept', done: false, createdAt: T(0) }, T(10));
  const del = { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(5) };
  const old = patch('n1', { dueAt: T(600) }, T(3));
  assert.deepEqual(applyWrite('reminders', live, del, NOW), { dropped: 'older' }, 'a delete older than the last create');
  assert.deepEqual(applyWrite('reminders', live, old, NOW), { dropped: 'older' }, 'a field older than the last create');
  const a = applyAll('reminders', live, [del, old])!;
  const b = applyAll('reminders', live, [old, del])!;
  assert.deepEqual(a, b);
  assert.deepEqual(a, live);
  // The same through a merge: a copy that still has the T3 field does not bring it back.
  assert.equal(mergeRow('reminders', { ...old.doc as PersonRow, uid: 'n1' }, live, NOW), null);
  // A later delete hides it and moves the time.
  assert.equal((row(applyWrite('reminders', live, { ...del, updatedAt: T(12) }, NOW)).fieldAt as Record<string, string>).deletedAt, T(12));
});

test('35: a tombstone merges into a live copy and a live copy into a tombstone by the field times; a later whole set brings it back', () => {
  const tomb = row(applyWrite('reminders', noteAt0(), { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(20) }, NOW));
  assert.equal(isDeleted(mergeRow('reminders', tomb, noteAt0(), NOW)), true);
  assert.equal(mergeRow('reminders', noteAt0(), tomb, NOW), null, 'the older live copy changes nothing');
  const again = stampAll({ uid: 'n1', projectId: 'p', kind: 'note', text: 'made again', createdAt: T(30) }, T(30));
  const back = mergeRow('reminders', again, tomb, NOW)!;
  assert.equal(isDeleted(back), false);
  assert.equal(back.text, 'made again');
  // A tombstone from 0.9 (no field times) against a timed live row: the delete is later, the row is deleted.
  const old = { uid: 'n1', projectId: 'p', kind: 'note', createdAt: T(0), updatedAt: T(25), deletedAt: T(25) };
  assert.equal(isDeleted(mergeRow('reminders', old, noteAt0(), NOW)), true);
});

test('35: an empty patch changes nothing and moves no time; a repeated write is applied without a change', () => {
  const n = noteAt0();
  assert.deepEqual(applyWrite('reminders', n, { coll: 'reminders', op: 'patch', id: 'n1', doc: { updatedAt: T(50) } }, NOW), { row: n, changed: false });
  assert.deepEqual(applyWrite('reminders', n, { coll: 'reminders', op: 'patch', id: 'n1', doc: {} }, NOW), { row: n, changed: false });
  assert.equal(emptyPatch({ updatedAt: T(1), fieldAt: {} }), true);
  assert.equal(emptyPatch({ done: true }), false);
  const once = row(applyWrite('reminders', n, patch('n1', { done: true }, T(10)), NOW));
  assert.deepEqual(applyWrite('reminders', once, patch('n1', { done: true }, T(10)), NOW), { row: once, changed: false });
  assert.deepEqual(patchOf(n, { ...n }, T(9)), {}, 'patchOf of an unchanged row is empty');
});

test('35: dueHistory merges as the union of its entries (by time, who, to), in order of time; a patch carries only its new entry', () => {
  const e = (at: string, to: string, by = 'master'): PersonRow => ({ at, from: null, to, by });
  assert.deepEqual(unionDueHistory([e(T(0), T(600)), e(T(20), T(700))], [e(T(0), T(600)), e(T(10), T(900), 'you')]), [e(T(0), T(600)), e(T(10), T(900), 'you'), e(T(20), T(700))]);
  const a = stampChanged(item(), { ...item(), dueHistory: [e(T(0), T(600)), e(T(20), T(700))], dueAt: T(700) }, T(20));
  const b = stampChanged(item(), { ...item(), dueHistory: [e(T(0), T(600)), e(T(10), T(900), 'you')], dueAt: T(900), dueSetByYou: true }, T(10));
  const ab = mergeRow('briefingItems', a, b, NOW)!;
  const ba = mergeRow('briefingItems', b, a, NOW)!;
  assert.deepEqual(ab.dueHistory, ba.dueHistory);
  assert.equal((ab.dueHistory as unknown[]).length, 3);
  assert.equal((ab.fieldAt as Record<string, string>).dueHistory, T(20));
  const p = patchOf(item(), { ...item(), dueHistory: [e(T(0), T(600)), e(T(10), T(900), 'you')] }, T(10), ['dueHistory']);
  assert.deepEqual(p.dueHistory, [e(T(10), T(900), 'you')]);
  assert.equal((row(applyWrite('briefingItems', item(), { coll: 'briefingItems', op: 'patch', id: 'i1', doc: p }, NOW)).dueHistory as unknown[]).length, 2);
});

test('35: a null dueAt in a patch removes the field, for a reminder and for a Briefing item, and keeps its time', () => {
  for (const [coll, start] of [['reminders', noteAt0()], ['briefingItems', item()]] as const) {
    const r = row(applyWrite(coll, start, { ...patch(start.uid as string, { dueAt: null }, T(10)), coll }, NOW));
    assert.equal('dueAt' in r, false, coll);
    assert.equal((r.fieldAt as Record<string, string>).dueAt, T(10));
    // An older copy that still has the due time does not bring it back.
    assert.equal(mergeRow(coll, start, r, NOW), null);
  }
});

test('35: rows from 0.9 (no field times): each field (and the set time) takes the row’s updatedAt, else createdAt, else EPOCH (older than anything timed)', () => {
  assert.deepEqual(fieldTimes({ uid: 'a', text: 'x', updatedAt: T(5), createdAt: T(0) }), { text: T(5), createdAt: T(5), setAt: T(5) }, '0.9 wrote whole rows: its set time is its own time too');
  assert.deepEqual(fieldTimes({ uid: 'a', text: 'x', createdAt: T(0) }), { text: T(0), createdAt: T(0), setAt: T(0) });
  assert.deepEqual(fieldTimes({ uid: 'a', text: 'x' }), { text: EPOCH, setAt: EPOCH }, 'no time at all: made at the start');
  assert.deepEqual(fieldTimes({ uid: 'a', text: 'x', deletedAt: null, updatedAt: T(5) }), { text: T(5), setAt: T(5) }, 'a deletedAt with no value is no delete');
  const timed = stampAll({ uid: 'n', kind: 'note', text: 'timed', createdAt: T(0) }, T(10));
  // An untimed 0.9 row never wins against a timed one; a timed one always wins against it.
  assert.equal(mergeRow('reminders', { uid: 'n', kind: 'note', text: 'old' }, timed, NOW), null);
  assert.equal(mergeRow('reminders', timed, { uid: 'n', kind: 'note', text: 'old' }, NOW)!.text, 'timed');
  // A 0.9 row with an updatedAt (section 37, item 8): its set time and every field at that time. Older than the
  // timed set (T10): none of its fields is valid on the timed row, in either direction of the merge.
  const old = { uid: 'n', kind: 'note', text: 'older text', done: true, createdAt: T(0), updatedAt: T(5) };
  assert.equal(mergeRow('reminders', old, timed, NOW), null);
  const m = mergeRow('reminders', timed, old, NOW)!;
  assert.deepEqual([m.text, 'done' in m, (m.fieldAt as Record<string, string>).setAt], ['timed', false, T(10)]);
  // Later than the timed row: the 0.9 row is a whole row made later.
  const later = { ...old, updatedAt: T(20) };
  assert.deepEqual([mergeRow('reminders', later, timed, NOW)!.text, mergeRow('reminders', later, timed, NOW)!.done], ['older text', true]);
  assert.equal(visible(old), true);
  assert.equal(visible({ ...old, deletedAt: T(5) }), false, 'a 0.9 tombstone (deletedAt at its own time)');
  // A write with a time more than five minutes ahead of the clock is never stored.
  const ahead = new Date(NOW + FUTURE_TIME_MS + 60_000).toISOString();
  assert.deepEqual(applyWrite('reminders', timed, patch('n', { text: 'fast clock' }, ahead), NOW), { dropped: 'future' });
});

test('37: an equal time is broken by the value (the larger key-sorted JSON), in a merge and a write alike and in both directions; mergeFields counts what changed and what lost', () => {
  const a = stampAll({ uid: 'n', kind: 'note', text: 'here' }, T(5));
  const b = stampAll({ uid: 'n', kind: 'note', text: 'there' }, T(5));
  assert.equal(mergeRow('reminders', a, b, NOW), null, '"there" > "here": the stored one stays');
  assert.equal(mergeRow('reminders', b, a, NOW)!.text, 'there');
  assert.equal(row(applyWrite('reminders', a, { coll: 'reminders', op: 'set', id: 'n', doc: b }, NOW)).text, 'there');
  assert.deepEqual(applyWrite('reminders', b, { coll: 'reminders', op: 'set', id: 'n', doc: a }, NOW), { dropped: 'older' });
  // `null` and absent are one value; at an equal time a removal ('null') is larger than a text.
  const removed = patch('n', { text: null }, T(5));
  assert.equal('text' in row(applyWrite('reminders', a, removed, NOW)), false);
  // A patch with a done at T6 on a row set at T5: one register changed, the old text (T1) lost.
  const m = mergeFields('reminders', { uid: 'n', text: 'old', done: true, fieldAt: { text: T(1), done: T(6) }, updatedAt: T(6) }, a, NOW);
  assert.deepEqual([m.won, m.lost, m.row.text, m.row.done], [1, 1, 'here', true]);
});

test('35: the pending outbox row (set, merge, an old delete) merges over the stored row field by field', () => {
  const raw = noteAt0();
  const entries = [
    { op: 'set', path: 'root/dev/reminders/n1', data: stampChanged(raw, { ...raw, text: 'waiting' }, T(10)), at: T(10) },
    { op: 'set', path: 'root/dev/reminders/xn1', data: { uid: 'xn1' }, at: T(11) },
  ];
  const pending = pendingRow(entries, 'reminders', 'n1', raw)!;
  assert.equal(pending.text, 'waiting');
  assert.equal(withPending('reminders', raw, pending, NOW)!.text, 'waiting');
  assert.equal(pendingRow([], 'reminders', 'n1', raw), undefined);
  const del = pendingRow([{ op: 'delete', path: 'reminders/n1', at: T(12) }], 'reminders', 'n1', raw)!;
  assert.equal(isDeleted(withPending('reminders', raw, del, NOW)), true);
});

test('E: a patch cannot carry the identity of a reminder, nor anything but the person’s fields of a Briefing item; its times are text', () => {
  assert.equal(patchProblem('reminders', { text: 'x', updatedAt: T(1), fieldAt: { text: T(1) } }), null);
  for (const k of ['kind', 'projectId', 'createdAt', 'deletedAt']) assert.match(patchProblem('reminders', { [k]: 'x' }) ?? '', /cannot change/);
  assert.equal(patchProblem('briefingItems', { status: 'archived', archivedAt: T(1), resolution: 'done', archiveNote: null, updatedAt: T(1) }), null);
  assert.equal(patchProblem('briefingItems', { dueAt: T(1), dueSetByYou: true, dueHistory: [], pushedCount: 1 }), null);
  for (const k of ['title', 'evidence', 'deletedAt']) assert.match(patchProblem('briefingItems', { [k]: 'x' }) ?? '', /person’s fields/);
  assert.match(patchProblem('reminders', { text: 'x', fieldAt: { text: 5 } }) ?? '', /fieldAt/);
  assert.equal(dropReason('garbled', NOW), 'older');
});

test('G: stampWriteTime gives each field of a set or patch with no readable time the write’s updatedAt, else the time of its queue entry; a delete with none the entry’s time; a write whose fields all have times and other calls are left alone', () => {
  const at = '2026-11-30T10:00:00.000Z';
  const t9 = '2026-11-30T09:00:00.000Z';
  assert.deepEqual(stampWriteTime({ coll: 'reminders', op: 'set', id: 'r', doc: { kind: 'note' } }, at), { coll: 'reminders', op: 'set', id: 'r', doc: { kind: 'note', fieldAt: { kind: at, setAt: at }, updatedAt: at } }, 'a set gets its set time');
  assert.deepEqual(stampWriteTime({ coll: 'reminders', op: 'patch', id: 'r', doc: { done: true, updatedAt: 'later' } }, at), { coll: 'reminders', op: 'patch', id: 'r', doc: { done: true, fieldAt: { done: at }, updatedAt: at } });
  assert.deepEqual(stampWriteTime({ coll: 'reminders', op: 'patch', id: 'r', doc: { done: true, updatedAt: t9 } }, at), { coll: 'reminders', op: 'patch', id: 'r', doc: { done: true, fieldAt: { done: t9 }, updatedAt: t9 } }, 'the writer’s own time first');
  assert.deepEqual(stampWriteTime({ coll: 'reminders', op: 'delete', id: 'r' }, at), { coll: 'reminders', op: 'delete', id: 'r', updatedAt: at });
  const timed = { coll: 'reminders', op: 'delete', id: 'r', updatedAt: t9 };
  assert.equal(stampWriteTime(timed, at), timed);
  const setTimed = { coll: 'reminders', op: 'set', id: 'r', doc: { done: true, fieldAt: { done: t9 }, updatedAt: t9 } };
  assert.equal(stampWriteTime(setTimed, at), setTimed);
  const odd = { coll: 'reminders', op: 'merge', id: 'r' };
  assert.equal(stampWriteTime(odd, at), odd);
  assert.equal(stampWriteTime({ coll: 'reminders', op: 'delete', id: 'r' }, '').updatedAt, undefined, 'an entry with no readable time stamps nothing');
});

test('35: stampAll, stampChanged and patchOf: a create stamps every field; an edit only what changed (a removed field too); a patch carries only changed fields, a removed one as null', () => {
  const made = stampAll({ uid: 'x', a: 1, b: 'two', c: undefined }, T(1));
  assert.deepEqual(made, { uid: 'x', a: 1, b: 'two', c: undefined, fieldAt: { a: T(1), b: T(1), setAt: T(1) }, updatedAt: T(1) });
  const next = stampChanged(made, { uid: 'x', a: 1, b: 'three' }, T(2));
  assert.deepEqual(next.fieldAt, { a: T(1), b: T(2), setAt: T(1) }, 'an edit keeps the set time');
  const removed = stampChanged(next, { uid: 'x', b: 'three' }, T(3));
  assert.deepEqual(removed.fieldAt, { a: T(3), b: T(2), setAt: T(1) });
  assert.deepEqual(patchOf(next, { uid: 'x', b: 'four' }, T(4)), { a: null, b: 'four', fieldAt: { a: T(4), b: T(4) }, updatedAt: T(4) });
});

// ── section 36 (review round 21) ─────────────────────────────────────────────

const HOUR_AHEAD = new Date(NOW + 60 * 60_000).toISOString();
const NOW_ISO = new Date(NOW).toISOString();

test('36 M1: a time more than five minutes ahead is never stored: a set of a new note an hour ahead is dropped `future`; a delete at now of the row the receiver does not hold is a tombstone at now; a delete ahead of a row not held is `future` too', () => {
  const ahead = { coll: 'reminders', op: 'set', id: 'n9', doc: stampAll({ projectId: 'p', kind: 'note', text: 'from a fast clock', createdAt: HOUR_AHEAD }, HOUR_AHEAD) };
  assert.deepEqual(applyWrite('reminders', null, ahead, NOW), { dropped: 'future' });
  const tomb = row(applyWrite('reminders', null, { coll: 'reminders', op: 'delete', id: 'n9', updatedAt: NOW_ISO }, NOW));
  assert.equal(tomb.deletedAt, NOW_ISO);
  assert.equal(tomb.updatedAt, NOW_ISO);
  assert.deepEqual(applyWrite('reminders', null, { coll: 'reminders', op: 'delete', id: 'n9', updatedAt: HOUR_AHEAD }, NOW), { dropped: 'future' });
  // A patch with an ahead time: `future` before `missing` (the sender holds it and sends it again).
  assert.deepEqual(applyWrite('reminders', null, patch('n9', { done: true }, HOUR_AHEAD), NOW), { dropped: 'future' });
  assert.equal(aheadOfClock({ uid: 'x', text: 'y', updatedAt: HOUR_AHEAD }, NOW), true, 'a 0.9 row: its updatedAt');
  assert.equal(aheadOfClock(noteAt0(), NOW), false);
});

test('36 M3 / 37: a patch never brings a hidden row back, whatever its time, and is stored hidden; the round 21 sequence (a delete at T20, a patch at T30) gives the same stored row in both orders, and a tombstone merged with the later patched copy too', () => {
  const del = { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(20) };
  const tomb = row(applyWrite('reminders', noteAt0(), del, NOW));
  for (const at of [T(30), T(50)]) {
    const r = row(applyWrite('reminders', tomb, patch('n1', { text: 'edit' }, at), NOW));
    assert.deepEqual([isDeleted(r), r.text], [true, 'edit']);
  }
  assert.deepEqual(applyWrite('reminders', tomb, patch('n1', { text: 'edit' }, T(10)), NOW), { dropped: 'older' }, 'not later than the delete');
  const later = patch('n1', { done: true }, T(30));
  const deleteFirst = applyAll('reminders', noteAt0(), [del, later])!;
  const patchFirst = applyAll('reminders', noteAt0(), [later, del])!;
  assert.deepEqual(deleteFirst, patchFirst, 'the same stored row in both orders');
  assert.equal(isDeleted(deleteFirst), true);
  const patched = row(applyWrite('reminders', noteAt0(), later, NOW));
  const ab = mergeRow('reminders', patched, tomb, NOW) ?? tomb;
  const ba = mergeRow('reminders', tomb, patched, NOW) ?? patched;
  assert.deepEqual(ab, ba, 'the two merges leave the same row');
  assert.deepEqual(ab, deleteFirst, 'and the same as the writes');
});

test('36 (after slice R): deleted iff fieldAt.deletedAt ≥ fieldAt.setAt: a set at T1 then a delete at T2 > T1 is deleted, a delete at T1 then a set at T2 is live, each in both arrival orders (the same visible row)', () => {
  const setAt = (at: string): PersonRow => ({ coll: 'reminders', op: 'set', id: 'n1', doc: stampAll({ projectId: 'p', kind: 'note', text: `set at ${at}`, createdAt: T(0) }, at) });
  const delAt = (at: string): PersonRow => ({ coll: 'reminders', op: 'delete', id: 'n1', updatedAt: at });
  /** What a reader sees: nothing for a hidden row, else the fields (no times). */
  const visibleRow = (r: PersonRow | null): PersonRow | null => {
    const v = view(r);
    if (!v) return null;
    const { fieldAt: _f, updatedAt: _u, deletedAt: _d, ...rest } = v;
    return rest;
  };
  for (const start of [noteAt0(), null]) {
    // A set at T10, a delete at T20: deleted, whichever arrives first.
    const a = applyAll('reminders', start, [setAt(T(10)), delAt(T(20))]);
    const b = applyAll('reminders', start, [delAt(T(20)), setAt(T(10))]);
    assert.deepEqual([visibleRow(a), visibleRow(b)], [null, null]);
    // A delete at T10, a set at T20: live with the set's row, whichever arrives first.
    const c = applyAll('reminders', start, [delAt(T(10)), setAt(T(20))])!;
    const d = applyAll('reminders', start, [setAt(T(20)), delAt(T(10))])!;
    assert.equal(visibleRow(c)?.text, `set at ${T(20)}`);
    assert.deepEqual(c, d, 'the same stored row');
    assert.equal((d.fieldAt as Record<string, string>).deletedAt, undefined, 'a delete older than the set is not kept (section 37: it can never hide the row)');
    assert.equal((c.fieldAt as Record<string, string>).setAt, T(20));
  }
  // A set at the delete's very time: deleted (≥).
  assert.equal(isDeleted(applyAll('reminders', noteAt0(), [setAt(T(20)), delAt(T(20))])), true);
  // A merge takes setAt and deletedAt as fields (the later time wins), in both directions.
  const tomb = row(applyWrite('reminders', noteAt0(), delAt(T(20)), NOW));
  const remade = row(applyWrite('reminders', noteAt0(), setAt(T(30)), NOW));
  assert.equal(isDeleted(mergeRow('reminders', remade, tomb, NOW)), false);
  assert.equal(isDeleted(mergeRow('reminders', tomb, remade, NOW) ?? remade), false);
  const early = row(applyWrite('reminders', noteAt0(), setAt(T(10)), NOW));
  assert.equal(isDeleted(mergeRow('reminders', early, tomb, NOW) ?? tomb), true);
  assert.equal(isDeleted(mergeRow('reminders', tomb, early, NOW)), true);
  // A set that carries no setAt gets its latest field time; stampAll stamps one.
  const plain = row(applyWrite('reminders', null, { coll: 'reminders', op: 'set', id: 'n2', doc: { projectId: 'p', kind: 'note', text: 'x', createdAt: T(0), fieldAt: { projectId: T(5), kind: T(5), text: T(7), createdAt: T(5) }, updatedAt: T(7) } }, NOW));
  assert.equal((plain.fieldAt as Record<string, string>).setAt, T(7));
  // A tombstone sent as a set (an old master's item delete) is a delete: it moves no set time.
  const itemTomb = { coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', deletedAt: T(20), fieldAt: { deletedAt: T(20) }, updatedAt: T(20) } };
  const gone = row(applyWrite('briefingItems', item(), itemTomb, NOW));
  assert.equal(isDeleted(gone), true);
  assert.equal((gone.fieldAt as Record<string, string>).setAt, T(0));
  assert.deepEqual(applyWrite('briefingItems', stampAll({ ...item(), title: 'again' }, T(30)), itemTomb, NOW), { dropped: 'older' }, 'an item made again after the delete stays: the older delete changes nothing');
});

test('37, item 8: rows from 0.9 take their set time and every field at their updatedAt; a row with field times but no set time is hidden (patches with no create yet); a row with no time at all is visible unless it carries a deletedAt', () => {
  // 0.9: no field times at all; a deletedAt value at its own time hides it.
  assert.equal(isDeleted({ uid: 'a', kind: 'note', createdAt: T(0), updatedAt: T(5), deletedAt: T(5) }), true);
  assert.equal(isDeleted({ uid: 'a', kind: 'note', createdAt: T(0), updatedAt: T(5) }), false);
  // Field times but no setAt: hidden, whatever its createdAt (no compatibility with earlier branch builds).
  assert.equal(visible({ uid: 'a', text: 'x', createdAt: T(25), fieldAt: { text: T(30), createdAt: T(25) }, updatedAt: T(30) }), false);
  assert.equal(visible({ uid: 'a', fieldAt: { deletedAt: T(20) }, updatedAt: T(30) }), false);
  // No time of any kind.
  assert.deepEqual([visible({ uid: 'a', text: 'x' }), visible({ uid: 'a', deletedAt: 'T' }), visible({ uid: 'a', deletedAt: '' })], [true, false, true]);
  // A 0.9 live row deleted now, and a 0.9 tombstone a later set brings back.
  const old = { uid: 'n1', projectId: 'p', kind: 'note', text: 'old', createdAt: T(0), updatedAt: T(5) };
  assert.equal(isDeleted(row(applyWrite('reminders', old, { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(20) }, NOW))), true);
  const oldTomb = { uid: 'n1', projectId: 'p', kind: 'note', createdAt: T(0), updatedAt: T(25), deletedAt: T(25) };
  const edited = row(applyWrite('reminders', oldTomb, patch('n1', { text: 'edit' }, T(40)), NOW));
  assert.deepEqual([isDeleted(edited), edited.text], [true, 'edit'], 'a patch on the 0.9 tombstone is stored, hidden');
  const back = row(applyWrite('reminders', oldTomb, { coll: 'reminders', op: 'set', id: 'n1', doc: stampAll({ projectId: 'p', kind: 'note', text: 'new', createdAt: T(40) }, T(40)) }, NOW));
  assert.deepEqual([isDeleted(back), back.text], [false, 'new']);
  // A pending outbox delete (an old delete op) over a stamped row.
  assert.equal(isDeleted(withPending('reminders', noteAt0(), pendingRow([{ op: 'delete', path: 'reminders/n1', at: T(12) }], 'reminders', 'n1', noteAt0()), NOW)), true);
});

test('36 (after slice R): the auto-unpause and a new pause on the same pause id: a pause made again after the decision stays (in either order, and through a merge); one made before it is deleted', async () => {
  const pauseAt = (at: string): PersonRow => stampAll({ uid: 'pause:s1', projectId: 'p', kind: 'pause', sessionId: 's1', pausedAt: at, createdAt: at }, at);
  const store = (start: PersonRow | null) => {
    let cur = start as ReminderDoc | null;
    return {
      writer: { getReminder: async () => cur, upsertReminder: async (_p: string, d: ReminderDoc) => void (cur = d) },
      get: () => cur as unknown as PersonRow,
      set: (w: PersonRow) => {
        const r = applyWrite('reminders', cur as unknown as PersonRow, w, NOW);
        if ('row' in r) cur = r.row as unknown as ReminderDoc;
        return r;
      },
    };
  };
  const unpause = (s: ReturnType<typeof store>, at: string) => tombstoneIfStill({ projectId: 'p', writer: s.writer, uid: 'pause:s1', prev: null, at, now: NOW });
  const again = (at: string): PersonRow => ({ coll: 'reminders', op: 'set', id: 'pause:s1', doc: pauseAt(at) });
  // Paused at T0, the unpause decided at T5, then paused again at T10: live.
  const s1 = store(pauseAt(T(0)));
  assert.equal(await unpause(s1, T(5)), 'written');
  assert.equal(isDeleted(s1.get()), true);
  assert.ok('row' in s1.set(again(T(10))));
  assert.equal(isDeleted(s1.get()), false);
  // The new pause (T10) lands before the unpause decided at T5 is written: `newer`, live, the delete's time kept.
  const s2 = store(pauseAt(T(0)));
  s2.set(again(T(10)));
  assert.equal(await unpause(s2, T(5)), 'newer');
  assert.equal(isDeleted(s2.get()), false);
  assert.equal((s2.get().fieldAt as Record<string, string>).deletedAt, undefined, 'the older delete changes nothing');
  assert.deepEqual(s1.get(), s2.get(), 'the same stored row in both orders');
  // The two copies merged either way: live.
  assert.equal(isDeleted(mergeRow('reminders', s1.get(), s2.get(), NOW) ?? s2.get()), false);
  assert.equal(isDeleted(mergeRow('reminders', s2.get(), s1.get(), NOW) ?? s1.get()), false);
  // A pause made at T4, before the decision at T5: the unpause deletes it, in either order.
  const s3 = store(pauseAt(T(0)));
  s3.set(again(T(4)));
  assert.equal(await unpause(s3, T(5)), 'written');
  const s4 = store(pauseAt(T(0)));
  assert.equal(await unpause(s4, T(5)), 'written');
  assert.ok('row' in s4.set(again(T(4))), 'stored (its set time moves), hidden');
  assert.deepEqual([isDeleted(s3.get()), isDeleted(s4.get())], [true, true]);
  assert.deepEqual(s3.get(), s4.get(), 'the same stored row in both orders');
});

test('36 L1: null and absent are the same value: in sameValue, in an equal-time merge (each side keeps nothing of its own), in patchOf and stampChanged alike; a removed field is stored absent with its time kept', () => {
  assert.equal(sameValue(null, undefined), true);
  assert.equal(sameValue({ a: 1, b: null }, { a: 1 }), true);
  assert.equal(sameValue({ a: 1, b: null }, { a: 1, b: 2 }), false);
  const a = stampAll({ uid: 'n', kind: 'note', text: 'x', lastFiredAt: null }, T(5));
  const b = stampAll({ uid: 'n', kind: 'note', text: 'x' }, T(5));
  const bTimed = { ...b, fieldAt: { ...(b.fieldAt as Record<string, string>), lastFiredAt: T(5) } };
  assert.equal(mergeRow('reminders', a, bTimed, NOW), null);
  assert.equal(mergeRow('reminders', bTimed, a, NOW), null);
  // patchOf and stampChanged agree: null → absent is no change for either.
  assert.deepEqual(patchOf(a, b, T(6)), {});
  assert.deepEqual(stampChanged(a, b, T(6)).fieldAt, a.fieldAt);
  // A field removed by a patch is absent, not null, and its time stays.
  const r = row(applyWrite('reminders', noteAt0(), patch('n1', { done: null }, T(10)), NOW));
  assert.equal('done' in r, false);
  assert.equal((r.fieldAt as Record<string, string>).done, T(10));
});

test('36 L3 / 37: a set removes what it does not carry by its time alone: re-pasting a Slack note with a blank due clears the old due, in both orders with a due patch older than it; a due patch later than the re-paste stays, in both orders', () => {
  const first = stampAll({ uid: 'note:slack:C1:1', projectId: 'p', kind: 'note', section: 'slack', text: 'msg', dueAt: T(600), lastFiredAt: null, cleared: false, createdAt: T(0) }, T(0));
  const again = { coll: 'reminders', op: 'set', id: 'note:slack:C1:1', doc: stampAll({ projectId: 'p', kind: 'note', section: 'slack', text: 'msg', lastFiredAt: null, cleared: false, createdAt: T(10) }, T(10)) };
  const r = row(applyWrite('reminders', first, again, NOW));
  assert.equal('dueAt' in r, false, 'the blank due cleared the old one');
  assert.equal((r.fieldAt as Record<string, string>).dueAt, undefined, 'pruned with its time: older than the set');
  assert.equal(mergeRow('reminders', first, r, NOW), null, 'an older copy with the due does not bring it back');
  const earlier = patch('note:slack:C1:1', { dueAt: T(700) }, T(5));
  assert.deepEqual(applyAll('reminders', first, [earlier, again]), applyAll('reminders', first, [again, earlier]));
  assert.equal('dueAt' in applyAll('reminders', first, [earlier, again])!, false);
  // A due set after the re-paste's time is not removed by it, in either order.
  const later = patch('note:slack:C1:1', { dueAt: T(900) }, T(20));
  assert.deepEqual(applyAll('reminders', first, [later, again]), applyAll('reminders', first, [again, later]));
  assert.equal(applyAll('reminders', first, [later, again])!.dueAt, T(900));
});

test('36 L2: pushedCount is derived from dueHistory: the person’s entries (by you) that moved the due later; a run’s entries and earlier moves do not count; an older row with no history keeps its stored count', () => {
  const h = (by: string, from: string | null, to: string): PersonRow => ({ at: T(1), from, to, by });
  assert.equal(pushedCountOf({ dueHistory: [h('master', null, T(60)), h('you', T(60), T(120)), h('you', T(120), T(90)), h('master', T(90), T(200)), h('you', T(90), T(300))] }), 2);
  assert.equal(pushedCountOf({ dueHistory: [], pushedCount: 4 }), 0, 'a history, however short, is what counts');
  assert.equal(pushedCountOf({ pushedCount: 3 }), 3);
  assert.equal(pushedCountOf({}), 0);
});

test('counts: live rows and tombstones are shown apart', () => {
  assert.equal(countWithDeleted(5, 0), '5');
  assert.equal(countWithDeleted(5, 2), '5 (3 live, 2 deleted)');
  assert.equal(countWithDeleted(0, 0), '0');
});

// ── section 37: one model in which every write commutes ──────────────────────

/** A seeded random (mulberry32): the same cases on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every order of a list (n ≤ 5), else `limit` shuffles of it besides the list as given. */
function orders<T>(xs: readonly T[], rnd: () => number, limit = 60): T[][] {
  if (xs.length <= 5) {
    if (xs.length <= 1) return [[...xs]];
    const out: T[][] = [];
    xs.forEach((x, i) => {
      for (const rest of orders([...xs.slice(0, i), ...xs.slice(i + 1)], rnd)) out.push([x, ...rest]);
    });
    return out;
  }
  const out: T[][] = [[...xs]];
  for (let k = 0; k < limit; k++) {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    out.push(a);
  }
  return out;
}

/** A row with explicit field times (a handed-over row, or a set that carries no set time when `setAt` is undefined). */
function timedDoc(fields: PersonRow, at: (k: string) => string, setAt?: string): PersonRow {
  const times: Record<string, string> = {};
  for (const k of Object.keys(fields)) if (fields[k] !== undefined) times[k] = at(k);
  if (setAt) times.setAt = setAt;
  return { ...fields, fieldAt: times, updatedAt: Object.values(times).sort().pop() };
}

/** Random writes on one reminder (`n1`): sets (stamped, with their own set time and field times, or with field times and no set time), patches and deletes, from small pools of times and values so that ties are common. */
function reminderWrites(rnd: () => number, n: number): PersonRow[] {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const t = (): string => T(Math.floor(rnd() * 9));
  const out: PersonRow[] = [];
  for (let i = 0; i < n; i++) {
    const kind = pick(['set', 'setOwn', 'setNoSetAt', 'patch', 'patch', 'delete'] as const);
    const content = (): PersonRow => {
      const f: PersonRow = { projectId: 'p', kind: 'note', createdAt: T(0) };
      if (rnd() < 0.8) f.text = pick(['a', 'b', 'c']);
      if (rnd() < 0.5) f.done = rnd() < 0.5;
      if (rnd() < 0.5) f.dueAt = pick([T(100), T(200)]);
      return f;
    };
    if (kind === 'set') out.push({ coll: 'reminders', op: 'set', id: 'n1', doc: stampAll(content(), t()) });
    else if (kind === 'setOwn') out.push({ coll: 'reminders', op: 'set', id: 'n1', doc: timedDoc(content(), () => t(), t()) });
    else if (kind === 'setNoSetAt') out.push({ coll: 'reminders', op: 'set', id: 'n1', doc: timedDoc(content(), () => t()) });
    else if (kind === 'patch') {
      const f: PersonRow = {};
      for (const k of ['text', 'done', 'dueAt', 'lastFiredAt']) if (rnd() < 0.4) f[k] = k === 'text' ? pick(['a', 'b', null]) : k === 'done' ? rnd() < 0.5 : pick([T(100), T(300), null]);
      if (Object.keys(f).length === 0) f.text = pick(['a', 'b']);
      out.push(patch('n1', f, t()));
    } else out.push({ coll: 'reminders', op: 'delete', id: 'n1', updatedAt: t() });
  }
  return out;
}

/** Random writes on one Briefing item (`i1`): a run's create (stamped, or handed over with its own times), a run's due or title change, a person's push (dueAt with dueSetByYou: true) or archive, and an old master's tombstone set. */
function itemWrites(rnd: () => number, n: number): PersonRow[] {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const t = (): string => T(Math.floor(rnd() * 9));
  const out: PersonRow[] = [];
  for (let i = 0; i < n; i++) {
    const kind = pick(['create', 'createOwn', 'runDue', 'runTitle', 'push', 'push', 'archive', 'tombstone'] as const);
    const at = t();
    const due = pick([T(600), T(700), T(900)]);
    if (kind === 'create' || kind === 'createOwn') {
      const doc = { ...item(), title: pick(['Look', 'Read']), dueAt: due, dueHistory: [{ at, from: null, to: due, by: 'master' }] } as PersonRow;
      delete doc.fieldAt;
      delete doc.updatedAt;
      delete doc.uid;
      out.push({ coll: 'briefingItems', op: 'set', id: 'i1', doc: kind === 'create' ? stampAll(doc, at) : timedDoc(doc, () => t(), at) });
    } else if (kind === 'runDue') out.push(itemPatchOf('i1', { dueAt: due, dueHistory: [{ at, from: null, to: due, by: 'master' }] }, at));
    else if (kind === 'runTitle') out.push(itemPatchOf('i1', { title: pick(['Look', 'Read', 'Reply']) }, at));
    else if (kind === 'push') out.push(itemPatchOf('i1', { dueAt: due, dueSetByYou: true, dueHistory: [{ at, from: T(600), to: due, by: 'you' }] }, at));
    else if (kind === 'archive') out.push(itemPatchOf('i1', { status: 'archived', archivedAt: at, resolution: pick(['done', 'wont-do']) }, at));
    else out.push({ coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', deletedAt: at, fieldAt: { deletedAt: at }, updatedAt: at } });
  }
  return out;
}

/** The commutativity check of one case: every order of `writes` from `start` leaves the same stored row and the same visible row. */
function sameInEveryOrder(coll: string, start: PersonRow | null, writes: PersonRow[], rnd: () => number, label: string): number {
  const all = orders(writes, rnd);
  const first = applyAll(coll, start, all[0]);
  for (const o of all.slice(1)) {
    const r = applyAll(coll, start, o);
    assert.deepEqual(r, first, `${label}: the stored row\n${JSON.stringify(o, null, 1)}`);
    assert.deepEqual(view(r), view(first), `${label}: the visible row`);
  }
  return all.length;
}

const CASES = { reminders: 300, briefingItems: 300 };

test(`37: every write commutes: ${CASES.reminders} random cases on a reminder and ${CASES.briefingItems} on a Briefing item, 2 to 6 writes each, every order (or 60 shuffles of 6) leaves the same stored row and the same visible row`, () => {
  const rnd = seeded(37);
  let runs = 0;
  for (let c = 0; c < CASES.reminders; c++) {
    const writes = reminderWrites(rnd, 2 + Math.floor(rnd() * 5));
    runs += sameInEveryOrder('reminders', rnd() < 0.3 ? noteAt0() : null, writes, rnd, `reminder case ${c}`);
  }
  for (let c = 0; c < CASES.briefingItems; c++) {
    const writes = itemWrites(rnd, 2 + Math.floor(rnd() * 5));
    runs += sameInEveryOrder('briefingItems', rnd() < 0.3 ? item() : null, writes, rnd, `item case ${c}`);
  }
  assert.ok(runs > 10_000, `orders applied: ${runs}`);
});

test('37: merges are commutative, idempotent and associative, and merging copies that each took some of the writes gives the row that took them all', () => {
  const rnd = seeded(2237);
  const J = (coll: string, a: PersonRow, b: PersonRow): PersonRow => mergeFields(coll, a, b, NOW).row;
  for (let c = 0; c < 300; c++) {
    const coll = c % 2 ? 'briefingItems' : 'reminders';
    const writes = coll === 'reminders' ? reminderWrites(rnd, 6) : itemWrites(rnd, 6);
    const copies = [writes.slice(0, 2), writes.slice(2, 4), writes.slice(4)].map((ws) => applyAll(coll, null, ws) ?? { uid: coll === 'reminders' ? 'n1' : 'i1' });
    const [a, b, d] = copies;
    assert.deepEqual(J(coll, a, b), J(coll, b, a), `commutative, case ${c}`);
    assert.deepEqual(J(coll, a, J(coll, a, b)), J(coll, a, b), `idempotent, case ${c}`);
    assert.deepEqual(J(coll, a, a), a, `a copy merged with itself, case ${c}`);
    assert.deepEqual(J(coll, a, J(coll, b, d)), J(coll, J(coll, a, b), d), `associative, case ${c}`);
    const allWrites = applyAll(coll, null, writes);
    if (allWrites) assert.deepEqual(J(coll, J(coll, a, b), d), allWrites, `the merge of the copies is the row that took every write, case ${c}`);
  }
});

test('37: round 22 H1 probes: a whole-row set (the Slack re-paste, a pause made again, an old master’s handed-over set) gives the same row whichever arrives first, a patch older than it gone, one later kept', () => {
  // The re-paste at T10 carries no due and no done; a patch at T5 sets done, one at T15 sets the due.
  const repaste = { coll: 'reminders', op: 'set', id: 'n1', doc: stampAll({ projectId: 'p', kind: 'note', text: 'msg', createdAt: T(10) }, T(10)) };
  const p5 = patch('n1', { done: true }, T(5));
  const p15 = patch('n1', { dueAt: T(900) }, T(15));
  const rows = orders([repaste, p5, p15], seeded(1)).map((o) => applyAll('reminders', noteAt0(), o));
  for (const r of rows) assert.deepEqual(r, rows[0]);
  assert.deepEqual([rows[0]!.text, 'done' in rows[0]!, rows[0]!.dueAt], ['msg', false, T(900)]);
  // A pause made again at T10 after one at T0 that a patch at T5 touched: the same.
  const pause = (at: string): PersonRow => ({ coll: 'reminders', op: 'set', id: 'pause:s', doc: stampAll({ projectId: 'p', kind: 'pause', sessionId: 's', pausedAt: at, createdAt: at }, at) });
  const lastFired = patch('pause:s', { lastFiredAt: T(5) }, T(5));
  const a = applyAll('reminders', null, [pause(T(0)), lastFired, pause(T(10))]);
  const b = applyAll('reminders', null, [pause(T(0)), pause(T(10)), lastFired]);
  assert.deepEqual(a, b);
  assert.equal('lastFiredAt' in a!, false);
  // The hand-over: the old master's whole row (its own setAt T0 and its patch of done at T5) against the new master's row with a text patch at T7.
  const handed = { coll: 'reminders', op: 'set', id: 'n1', doc: timedDoc({ projectId: 'p', kind: 'note', text: 'first', done: true, dueAt: T(600), createdAt: T(0) }, (k) => (k === 'done' ? T(5) : T(0)), T(0)) };
  const textPatch = patch('n1', { text: 'from the new master' }, T(7));
  const x = applyAll('reminders', noteAt0(), [handed, textPatch])!;
  const y = applyAll('reminders', noteAt0(), [textPatch, handed])!;
  assert.deepEqual(x, y);
  assert.deepEqual([x.text, x.done, (x.fieldAt as Record<string, string>).setAt], ['from the new master', true, T(0)], 'merged field by field: both changes kept');
});

test('37: round 22 H2 probe: a patch on a tombstone is stored, so a later set brings the row back with the same text in every order; round 21 M3: an edit later than a delete leaves the row hidden in every order', () => {
  const del = { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(20) };
  const edit = patch('n1', { text: 'edited at T30' }, T(30));
  const remade = { coll: 'reminders', op: 'set', id: 'n1', doc: stampAll({ projectId: 'p', kind: 'note', text: 'remade at T25', createdAt: T(25) }, T(25)) };
  const rows = orders([del, edit, remade], seeded(2)).map((o) => applyAll('reminders', noteAt0(), o));
  for (const r of rows) assert.deepEqual(r, rows[0]);
  assert.deepEqual([visible(rows[0]), rows[0]!.text], [true, 'edited at T30']);
  const m3 = orders([del, patch('n1', { done: true }, T(30))], seeded(3)).map((o) => applyAll('reminders', noteAt0(), o));
  assert.deepEqual(m3[0], m3[1]);
  assert.equal(view(m3[0]), null, 'no blank note comes back');
});

test('37: a patch on a row not created yet is stored, hidden, and the create joins it (kept when later than the create, gone when older)', () => {
  const early = row(applyWrite('reminders', null, patch('n9', { done: true }, T(5)), NOW));
  assert.deepEqual([visible(early), early.done], [false, true]);
  const create = (at: string): PersonRow => ({ coll: 'reminders', op: 'set', id: 'n9', doc: stampAll({ projectId: 'p', kind: 'note', text: 'x', createdAt: at }, at) });
  assert.equal(row(applyWrite('reminders', early, create(T(3)), NOW)).done, true, 'a patch later than the create is kept');
  assert.equal('done' in row(applyWrite('reminders', early, create(T(8)), NOW)), false, 'a patch older than the create is not valid');
  assert.deepEqual(applyAll('reminders', null, [patch('n9', { done: true }, T(5)), create(T(3))]), applyAll('reminders', null, [create(T(3)), patch('n9', { done: true }, T(5))]));
});

test('37: validFields and view: readers never see a field older than the set time, nor a hidden row; the row itself when every field is valid', () => {
  const stale = { uid: 'n', projectId: 'p', kind: 'note', text: 'new', done: true, fieldAt: { projectId: T(0), kind: T(0), text: T(10), done: T(5), setAt: T(10) }, updatedAt: T(10) };
  assert.deepEqual(validFields(stale), { uid: 'n', projectId: 'p', kind: 'note', text: 'new', fieldAt: { projectId: T(0), kind: T(0), text: T(10), setAt: T(10) }, updatedAt: T(10) }, 'done (T5) is older than the set (T10); what names the row stays');
  const ok = noteAt0();
  assert.equal(validFields(ok), ok);
  assert.equal(view(ok), ok);
  assert.equal(view(row(applyWrite('reminders', ok, { coll: 'reminders', op: 'delete', id: 'n1', updatedAt: T(5) }, NOW))), null);
  assert.deepEqual(liveRows([stale, ok]), [validFields(stale), ok]);
  assert.equal(view(null), null);
});

test('37, item 6: stamps from one clock are strictly increasing: two stamps in the same millisecond, and a clock that went back, come out in order', () => {
  const c = new StampClock();
  assert.equal(c.next(NOW), new Date(NOW).toISOString());
  assert.equal(c.next(NOW), new Date(NOW + 1).toISOString(), 'the same millisecond: the last + 1 ms');
  assert.equal(c.next(NOW - 5_000), new Date(NOW + 2).toISOString(), 'a clock that went back');
  assert.equal(c.next(NOW + 10), new Date(NOW + 10).toISOString());
  const a = stamp();
  const b = stamp();
  assert.ok(Date.parse(b) > Date.parse(a), 'the process clock');
  // Two edits of one note made in the same millisecond keep their order through the field rule.
  const d = new StampClock();
  const first = patch('n1', { text: 'first' }, d.next(NOW - 60_000));
  const second = patch('n1', { text: 'second' }, d.next(NOW - 60_000));
  assert.equal(applyAll('reminders', noteAt0(), [first, second])!.text, 'second');
  assert.equal(applyAll('reminders', noteAt0(), [second, first])!.text, 'second');
});

test('37, item 7: the pushed due wins its group against a run’s due whatever the times and the order; two pushes: the later; dueHistory is the union; a run’s create after the push does not reset it', () => {
  const push = (at: string, due: string): PersonRow => itemPatchOf('i1', { dueAt: due, dueSetByYou: true, dueHistory: [{ at, from: T(600), to: due, by: 'you' }] }, at);
  const runDue = (at: string, due: string): PersonRow => itemPatchOf('i1', { dueAt: due, dueHistory: [{ at, from: T(600), to: due, by: 'master' }] }, at);
  const recreate = { coll: 'briefingItems', op: 'set', id: 'i1', doc: stampAll({ ...item(), uid: undefined, fieldAt: undefined, updatedAt: undefined, dueAt: T(650) }, T(30)) };
  const writes = [push(T(10), T(900)), runDue(T(20), T(300)), push(T(15), T(1200)), recreate];
  const rows = orders(writes, seeded(4)).map((o) => applyAll('briefingItems', item(), o)!);
  for (const r of rows) assert.deepEqual(r, rows[0]);
  assert.deepEqual([rows[0].dueAt, rows[0].dueSetByYou], [T(1200), true], 'the later push');
  assert.equal((rows[0].dueHistory as unknown[]).length, 4, 'the first entry and the three changes (the re-create carries the first again)');
  assert.equal(pushedCountOf(rows[0] as { dueHistory?: unknown }), 2);
});

test('37: a handed-over set with its own fieldAt.setAt merges field by field (its older fields lose to the stored later ones, its later ones win); a set with field times and no set time takes its latest field time', () => {
  const stored = row(applyWrite('reminders', noteAt0(), patch('n1', { text: 'stored at T20' }, T(20)), NOW));
  const handed = { coll: 'reminders', op: 'set', id: 'n1', doc: timedDoc({ projectId: 'p', kind: 'note', text: 'handed T10', done: true, createdAt: T(0) }, (k) => (k === 'text' ? T(10) : k === 'done' ? T(25) : T(0)), T(0)) };
  const r = row(applyWrite('reminders', stored, handed, NOW));
  assert.deepEqual([r.text, r.done, (r.fieldAt as Record<string, string>).setAt], ['stored at T20', true, T(0)]);
  const noSetAt = { ...handed, doc: timedDoc({ projectId: 'p', kind: 'note', text: 'whole', createdAt: T(0) }, (k) => (k === 'text' ? T(30) : T(0))) };
  const w = row(applyWrite('reminders', stored, noSetAt, NOW));
  assert.deepEqual([w.text, 'dueAt' in w, 'done' in w, (w.fieldAt as Record<string, string>).setAt], ['whole', false, false, T(30)], 'set at its latest field time: every field older than it goes');
});

test('37 L3: withIdentity gives a reminder with no project this device’s and one with no kind the kind its id says, with no time (any timed value wins); other rows are left alone', () => {
  const tomb = row(applyWrite('reminders', null, { coll: 'reminders', op: 'delete', id: 'pause:s1', updatedAt: T(5) }, NOW));
  const filled = withIdentity('reminders', tomb, 'proj');
  assert.deepEqual([filled.projectId, filled.kind, (filled.fieldAt as Record<string, string>).projectId], ['proj', 'pause', undefined]);
  assert.equal(withIdentity('reminders', noteAt0(), 'other').projectId, 'p');
  const it = item();
  assert.equal(withIdentity('briefingItems', it, 'proj'), it);
  // A later set's timed project wins over the filled one.
  const set = { coll: 'reminders', op: 'set', id: 'pause:s1', doc: stampAll({ projectId: 'p2', kind: 'pause', sessionId: 's1', createdAt: T(9) }, T(9)) };
  assert.equal(row(applyWrite('reminders', filled, set, NOW)).projectId, 'p2');
});

test('37 M1: the auto-unpause lays the master’s own pending outbox row over the stored one before it decides: a pause made again and waiting in the outbox stays; without it, the stored row alone would be hidden', async () => {
  const pauseAt = (at: string): ReminderDoc => stampAll({ uid: 'pause:s1', projectId: 'p', kind: 'pause', sessionId: 's1', pausedAt: at, createdAt: at }, at) as unknown as ReminderDoc;
  const mk = () => {
    let cur: ReminderDoc | null = pauseAt(T(0));
    const writes: ReminderDoc[] = [];
    return { writer: { getReminder: async () => cur, upsertReminder: async (_p: string, d: ReminderDoc) => void writes.push((cur = d)) }, writes, get: () => cur };
  };
  // Paused again at T10; the write waits in the outbox (Firestore, offline) when the unpause decided at T5 runs.
  const waiting = [{ op: 'set', path: 'ksFlowDevices/A/reminders/pause:s1', data: pauseAt(T(10)) as unknown as PersonRow, at: T(10) }];
  const pending = (uid: string): PersonRow | undefined => pendingRow(waiting, 'reminders', uid, null);
  const s = mk();
  assert.equal(await tombstoneIfStill({ projectId: 'p', writer: s.writer, uid: 'pause:s1', prev: null, at: T(5), now: NOW, pending }), 'newer');
  assert.equal(s.writes.length, 0, 'nothing written: the delete is older than the waiting pause');
  const bare = mk();
  assert.equal(await tombstoneIfStill({ projectId: 'p', writer: bare.writer, uid: 'pause:s1', prev: null, at: T(5), now: NOW }), 'written', 'the stored row alone loses to the delete');
  // A delete waiting in the outbox: the row is hidden already; the later unpause time is still written.
  const gone = mk();
  const waitingDelete = [{ op: 'delete', path: 'reminders/pause:s1', at: T(3) }];
  assert.equal(await tombstoneIfStill({ projectId: 'p', writer: gone.writer, uid: 'pause:s1', prev: null, at: T(5), now: NOW, pending: (uid) => pendingRow(waitingDelete, 'reminders', uid, null) }), 'deleted');
  assert.equal((gone.get()!.fieldAt as Record<string, string>).deletedAt, T(5));
  // No stored row, only the waiting pause: it is laid over nothing and decides the same.
  const none = { writer: { getReminder: async () => null, upsertReminder: async () => assert.fail('nothing to write') } };
  assert.equal(await tombstoneIfStill({ projectId: 'p', writer: none.writer, uid: 'pause:s1', prev: null, at: T(5), now: NOW, pending }), 'newer');
});
