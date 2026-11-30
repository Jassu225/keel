// A person's delete on the master device's own board (lib/serverdb.ts on
// PocketBase): a tombstone row, never a removal (docs/ks-flow-links-spec.md
// section 33), and the board's reads skip it. The PocketBase is a fake HTTP
// server on 127.0.0.1 that answers the few record calls the SDK makes; no real
// store is touched.
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { reminderTombstone } from '@/lib/personRows';
import { isDeleted } from '@/lib/tombstone';
import { daemonPeerModule, tempDataDir, writeJson } from './helpers';

type Rec = { id: string; uid: string; projectKey: string; unitKey: string; data: Record<string, unknown> };

/** The reminders collection of a PocketBase, kept in memory: list (filter by uid or project), create, update. Every request is noted. */
function fakePocketbase(): Promise<{ url: string; recs: Map<string, Rec>; seen: string[]; close: () => Promise<void> }> {
  const recs = new Map<string, Rec>();
  const seen: string[] = [];
  let next = 1;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(`${req.method} ${url.pathname}`);
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const m = /^\/api\/collections\/reminders\/records(?:\/([^/]+))?$/.exec(url.pathname);
      if (!m) return send(404, { message: 'not here' });
      if (req.method === 'GET' && !m[1]) {
        const filter = url.searchParams.get('filter') ?? '';
        const uid = /uid='([^']*)'/.exec(filter)?.[1];
        const page = Number(url.searchParams.get('page') ?? '1');
        const perPage = Number(url.searchParams.get('perPage') ?? '30');
        const all = [...recs.values()].filter((r) => uid === undefined || r.uid === uid);
        const items = all.slice((page - 1) * perPage, page * perPage);
        return send(200, { page, perPage, totalItems: all.length, totalPages: Math.ceil(all.length / perPage), items });
      }
      const body = raw ? (JSON.parse(raw) as Omit<Rec, 'id'>) : null;
      if (req.method === 'POST' && !m[1] && body) {
        const rec = { ...body, id: `rec${next++}` };
        recs.set(rec.id, rec);
        return send(200, rec);
      }
      if (req.method === 'PATCH' && m[1] && body && recs.has(m[1])) {
        const rec = { ...recs.get(m[1])!, ...body, id: m[1] };
        recs.set(m[1], rec);
        return send(200, rec);
      }
      if (req.method === 'DELETE') return send(400, { message: 'a person’s delete must not remove the row' });
      return send(404, { message: 'no' });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}`, recs, seen, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) });
    }),
  );
}

const t = tempDataDir();
const saved: Record<string, string | undefined> = {};
let pb: Awaited<ReturnType<typeof fakePocketbase>>;

before(async () => {
  pb = await fakePocketbase();
  const env: Record<string, string> = {
    KS_FLOW_DATA: t.dir,
    KS_DEVICE_ID: 'A',
    DB_PROVIDER: 'pocketbase',
    POCKETBASE_URL: pb.url,
    KS_SECURITY_BIN: '/usr/bin/false',
    KS_CONFIG_DIR: join(t.dir, 'ks-config'),
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  // This device is the master: the person-level rows are its own store's.
  writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'A', masterAt: '2026-11-29T00:00:00.000Z' });
  writeJson(join(t.dir, 'project.conf'), { projectId: 'proj' });
});

after(async () => {
  await pb.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.done();
});

test('the board’s delete on the master device writes a tombstone (kind, card and creation time kept, content cleared, deletedAt = updatedAt = now) and removes nothing; listReminders skips it', async () => {
  const { deleteReminder, listReminders, upsertReminder } = await import('@/lib/serverdb');
  await upsertReminder({ uid: 'r1', projectId: 'proj', kind: 'custom', unitId: 'KAR-1', dueAt: '2026-11-30T10:00:00.000Z', note: 'call back', createdAt: '2026-11-29T09:00:00.000Z', updatedAt: '2026-11-29T09:00:00.000Z' });
  await upsertReminder({ uid: 'n1', projectId: 'proj', kind: 'note', text: 'kept', createdAt: '2026-11-29T09:00:00.000Z' });
  assert.deepEqual((await listReminders()).map((r) => r.uid).sort(), ['n1', 'r1']);
  const before = Date.now();
  assert.deepEqual(await deleteReminder('r1'), { queued: false });
  const after = Date.now();
  const row = [...pb.recs.values()].find((r) => r.uid === 'r1')!;
  const at = String(row.data.deletedAt);
  assert.ok(Date.parse(at) >= before && Date.parse(at) <= after);
  const was = '2026-11-29T09:00:00.000Z';
  assert.deepEqual(row.data, { uid: 'r1', projectId: 'proj', kind: 'custom', unitId: 'KAR-1', createdAt: was, updatedAt: at, deletedAt: at, fieldAt: { projectId: was, kind: was, unitId: was, createdAt: was, setAt: was, deletedAt: at } });
  assert.equal(pb.seen.some((s) => s.startsWith('DELETE')), false, 'no row removed');
  assert.deepEqual((await listReminders()).map((r) => r.uid), ['n1']);
  // An unpause of a pause row the store never held: still written, the delete mark (a later merge carries it), with
  // this device's project, as the door fills it (section 37, L3): PocketBase keys the row by it.
  await deleteReminder('pause:s9');
  const pause = [...pb.recs.values()].find((r) => r.uid === 'pause:s9')!;
  assert.equal(pause.data.kind, 'pause');
  assert.ok(pause.data.deletedAt);
  assert.deepEqual([pause.projectKey, pause.data.projectId], ['proj', 'proj']);
  assert.deepEqual((await listReminders()).map((r) => r.uid), ['n1']);
});

test('the board’s tombstone is the daemon’s: the same fields from the same row (src/lib/person-rows.ts, loaded by path)', async () => {
  const url = pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'person-rows.ts')).href;
  const { reminderTombstone: theirs, isDeleted: theirDeleted } = (await import(url)) as { reminderTombstone: typeof reminderTombstone; isDeleted: typeof isDeleted };
  const prev = { uid: 'n2', projectId: 'p', kind: 'note' as const, text: 'x', section: 'slack' as const, createdAt: '2026-11-01T00:00:00.000Z' };
  assert.deepEqual(reminderTombstone(prev, 'n2', 'p', '2026-11-30T00:00:00.000Z'), theirs(prev, 'n2', 'p', '2026-11-30T00:00:00.000Z'));
  assert.deepEqual(reminderTombstone(null, 'pause:x', 'p', 'T'), theirs(null, 'pause:x', 'p', 'T'));
  for (const r of [{ deletedAt: 'T' }, { deletedAt: '' }, {}, null]) assert.equal(isDeleted(r), theirDeleted(r));
});

test('36/37 parity: visible iff a set time and no delete at or after it, the same as the daemon’s, for visible, isDeleted, liveRows and the writes and merges that decide it', async () => {
  const mine = await import('@/lib/personRows');
  const theirs = await srcRows();
  const at = (m: number): string => new Date(NOW + m * 60_000).toISOString();
  const rows: Array<Record<string, unknown>> = [
    { uid: 'a', fieldAt: { setAt: at(-30), deletedAt: at(-20) } },
    { uid: 'b', fieldAt: { setAt: at(-10), deletedAt: at(-20) } },
    { uid: 'c', fieldAt: { setAt: at(-20), deletedAt: at(-20) } },
    { uid: 'd', createdAt: at(-30), fieldAt: { text: at(-5), deletedAt: at(-20) }, text: 'hidden' },
    { uid: 'e', createdAt: at(-10), fieldAt: { deletedAt: at(-20) } },
    { uid: 'f', updatedAt: at(-10), fieldAt: { deletedAt: at(-20) } },
    { uid: 'g', fieldAt: { deletedAt: at(-20) } },
    { uid: 'h', createdAt: at(-30), updatedAt: at(-20), deletedAt: at(-20) },
    { uid: 'i', createdAt: at(-30), updatedAt: at(-20) },
  ];
  for (const r of rows) assert.equal(isDeleted(r), theirs.isDeleted(r), JSON.stringify(r));
  for (const r of rows) assert.equal(mine.visible(r), theirs.visible(r), JSON.stringify(r));
  // e and f have field times but no set time: hidden (section 37, item 4; no compatibility with earlier branch builds).
  assert.deepEqual(rows.map((r) => isDeleted(r)), [true, false, true, true, true, true, true, true, false]);
  assert.deepEqual(mine.liveRows(rows), theirs.liveRows(rows));
  const note = mine.stampAll({ uid: 'n', projectId: 'p', kind: 'note', text: 'a', createdAt: at(-60) }, at(-60));
  const set = (m: number): Record<string, unknown> => ({ coll: 'reminders', op: 'set', id: 'n', doc: mine.stampAll({ projectId: 'p', kind: 'note', text: `set ${m}`, createdAt: at(-60) }, at(m)) });
  const del = (m: number): Record<string, unknown> => ({ coll: 'reminders', op: 'delete', id: 'n', updatedAt: at(m) });
  const patch = (m: number): Record<string, unknown> => ({ coll: 'reminders', op: 'patch', id: 'n', doc: { done: true, fieldAt: { done: at(m) }, updatedAt: at(m) } });
  const seqs = [[set(-30), del(-20)], [del(-20), set(-30)], [del(-30), set(-20)], [set(-20), del(-30)], [del(-20), patch(-10)], [patch(-10), del(-20)]];
  for (const seq of seqs) {
    let a: Record<string, unknown> | null = note;
    let b: Record<string, unknown> | null = note;
    for (const w of seq) {
      const x = mine.applyWrite('reminders', a, w, NOW);
      const y = theirs.applyWrite('reminders', b, w, NOW);
      assert.deepEqual(x, y, JSON.stringify(w));
      if ('row' in x) a = x.row;
      if ('row' in y) b = y.row;
    }
  }
  const tomb = mine.applyWrite('reminders', note, del(-20), NOW) as { row: Record<string, unknown> };
  const patched = mine.applyWrite('reminders', note, patch(-10), NOW) as { row: Record<string, unknown> };
  for (const [x, y] of [[tomb.row, patched.row], [patched.row, tomb.row]]) {
    assert.deepEqual(mine.mergeFields('reminders', x, y, NOW), theirs.mergeFields('reminders', x, y, NOW));
    assert.equal(isDeleted(mine.mergeRow('reminders', x, y, NOW) ?? y), true, 'a tombstone against a later patched copy: deleted on both sides');
  }
});

// ── section 34, E: patches on the master device's own board ───────────────────

test('E / 37: a note edit on the master device patches only its fields onto the stored row (two edits of different fields both land); an edit of a row not there is stored hidden and says so; a deleted note is not found by the route', async () => {
  const { deleteReminder, listReminders, patchReminder, upsertReminder } = await import('@/lib/serverdb');
  const { PATCH } = await import('@/app/api/notes/route');
  const created = '2026-11-29T09:00:00.000Z';
  await upsertReminder({ uid: 'p1', projectId: 'proj', kind: 'note', text: 'the text', dueAt: '2026-12-05T10:00:00.000Z', lastFiredAt: '2026-12-01T10:00:00.000Z', createdAt: created, updatedAt: created });
  assert.deepEqual(await patchReminder('p1', { done: true }), { queued: false });
  assert.deepEqual(await patchReminder('p1', { dueAt: null, lastFiredAt: null }), { queued: false });
  const row = [...pb.recs.values()].find((r) => r.uid === 'p1')!.data;
  assert.equal(row.done, true, 'the first edit is still there');
  assert.equal('dueAt' in row, false, 'the second edit removed the due time');
  assert.equal('lastFiredAt' in row, false, 'a null is the same value as absent: the removed field is stored absent (section 36, L1)');
  assert.equal(row.text, 'the text');
  assert.equal((row.fieldAt as Record<string, string>).text, created, 'the text it did not change keeps its time');
  assert.ok(Date.parse(String(row.updatedAt)) > Date.parse(created));
  assert.deepEqual((await listReminders()).filter((r) => r.uid === 'p1').map((r) => r.done), [true]);
  // An empty edit sends nothing and moves no time.
  const seen = pb.seen.length;
  assert.deepEqual(await patchReminder('p1', {}), { queued: false });
  assert.equal(pb.seen.length, seen);
  // No row: the edit is stored, hidden (section 37, item 5), and says so; no reader sees it. A deleted note: the route does not find it, and it stays hidden.
  assert.deepEqual(await patchReminder('nope', { done: true }), { queued: false, hidden: true });
  const nope = [...pb.recs.values()].find((r) => r.uid === 'nope')!;
  assert.deepEqual([nope.data.done, isDeleted(nope.data), nope.projectKey], [true, true, 'proj']);
  assert.equal((await listReminders()).some((r) => r.uid === 'nope'), false);
  await deleteReminder('p1');
  const res = await PATCH(new Request('http://127.0.0.1/api/notes', { method: 'PATCH', body: JSON.stringify({ uid: 'p1', text: 'back?' }) }));
  assert.equal(res.status, 404);
  assert.equal(isDeleted([...pb.recs.values()].find((r) => r.uid === 'p1')!.data), true);
});

// ── section 35: the field rules are the daemon's (parity), and the master's board applies a write as its door does (F) ──

type Fns = typeof import('@/lib/personRows');
const srcRows = async (): Promise<Fns> => (await import(pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'person-rows.ts')).href)) as Fns;
const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const T = (m: number): string => new Date(NOW + m * 60_000).toISOString();

test('35 parity: applyWrite, mergeFields, mergeRow, stampWriteTime, stampAll, stampChanged, patchOf, pendingRow and withPending give the daemon’s answers (src/lib/person-rows.ts, loaded by path)', async () => {
  const mine = await import('@/lib/personRows');
  const theirs = await srcRows();
  const note = mine.stampAll({ uid: 'n', projectId: 'p', kind: 'note', text: 'a', done: false, dueAt: T(-5), createdAt: T(-600) }, T(-30));
  const old09 = { uid: 'n', projectId: 'p', kind: 'note', text: 'a', dueAt: T(-5), createdAt: T(-600), updatedAt: T(-30) };
  const tomb = mine.reminderTombstone(null, 'n', 'p', T(-20)) as unknown as Record<string, unknown>;
  const item = mine.stampAll({ uid: 'i', key: 'k', groupKey: 'g', status: 'open', title: 't', dueAt: T(60), dueSetByYou: false, dueHistory: [{ at: T(-60), from: null, to: T(60), by: 'master' }], pushedCount: 0, evidence: [] }, T(-60));
  const pushed = mine.stampChanged(item, { ...item, dueAt: T(120), dueSetByYou: true, pushedCount: 1, dueHistory: [...(item.dueHistory as unknown[]), { at: T(-10), from: T(60), to: T(120), by: 'you' }] }, T(-10));
  const writes: Array<[string, Record<string, unknown> | null, Record<string, unknown>]> = [
    ['reminders', note, { op: 'patch', id: 'n', doc: { text: 'b', updatedAt: T(-10) } }],
    ['reminders', note, { op: 'patch', id: 'n', doc: { text: 'b', updatedAt: T(-40) } }],
    ['reminders', note, { op: 'patch', id: 'n', doc: { text: 'b', updatedAt: T(20) } }],
    ['reminders', note, { op: 'patch', id: 'n', doc: { dueAt: null, updatedAt: T(-1) } }],
    ['reminders', note, { op: 'patch', id: 'n', doc: {} }],
    ['reminders', null, { op: 'patch', id: 'n', doc: { text: 'b' } }],
    ['reminders', tomb, { op: 'patch', id: 'n', doc: { text: 'b', updatedAt: T(-25) } }],
    ['reminders', tomb, { op: 'patch', id: 'n', doc: { text: 'b', updatedAt: T(-1) } }],
    ['reminders', note, { op: 'delete', id: 'n', updatedAt: T(-1) }],
    ['reminders', note, { op: 'delete', id: 'n', updatedAt: T(-40) }],
    ['reminders', null, { op: 'delete', id: 'pause:s', updatedAt: T(-1) }],
    ['reminders', old09, { op: 'set', id: 'n', doc: { ...old09, text: 'c', updatedAt: T(-1) } }],
    ['reminders', note, { op: 'set', id: 'n', doc: old09 }],
    ['reminders', null, { op: 'set', id: 'n', doc: { kind: 'note', text: 'x' } }],
    ['briefingItems', item, { op: 'patch', id: 'i', doc: { status: 'archived', archivedAt: T(-5), resolution: 'done', updatedAt: T(-5) } }],
    ['briefingItems', item, { op: 'patch', id: 'i', doc: { dueAt: T(120), dueSetByYou: true, pushedCount: 1, dueHistory: [{ at: T(-70), from: T(60), to: T(120), by: 'you' }], updatedAt: T(-70) } }],
    ['briefingItems', pushed, { op: 'patch', id: 'i', doc: { dueAt: null, updatedAt: T(-1) } }],
  ];
  for (const [coll, stored, w] of writes) assert.deepEqual(mine.applyWrite(coll, stored, { coll, ...w }, NOW), theirs.applyWrite(coll, stored, { coll, ...w }, NOW), `${coll} ${JSON.stringify(w)}`);
  const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['reminders', note, old09],
    ['reminders', old09, note],
    ['reminders', tomb, note],
    ['reminders', note, tomb],
    ['briefingItems', pushed, mine.stampChanged(item, { ...item, dueAt: T(30), title: 'run title' }, T(-5))],
    ['briefingItems', mine.stampChanged(item, { ...item, dueAt: T(30), title: 'run title' }, T(-5)), pushed],
  ];
  for (const [coll, a, b] of pairs) {
    assert.deepEqual(mine.mergeFields(coll, a, b, NOW), theirs.mergeFields(coll, a, b, NOW));
    assert.deepEqual(mine.mergeRow(coll, a, b, NOW), theirs.mergeRow(coll, a, b, NOW));
  }
  for (const args of [{ op: 'set', doc: { kind: 'note' } }, { op: 'patch', doc: { done: true, updatedAt: T(-3) } }, { op: 'patch', doc: { done: true, fieldAt: { done: T(-2) } } }, { op: 'delete' }, { op: 'merge' }]) {
    assert.deepEqual(mine.stampWriteTime(args, T(-1)), theirs.stampWriteTime(args, T(-1)));
  }
  assert.deepEqual(mine.stampAll(old09, T(1)), theirs.stampAll(old09, T(1)));
  assert.deepEqual(mine.stampChanged(old09, { ...old09, text: 'z' }, T(1)), theirs.stampChanged(old09, { ...old09, text: 'z' }, T(1)));
  assert.deepEqual(mine.patchOf(item, pushed, T(1), ['dueAt', 'dueHistory', 'dueSetByYou', 'pushedCount']), theirs.patchOf(item, pushed, T(1), ['dueAt', 'dueHistory', 'dueSetByYou', 'pushedCount']));
  const entries = [{ op: 'set', path: 'r/d/reminders/n', data: mine.stampChanged(note, { ...note, text: 'waiting' }, T(-2)), at: T(-2) }, { op: 'delete', path: 'reminders/m', at: T(-3) }];
  for (const id of ['n', 'm', 'x']) {
    const p1 = mine.pendingRow(entries, 'reminders', id, note);
    assert.deepEqual(p1, theirs.pendingRow(entries, 'reminders', id, note));
    assert.deepEqual(mine.withPending('reminders', note, p1, NOW), theirs.withPending('reminders', note, p1, NOW));
  }
  assert.deepEqual([...mine.ITEM_ARCHIVE_FIELDS], [...theirs.ITEM_ARCHIVE_FIELDS]);
  assert.deepEqual([...mine.ITEM_DUE_FIELDS], [...theirs.ITEM_DUE_FIELDS]);
  assert.deepEqual([...mine.KEPT_ON_DELETE], [...theirs.KEPT_ON_DELETE]);
});

test('36/37 parity: the rules give the daemon’s answers: ahead times never stored (M1), no patch revives a tombstone (M3), a delete older than the set changes nothing, null is absent (L1), a set is a whole row (L3), pushedCountOf (L2)', async () => {
  const mine = await import('@/lib/personRows');
  const theirs = await srcRows();
  const ahead = T(60);
  const note = mine.stampAll({ uid: 'n', projectId: 'p', kind: 'note', text: 'a', done: false, dueAt: T(30), lastFiredAt: null, createdAt: T(-600) }, T(-30));
  const tomb = mine.reminderTombstone(null, 'n', 'p', T(-20)) as unknown as Record<string, unknown>;
  const aheadTomb = mine.reminderTombstone(null, 'pause:s', 'p', ahead) as unknown as Record<string, unknown>;
  const aheadRow = mine.stampAll({ uid: 'n', projectId: 'p', kind: 'note', text: 'ahead', createdAt: T(-600) }, ahead);
  const writes: Array<[Record<string, unknown> | null, Record<string, unknown>]> = [
    [null, { op: 'set', id: 'n', doc: mine.stampAll({ kind: 'note', text: 'x', createdAt: ahead }, ahead) }],
    [null, { op: 'delete', id: 'n', updatedAt: T(0) }],
    [null, { op: 'delete', id: 'n', updatedAt: ahead }],
    [null, { op: 'patch', id: 'n', doc: { done: true, updatedAt: ahead } }],
    [aheadRow, { op: 'delete', id: 'n', updatedAt: T(0) }],
    [aheadTomb, { op: 'set', id: 'pause:s', doc: mine.stampAll({ projectId: 'p', kind: 'pause', sessionId: 's', createdAt: T(0) }, T(0)) }],
    [tomb, { op: 'patch', id: 'n', doc: { text: 'b', updatedAt: T(-1) } }],
    [note, { op: 'delete', id: 'n', updatedAt: T(-40) }],
    [note, { op: 'patch', id: 'n', doc: { done: null, updatedAt: T(-1) } }],
    [note, { op: 'patch', id: 'n', doc: { lastFiredAt: null, updatedAt: T(-1) } }],
    [note, { op: 'set', id: 'n', doc: mine.stampAll({ projectId: 'p', kind: 'note', text: 'again', createdAt: T(-600) }, T(-1)) }],
    [note, { op: 'set', id: 'n', doc: mine.stampAll({ projectId: 'p', kind: 'note', text: 'old', createdAt: T(-600) }, T(-50)) }],
  ];
  for (const [stored, w] of writes) assert.deepEqual(mine.applyWrite('reminders', stored, { coll: 'reminders', ...w }, NOW), theirs.applyWrite('reminders', stored, { coll: 'reminders', ...w }, NOW), JSON.stringify([stored, w]));
  assert.deepEqual(mine.applyWrite('reminders', note, { coll: 'reminders', op: 'delete', id: 'n', updatedAt: T(-40) }, NOW), { dropped: 'older' });
  for (const [a, b] of [[note, tomb], [tomb, note], [aheadTomb, note], [{ ...note, lastFiredAt: undefined }, note]] as const) assert.deepEqual(mine.mergeFields('reminders', a, b, NOW), theirs.mergeFields('reminders', a, b, NOW));
  for (const [a, b] of [[null, undefined], [{ a: null }, {}], [{ a: 1 }, { a: null }]] as const) assert.equal(mine.sameValue(a, b), theirs.sameValue(a, b));
  assert.deepEqual(mine.patchOf(note, { ...note, lastFiredAt: undefined }, T(1)), theirs.patchOf(note, { ...note, lastFiredAt: undefined }, T(1)));
  assert.deepEqual(mine.patchOf(note, { ...note, lastFiredAt: undefined }, T(1)), {});
  const h = { dueHistory: [{ at: T(1), from: T(1), to: T(2), by: 'you' }, { at: T(1), from: T(2), to: T(3), by: 'master' }, { at: T(1), from: T(3), to: T(2), by: 'you' }] };
  for (const it of [h, { pushedCount: 3 }, {}]) assert.equal(mine.pushedCountOf(it), theirs.pushedCountOf(it));
  assert.equal(mine.pushedCountOf(h), 1);
  for (const r of [note, aheadRow, { uid: 'x', updatedAt: ahead }]) assert.equal(mine.aheadOfClock(r, NOW), theirs.aheadOfClock(r, NOW));
});

/** The daemon's door over a memory store (src/lib/peer/ops.ts applyPersonWrite through personAccess, as the daemon wires it), with `waiting` as its store outbox. */
async function door(waiting: Array<{ op: string; path: string; data?: Record<string, unknown>; at: string }> = []) {
  const ops = await daemonPeerModule('ops');
  const { createMemoryProvider } = (await import(pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'db', 'providers', 'memory.ts')).href)) as { createMemoryProvider: () => { writer(): { getReminders(p: string): Promise<Array<Record<string, unknown>>>; upsertReminder(p: string, d: unknown): Promise<void> }; briefing(): unknown } };
  const p = createMemoryProvider();
  const access = ops.personAccess({ projectId: 'proj', writer: p.writer(), briefing: p.briefing(), topics: { set: () => true, delete: () => true }, outbox: () => ({ entries: () => waiting.map((entry, i) => ({ file: `${i}.json`, entry })) }) });
  return {
    seed: (row: Record<string, unknown>) => p.writer().upsertReminder('proj', row),
    write: (args: Record<string, unknown>) => ops.applyPersonWrite(access, { coll: 'reminders', ...args }, () => Date.now()) as Promise<{ applied: boolean; reason?: string }>,
    row: async (id: string) => (await p.writer().getReminders('proj')).find((r) => r.uid === id) ?? null,
  };
}

test('F: the master’s board applies a write as its door does: the same writes, in the same order, leave the same rows and the same drops', async () => {
  const { applyOnMaster } = await import('@/lib/serverdb');
  const d = await door();
  const now = Date.now();
  const at = (m: number): string => new Date(now + m * 60_000).toISOString();
  const start = { uid: 'f1', projectId: 'proj', kind: 'note', text: 'start', createdAt: at(-60), fieldAt: { projectId: at(-60), kind: at(-60), text: at(-60), createdAt: at(-60) }, updatedAt: at(-60) };
  const writes: Array<Record<string, unknown>> = [
    { op: 'set', doc: start },
    { op: 'patch', doc: { done: true, fieldAt: { done: at(-10) }, updatedAt: at(-10) } },
    { op: 'patch', doc: { text: 'from B', fieldAt: { text: at(-5) }, updatedAt: at(-5) } },
    { op: 'patch', doc: { text: 'stale', fieldAt: { text: at(-30) }, updatedAt: at(-30) } },
    { op: 'patch', doc: { dueAt: at(60), fieldAt: { dueAt: at(-4) }, updatedAt: at(-4) } },
    { op: 'delete', updatedAt: at(-50) },
    { op: 'delete', updatedAt: at(-3) },
    { op: 'patch', doc: { done: false, fieldAt: { done: at(-20) }, updatedAt: at(-20) } },
    // A patch never brings the tombstone back (section 36, M3); a set does.
    { op: 'patch', doc: { text: 'after the delete', fieldAt: { text: at(-1) }, updatedAt: at(-1) } },
    { op: 'set', doc: { uid: 'f1', projectId: 'proj', kind: 'note', text: 'made again', createdAt: at(-1), fieldAt: { projectId: at(-1), kind: at(-1), text: at(-1), createdAt: at(-1) }, updatedAt: at(-1) } },
  ];
  for (const w of writes) {
    const board = await applyOnMaster('reminders', 'f1', w);
    const there = await d.write({ id: 'f1', ...w });
    assert.deepEqual(board.dropped ?? null, there.applied ? null : (there.reason ?? null), JSON.stringify(w));
    assert.deepEqual([...pb.recs.values()].find((r) => r.uid === 'f1')?.data, await d.row('f1'), JSON.stringify(w));
  }
  const last = (await d.row('f1'))!;
  assert.equal(last.text, 'made again');
  assert.equal(isDeleted(last), false);
});

test('F: with a pending outbox entry, the board’s rule (personRows applyWrite over withPending(pendingRow(entries))) gives the door’s answer and row (the door reads the same entries through personAccess)', async () => {
  const mine = await import('@/lib/personRows');
  const now = Date.now();
  const at = (m: number): string => new Date(now + m * 60_000).toISOString();
  const raw = mine.stampAll({ uid: 'g1', projectId: 'proj', kind: 'note', text: 'stored', createdAt: at(-60) }, at(-60));
  const waiting = [{ op: 'set', path: 'ksFlowDevices/A/reminders/g1', data: mine.stampChanged(raw, { ...raw, text: 'waiting edit' }, at(-10)), at: at(-10) }];
  const cases: Array<Record<string, unknown>> = [
    { op: 'patch', doc: { text: 'older than the waiting edit', fieldAt: { text: at(-20) }, updatedAt: at(-20) } },
    { op: 'patch', doc: { done: true, fieldAt: { done: at(-20) }, updatedAt: at(-20) } },
    { op: 'patch', doc: { text: 'newer', fieldAt: { text: at(-5) }, updatedAt: at(-5) } },
    { op: 'delete', updatedAt: at(-15) },
    { op: 'delete', updatedAt: at(-2) },
  ];
  for (const w of cases) {
    const d = await door(waiting);
    await d.seed(raw);
    const there = await d.write({ id: 'g1', ...w });
    const nowMs = Date.now();
    const pending = mine.pendingRow(waiting, 'reminders', 'g1', raw);
    const r = mine.applyWrite('reminders', mine.withPending('reminders', raw, pending, nowMs), { coll: 'reminders', id: 'g1', ...w }, nowMs);
    if ('dropped' in r) assert.deepEqual(there, { ok: true, applied: false, reason: r.dropped }, JSON.stringify(w));
    else {
      assert.deepEqual(there, { ok: true, applied: true }, JSON.stringify(w));
      assert.deepEqual(await d.row('g1'), r.changed ? r.row : raw, JSON.stringify(w));
    }
  }
});

// ── section 37: one model in which every write commutes (the twins agree) ─────

test('37 parity: over 400 seeded random write sequences on a reminder and a Briefing item, the board’s applyWrite, mergeFields, visible, validFields, view, liveRows, withIdentity and overlayQueued give the daemon’s answers', async () => {
  const mine = await import('@/lib/personRows');
  const theirs = await srcRows();
  let a = 3707;
  const rnd = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <V>(xs: readonly V[]): V => xs[Math.floor(rnd() * xs.length)];
  const t = (): string => T(-60 + Math.floor(rnd() * 9));
  const write = (coll: string, id: string): Record<string, unknown> => {
    const at = t();
    const kind = pick(['set', 'setOwn', 'patch', 'patch', 'delete'] as const);
    if (kind === 'delete') return coll === 'reminders' ? { coll, op: 'delete', id, updatedAt: at } : { coll, op: 'set', id, doc: { uid: id, deletedAt: at, fieldAt: { deletedAt: at }, updatedAt: at } };
    if (kind === 'patch') {
      const f: Record<string, unknown> = coll === 'reminders' ? { [pick(['text', 'done', 'dueAt'])]: pick(['a', 'b', null, true]) } : pick([{ status: 'archived', archivedAt: at }, { dueAt: pick([T(60), T(90)]), dueSetByYou: true, dueHistory: [{ at, from: null, to: T(60), by: 'you' }] }, { dueAt: T(30), dueHistory: [{ at, from: null, to: T(30), by: 'master' }] }]);
      return { coll, op: 'patch', id, doc: { ...f, fieldAt: Object.fromEntries(Object.keys(f).map((k) => [k, at])), updatedAt: at } };
    }
    const doc: Record<string, unknown> = coll === 'reminders' ? { projectId: 'p', kind: 'note', text: pick(['a', 'b']), createdAt: at } : { key: 'k', groupKey: 'k', status: 'open', title: pick(['x', 'y']), dueAt: T(45), dueSetByYou: false, dueHistory: [{ at, from: null, to: T(45), by: 'master' }], createdAt: at };
    if (kind === 'set') return { coll, op: 'set', id, doc: mine.stampAll(doc, at) };
    const times: Record<string, string> = { setAt: at };
    for (const k of Object.keys(doc)) times[k] = t();
    return { coll, op: 'set', id, doc: { ...doc, fieldAt: times, updatedAt: at } };
  };
  for (let c = 0; c < 400; c++) {
    const coll = c % 2 ? 'briefingItems' : 'reminders';
    const id = coll === 'reminders' ? (c % 4 ? 'n1' : 'pause:s1') : 'i1';
    const ws = Array.from({ length: 2 + Math.floor(rnd() * 4) }, () => write(coll, id));
    let x: Record<string, unknown> | null = null;
    let y: Record<string, unknown> | null = null;
    const rows: Array<Record<string, unknown>> = [];
    for (const w of ws) {
      const r1 = mine.applyWrite(coll, x, w, NOW);
      const r2 = theirs.applyWrite(coll, y, w, NOW);
      assert.deepEqual(r1, r2, `case ${c} ${JSON.stringify(w)}`);
      if ('row' in r1 && r1.changed) x = r1.row;
      if ('row' in r2 && r2.changed) y = r2.row;
      if (x) rows.push(x);
    }
    for (const r of rows) {
      assert.equal(mine.visible(r), theirs.visible(r));
      assert.deepEqual(mine.validFields(r), theirs.validFields(r));
      assert.deepEqual(mine.view(r), theirs.view(r));
      assert.deepEqual(mine.withIdentity(coll, r, 'proj'), theirs.withIdentity(coll, r, 'proj'));
    }
    if (rows.length >= 2) assert.deepEqual(mine.mergeFields(coll, rows[0], rows[rows.length - 1], NOW), theirs.mergeFields(coll, rows[0], rows[rows.length - 1], NOW));
    assert.deepEqual(mine.liveRows(rows), theirs.liveRows(rows));
    const queue = ws.map((w) => ({ op: 'person.write', args: w, createdAt: T(-1) }));
    if (coll === 'reminders' || coll === 'briefingItems') assert.deepEqual(mine.overlayQueued([], queue, coll as 'reminders', 'uid', NOW), theirs.overlayQueued([], queue, coll as 'reminders', 'uid', NOW));
  }
  // The stamping clock, the union and the field times of a row with no time.
  const c1 = new mine.StampClock();
  const c2 = new theirs.StampClock();
  for (const ms of [NOW, NOW, NOW - 1, NOW + 5]) assert.equal(c1.next(ms), c2.next(ms));
  const h1 = [{ at: T(1), to: T(2), by: 'you', reason: 'a' }];
  const h2 = [{ at: T(1), to: T(2), by: 'you', reason: 'b' }, { at: T(0), to: T(1), by: 'master' }];
  assert.deepEqual(mine.unionDueHistory(h1, h2), theirs.unionDueHistory(h1, h2));
  assert.deepEqual(mine.unionDueHistory(h1, h2), mine.unionDueHistory(h2, h1), 'the same list whichever side is which');
  assert.deepEqual(mine.fieldTimes({ uid: 'u', text: 'x' }), theirs.fieldTimes({ uid: 'u', text: 'x' }));
  assert.equal(mine.EPOCH, theirs.EPOCH);
});

test('37, item 6: the board stamps with the process’s strictly increasing clock: two deletes of one note in the same millisecond keep their order', async () => {
  const { stamp } = await import('@/lib/personRows');
  const a = stamp();
  const b = stamp();
  const c = stamp(Date.parse(a) - 1_000);
  assert.ok(Date.parse(a) < Date.parse(b) && Date.parse(b) < Date.parse(c), `${a} ${b} ${c}`);
});
