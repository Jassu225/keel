import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createMemoryProvider } from '../db/providers/memory.js';
import type { BriefingItemDoc, DeviceCommandDoc, ReminderDoc } from '../db/types.js';
import type { Link } from './links.js';
import { personDigest } from '../person-digest.js';
import { rowsDigest } from '../person-pull.js';
import { applyPersonWrite, buildOps, checkCommandDoc, checkPersonDoc, exportDigest, type OpsDeps, personAccess, releaseCardIn } from './ops.js';
import { type Doc, PeerError } from './protocol.js';
import { isDeleted, stampChanged } from '../person-rows.js';

const FROM = { deviceId: 'dev-b', name: 'Mac B', address: 'http://x', tokenOut: 't', tokenIn: 't', linkedAt: '' } as Link;

function deps(over: Partial<OpsDeps> = {}): OpsDeps & { seen: string[] } {
  const seen: string[] = [];
  const log = seen;
  return {
    seen,
    self: () => ({ deviceId: 'dev-a', name: 'Mac A', version: '2.0.0' }),
    isMaster: () => true,
    addCommand: async () => true,
    commandPosted: (doc, added) => void log.push(`posted ${doc.uid} ${added}`),
    masterRequest: async (req) => void log.push(`master ${req.uid} ${req.from}`),
    personWrite: async (coll, op, id) => void log.push(`write ${coll} ${op} ${id}`),
    personGet: async () => null,
    personRaw: async () => null,
    setName: (n) => void log.push(`name ${n}`),
    setLabel: (l) => void log.push(`label ${l}`),
    devices: () => [{ deviceId: 'dev-a', label: 'A' }, { deviceId: 'dev-b', label: 'B' }],
    cardInUse: () => null,
    releaseCard: async (u, by) => void log.push(`release ${u} ${by}`),
    ...over,
  };
}

async function code(p: Promise<unknown> | unknown): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof PeerError ? e.code : `not a PeerError: ${(e as Error).message}`;
  }
  return 'no error';
}

const cmd = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  uid: 'c1',
  to: 'dev-a',
  from: { deviceId: 'dev-b', by: 'ks-master' },
  command: 'start-ticket',
  args: { ticket: 'KAR-1' },
  createdAt: '2026-11-29T10:00:00.000Z',
  status: 'queued',
  ...over,
});

test('checkCommandDoc: a whole, plain command for this device; it always starts queued', () => {
  const doc = checkCommandDoc(cmd({ status: 'ok', extra: 'dropped' }), 'dev-a');
  assert.deepEqual(doc, { uid: 'c1', to: 'dev-a', from: { deviceId: 'dev-b', by: 'ks-master' }, command: 'start-ticket', args: { ticket: 'KAR-1' }, note: null, createdAt: '2026-11-29T10:00:00.000Z', status: 'queued' } satisfies DeviceCommandDoc);
  for (const bad of [cmd({ to: 'dev-c' }), cmd({ uid: '../x' }), cmd({ command: 'sh' }), cmd({ from: 'me' }), cmd({ createdAt: 'never' }), cmd({ args: 'x' }), cmd({ status: 'weird' }), null]) {
    assert.throws(() => checkCommandDoc(bad, 'dev-a'), (e: unknown) => e instanceof PeerError && e.code === 'bad_request');
  }
});

test('checkPersonDoc: a reminder needs its kind, an item its status and key; uid is the id', () => {
  assert.deepEqual(checkPersonDoc('reminders', 'r1', { kind: 'note', createdAt: 'T' }), { kind: 'note', createdAt: 'T', uid: 'r1' });
  assert.throws(() => checkPersonDoc('reminders', 'r1', { kind: 'other', createdAt: 'T' }));
  assert.throws(() => checkPersonDoc('reminders', 'r1', { uid: 'r2', kind: 'note', createdAt: 'T' }));
  assert.deepEqual(checkPersonDoc('briefingItems', 'i1', { status: 'open', key: 'k' }), { status: 'open', key: 'k', uid: 'i1' });
  assert.throws(() => checkPersonDoc('briefingItems', 'i1', { status: 'open' }));
});

test('person.write of a reminder keeps the updatedAt its writer set (one ahead of the master’s clock is dropped as future and never stored, section 36, M1); with none, or one that cannot be read (an older Mac), the master stamps its own time at apply time; an item with none is stamped the same way', async () => {
  const docs: Array<[string, Doc | null]> = [];
  const d = deps({ personWrite: async (coll, _op, id, doc) => void docs.push([`${coll}/${id}`, doc]) });
  const ops = buildOps(d, { now: () => Date.parse('2026-11-30T12:00:00.000Z') });
  const set = (id: string, doc: Doc): Promise<unknown> => ops['person.write'](FROM, { coll: 'reminders', op: 'set', id, doc });
  await set('r1', { kind: 'note', createdAt: 'T', updatedAt: '2026-11-30T09:15:00.000Z' });
  await set('r2', { kind: 'note', createdAt: 'T', updatedAt: '2026-12-31T00:00:00.000Z' });
  await set('r3', { kind: 'note', createdAt: 'T' });
  await set('r4', { kind: 'note', createdAt: 'T', updatedAt: 'yesterday' });
  await ops['person.write'](FROM, { coll: 'briefingItems', op: 'set', id: 'i1', doc: { status: 'open', key: 'k' } });
  const by = Object.fromEntries(docs.map(([k, v]) => [k, v?.updatedAt]));
  assert.deepEqual(by, {
    'reminders/r1': '2026-11-30T09:15:00.000Z',
    'reminders/r3': '2026-11-30T12:00:00.000Z',
    'reminders/r4': '2026-11-30T12:00:00.000Z',
    'briefingItems/i1': '2026-11-30T12:00:00.000Z',
  });
});

test('ops: ping and command.post', async () => {
  const d = deps({ addCommand: async (doc) => doc.uid === 'c1' });
  const ops = buildOps(d);
  assert.deepEqual(await ops.ping(FROM, {}), { version: '2.0.0', name: 'Mac A' });
  assert.deepEqual(await ops['command.post'](FROM, { doc: cmd() as Doc }), { uid: 'c1', added: true });
  assert.deepEqual(await ops['command.post'](FROM, { doc: cmd({ uid: 'c2' }) as Doc }), { uid: 'c2', added: false });
  assert.deepEqual(d.seen, ['posted c1 true', 'posted c2 false']);
});

test('ops: master.request and person.* only on the master device', async () => {
  let master = false;
  const d = deps({ isMaster: () => master });
  const ops = buildOps(d);
  const req = { uid: 'm1', trigger: 'button', from: 'someone-else', createdAt: 'T' };
  assert.equal(await code(ops['master.request'](FROM, req)), 'not_master');
  assert.equal(await code(ops['person.write'](FROM, { coll: 'reminders', op: 'delete', id: 'r1' })), 'not_master');
  assert.equal(await code(ops['person.get'](FROM, { coll: 'reminders', id: 'r1' })), 'not_master');
  master = true;
  await ops['master.request'](FROM, req);
  assert.equal(await code(ops['master.request'](FROM, { ...req, trigger: 'nuke' })), 'bad_request');
  await ops['person.write'](FROM, { coll: 'reminders', op: 'delete', id: 'r1' });
  assert.equal(await code(ops['person.write'](FROM, { coll: 'reminders', op: 'set', id: 'a/b', doc: {} })), 'bad_request');
  assert.equal(await code(ops['person.write'](FROM, { coll: 'reminders', op: 'merge', id: 'r1' })), 'bad_request');
  assert.deepEqual(await ops['person.get'](FROM, { coll: 'briefingItems', id: 'i1' }), { doc: null });
  assert.deepEqual(d.seen, ['master m1 dev-b', 'write reminders delete r1']);
});

test('ops: person.write answers 503 busy while this device takes the notes over; person.get and person.export still answer', async () => {
  let taking: string | null = 'Taking over the notes and Briefing from Mac B…';
  const d = deps({ takingOver: () => taking, personExport: async () => [{ uid: 'r1' }] });
  const ops = buildOps(d);
  const refused = await ops['person.write'](FROM, { coll: 'reminders', op: 'set', id: 'r1', doc: { kind: 'note', createdAt: 'T' } }).catch((e: unknown) => e);
  assert.ok(refused instanceof PeerError);
  assert.equal(refused.code, 'busy');
  assert.equal(refused.status, 503);
  assert.equal(refused.message, 'this Mac is taking over the notes and Briefing; the change waits and is sent again');
  // A delete is refused the same way, and nothing reached the store.
  assert.equal(await code(ops['person.write'](FROM, { coll: 'reminders', op: 'delete', id: 'r1' })), 'busy');
  assert.deepEqual(d.seen, []);
  // The reads answer.
  assert.deepEqual(await ops['person.get'](FROM, { coll: 'reminders', id: 'r1' }), { doc: null });
  assert.deepEqual(await ops['person.export'](FROM, { coll: 'reminders' }), { rows: [{ uid: 'r1' }], digest: exportDigest({ reminders: [{ uid: 'r1' }], briefingItems: [{ uid: 'r1' }], briefingRuns: [{ uid: 'r1' }], dailyLogs: [{ uid: 'r1' }] }) });
  // A device that is not the master says so first (it is not taking anything over).
  assert.equal(await code(buildOps(deps({ isMaster: () => false, takingOver: () => taking }))['person.write'](FROM, { coll: 'reminders', op: 'delete', id: 'r1' })), 'not_master');
  // Done: the same call is accepted.
  taking = null;
  await ops['person.write'](FROM, { coll: 'reminders', op: 'delete', id: 'r1' });
  assert.deepEqual(d.seen, ['write reminders delete r1']);
});

test('ops: device.rename trims to 40, empty is none; device.label refuses a taken or malformed one', async () => {
  const d = deps();
  const ops = buildOps(d);
  assert.deepEqual(await ops['device.rename'](FROM, { name: `  ${'x'.repeat(50)} ` }), { name: 'x'.repeat(40) });
  assert.deepEqual(await ops['device.rename'](FROM, { name: '   ' }), { name: null });
  assert.equal(await code(ops['device.rename'](FROM, {})), 'bad_request');
  assert.equal(await code(ops['device.label'](FROM, { label: 'b' })), 'taken');
  assert.deepEqual(await ops['device.label'](FROM, { label: 'a' }), { label: 'A' }, 'its own label is not taken');
  assert.deepEqual(await ops['device.label'](FROM, { label: '' }), { label: null });
  assert.equal(await code(ops['device.label'](FROM, { label: 'ABCD' })), 'bad_request');
  assert.deepEqual(d.seen, [`name ${'x'.repeat(40)}`, 'name null', 'label A', 'label null']);
});

test('ops: card.release refuses while in use, releases otherwise', async () => {
  const inUse = new Set(['KAR-1']);
  const d = deps({ cardInUse: (u) => (inUse.has(u) ? 'live worktree' : null) });
  const ops = buildOps(d);
  assert.equal(await code(ops['card.release'](FROM, { unitId: 'KAR-1' })), 'in_use');
  assert.deepEqual(await ops['card.release'](FROM, { unitId: 'KAR-2' }), { released: true });
  assert.equal(await code(ops['card.release'](FROM, { unitId: '' })), 'bad_request');
  assert.deepEqual(d.seen, ['release KAR-2 dev-b']);
});

test('releaseCardIn: deletes only a row that is still this device’s', async () => {
  const rows = new Map<string, { deviceId?: string | null }>([
    ['KAR-1', { deviceId: 'dev-a' }],
    ['KAR-2', {}],
    ['KAR-3', { deviceId: 'dev-b' }],
  ]);
  const deleted: string[] = [];
  const topicDel: string[] = [];
  const owned: string[] = [];
  const release = releaseCardIn({
    self: 'dev-a',
    store: { getWorkUnit: async (u) => rows.get(u) ?? null, deleteWorkUnit: async (u) => void deleted.push(u) },
    topics: { delete: (_t, i) => (topicDel.push(i), true) },
    owned: (u, by) => owned.push(`${u}:${by}`),
  });
  for (const u of ['KAR-1', 'KAR-2', 'KAR-3', 'KAR-4']) await release(u, 'dev-b');
  assert.deepEqual(deleted, ['KAR-1', 'KAR-2']);
  assert.deepEqual(topicDel, ['KAR-1', 'KAR-2', 'KAR-3', 'KAR-4']);
  assert.deepEqual(owned, ['KAR-1:dev-b', 'KAR-2:dev-b', 'KAR-3:dev-b', 'KAR-4:dev-b']);
});

// ── section 33: person.write follows the merge rule; a delete is a tombstone ──

const NOW_MS = Date.parse('2026-11-30T12:00:00.000Z');
const at = (minutesAgo: number): string => new Date(NOW_MS - minutesAgo * 60_000).toISOString();

/** The master's side over a memory store: personAccess (as the daemon wires it), its topic, and the dropped-write lines. */
function master() {
  const p = createMemoryProvider();
  const topic = new Map<string, Doc>();
  const lines: string[] = [];
  const access = personAccess({
    projectId: 'proj',
    writer: p.writer(),
    briefing: p.briefing(),
    topics: { set: (_t, id, d) => (topic.set(id, d), true), delete: (_t, id) => topic.delete(id) },
    log: (l) => void lines.push(l),
  });
  const ops = buildOps(deps({ ...access }), { now: () => NOW_MS });
  const write = (args: Doc): Promise<unknown> => ops['person.write'](FROM, args);
  const stored = async (id: string): Promise<ReminderDoc | undefined> => (await p.writer().getReminders('proj')).find((r) => r.uid === id);
  const note = (id: string, text: string, updatedAt?: string): ReminderDoc => ({ uid: id, projectId: 'proj', kind: 'note', text, createdAt: at(600), ...(updatedAt ? { updatedAt } : {}) }) as ReminderDoc;
  return { p, topic, lines, ops, write, stored, note, access };
}

test('C: a queued older write does not overwrite a newer edit on the master; a newer one does; the op answers ok either way and the drop is logged', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('r1', 'edited on the master', at(10)));
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'older, queued', at(30)) }), { ok: true, applied: false, reason: 'older' });
  assert.equal((await m.stored('r1'))?.text, 'edited on the master');
  assert.equal(m.lines.length, 1);
  assert.match(m.lines[0], /reminders\/r1 .*dropped/);
  await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'newer', at(5)) });
  assert.equal((await m.stored('r1'))?.text, 'newer');
  // The same write again (a call delivered twice): the same time is applied, and the row is unchanged.
  const before = await m.stored('r1');
  assert.deepEqual(await applyPersonWrite(m.access, { coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'newer', at(5)) as unknown as Doc }, () => NOW_MS), { ok: true, applied: true });
  assert.deepEqual(await m.stored('r1'), before);
  assert.equal(m.lines.length, 1, 'no new drop line');
});

test('an equal time in person.write is applied (the later delivery wins), also for a delete and a Briefing item; an equal but unreadable (ahead of the clock) time is not', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('r1', 'first', at(5)));
  await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'second, same time', at(5)) });
  assert.equal((await m.stored('r1'))?.text, 'second, same time');
  assert.equal(m.lines.length, 0, 'nothing dropped');
  await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(5) });
  assert.equal((await m.stored('r1'))?.deletedAt, at(5));
  const item = (title: string): BriefingItemDoc => ({ uid: 'i1', key: 'k', groupKey: 'g', status: 'open', title, updatedAt: at(5) }) as unknown as BriefingItemDoc;
  await m.p.briefing().upsertBriefingItem('proj', item('first'));
  await m.write({ coll: 'briefingItems', op: 'set', id: 'i1', doc: item('second') as unknown as Doc });
  assert.equal((await m.p.briefing().getBriefingItem('proj', 'i1'))?.title, 'second');
  // Two equal times more than five minutes ahead are not readable: the write is dropped.
  await m.p.writer().upsertReminder('proj', m.note('r2', 'stored', at(-10)));
  await m.write({ coll: 'reminders', op: 'set', id: 'r2', doc: m.note('r2', 'same, ahead', at(-10)) });
  assert.equal((await m.stored('r2'))?.text, 'stored');
});

test('C: a queued delete older than an edit does not remove it; a newer delete tombstones it (content cleared, kept in the store, gone from the topic and from person.get, still in person.export)', async () => {
  const m = master();
  await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'edited', at(10)) });
  assert.ok(m.topic.has('r1'));
  await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(20) });
  assert.equal((await m.stored('r1'))?.text, 'edited', 'the older delete was dropped');
  assert.equal((await m.stored('r1'))?.deletedAt, undefined);
  await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(1) });
  const t = await m.stored('r1');
  assert.deepEqual(t, { uid: 'r1', projectId: 'proj', kind: 'note', createdAt: at(600), updatedAt: at(1), deletedAt: at(1), fieldAt: { projectId: at(10), kind: at(10), createdAt: at(10), setAt: at(10), deletedAt: at(1) } });
  assert.equal(m.topic.has('r1'), false);
  assert.deepEqual(await m.ops['person.get'](FROM, { coll: 'reminders', id: 'r1' }), { doc: null });
  assert.deepEqual(((await m.ops['person.export'](FROM, { coll: 'reminders' })) as { rows: Doc[] }).rows.map((r) => [r.uid, r.deletedAt]), [['r1', at(1)]]);
  // An edit made after the delete brings the note back (its time wins over the tombstone's).
  await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'made again', at(0)) });
  assert.equal((await m.stored('r1'))?.text, 'made again');
  assert.equal(m.topic.has('r1'), true);
});

test('person.write: a delete older than the row’s set time changes nothing (`older`) and leaves the row live and in the topic (the topic follows the stored result); a later delete takes it out', async () => {
  const m = master();
  await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'kept', at(10)) });
  assert.ok(m.topic.has('r1'));
  // A delete made at -5 min, after the set at -10 min: deleted. A set at -2 min brings it back; then a delete made at -5 (queued, late) is older than that set.
  await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(5) });
  assert.equal(m.topic.has('r1'), false);
  await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'made again', at(2)) });
  assert.equal(m.topic.get('r1')?.text, 'made again');
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(4) }), { ok: true, applied: false, reason: 'older' });
  const stored = await m.stored('r1');
  assert.equal(isDeleted(stored), false, 'the delete is older than the set: the row stays live');
  assert.equal(stored?.fieldAt?.deletedAt, undefined, 'a delete older than the set can never hide the row: not kept (section 37)');
  assert.ok(m.topic.has('r1'), 'still in the topic');
  assert.equal(m.topic.get('r1')?.text, 'made again');
  assert.equal(isDeleted(m.topic.get('r1')), false);
  // A delete later than the set deletes it, and the topic loses it.
  await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(1) });
  assert.equal(isDeleted(await m.stored('r1')), true);
  assert.equal(m.topic.has('r1'), false);
});

test('personRaw reads one row by its id: a single read for each collection, never a whole collection', async () => {
  const p = createMemoryProvider();
  const w = p.writer();
  const b = p.briefing();
  const calls: string[] = [];
  const spyW = new Proxy(w, { get: (t, k, r) => (typeof k === 'string' && /^get/.test(k) ? (...a: unknown[]) => (calls.push(k), (t as never as Record<string, (...x: unknown[]) => unknown>)[k](...a)) : Reflect.get(t, k, r)) });
  const spyB = new Proxy(b, { get: (t, k, r) => (typeof k === 'string' && /^get/.test(k) ? (...a: unknown[]) => (calls.push(k), (t as never as Record<string, (...x: unknown[]) => unknown>)[k](...a)) : Reflect.get(t, k, r)) });
  await w.upsertReminder('proj', { uid: 'r1', projectId: 'proj', kind: 'note', createdAt: at(60), updatedAt: at(60) } as ReminderDoc);
  await w.upsertReminder('proj', { uid: 'r2', projectId: 'proj', kind: 'note', createdAt: at(60), updatedAt: at(60) } as ReminderDoc);
  const access = personAccess({ projectId: 'proj', writer: spyW, briefing: spyB, topics: { set: () => true, delete: () => true } });
  assert.equal((await access.personRaw('reminders', 'r2'))?.uid, 'r2');
  assert.equal(await access.personRaw('reminders', 'nope'), null);
  await access.personRaw('briefingItems', 'i1');
  await access.personRaw('briefingRuns', 'x1');
  await access.personRaw('dailyLogs', '2026-11-30');
  assert.deepEqual(calls, ['getReminder', 'getReminder', 'getBriefingItem', 'getBriefingRun', 'getDailyLog']);
});

test('C / 37 L3: a delete with no time (an older Mac) is stamped at apply time; one for a row the master never held is still written (the delete mark, with this device’s project and the kind its id says); a Briefing item is never deleted', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('r1', 'here', at(10)));
  await m.write({ coll: 'reminders', op: 'delete', id: 'r1' });
  assert.equal((await m.stored('r1'))?.deletedAt, new Date(NOW_MS).toISOString());
  await m.write({ coll: 'reminders', op: 'delete', id: 'pause:s1', updatedAt: at(2) });
  assert.deepEqual(await m.stored('pause:s1'), { uid: 'pause:s1', projectId: 'proj', kind: 'pause', updatedAt: at(2), deletedAt: at(2), fieldAt: { deletedAt: at(2) } });
  assert.equal(await code(m.write({ coll: 'briefingItems', op: 'delete', id: 'i1' })), 'bad_request');
});

test('E in person.write: a timed write beats a stored row with no time; an untimed one is stamped now and wins too; a write ahead of the clock is never stored, also when there is no row (section 36, M1)', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('untimed', 'before updatedAt existed'));
  await m.write({ coll: 'reminders', op: 'set', id: 'untimed', doc: m.note('untimed', 'timed edit', at(60)) });
  assert.equal((await m.stored('untimed'))?.text, 'timed edit');
  await m.write({ coll: 'reminders', op: 'set', id: 'untimed', doc: m.note('untimed', 'from an older Mac') });
  assert.equal((await m.stored('untimed'))?.text, 'from an older Mac');
  assert.equal((await m.stored('untimed'))?.updatedAt, new Date(NOW_MS).toISOString());
  await m.p.writer().upsertReminder('proj', m.note('r2', 'stored', at(60)));
  await m.write({ coll: 'reminders', op: 'set', id: 'r2', doc: m.note('r2', 'ten minutes ahead', at(-10)) });
  assert.equal((await m.stored('r2'))?.text, 'stored');
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'set', id: 'new', doc: m.note('new', 'ahead, but new', at(-10)) }), { ok: true, applied: false, reason: 'future' });
  assert.equal(await m.stored('new'), undefined);
});

test('a Briefing item’s person.write follows the same rule: an archive older than the master’s copy is dropped, a newer one lands', async () => {
  const m = master();
  const item = (title: string, updatedAt: string): BriefingItemDoc => ({ uid: 'i1', key: 'k', groupKey: 'g', status: 'open', title, updatedAt }) as unknown as BriefingItemDoc;
  await m.p.briefing().upsertBriefingItem('proj', item('master copy', at(5)));
  await m.write({ coll: 'briefingItems', op: 'set', id: 'i1', doc: { ...item('older', at(30)), status: 'archived' } as unknown as Doc });
  assert.equal((await m.p.briefing().getBriefingItem('proj', 'i1'))?.status, 'open');
  await m.write({ coll: 'briefingItems', op: 'set', id: 'i1', doc: { ...item('newer', at(1)), status: 'archived' } as unknown as Doc });
  assert.equal((await m.p.briefing().getBriefingItem('proj', 'i1'))?.status, 'archived');
});

test('applyPersonWrite (the waiting notes a new master writes itself) answers whether it applied; a tombstone set from another Mac is applied by its time and leaves the topic', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('r1', 'here', at(10)));
  assert.deepEqual(await applyPersonWrite(m.access, { coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'old', at(20)) as unknown as Doc }, () => NOW_MS), { ok: true, applied: false, reason: 'older' });
  const tomb = { uid: 'r1', projectId: 'proj', kind: 'note', createdAt: at(600), updatedAt: at(1), deletedAt: at(1) };
  m.topic.set('r1', {});
  assert.deepEqual(await applyPersonWrite(m.access, { coll: 'reminders', op: 'set', id: 'r1', doc: tomb }, () => NOW_MS), { ok: true, applied: true });
  assert.equal((await m.stored('r1'))?.deletedAt, at(1));
  assert.equal(m.topic.has('r1'), false);
});

// ── section 34: patches (E), the answer's reason (F), stamps (G), halves (C), the master's pending outbox ──

const itemDoc = (over: Record<string, unknown> = {}): BriefingItemDoc =>
  ({
    uid: 'i1',
    key: 'slack:C1:1',
    groupKey: 'slack:C1:1',
    kind: 'ask',
    title: 'Look at the report',
    why: 'asked',
    dueAt: at(-600),
    dueRule: 'mention',
    dueSetByYou: false,
    dueHistory: [],
    pushedCount: 0,
    evidence: [],
    links: [],
    status: 'open',
    archivedAt: null,
    resolution: null,
    archiveNote: null,
    createdAt: at(600),
    updatedAt: at(600),
    ...over,
  }) as unknown as BriefingItemDoc;

test('the door’s op table gained nothing: patch is a kind of write inside person.write', () => {
  assert.deepEqual(Object.keys(buildOps(deps())).sort(), ['card.release', 'command.post', 'device.label', 'device.rename', 'master.request', 'person.export', 'person.get', 'person.write', 'ping']);
});

test('E: two patches of different fields from two Macs with a stale mirror both land; a patch older than the stored row is dropped with the reason older', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', { ...m.note('n1', 'text', at(60)), done: false, dueAt: at(-120) });
  // Mac B marks it done at 10 minutes ago; Mac C (stale mirror: it still sees the text and the due time) clears the due time at 5 minutes ago.
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true, updatedAt: at(10) } }), { ok: true, applied: true });
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'n1', doc: { dueAt: null, lastFiredAt: null, updatedAt: at(5) } }), { ok: true, applied: true });
  const row = (await m.stored('n1'))!;
  assert.equal(row.done, true, 'the first Mac’s change is still there');
  assert.equal('dueAt' in row, false, 'the second Mac’s change landed too');
  assert.equal(row.text, 'text');
  assert.equal(row.updatedAt, at(5));
  assert.ok(m.topic.has('n1'));
  // A patch older than the field it changes (the text, set 60 minutes ago): dropped, nothing changes, and the answer says why.
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'n1', doc: { text: 'stale edit', updatedAt: at(70) } }), { ok: true, applied: false, reason: 'older' });
  assert.equal((await m.stored('n1'))?.text, 'text');
  assert.match(m.lines.at(-1) ?? '', /patch of reminders\/n1 .*dropped \(older\)/);
});

test('37, item 5: a patch for a row not created yet, or deleted, is stored hidden (`hidden: true`), never dropped; one older than the delete changes nothing (`older`); only a set brings the row back; a patch cannot carry the identity of the row', async () => {
  const m = master();
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'nope', doc: { done: true, updatedAt: at(1) } }), { ok: true, applied: true, hidden: true });
  const early = await m.stored('nope');
  assert.deepEqual([early?.done, isDeleted(early), early?.projectId, m.topic.has('nope')], [true, true, 'proj', false], 'stored, hidden, with this device’s project, not in the topic');
  assert.deepEqual(await m.ops['person.get'](FROM, { coll: 'reminders', id: 'nope' }), { doc: null });
  await m.write({ coll: 'reminders', op: 'delete', id: 'gone', updatedAt: at(10) });
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'gone', doc: { done: true, updatedAt: at(20) } }), { ok: true, applied: false, reason: 'older' });
  assert.equal((await m.stored('gone'))?.deletedAt, at(10));
  // A patch later than the delete is stored but does not bring the row back: only a set can (section 36, M3).
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'gone', doc: { done: true, updatedAt: at(5) } }), { ok: true, applied: true, hidden: true });
  assert.deepEqual([(await m.stored('gone'))?.deletedAt, (await m.stored('gone'))?.done], [at(10), true]);
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'set', id: 'gone', doc: m.note('gone', 'made again', at(1)) }), { ok: true, applied: true });
  assert.equal((await m.stored('gone'))?.deletedAt, undefined);
  assert.equal((await m.stored('gone'))?.text, 'made again');
  assert.equal('done' in (await m.stored('gone'))!, false, 'the patch at -5 is older than the set at -1: not valid');
  await m.p.writer().upsertReminder('proj', m.note('n1', 'text', at(60)));
  assert.equal(await code(m.write({ coll: 'reminders', op: 'patch', id: 'n1', doc: { kind: 'custom', updatedAt: at(1) } })), 'bad_request');
  assert.equal(await code(m.write({ coll: 'reminders', op: 'patch', id: 'n1', doc: 'x' })), 'bad_request');
  assert.equal(await code(m.write({ coll: 'briefingItems', op: 'patch', id: 'i1', doc: { title: 'machine field', updatedAt: at(1) } })), 'bad_request');
});

test('F: the answer says why a write was dropped: older, future (a time more than five minutes ahead of this Mac’s clock); a write applied says applied', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('r1', 'stored', at(10)));
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'old', at(30)) }), { ok: true, applied: false, reason: 'older' });
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'fast clock', at(-20)) }), { ok: true, applied: false, reason: 'future' });
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(-20) }), { ok: true, applied: false, reason: 'future' });
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'patch', id: 'r1', doc: { text: 'x', updatedAt: at(-20) } }), { ok: true, applied: false, reason: 'future' });
  // A delete older than the row's set time changes nothing: older (section 37); the row and its times are as they were.
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'delete', id: 'r1', updatedAt: at(30) }), { ok: true, applied: false, reason: 'older' });
  assert.equal((await m.stored('r1'))?.text, 'stored');
  assert.equal(((await m.stored('r1'))?.fieldAt as Record<string, string> | undefined)?.deletedAt, undefined);
  assert.deepEqual(await m.write({ coll: 'reminders', op: 'set', id: 'r1', doc: m.note('r1', 'new', at(1)) }), { ok: true, applied: true });
  // A Briefing item's write answers the same way.
  await m.p.briefing().upsertBriefingItem('proj', itemDoc({ updatedAt: at(10) }));
  assert.deepEqual(await m.write({ coll: 'briefingItems', op: 'patch', id: 'i1', doc: { status: 'archived', updatedAt: at(-20) } }), { ok: true, applied: false, reason: 'future' });
  assert.deepEqual(await m.write({ coll: 'briefingItems', op: 'patch', id: 'i1', doc: { status: 'archived', updatedAt: at(30) } }), { ok: true, applied: false, reason: 'older' });
});

test('G: a set, patch or delete that arrives with no time is stamped at apply time (an older peer); a Briefing item too', async () => {
  const m = master();
  await m.p.writer().upsertReminder('proj', m.note('r1', 'stored', at(10)));
  await m.write({ coll: 'reminders', op: 'patch', id: 'r1', doc: { text: 'patched, no time' } });
  assert.equal((await m.stored('r1'))?.text, 'patched, no time');
  assert.equal((await m.stored('r1'))?.updatedAt, new Date(NOW_MS).toISOString());
  await m.write({ coll: 'briefingItems', op: 'set', id: 'i9', doc: { status: 'open', key: 'k' } });
  assert.equal((await m.p.briefing().getBriefingItem('proj', 'i9'))?.updatedAt, new Date(NOW_MS).toISOString());
});

test('C: through person.write the round 19 sequence holds: an archive queued at T1, a run at T2 > T1, the archive arrives: archived, with the run’s evidence; a push-due the same', async () => {
  const m = master();
  const run = (extra: Record<string, unknown>): BriefingItemDoc => itemDoc({ updatedAt: at(600), ...extra });
  // The run's update at T2 stamped only the evidence.
  await m.p.briefing().upsertBriefingItem('proj', stampChanged(run({}), run({ evidence: [{ at: at(5), text: 'looks done' }] }), at(5)));
  const r1 = await m.write({ coll: 'briefingItems', op: 'patch', id: 'i1', doc: { status: 'archived', archivedAt: at(20), resolution: 'done', archiveNote: null, updatedAt: at(20) } });
  assert.deepEqual(r1, { ok: true, applied: true });
  const a = (await m.p.briefing().getBriefingItem('proj', 'i1'))!;
  assert.equal(a.status, 'archived');
  assert.deepEqual(a.evidence, [{ at: at(5), text: 'looks done' }]);
  assert.equal(a.fieldAt?.evidence, at(5));
  assert.equal(a.fieldAt?.status, at(20));
  assert.equal(a.updatedAt, at(5), 'updatedAt is the largest field time');
  // A push-due: queued at T1, the run changed the text at T2 > T1 (and not the due time, it is not set by a person yet), the push arrives.
  await m.p.briefing().upsertBriefingItem('proj', stampChanged(run({ uid: 'i2', key: 'k2' }), run({ uid: 'i2', key: 'k2', title: 'clearer text' }), at(5)));
  await m.write({ coll: 'briefingItems', op: 'patch', id: 'i2', doc: { dueAt: at(-900), dueSetByYou: true, dueHistory: [{ at: at(20), from: at(-600), to: at(-900), by: 'you' }], pushedCount: 1, updatedAt: at(20) } });
  const b = (await m.p.briefing().getBriefingItem('proj', 'i2'))!;
  assert.equal(b.dueAt, at(-900));
  assert.equal(b.dueSetByYou, true);
  assert.equal(b.title, 'clearer text');
  // A whole-item set from another Mac carries its field times: its stale evidence (older) does not undo the run's, its later resolution lands.
  const other = stampChanged(itemDoc({ uid: 'i1', status: 'archived', archivedAt: at(20), resolution: 'done' }), itemDoc({ uid: 'i1', status: 'archived', archivedAt: at(20), resolution: 'not-mine' }), at(2));
  await m.write({ coll: 'briefingItems', op: 'set', id: 'i1', doc: other as unknown as Doc });
  const c = (await m.p.briefing().getBriefingItem('proj', 'i1'))!;
  assert.deepEqual(c.evidence, [{ at: at(5), text: 'looks done' }]);
  assert.equal(c.resolution, 'not-mine');
  assert.equal(c.updatedAt, at(2));
});

test('the master’s own pending outbox entry counts: a write older than a waiting entry for the same row is dropped, a patch lands on the waiting row, a newer write goes ahead; no entry, no change', async () => {
  const p = createMemoryProvider();
  const topic = new Map<string, Doc>();
  const waiting: Array<{ file: string; entry: { op: string; path: string; data?: Record<string, unknown>; at: string } }> = [];
  const access = personAccess({
    projectId: 'proj',
    writer: p.writer(),
    briefing: p.briefing(),
    topics: { set: (_t, id, d) => (topic.set(id, d), true), delete: (_t, id) => topic.delete(id) },
    outbox: () => ({ entries: () => waiting }),
  });
  const note = (text: string, updatedAt: string): Record<string, unknown> => ({ uid: 'n1', projectId: 'proj', kind: 'note', text, createdAt: at(600), updatedAt });
  await p.writer().upsertReminder('proj', note('stored', at(60)) as unknown as ReminderDoc);
  const w = (args: Doc): Promise<unknown> => applyPersonWrite(access, args, () => NOW_MS);
  // Nothing waits: as before.
  assert.deepEqual(await w({ coll: 'reminders', op: 'set', id: 'n1', doc: note('first', at(50)) as Doc }), { ok: true, applied: true });
  // The master's own edit of 10 minutes ago waits in the store outbox (offline): the stored row does not show it yet.
  waiting.push({ file: '1-1-1.json', entry: { op: 'set', path: 'ksFlowDevices/dev-a/reminders/n1', data: note('waiting edit', at(10)), at: at(10) } });
  waiting.push({ file: '1-1-2.json', entry: { op: 'set', path: 'ksFlowDevices/dev-a/reminders/other', data: note('not this row', at(1)), at: at(1) } });
  assert.deepEqual(await w({ coll: 'reminders', op: 'set', id: 'n1', doc: note('older than the waiting edit', at(30)) as Doc }), { ok: true, applied: false, reason: 'older' });
  assert.equal((await p.writer().getReminders('proj')).find((r) => r.uid === 'n1')?.text, 'first');
  // A patch of the text between the stored row and the waiting edit is dropped the same way; a patch newer than both is applied onto the waiting row (the waiting text survives).
  assert.deepEqual(await w({ coll: 'reminders', op: 'patch', id: 'n1', doc: { text: 'between', updatedAt: at(30) } }), { ok: true, applied: false, reason: 'older' });
  assert.deepEqual(await w({ coll: 'reminders', op: 'patch', id: 'n1', doc: { done: true, updatedAt: at(5) } }), { ok: true, applied: true });
  const row = (await p.writer().getReminders('proj')).find((r) => r.uid === 'n1')!;
  assert.equal(row.done, true);
  assert.equal(row.text, 'waiting edit', 'the patch was applied onto the row the outbox will leave');
  // A merge entry and a delete entry (an older build) are read too; a path that only ends alike is not this row.
  waiting.length = 0;
  waiting.push({ file: '2-1-1.json', entry: { op: 'delete', path: 'reminders/n1', at: at(2) } });
  waiting.push({ file: '2-1-2.json', entry: { op: 'set', path: 'ksFlowDevices/dev-a/reminders/xn1', data: note('x', at(0)), at: at(0) } });
  // A set older than the waiting delete is stored, hidden by it (section 37: nothing dropped but `future`).
  assert.deepEqual(await w({ coll: 'reminders', op: 'set', id: 'n1', doc: note('older than the waiting delete', at(3)) as Doc }), { ok: true, applied: true });
  assert.equal(isDeleted((await p.writer().getReminders('proj')).find((r) => r.uid === 'n1')), true);
});

test('personAccess without an outbox (PocketBase) has no pending row', async () => {
  const p = createMemoryProvider();
  const access = personAccess({ projectId: 'proj', writer: p.writer(), briefing: p.briefing(), topics: { set: () => true, delete: () => true } });
  assert.equal(await access.personPending?.('reminders', 'n1'), undefined);
});

test('the master’s real store outbox: an entry written offline is a pending row for person.write (personAccess reads Outbox.entries())', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Outbox } = await import('../db/outbox.js');
  const dir = mkdtempSync(join(tmpdir(), 'ksf-ops-outbox-'));
  try {
    const offline: DocStoreLike = { apply: async () => Promise.reject(Object.assign(new Error('offline'), { code: 'UNAVAILABLE' })) };
    const ob = new Outbox(dir, offline, { log: () => {}, timeoutMs: 50, settleMs: 0 });
    const p = createMemoryProvider();
    const access = personAccess({ projectId: 'proj', writer: p.writer(), briefing: p.briefing(), topics: { set: () => true, delete: () => true }, outbox: () => ob });
    const row = { uid: 'n1', projectId: 'proj', kind: 'note', text: 'edited offline on the master', createdAt: at(600), updatedAt: at(10) };
    await p.writer().upsertReminder('proj', { ...row, text: 'stored', updatedAt: at(60) } as unknown as ReminderDoc);
    assert.equal(await access.personPending?.('reminders', 'n1'), undefined, 'nothing waits yet');
    await ob.write([{ op: 'set', path: 'ksFlowDevices/dev-a/reminders/n1', data: row }]);
    assert.equal(ob.pending(), 1);
    assert.equal((await access.personPending?.('reminders', 'n1'))?.text, 'edited offline on the master');
    assert.equal(await access.personPending?.('reminders', 'other'), undefined);
    assert.deepEqual(await applyPersonWrite(access, { coll: 'reminders', op: 'set', id: 'n1', doc: { ...row, text: 'older than the waiting edit', updatedAt: at(30) } }, () => NOW_MS), { ok: true, applied: false, reason: 'older' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
type DocStoreLike = { apply(ops: unknown[]): Promise<void> };

// ── section 35: the export's digest ───────────────────────────────────────────

test('person.export: every page of every collection carries `digest`, the personDigest of the four collections read for the export (each row’s coll, uid, updatedAt = the largest field time, deletedAt), the same as lib/person-pull.ts rowsDigest', async () => {
  const rows: Record<string, Doc[]> = {
    reminders: [
      { uid: 'n1', kind: 'note', text: 'a', fieldAt: { text: at(9), kind: at(20) }, updatedAt: at(9) },
      { uid: 'n2', kind: 'note', deletedAt: at(3), fieldAt: { deletedAt: at(3) }, updatedAt: at(3) },
      { uid: 'n3', kind: 'note' },
    ],
    briefingItems: [{ uid: 'i1', status: 'open', updatedAt: at(4) }],
    briefingRuns: [{ uid: 'run1', status: 'ok', updatedAt: at(2) }],
    dailyLogs: [{ uid: '2026-11-30', date: '2026-11-30', updatedAt: at(1) }],
  };
  let reads = 0;
  const ops = buildOps(deps({ personExport: async (c) => (reads++, rows[c].map((r) => ({ ...r }))) }), { now: () => NOW_MS });
  const want = personDigest([
    { coll: 'reminders', uid: 'n1', updatedAt: at(9), deletedAt: null, fieldAt: { text: at(9), kind: at(20) } },
    { coll: 'reminders', uid: 'n2', updatedAt: at(3), deletedAt: at(3), fieldAt: { deletedAt: at(3) } },
    { coll: 'reminders', uid: 'n3', updatedAt: null, deletedAt: null },
    { coll: 'briefingItems', uid: 'i1', updatedAt: at(4), deletedAt: null },
    { coll: 'briefingRuns', uid: 'run1', updatedAt: at(2), deletedAt: null },
    { coll: 'dailyLogs', uid: '2026-11-30', updatedAt: at(1), deletedAt: null },
  ]);
  assert.equal(exportDigest(rows), want);
  assert.equal(rowsDigest(rows as never), want, 'the record’s digest of the same rows');
  // Pages of one row each: every page says the digest; the four collections are read once, at the first page of the first.
  const p1 = (await ops['person.export'](FROM, { coll: 'reminders', limit: 1 })) as { rows: Doc[]; next?: string; digest: string };
  assert.equal(p1.digest, want);
  const p2 = (await ops['person.export'](FROM, { coll: 'reminders', after: p1.next, limit: 1 })) as { digest: string };
  assert.equal(p2.digest, want);
  for (const coll of ['briefingItems', 'briefingRuns', 'dailyLogs']) assert.equal(((await ops['person.export'](FROM, { coll })) as { digest: string }).digest, want);
  assert.equal(reads, 4, 'one read per collection for the whole export');
  // A row that lands later changes the digest of the next export.
  rows.reminders.push({ uid: 'n4', kind: 'note', updatedAt: at(0) });
  assert.notEqual(((await ops['person.export'](FROM, { coll: 'reminders' })) as { digest: string }).digest, want);
  assert.equal(reads, 8);
});

test('36 H3: person.write carries a Briefing run and a daily log (set and patch) under the same rule; neither is ever deleted; an item’s tombstone set is named by its id alone', async () => {
  const m = master();
  const run = { uid: 'run1', trigger: 'schedule', slot: '06:00', startedAt: at(30), endedAt: null, status: 'running', slackCursor: null, added: 0, updated: 0, summary: null, error: null, updatedAt: at(30) };
  assert.deepEqual(await m.write({ coll: 'briefingRuns', op: 'set', id: 'run1', doc: run }), { ok: true, applied: true });
  assert.deepEqual(await m.write({ coll: 'briefingRuns', op: 'patch', id: 'run1', doc: { status: 'ok', endedAt: at(29), updatedAt: at(29) } }), { ok: true, applied: true });
  const got = (await m.p.briefing().getBriefingRun('proj', 'run1'))!;
  assert.deepEqual([got.status, got.endedAt, got.startedAt], ['ok', at(29), at(30)]);
  // An older copy of the run does not undo the finish.
  assert.deepEqual(await m.write({ coll: 'briefingRuns', op: 'set', id: 'run1', doc: run }), { ok: true, applied: false, reason: 'older' });
  const log = { uid: '2026-11-30', date: '2026-11-30', logInAt: at(60), logOffAt: null, logIn: { plan: 1 }, logOff: null, sessions: [], updatedAt: at(60) };
  assert.deepEqual(await m.write({ coll: 'dailyLogs', op: 'set', id: '2026-11-30', doc: log }), { ok: true, applied: true });
  assert.deepEqual((await m.p.briefing().getDailyLog('proj', '2026-11-30'))?.logIn, { plan: 1 });
  for (const coll of ['briefingRuns', 'dailyLogs']) assert.equal(await code(m.write({ coll, op: 'delete', id: coll === 'dailyLogs' ? '2026-11-30' : 'run1', updatedAt: at(1) })), 'bad_request');
  assert.equal(await code(m.write({ coll: 'briefingRuns', op: 'set', id: 'run2', doc: { status: 'weird', startedAt: at(1) } })), 'bad_request');
  assert.equal(await code(m.write({ coll: 'dailyLogs', op: 'set', id: '2026-11-29', doc: { logIn: null } })), 'bad_request');
  // A Briefing item's delete from an old master's outbox travels as its tombstone set: no status or key needed.
  await m.p.briefing().upsertBriefingItem('proj', itemDoc({ updatedAt: at(10) }));
  assert.deepEqual(await m.write({ coll: 'briefingItems', op: 'set', id: 'i1', doc: { uid: 'i1', deletedAt: at(5), fieldAt: { deletedAt: at(5) }, updatedAt: at(5) } }), { ok: true, applied: true });
  const i1 = (await m.p.briefing().getBriefingItem('proj', 'i1'))!;
  assert.equal(i1.deletedAt, at(5));
  assert.equal(i1.key, itemDoc({}).key, 'what names it is kept');
  assert.throws(() => checkPersonDoc('briefingItems', 'i2', { title: 'x' }), 'a live item still needs its status and key');
});
