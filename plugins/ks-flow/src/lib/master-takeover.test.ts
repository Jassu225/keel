// Becoming the master device (lib/master-takeover.ts; docs/ks-flow-links-spec.md
// sections 17 and 33: every take-over merges, deletes travel as tombstones):
// two and three devices in one process, each with its own memory
// store, data folder and PeerNet whose op table is the daemon's
// (lib/peer/ops.ts: `person.export` over the store). No Tailscale: the doors
// are http://127.0.0.1:<port>. Nothing here touches a real store or folder.
import { strict as assert } from 'node:assert';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from './db/rooted.js';
import type { BriefingItemDoc, BriefingRunDoc, DailyLogDoc, DbProvider, ReminderDoc } from './db/types.js';
import { PORT_PATH, readPort } from './first-copy.js';
import { MasterTakeover, personBundle, personGate, readTakeover, takeoverBlock, takingOverSentence, TAKEOVER_FILE, type TakeoverState } from './master-takeover.js';
import { isDeleted, reminderTombstone } from './person-rows.js';
import { PeerNet } from './peer/net.js';
import { buildOps, exportPage, personAccess, READ_ONLY_OPS } from './peer/ops.js';
import { cleanTmp, sleep, tmpDir, until } from './peer/peer-kit.test.js';
import { type Doc, PeerError } from './peer/protocol.js';
import { MASTER_TOPICS } from './peer/publish.js';
import { listQueue } from './peer/away-queue.js';
import { personFile, readPersonRows, stableJson, type StoreIdentity } from './port-store.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

const P = 'proj';
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 29, 12);
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

interface Dev {
  id: string;
  dir: string;
  net: PeerNet;
  provider: DbProvider;
  /** While true, every call this device makes to another device's door answers `away` (its door is down). */
  away: { on: boolean; after?: number; calls: number };
}

function device(id: string, o: { provider?: DbProvider; pageBytes?: number; master?: boolean; takingOver?: () => string | null; retryMs?: number } = {}): Dev {
  const dir = tmpDir();
  const provider = o.provider ?? createMemoryProvider();
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0', schemaVersion: 2 }),
    ops: buildOps(
      {
        self: () => ({ deviceId: id, name: `Mac ${id}`, version: '2.0.0' }),
        isMaster: () => o.master ?? false,
        ...(o.takingOver ? { takingOver: o.takingOver } : {}),
        addCommand: async () => true,
        commandPosted: () => {},
        masterRequest: async () => null,
        ...personAccess({ projectId: P, writer: provider.writer(), briefing: provider.briefing(), topics: { set: () => true, delete: () => true } }),
        setName: () => {},
        setLabel: () => {},
        devices: () => [],
        cardInUse: () => null,
        releaseCard: async () => {},
      },
      { pageBytes: o.pageBytes },
    ),
    readOnlyOps: READ_ONLY_OPS,
    address: () => `http://127.0.0.1:${holder.net?.port}`,
    doorPort: 0,
    retryMs: [o.retryMs ?? 20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 0,
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  return { id, dir, net, provider, away: { on: false, calls: 0 } };
}

async function link(a: Dev, b: Dev): Promise<void> {
  await a.net.start();
  await b.net.start();
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState(b.id)?.online && b.net.peerState(a.id)?.online, 'both online');
}

/** The daemon's take-over for `d` (its store, its links, its calls). */
function takeover(d: Dev, o: { flat?: { provider: DbProvider; identity: StoreIdentity }; identity?: StoreIdentity; states?: TakeoverState[]; applyWaiting?: () => Promise<{ blocked: string | null }>; page?: (r: unknown) => unknown; log?: (line: string) => void } = {}): MasterTakeover {
  return new MasterTakeover({
    dataDir: d.dir,
    self: d.id,
    projectId: P,
    provider: d.provider,
    identity: o.identity ?? { provider: 'memory', id: d.id },
    linked: (id) => d.net.linkList().some((l) => l.deviceId === id),
    name: (id) => `Mac ${id}`,
    call: async (id, op, args) => {
      d.away.calls++;
      if (d.away.on || (d.away.after !== undefined && d.away.calls > d.away.after)) throw new PeerError('away', `${id} does not answer`, 503);
      const r = await d.net.call(id, op, args);
      return o.page ? o.page(r) : r;
    },
    flat: o.flat ?? null,
    ...(o.applyWaiting ? { applyWaiting: o.applyWaiting } : {}),
    pageLimit: 3,
    now: () => new Date(NOW),
    onState: (s) => o.states?.push(s),
    ...(o.log ? { log: o.log } : {}),
  });
}

/** The person-level rows of a store: 7 reminders, 5 items (two archived long ago), 150 runs, 70 daily logs. */
async function seedPerson(p: DbProvider, tag: string): Promise<void> {
  for (let i = 0; i < 7; i++) {
    await p.writer().upsertReminder(P, { uid: `r${i}`, projectId: P, kind: i % 2 ? 'note' : 'custom', text: `${tag} ${i}`, createdAt: iso(i * DAY) } as ReminderDoc);
  }
  const item = (uid: string, over: Partial<BriefingItemDoc>): BriefingItemDoc => ({ uid, key: uid, groupKey: 'g', status: 'open', dueAt: iso(0), updatedAt: iso(0), ...over }) as unknown as BriefingItemDoc;
  await p.briefing().upsertBriefingItem(P, item('i-open', {}));
  await p.briefing().upsertBriefingItem(P, item('i-new', { status: 'archived', archivedAt: iso(2 * DAY) }));
  await p.briefing().upsertBriefingItem(P, item('i-old', { status: 'archived', archivedAt: iso(200 * DAY), updatedAt: iso(200 * DAY) }));
  await p.briefing().upsertBriefingItem(P, item('i-older', { status: 'archived', archivedAt: iso(400 * DAY), updatedAt: iso(400 * DAY) }));
  await p.briefing().upsertBriefingItem(P, item('i-open2', {}));
  for (let i = 0; i < 150; i++) {
    await p.briefing().upsertBriefingRun(P, { uid: `run-${String(i).padStart(3, '0')}`, startedAt: iso(i * 3_600_000), status: 'ok' } as unknown as BriefingRunDoc);
  }
  for (let i = 0; i < 70; i++) {
    const date = iso(i * DAY).slice(0, 10);
    await p.briefing().upsertDailyLog(P, { uid: date, date, updatedAt: iso(i * DAY) } as unknown as DailyLogDoc);
  }
}

/** The counts of every row a store holds, tombstones included. */
async function personCounts(p: DbProvider): Promise<Record<string, number>> {
  return {
    reminders: (await p.writer().getReminders(P)).length,
    briefingItems: (await p.briefing().getBriefingItems(P)).length,
    briefingRuns: (await p.briefing().getBriefingRuns(P)).length,
    dailyLogs: (await p.briefing().getDailyLogs(P)).length,
  };
}

const FULL = { reminders: 7, briefingItems: 5, briefingRuns: 150, dailyLogs: 70 };

test('exportPage: sorted by uid, at most `limit`, never past the byte cap (one row always), `next` while more follow', () => {
  const rows: Doc[] = ['c', 'a', 'e', 'b', 'd'].map((uid) => ({ uid, text: 'x'.repeat(100) }));
  assert.deepEqual(exportPage(rows, undefined, 2).rows.map((r) => r.uid), ['a', 'b']);
  assert.equal(exportPage(rows, undefined, 2).next, 'b');
  assert.deepEqual(exportPage(rows, 'b', 2).rows.map((r) => r.uid), ['c', 'd']);
  const last = exportPage(rows, 'd', 2);
  assert.deepEqual(last.rows.map((r) => r.uid), ['e']);
  assert.equal(last.next, undefined);
  assert.deepEqual(exportPage(rows, 'e', 2), { rows: [] });
  // 250 bytes: two rows of ~120 bytes fit, the third does not.
  assert.deepEqual(exportPage(rows, undefined, 10, 250).rows.map((r) => r.uid), ['a', 'b']);
  assert.deepEqual(exportPage(rows, undefined, 10, 1).rows.map((r) => r.uid), ['a']);
});

test('person.export: a read any linked device may make; it is in the read-only ops; its pages carry no `complete` any more', async () => {
  assert.ok(READ_ONLY_OPS.includes('person.export'));
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const page = (await b.net.call('dev-a', 'person.export', { coll: 'briefingRuns', limit: 40 })) as { rows: Doc[]; next?: string };
  assert.equal(page.rows.length, 40);
  assert.equal(page.next, 'run-039');
  assert.equal('complete' in page, false);
  await assert.rejects(b.net.call('dev-a', 'person.export', { coll: 'workUnits' }), (e: PeerError) => e.code === 'bad_request');
  // A device that never held person-level rows answers with empty pages.
  const empty = (await a.net.call('dev-b', 'person.export', { coll: 'reminders' })) as { rows: Doc[]; next?: string };
  assert.deepEqual(empty, { rows: [], digest: '' });
});

test('case 1: the new master takes every row from the linked old master, in pages, older than the topics’ window too', async () => {
  const a = device('dev-a', { pageBytes: 2_000 });
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const states: TakeoverState[] = [];
  const t = takeover(b, { states });
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  assert.equal(t.taking(), true);
  assert.equal(readTakeover(b.dir)?.state, 'taking');
  assert.equal(takeoverBlock(b.dir, 'dev-b'), takingOverSentence('Mac dev-a'));
  const s = await t.run();
  assert.equal(s?.state, 'done');
  assert.equal(s?.via, 'link');
  assert.equal(s?.from, 'dev-a');
  assert.deepEqual(await personCounts(b.provider), FULL);
  // Every page was small: many calls (3 rows a page, a 2 KB cap at the door).
  assert.ok(b.away.calls >= 70, `calls ${b.away.calls}`);
  // The rows older than the 60-day window of the topics came along.
  assert.ok((await b.provider.briefing().getBriefingItem(P, 'i-older')) !== null);
  assert.equal((await b.provider.briefing().getDailyLogs(P)).length, 70);
  // The old master kept its rows.
  assert.deepEqual(await personCounts(a.provider), FULL);
  assert.equal(t.taking(), false);
  assert.equal(takeoverBlock(b.dir, 'dev-b'), null);
  // `taking` at the start, `taking` again with rowsDone once its rows are in (before the waiting notes), then done.
  assert.deepEqual(states.map((x) => x.state), ['taking', 'taking', 'done']);
  assert.deepEqual(states.map((x) => x.rowsDone ?? false), [false, true, false]);
});

test('case 1: the old master goes away half way: still taking, one wait recorded, done once it is back; nothing doubled', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const states: TakeoverState[] = [];
  const t = takeover(b, { states });
  t.begin('dev-a', 'dev-b');
  b.away.after = 5; // the sixth page does not come
  let s = await t.run();
  assert.equal(s?.state, 'taking');
  assert.match(String(s?.error), /does not answer/);
  // Nothing half is written: the rows go in only once every page is there.
  assert.deepEqual(await personCounts(b.provider), { reminders: 0, briefingItems: 0, briefingRuns: 0, dailyLogs: 0 });
  // A second try while it is still away: the same state, not written again.
  s = await t.run();
  assert.equal(s?.state, 'taking');
  assert.equal(states.length, 2);
  // Back.
  b.away.after = undefined;
  s = await t.run();
  assert.equal(s?.state, 'done');
  assert.deepEqual(await personCounts(b.provider), FULL);
});

test('run twice (and at once): the same rows, never doubled; a finished take-over is not run again', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const t = takeover(b);
  t.begin('dev-a', 'dev-b');
  const [x, y] = await Promise.all([t.run(), t.run()]);
  assert.equal(x, y);
  assert.equal(x?.state, 'done');
  // Asked again for the same change (a settings echo): it runs again, by id, and changes nothing.
  assert.equal(t.begin('dev-a', 'dev-b'), true);
  assert.equal((await t.run())?.state, 'done');
  assert.deepEqual(await personCounts(b.provider), FULL);
  // run() after done is a no-op.
  const calls = b.away.calls;
  await t.run();
  assert.equal(b.away.calls, calls);
});

test('a repeated take-over of the same set changes nothing: not a row of either store differs', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  // B holds rows of its own: a timed edit newer than A's copy, an untimed differing copy, a tombstone and a note A lacks.
  await b.provider.writer().upsertReminder(P, rem('r1', 'newer on B', iso(-1000)));
  await b.provider.writer().upsertReminder(P, { uid: 'r2', projectId: P, kind: 'note', text: 'B’s untimed copy', createdAt: iso(0) } as ReminderDoc);
  await b.provider.writer().upsertReminder(P, reminderTombstone(null, 'r3', P, iso(60_000)));
  await b.provider.writer().upsertReminder(P, rem('only-b', 'only on B', iso(0)));
  await link(a, b);
  const first = takeover(b);
  first.begin('dev-a', 'dev-b');
  assert.equal((await first.run())?.state, 'done');
  const bBytes = await personBytes(b.provider);
  const aBytes = await personBytes(a.provider);
  const again = takeover(b);
  assert.equal(again.begin('dev-gone', 'dev-a'), false);
  assert.equal(again.begin('dev-a', 'dev-b'), true);
  assert.equal((await again.run())?.state, 'done');
  assert.equal(await personBytes(b.provider), bBytes);
  assert.equal(await personBytes(a.provider), aBytes);
  assert.deepEqual(removedFiles(b), []);
});

test('a restart in the middle goes on; a master change made while the daemon was stopped is found at start', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  // B ran with A as the master, then stopped; the person chose B meanwhile.
  const first = takeover(b);
  assert.equal(first.startup('dev-a'), false);
  assert.equal(readTakeover(b.dir)?.master, 'dev-a');
  const next = takeover(b);
  assert.equal(next.startup('dev-b'), true);
  assert.equal(next.taking(), true);
  b.away.on = true;
  await next.run();
  // Stopped again while taking: the next start goes on.
  const third = takeover(b);
  assert.equal(third.startup('dev-b'), true);
  b.away.on = false;
  assert.equal((await third.run())?.state, 'done');
  assert.deepEqual(await personCounts(b.provider), FULL);
  // A fresh start with no file at all takes nothing and says nothing.
  const c = device('dev-c');
  const fresh = takeover(c);
  assert.equal(fresh.startup('dev-c'), false);
  assert.equal(readTakeover(c.dir)?.state, 'none');
  assert.equal(readTakeover(c.dir)?.note, null);
});

test('a state file that cannot be read: the start takes nothing and writes `none`; one an earlier build wrote with `merged` and `incomplete` is read without them', async () => {
  const dir = tmpDir();
  writeFileSync(join(dir, TAKEOVER_FILE), '{ not json');
  assert.equal(readTakeover(dir), null);
  const d = { ...device('dev-b'), dir };
  const t = takeover(d);
  assert.equal(t.startup('dev-b'), false);
  assert.equal(readTakeover(dir)?.state, 'none');
  writeFileSync(join(dir, TAKEOVER_FILE), JSON.stringify({ v: 1, master: 'dev-b', from: 'dev-a', state: 'done', via: 'link', at: iso(0), merged: true, incomplete: true }));
  const s = readTakeover(dir) as unknown as Record<string, unknown>;
  assert.equal(s.state, 'done');
  assert.equal('merged' in s, false);
  assert.equal('incomplete' in s, false);
});

test('switching back runs the same steps the other way: A takes back what B holds now, and B keeps its rows', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const tb = takeover(b);
  tb.begin('dev-a', 'dev-b');
  assert.equal((await tb.run())?.state, 'done');
  // B, the master now, gets a new note and archives an item.
  await b.provider.writer().upsertReminder(P, { uid: 'r-b', projectId: P, kind: 'note', text: 'made on B', createdAt: iso(0), updatedAt: iso(0) } as ReminderDoc);
  const open = await b.provider.briefing().getBriefingItem(P, 'i-open');
  await b.provider.briefing().upsertBriefingItem(P, { ...(open as BriefingItemDoc), status: 'archived', archivedAt: iso(0), updatedAt: new Date(NOW + 1000).toISOString() } as BriefingItemDoc);
  // A stops being the master (B is), then becomes it again.
  const ta = takeover(a);
  assert.equal(ta.begin('dev-a', 'dev-b'), false);
  assert.equal(readTakeover(a.dir)?.state, 'none');
  assert.equal(ta.begin('dev-b', 'dev-a'), true);
  const s = await ta.run();
  assert.equal(s?.state, 'done');
  assert.equal(s?.from, 'dev-b');
  assert.ok((await a.provider.writer().getReminders(P)).some((r) => r.uid === 'r-b'));
  assert.equal((await a.provider.briefing().getBriefingItem(P, 'i-open'))?.status, 'archived');
  assert.deepEqual(await personCounts(a.provider), { ...FULL, reminders: 8 });
  assert.deepEqual(await personCounts(b.provider), { ...FULL, reminders: 8 });
});

test('three devices: C takes over from B, the master, not from A', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  const c = device('dev-c');
  await seedPerson(b.provider, 'B');
  await a.provider.writer().upsertReminder(P, { uid: 'stale-on-a', projectId: P, kind: 'note', text: 'old', createdAt: iso(500 * DAY) } as ReminderDoc);
  await link(a, c);
  await link(b, c);
  const t = takeover(c);
  t.begin('dev-b', 'dev-c');
  assert.equal((await t.run())?.state, 'done');
  assert.deepEqual(await personCounts(c.provider), FULL);
  assert.ok(!(await c.provider.writer().getReminders(P)).some((r) => r.uid === 'stale-on-a'));
});

test('a take-over removes nothing: this Mac’s own rows stay, a differing copy with no time to compare stays, and no removed-*.json is written (the flat layout’s merge neither)', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  // B holds rows A does not (a note, a Briefing run) and its own untimed version of one of A's (untimed) notes.
  await b.provider.writer().upsertReminder(P, { uid: 'only-on-b', projectId: P, kind: 'note', text: 'kept on B', createdAt: iso(DAY) } as ReminderDoc);
  await b.provider.writer().upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'B 1, edited on B', createdAt: iso(DAY) } as ReminderDoc);
  await b.provider.briefing().upsertBriefingRun(P, { uid: 'run-only-on-b', startedAt: iso(1), status: 'ok' } as unknown as BriefingRunDoc);
  await link(a, b);
  const t = takeover(b);
  t.begin('dev-a', 'dev-b');
  assert.equal((await t.run())?.state, 'done');
  assert.deepEqual(await personCounts(b.provider), { ...FULL, reminders: 8, briefingRuns: 151 });
  assert.equal((await b.provider.writer().getReminders(P)).find((r) => r.uid === 'r1')?.text, 'B 1, edited on B', 'neither has a time: B’s stays');
  assert.deepEqual(removedFiles(b), []);
  // The flat layout merges too: a row only this part holds survives, and no file is written.
  const db = new MemoryDocDb();
  const flat = createMemoryProvider({ db });
  const partC = createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, 'dev-c') });
  await seedPerson(flat, 'flat');
  await partC.writer().upsertReminder(P, { uid: 'only-here', projectId: P, kind: 'note', text: 'mine', createdAt: iso(0) } as ReminderDoc);
  await partC.docDb!().create(PORT_PATH, { from: 'flat', at: iso(DAY), counts: {}, master: false, masterDeviceId: 'dev-a', deviceId: 'dev-c', markedAt: null });
  const c = device('dev-c', { provider: partC });
  const tc = takeover(c, { flat: { provider: flat, identity: { provider: 'memory', id: 'db', root: '' } }, identity: { provider: 'memory', id: 'db', root: devicePrefix(DEFAULT_FIRESTORE_ROOT, 'dev-c') } });
  tc.begin('dev-a', 'dev-c');
  assert.equal((await tc.run())?.via, 'flat');
  assert.ok((await partC.writer().getReminders(P)).some((r) => r.uid === 'only-here'));
  assert.deepEqual(removedFiles(c), []);
});

test('case 2: the old master is not linked, on Firestore: the rows come from the flat layout once, and meta/port says so', async () => {
  const db = new MemoryDocDb();
  const flat = createMemoryProvider({ db });
  const part = (id: string): string => devicePrefix(DEFAULT_FIRESTORE_ROOT, id);
  const partB = createMemoryProvider({ db, prefix: part('dev-b') });
  await seedPerson(flat, 'flat');
  // B's part was copied as a device that was not the master.
  await partB.docDb!().create(PORT_PATH, { from: 'flat', at: iso(DAY), counts: {}, master: false, masterDeviceId: 'dev-a', deviceId: 'dev-b', markedAt: null });
  const b = device('dev-b', { provider: partB });
  const t = takeover(b, { flat: { provider: flat, identity: { provider: 'memory', id: 'db', root: '' } }, identity: { provider: 'memory', id: 'db', root: part('dev-b') } });
  t.begin('dev-a', 'dev-b');
  const s = await t.run();
  assert.equal(s?.state, 'done');
  assert.equal(s?.via, 'flat');
  assert.deepEqual(await personCounts(partB), FULL);
  assert.equal((await readPort(partB))?.personTakenAt, new Date(NOW).toISOString());
  // Becoming the master again later: the flat rows are not taken twice (case 3 then).
  const again = takeover(b, { flat: { provider: flat, identity: { provider: 'memory', id: 'db', root: '' } }, identity: { provider: 'memory', id: 'db', root: part('dev-b') } });
  again.begin('dev-a', 'dev-b');
  const s2 = await again.run();
  assert.equal(s2?.state, 'none');
  assert.match(String(s2?.note), /could not be reached/);
  // The flat layout is unchanged; nothing of another device's part was written.
  assert.deepEqual(await personCounts(flat), FULL);
  assert.ok(![...db.docs.keys()].some((k) => k.startsWith(`${part('dev-a')}/`)));
});

test('case 2 is a merge: rows from the flat layout never remove what this device’s part already holds, and a timed edit here beats the flat layout’s untimed copy', async () => {
  const db = new MemoryDocDb();
  const flat = createMemoryProvider({ db });
  const part = (id: string): string => devicePrefix(DEFAULT_FIRESTORE_ROOT, id);
  const partB = createMemoryProvider({ db, prefix: part('dev-b') });
  await seedPerson(flat, 'flat');
  await partB.docDb!().create(PORT_PATH, { from: 'flat', at: iso(DAY), counts: {}, master: false, masterDeviceId: 'dev-a', deviceId: 'dev-b', markedAt: null });
  await partB.writer().upsertReminder(P, { uid: 'only-here', projectId: P, kind: 'note', text: 'kept', createdAt: iso(0) } as ReminderDoc);
  await partB.writer().upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'edited here', createdAt: iso(DAY) } as ReminderDoc);
  await partB.writer().upsertReminder(P, rem('r3', 'edited here with a time', iso(60_000)));
  const b = device('dev-b', { provider: partB });
  const t = takeover(b, { flat: { provider: flat, identity: { provider: 'memory', id: 'db', root: '' } }, identity: { provider: 'memory', id: 'db', root: part('dev-b') } });
  t.begin('dev-a', 'dev-b');
  const s = await t.run();
  assert.equal(s?.via, 'flat');
  assert.equal(s?.state, 'done');
  assert.deepEqual(await personCounts(partB), { ...FULL, reminders: 8 });
  assert.ok((await reminderIds(partB)).includes('only-here'));
  assert.equal((await partB.writer().getReminders(P)).find((r) => r.uid === 'r1')?.text, 'edited here', 'no time on either side: this part’s copy stays');
  assert.equal((await partB.writer().getReminders(P)).find((r) => r.uid === 'r3')?.text, 'edited here with a time', 'the flat layout’s copy has no time: it never replaces');
});

test('case 3: not linked, not Firestore: it starts with what it has and says so once; no previous master: nothing said', async () => {
  const b = device('dev-b');
  await b.provider.writer().upsertReminder(P, { uid: 'mine', projectId: P, kind: 'note', text: 'kept', createdAt: iso(0) } as ReminderDoc);
  const states: TakeoverState[] = [];
  const t = takeover(b, { states });
  assert.equal(t.begin('dev-gone', 'dev-b'), true);
  const s = await t.run();
  assert.equal(s?.state, 'none');
  assert.equal(s?.note, 'The old master device (Mac dev-gone) could not be reached. This Mac starts with the notes and Briefing it has.');
  assert.equal((await b.provider.writer().getReminders(P)).length, 1);
  assert.deepEqual(states.map((x) => x.state), ['taking', 'taking', 'none']);
  // A fresh install naming itself: no line, no taking.
  const c = device('dev-c');
  const tc = takeover(c);
  assert.equal(tc.begin(null, 'dev-c'), false);
  assert.equal(readTakeover(c.dir)?.state, 'none');
  assert.equal(readTakeover(c.dir)?.note, null);
  assert.equal(readTakeover(c.dir)?.from, null);
});

test('the old master goes for good while taking: once it is unlinked, the next try starts with what this Mac has', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const t = takeover(b);
  t.begin('dev-a', 'dev-b');
  b.away.on = true;
  assert.equal((await t.run())?.state, 'taking');
  b.net.unlink('dev-a');
  const s = await t.run();
  assert.equal(s?.state, 'none');
  assert.ok(s?.note);
});

test('while taking: no person-level topic, no master-only listener, no reminder or Briefing notice; all back once done', () => {
  const taking = personGate({ master: true, taking: true, linked: true });
  assert.deepEqual(taking, { topics: false, notices: false, listener: taking.listener });
  for (const name of ['reminders', 'openItems', 'recentItems', 'briefingRuns', 'dailyLogs']) assert.equal(taking.listener(name), false);
  const done = personGate({ master: true, taking: false, linked: true });
  assert.equal(done.topics, true);
  assert.equal(done.notices, true);
  for (const name of ['reminders', 'openItems', 'recentItems', 'briefingRuns', 'dailyLogs']) assert.equal(done.listener(name), true);
  // A master with no link: its own listeners and notices, no topics for nobody.
  const alone = personGate({ master: true, taking: false, linked: false });
  assert.equal(alone.topics, false);
  assert.equal(alone.notices, true);
  assert.equal(alone.listener('reminders'), true);
  assert.equal(alone.listener('dailyLogs'), false);
  // Not the master: notices from the master's copy, nothing of its own.
  const other = personGate({ master: false, taking: false, linked: true });
  assert.equal(other.topics, false);
  assert.equal(other.notices, true);
  assert.equal(other.listener('reminders'), false);
  assert.equal(MASTER_TOPICS.length, 4);
});

test('the file the board reads: written at every step, never with a key or a path in it, and with no `merged` or `incomplete`', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const t = takeover(b);
  t.begin('dev-a', 'dev-b');
  await t.run();
  const raw = readFileSync(join(b.dir, TAKEOVER_FILE), 'utf8');
  const j = JSON.parse(raw) as TakeoverState & Record<string, unknown>;
  assert.equal(j.v, 1);
  assert.equal(j.master, 'dev-b');
  assert.equal(j.fromName, 'Mac dev-a');
  assert.deepEqual(j.counts, FULL);
  assert.equal('merged' in j, false);
  assert.equal('incomplete' in j, false);
  assert.ok(!raw.includes(b.dir));
  assert.ok(existsSync(join(b.dir, TAKEOVER_FILE)));
});

test('a `complete` an older build puts on its pages is ignored: true or false, the rows merge the same', async () => {
  for (const complete of [true, false]) {
    const a = device('dev-a');
    const b = device('dev-b');
    await seedPerson(a.provider, 'A');
    await b.provider.writer().upsertReminder(P, rem('only-on-b', 'kept', iso(0)));
    await link(a, b);
    const t = takeover(b, { page: (r) => ({ ...(r as object), complete }) });
    t.begin('dev-a', 'dev-b');
    assert.equal((await t.run())?.state, 'done');
    assert.deepEqual(await personCounts(b.provider), { ...FULL, reminders: 8 }, `complete: ${complete}`);
    assert.deepEqual(removedFiles(b), []);
  }
});

// ── the merge carries edits and deletes (section 33) ──────────────────────────

/** Every person-level row of a store, as the bundle would hold it (sorted, keys sorted): two stores are the same when these are equal. */
async function personBytes(p: DbProvider): Promise<string> {
  return stableJson(personFile(await readPersonRows(p, P)).file);
}
/** The same without the field times (a merged row carries them written out, lib/person-rows.ts; the content is what must match). */
async function personContent(p: DbProvider): Promise<string> {
  return personBytes(p).then((s) => JSON.stringify(JSON.parse(s), (k, v) => (k === 'fieldAt' ? undefined : v)));
}
/** The reminders a reader sees: every one but the tombstones. */
const reminderIds = async (p: DbProvider): Promise<string[]> => (await p.writer().getReminders(P)).filter((r) => !isDeleted(r)).map((r) => r.uid).sort();
const removedFiles = (d: Dev): string[] => (existsSync(join(d.dir, 'port')) ? readdirSync(join(d.dir, 'port')).filter((f) => f.startsWith('removed-')) : []);
const rem = (uid: string, text: string, updatedAt?: string): ReminderDoc => ({ uid, projectId: P, kind: 'note', text, createdAt: iso(10 * DAY), ...(updatedAt ? { updatedAt } : {}) }) as ReminderDoc;
/** What the board or the door writes when a person deletes a reminder on `d` at `at`. */
async function deleteOn(d: Dev | DbProvider, uid: string, at: string): Promise<void> {
  const p = 'provider' in d ? d.provider : d;
  const prev = (await p.writer().getReminders(P)).find((r) => r.uid === uid) ?? null;
  await p.writer().upsertReminder(P, reminderTombstone(prev, uid, P, at));
}
const textOf = async (p: DbProvider, uid: string): Promise<string | undefined> => (await p.writer().getReminders(P)).find((r) => r.uid === uid)?.text;

/** A → B → A: B takes over from A, the person edits there, then A takes the master back. */
async function backAndForth(): Promise<{ a: Dev; b: Dev }> {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const tb = takeover(b);
  tb.begin('dev-a', 'dev-b');
  assert.equal((await tb.run())?.state, 'done');
  assert.equal(await personBytes(b.provider), await personBytes(a.provider));
  return { a, b };
}

async function switchBack(a: Dev): Promise<TakeoverState | null> {
  const ta = takeover(a);
  assert.equal(ta.begin('dev-a', 'dev-b'), false);
  assert.equal(ta.begin('dev-b', 'dev-a'), true);
  return ta.run();
}

test('A → B → A: a note edited on B, a reminder deleted on B (a tombstone) and a new note on B all end right on A; the merge carries the delete', async () => {
  const { a, b } = await backAndForth();
  const w = b.provider.writer();
  // r1 is a note (odd index): edited on B (the board stamps updatedAt). r2 is deleted on B. A new note is made on B.
  const r1 = (await w.getReminders(P)).find((r) => r.uid === 'r1')!;
  await w.upsertReminder(P, { ...r1, text: 'edited on B', updatedAt: iso(120_000) });
  await deleteOn(b, 'r2', iso(60_000));
  await w.upsertReminder(P, rem('r-b', 'made on B', iso(0)));
  // An item archived on B (the board stamps updatedAt).
  const open = (await b.provider.briefing().getBriefingItem(P, 'i-open')) as BriefingItemDoc;
  await b.provider.briefing().upsertBriefingItem(P, { ...open, status: 'archived', archivedAt: iso(0), updatedAt: new Date(NOW + 1000).toISOString() } as BriefingItemDoc);
  // A still holds the old copies of all of them.
  assert.equal(await textOf(a.provider, 'r1'), 'A 1');
  assert.ok((await reminderIds(a.provider)).includes('r2'));

  const s = await switchBack(a);
  assert.equal(s?.state, 'done');
  assert.equal(s?.via, 'link');
  assert.equal(await textOf(a.provider, 'r1'), 'edited on B', 'the note edited on B is not A’s stale copy');
  assert.ok(!(await reminderIds(a.provider)).includes('r2'), 'the reminder deleted on B does not come back');
  const r2 = (await a.provider.writer().getReminders(P)).find((r) => r.uid === 'r2');
  assert.equal(r2?.deletedAt, iso(60_000), 'A holds the tombstone');
  assert.equal(r2?.text, undefined, 'its content is cleared');
  assert.equal(await textOf(a.provider, 'r-b'), 'made on B');
  assert.equal((await a.provider.briefing().getBriefingItem(P, 'i-open'))?.status, 'archived');
  // A holds exactly what B holds (the field times written out aside), and B kept its rows.
  assert.equal(await personContent(a.provider), await personContent(b.provider));
  assert.deepEqual(await personCounts(a.provider), { ...FULL, reminders: 8 });
});

test('an old master that holds nothing at all removes nothing from the new master', async () => {
  const a = device('dev-a');
  // A is the new master and the old one answers with empty pages: it lost its data.
  const empty = device('dev-e');
  await link(a, empty);
  const t = takeover(a);
  t.begin('dev-e', 'dev-a');
  const s = await t.run();
  assert.equal(s?.state, 'done');
  assert.deepEqual(await personCounts(a.provider), { reminders: 0, briefingItems: 0, briefingRuns: 0, dailyLogs: 0 });
  // Now with rows on A: they stay.
  await seedPerson(a.provider, 'A');
  const t2 = takeover(a);
  t2.begin('dev-e', 'dev-a');
  assert.equal((await t2.run())?.state, 'done');
  assert.deepEqual(await personCounts(a.provider), FULL);
});

test('the old master goes away after page 3: nothing was written; once it is back its rows arrive whole and this Mac’s own stay', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(b.provider, 'B');
  await a.provider.writer().upsertReminder(P, { uid: 'stale-here', projectId: P, kind: 'note', text: 'only on A', createdAt: iso(0) } as ReminderDoc);
  await a.provider.briefing().upsertBriefingRun(P, { uid: 'run-stale', startedAt: iso(0), status: 'ok' } as unknown as BriefingRunDoc);
  await link(a, b);
  const before = await personBytes(a.provider);
  const t = takeover(a);
  t.begin('dev-b', 'dev-a');
  a.away.after = 3; // pages 1 to 3 arrive, the fourth does not
  const s = await t.run();
  assert.equal(s?.state, 'taking');
  assert.match(String(s?.error), /does not answer/);
  assert.equal(await personBytes(a.provider), before, 'not a row written, not a row removed');
  a.away.after = undefined;
  assert.equal((await t.run())?.state, 'done');
  assert.deepEqual(await reminderIds(a.provider), [...(await reminderIds(b.provider)), 'stale-here'].sort());
  assert.deepEqual(await personCounts(a.provider), { ...FULL, reminders: 8, briefingRuns: 151 });
});

test('an old master that gives a first page and then refuses (an older ks-flow) writes nothing', async () => {
  const a = device('dev-a');
  await a.provider.writer().upsertReminder(P, { uid: 'stale-here', projectId: P, kind: 'note', text: 'only on A', createdAt: iso(0) } as ReminderDoc);
  const seen: string[] = [];
  const old = new MasterTakeover({
    dataDir: a.dir,
    self: 'dev-a',
    projectId: P,
    provider: a.provider,
    identity: { provider: 'memory', id: 'dev-a' },
    linked: () => true,
    name: (id) => `Mac ${id}`,
    call: async (_id, op) => {
      seen.push(op);
      if (seen.length === 1) return { rows: [{ uid: 'x1', kind: 'note', createdAt: iso(0) }], next: 'x1' };
      throw new PeerError('unknown_op', 'older', 404);
    },
    pageLimit: 1,
    now: () => new Date(NOW),
  });
  assert.equal(old.begin('dev-b', 'dev-a'), true);
  const s = await old.run();
  assert.equal(s?.state, 'taking');
  assert.match(String(s?.error), /runs an older ks-flow/);
  assert.deepEqual(await reminderIds(a.provider), ['stale-here']);
});

test('E in a take-over: reminders (notes too) by updatedAt — an edit made on the old master replaces this Mac’s older copy, this Mac’s newer note stays, a timed copy beats an untimed one either way round, an untimed incoming row never replaces, a time more than five minutes ahead never wins and never shields', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  const w = (d: Dev): ReturnType<DbProvider['writer']> => d.provider.writer();
  // This Mac (A) holds r0..r6 from the seed (no time); give some of them one.
  await w(a).upsertReminder(P, rem('r1', 'A r1 older', iso(2 * DAY)));
  await w(a).upsertReminder(P, rem('r3', 'A r3 newer', iso(0)));
  await w(a).upsertReminder(P, rem('r5', 'A r5 (has a time, B none)', iso(DAY)));
  await w(a).upsertReminder(P, rem('r2', 'A r2 (no time, B has one)'));
  await w(a).upsertReminder(P, rem('r4', 'A r4 older', iso(DAY)));
  await w(a).upsertReminder(P, rem('r6', 'A r6 ten minutes ahead', iso(-600_000)));
  // B's copies.
  await w(b).upsertReminder(P, rem('r1', 'B r1 edited', iso(60_000)));
  await w(b).upsertReminder(P, rem('r3', 'B r3 older', iso(DAY)));
  await w(b).upsertReminder(P, rem('r5', 'B r5 (no time)'));
  await w(b).upsertReminder(P, rem('r2', 'B r2 (has a time)', iso(0)));
  await w(b).upsertReminder(P, rem('r4', 'B r4 ten minutes ahead', iso(-600_000)));
  await w(b).upsertReminder(P, rem('r0', 'B r0 (neither has a time)'));
  await w(b).upsertReminder(P, rem('r6', 'B r6 readable', iso(3 * DAY)));
  await w(b).upsertReminder(P, rem('b-note', 'only on B', iso(DAY)));
  await link(a, b);
  const ta = takeover(a);
  assert.equal(ta.begin('dev-b', 'dev-a'), true);
  assert.equal((await ta.run())?.state, 'done');
  assert.equal(await textOf(a.provider, 'r1'), 'B r1 edited', 'the edit made on the old master (newer) replaced this Mac’s older note');
  assert.equal(await textOf(a.provider, 'r3'), 'A r3 newer', 'this Mac’s newer note stays');
  assert.equal(await textOf(a.provider, 'r5'), 'A r5 (has a time, B none)', 'no updatedAt on the old master’s copy: this Mac’s stays');
  assert.equal(await textOf(a.provider, 'r2'), 'B r2 (has a time)', 'no updatedAt on this Mac’s copy: the timed one wins');
  assert.equal(await textOf(a.provider, 'r4'), 'A r4 older', 'a time ten minutes ahead of the clock does not win');
  assert.equal(await textOf(a.provider, 'r6'), 'B r6 readable', 'this Mac’s time ten minutes ahead does not shield its copy');
  assert.equal(await textOf(a.provider, 'r0'), 'A 0', 'no updatedAt on either side: this Mac’s stays');
  assert.equal(await textOf(a.provider, 'b-note'), 'only on B', 'a note this Mac lacked came');
  assert.deepEqual(await personCounts(a.provider), { ...FULL, reminders: 8 }, 'nothing was removed');
  assert.deepEqual(removedFiles(a), []);
});

test('Briefing items and daily logs merge field by field too (from 0.9 copies: each field at its row’s updatedAt); Briefing runs (no updatedAt) keep this Mac’s differing copy and add what it lacks', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  const bItem = (uid: string, title: string, updatedAt: string): BriefingItemDoc => ({ uid, key: uid, groupKey: 'g', status: 'open', dueAt: iso(0), title, updatedAt }) as unknown as BriefingItemDoc;
  const bLog = (date: string, logOffAt: string, updatedAt: string): DailyLogDoc => ({ uid: date, date, logInAt: null, logOffAt, updatedAt }) as unknown as DailyLogDoc;
  const dayOf = (n: number): string => iso(n * DAY).slice(0, 10);
  await b.provider.briefing().upsertBriefingItem(P, bItem('i-open', 'edited on B', iso(-60_000)));
  await b.provider.briefing().upsertBriefingItem(P, bItem('i-open2', 'B’s stale copy', iso(5 * DAY)));
  await b.provider.briefing().upsertBriefingItem(P, bItem('i-only-b', 'only on B', iso(0)));
  await b.provider.briefing().upsertDailyLog(P, bLog(dayOf(1), 'edited on B', iso(DAY - 3_600_000)));
  await b.provider.briefing().upsertDailyLog(P, bLog(dayOf(2), 'B’s stale log', iso(2 * DAY + 3_600_000)));
  await b.provider.briefing().upsertBriefingRun(P, { uid: 'run-000', startedAt: iso(0), status: 'failed' } as unknown as BriefingRunDoc);
  await b.provider.briefing().upsertBriefingRun(P, { uid: 'run-only-b', startedAt: iso(0), status: 'ok' } as unknown as BriefingRunDoc);
  const aItemBefore = await a.provider.briefing().getBriefingItem(P, 'i-open2');
  const aLogBefore = (await a.provider.briefing().getDailyLogs(P)).find((l) => l.uid === dayOf(2));
  await link(a, b);
  const ta = takeover(a);
  ta.begin('dev-b', 'dev-a');
  assert.equal((await ta.run())?.state, 'done');
  assert.equal(((await a.provider.briefing().getBriefingItem(P, 'i-open')) as unknown as { title?: string }).title, 'edited on B');
  assert.equal((await a.provider.briefing().getDailyLogs(P)).find((l) => l.uid === dayOf(1))?.logOffAt, 'edited on B');
  // B's stale copy loses every field A has (A's are later); the title A never had comes from B (a field never set here is older than any).
  const open2 = (await a.provider.briefing().getBriefingItem(P, 'i-open2')) as unknown as Record<string, unknown>;
  const before = aItemBefore as unknown as Record<string, unknown>;
  for (const k of Object.keys(before)) assert.deepEqual(open2[k], before[k], k);
  assert.equal(open2.title, 'B’s stale copy');
  // The same for the log: A's own fields stay; the times A never set come from B.
  const log2 = (await a.provider.briefing().getDailyLogs(P)).find((l) => l.uid === dayOf(2)) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(aLogBefore as unknown as Record<string, unknown>)) assert.deepEqual(log2[k], v, k);
  assert.equal(log2.logOffAt, 'B’s stale log');
  assert.equal((await a.provider.briefing().getBriefingRuns(P)).find((r) => r.uid === 'run-000')?.status, 'ok');
  assert.ok((await a.provider.briefing().getBriefingRuns(P)).some((r) => r.uid === 'run-only-b'));
  assert.deepEqual(await personCounts(a.provider), { reminders: 7, briefingItems: 6, briefingRuns: 151, dailyLogs: 70 });
});

// ── review round 18 (spec section 33): the sequences that removed notes, now harmless ──

test('round 18 A: two Macs, A’s daemon down across B’s whole period, the master back to A, then to B: every note made on any master survives, a note deleted anywhere stays deleted', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  const ta = takeover(a);
  assert.equal(ta.startup('dev-a'), false, 'A: the master from the start');
  // The master moves to B; A's daemon is down and never sees it.
  const tb = takeover(b);
  tb.begin('dev-a', 'dev-b');
  assert.equal((await tb.run())?.state, 'done');
  // B's period: a new note, an edit, a delete.
  await b.provider.writer().upsertReminder(P, rem('made-on-b', 'made on B', iso(3_600_000)));
  await b.provider.writer().upsertReminder(P, rem('r3', 'edited on B', iso(3_500_000)));
  await deleteOn(b, 'r1', iso(3_400_000));
  // The master goes back to A while A was down: A's file still says A, so it takes nothing (finding A).
  const aStart = takeover(a);
  assert.equal(aStart.startup('dev-a'), false);
  // A's period: a note made, a note deleted.
  await a.provider.writer().upsertReminder(P, rem('made-on-a', 'made on A', iso(1_800_000)));
  await deleteOn(a, 'r5', iso(1_700_000));
  // The master goes to B again: B merges A's set (which never had B's period) and removes nothing.
  const tb2 = takeover(b);
  assert.equal(tb2.begin('dev-a', 'dev-b'), true);
  assert.equal((await tb2.run())?.state, 'done');
  const onB = await reminderIds(b.provider);
  assert.ok(onB.includes('made-on-b') && onB.includes('made-on-a'), 'every note made on either master is on B');
  assert.ok(!onB.includes('r1'), 'deleted on B: stays deleted');
  assert.ok(!onB.includes('r5'), 'deleted on A: deleted on B too');
  assert.equal(await textOf(b.provider, 'r3'), 'edited on B');
  // And when A takes the master properly, it ends with the same live notes.
  const ta2 = takeover(a);
  assert.equal(ta2.begin('dev-a', 'dev-b'), false);
  assert.equal(ta2.begin('dev-b', 'dev-a'), true);
  assert.equal((await ta2.run())?.state, 'done');
  assert.deepEqual(await reminderIds(a.provider), onB);
  assert.equal(await textOf(a.provider, 'r3'), 'edited on B');
  assert.deepEqual(removedFiles(a), []);
  assert.deepEqual(removedFiles(b), []);
});

/** A, B and C linked with each other; A the master from the start with its rows; B and C each hold a note of their own. */
async function threeMacs(): Promise<{ a: Dev; b: Dev; c: Dev }> {
  const a = device('dev-a');
  const b = device('dev-b');
  const c = device('dev-c');
  await seedPerson(a.provider, 'A');
  // A note B applied earlier (from its waiting queue, when it last was the master): only B holds it.
  await b.provider.writer().upsertReminder(P, { uid: 'b-note', projectId: P, kind: 'note', text: 'applied on B', createdAt: iso(DAY) } as ReminderDoc);
  // C holds a note of its own and an old copy of r1 that differs from A's.
  await c.provider.writer().upsertReminder(P, { uid: 'c-note', projectId: P, kind: 'note', text: 'only on C', createdAt: iso(DAY) } as ReminderDoc);
  await c.provider.writer().upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'C’s old copy', createdAt: iso(DAY) } as ReminderDoc);
  await link(a, b);
  await link(b, c);
  await link(a, c);
  return { a, b, c };
}

/** B starts to take over from A, and A goes away after page 1: B is `taking`, its rows not in. */
async function bStopped(a: Dev, b: Dev): Promise<MasterTakeover> {
  const ta = takeover(a);
  assert.equal(ta.startup('dev-a'), false, 'A: the master from the start');
  const tb = takeover(b);
  assert.equal(tb.begin('dev-a', 'dev-b'), true);
  b.away.after = 1;
  const s = await tb.run();
  assert.equal(s?.state, 'taking');
  assert.equal(s?.rowsDone, undefined);
  b.away.after = undefined;
  return tb;
}

const SEED_IDS = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6'];

test('round 18, three Macs with B down: B is stopped before its rows are in, the master moves to C (which takes B’s partial set) and back to A: every note made anywhere survives, a note deleted on C stays deleted on A', async () => {
  const { a, b, c } = await threeMacs();
  const tb = await bStopped(a, b);
  // The master moves to C: B leaves its take-over without rows.
  assert.equal(tb.begin('dev-b', 'dev-c'), false);
  assert.equal(readTakeover(b.dir)?.state, 'none');
  const tc = takeover(c);
  assert.equal(tc.begin('dev-b', 'dev-c'), true);
  assert.equal((await tc.run())?.state, 'done');
  assert.deepEqual(await reminderIds(c.provider), ['b-note', 'c-note', 'r1']);
  // C's period: a note made, a note deleted.
  await c.provider.writer().upsertReminder(P, rem('made-on-c', 'made on C', iso(60_000)));
  await deleteOn(c, 'c-note', iso(30_000));
  // Back to A, which takes from C, the master before it.
  const aIds = await reminderIds(a.provider);
  const ta = takeover(a);
  assert.equal(ta.begin('dev-a', 'dev-c'), false);
  assert.equal(ta.begin('dev-c', 'dev-a'), true);
  const s = await ta.run();
  assert.equal(s?.state, 'done');
  assert.equal(s?.via, 'link');
  const onA = await reminderIds(a.provider);
  for (const id of aIds) assert.ok(onA.includes(id), `A kept ${id}`);
  assert.deepEqual(onA, ['b-note', 'made-on-c', ...SEED_IDS].sort());
  assert.ok(!onA.includes('c-note'), 'deleted on C: stays deleted on A');
  assert.equal(await textOf(a.provider, 'r1'), 'A 1', 'neither copy has a time: A’s own stays');
  assert.deepEqual(removedFiles(a), []);
  assert.deepEqual(await reminderIds(b.provider), ['b-note'], 'B keeps its rows');
});

test('round 17: A → B (left taking without rows) → C → A keeps every row on A and gains the others', async () => {
  const { a, b, c } = await threeMacs();
  const tb = await bStopped(a, b);
  const aRows = await personBytes(a.provider);
  // The master moves to C; C takes from B.
  assert.equal(tb.begin('dev-b', 'dev-c'), false);
  const tc = takeover(c);
  assert.equal(tc.begin('dev-b', 'dev-c'), true);
  assert.equal((await tc.run())?.state, 'done');
  // Back to A, which takes from C.
  const ta = takeover(a);
  assert.equal(ta.begin('dev-c', 'dev-a'), true);
  const sa = await ta.run();
  assert.equal(sa?.state, 'done');
  assert.equal(sa?.via, 'link');
  assert.deepEqual(removedFiles(a), [], 'nothing was removed, so no removed file');
  assert.deepEqual(await reminderIds(a.provider), ['b-note', 'c-note', ...SEED_IDS].sort());
  assert.equal(await textOf(a.provider, 'r1'), 'A 1', 'A’s own differing row is kept');
  assert.equal((await personCounts(a.provider)).briefingRuns, FULL.briefingRuns);
  assert.ok((await personBytes(a.provider)) !== aRows, 'and it gained the notes the others held');
});

test('B is stopped before its rows are in and the master goes back to A: A merges B’s set, nobody’s rows are removed, B’s note reaches A, C is not touched', async () => {
  const { a, b, c } = await threeMacs();
  const tb = await bStopped(a, b);
  const cBefore = await personBytes(c.provider);
  assert.equal(tb.begin('dev-b', 'dev-a'), false);
  assert.equal(readTakeover(b.dir)?.state, 'none');
  const ta = takeover(a);
  assert.equal(ta.begin('dev-a', 'dev-b'), false);
  assert.equal(ta.begin('dev-b', 'dev-a'), true);
  const s = await ta.run();
  assert.equal(s?.state, 'done');
  assert.deepEqual(await personCounts(a.provider), { ...FULL, reminders: 8 });
  assert.ok((await reminderIds(a.provider)).includes('b-note'));
  assert.equal(await textOf(a.provider, 'r1'), 'A 1');
  assert.deepEqual(removedFiles(a), []);
  assert.deepEqual(await reminderIds(b.provider), ['b-note'], 'B keeps its rows');
  assert.equal(await personBytes(c.provider), cBefore, 'C is not touched');
});

test('this device stays the master but the old master changes while it is taking: it takes from the new old master, by merge, and keeps its own note', async () => {
  const { a, b, c } = await threeMacs();
  const tb = await bStopped(a, b);
  assert.equal(tb.begin('dev-c', 'dev-b'), true);
  assert.equal(readTakeover(b.dir)?.from, 'dev-c');
  const s = await tb.run();
  assert.equal(s?.state, 'done');
  assert.deepEqual(await reminderIds(b.provider), ['b-note', 'c-note', 'r1']);
  assert.deepEqual(removedFiles(b), [], 'b-note is not removed');
  void a;
});

// ── person.write while this device takes over (designer's answer 4) ───────────

const reminderDoc = (uid: string, text: string): Doc => ({ uid, kind: 'note', text, createdAt: iso(0) }) as unknown as Doc;
const writeArgs = (uid: string, text: string): Doc => ({ coll: 'reminders', op: 'set', id: uid, doc: reminderDoc(uid, text) });

test('a person.write that reaches the device while it takes over is queued by the caller (not accepted, not lost), retried no faster than the first retry delay, and lands once the take-over ends', async () => {
  const RETRY = 60;
  let sentence: string | null = 'Taking over the notes and Briefing from Mac dev-b…';
  let asked = 0;
  const a = device('dev-a', { master: true, takingOver: () => (asked++, sentence), retryMs: RETRY });
  const c = device('dev-c', { retryMs: RETRY });
  await link(a, c);
  const t0 = Date.now();
  // The caller is a daemon: PeerNet.call with queue (callDoor, then the away queue).
  const first = await c.net.call('dev-a', 'person.write', writeArgs('r-c1', 'first'), { queue: true });
  assert.deepEqual(first, { queued: true });
  const second = await c.net.call('dev-a', 'person.write', { coll: 'reminders', op: 'delete', id: 'r-c0' }, { queue: true });
  assert.deepEqual(second, { queued: true });
  const queue = (): string[] => listQueue(join(c.dir, 'peer-outbox'), 'dev-a').map((e) => String(e.args.id));
  assert.deepEqual(queue(), ['r-c1', 'r-c0'], 'in the order they were made');
  // The retry timer asks again, over and over, but never faster than its first delay. Wait for the third ask (an event of the timer, not a wall-clock guess) and then check how fast they came.
  await until(() => asked >= 3, 'the retry timer to ask three times');
  await sleep(RETRY * 2); // a little longer: a spin would show in the count
  const elapsed = Date.now() - t0;
  assert.ok(asked >= 3, `retried (${asked} calls)`);
  assert.ok(asked <= Math.floor(elapsed / RETRY) + 2, `${asked} calls in ${elapsed} ms: not faster than one per ${RETRY} ms`);
  assert.deepEqual(await reminderIds(a.provider), [], 'nothing was accepted');
  assert.deepEqual(queue(), ['r-c1', 'r-c0'], 'and nothing was lost or moved to failed/');
  assert.equal(existsSync(join(c.dir, 'peer-outbox', 'failed')) ? listQueue(join(c.dir, 'peer-outbox'), 'failed').length : 0, 0);
  // person.get and person.export answer while it takes over.
  assert.deepEqual(await c.net.call('dev-a', 'person.get', { coll: 'reminders', id: 'r-c1' }), { doc: null });
  assert.deepEqual(await c.net.call('dev-a', 'person.export', { coll: 'reminders' }), { rows: [], digest: '' });
  // The take-over ends: the queued writes arrive, in order, and the queue empties (the delete as a tombstone).
  await a.provider.writer().upsertReminder(P, { uid: 'r-c0', projectId: P, kind: 'note', text: 'to be deleted', createdAt: iso(0) } as ReminderDoc);
  sentence = null;
  await until(async () => (await reminderIds(a.provider)).includes('r-c1') && queue().length === 0, 'the queued writes arrive');
  assert.deepEqual(await reminderIds(a.provider), ['r-c1']);
  assert.equal(await textOf(a.provider, 'r-c1'), 'first');
  assert.ok(isDeleted((await a.provider.writer().getReminders(P)).find((r) => r.uid === 'r-c0')), 'r-c0 is a tombstone');
});

test('a write made while A takes over from B arrives after the merge, so the take-over never overwrites it', async () => {
  let t: MasterTakeover | null = null;
  const a = device('dev-a', { master: true, takingOver: () => t?.sentence() ?? null, retryMs: 30 });
  const b = device('dev-b');
  const c = device('dev-c', { retryMs: 30 });
  await seedPerson(b.provider, 'B');
  await link(a, b);
  await link(a, c);
  t = takeover(a);
  t.begin('dev-b', 'dev-a');
  assert.equal(t.taking(), true);
  // C edits a note while A is taking over: queued, not accepted.
  const r = await c.net.call('dev-a', 'person.write', writeArgs('r-c', 'written on C while A took over'), { queue: true });
  assert.deepEqual(r, { queued: true });
  assert.deepEqual(await reminderIds(a.provider), []);
  const s = await t.run();
  assert.equal(s?.state, 'done');
  await until(async () => (await reminderIds(a.provider)).includes('r-c'), 'the queued write lands');
  assert.deepEqual(await reminderIds(a.provider), [...(await reminderIds(b.provider)), 'r-c'].sort());
  await sleep(150);
  assert.ok((await reminderIds(a.provider)).includes('r-c'), 'and it stays');
  assert.deepEqual(listQueue(join(c.dir, 'peer-outbox'), 'dev-a'), []);
});

// ── rowsDone: the waiting notes after the rows ────────────────────────────────

test('rowsDone is written before the waiting notes: applyWaiting writes one note and then fails; the retry (a restart too) writes only the waiting notes, without asking the old master again, and keeps the counts', async () => {
  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await link(a, b);
  let seen: boolean | undefined;
  const first = takeover(b, {
    applyWaiting: async () => {
      // The rows are in already, and the file says so before the first waiting note is written.
      seen = readTakeover(b.dir)?.rowsDone;
      await b.provider.writer().upsertReminder(P, { uid: 'waiting-1', projectId: P, kind: 'note', text: 'was waiting', createdAt: iso(0) } as ReminderDoc);
      throw new Error('killed after one note');
    },
  });
  first.begin('dev-a', 'dev-b');
  const s1 = await first.run();
  assert.equal(seen, true);
  assert.equal(s1?.state, 'taking');
  assert.equal(s1?.rowsDone, true);
  assert.equal(s1?.via, 'link');
  assert.deepEqual(s1?.counts, FULL);
  assert.match(String(s1?.error), /killed after one note/);
  const callsBefore = b.away.calls;
  // The old master is away now; the daemon restarts: a new take-over from the same file.
  b.away.on = true;
  const second = takeover(b, { applyWaiting: async () => ({ blocked: null }) });
  assert.equal(second.startup('dev-b'), true);
  const s2 = await second.run();
  assert.equal(s2?.state, 'done');
  assert.equal(s2?.via, 'link');
  assert.deepEqual(s2?.counts, FULL);
  assert.equal(b.away.calls, callsBefore, 'no person.export call: the rows were not fetched again');
  assert.ok((await reminderIds(b.provider)).includes('waiting-1'), 'the note written before the stop is still there');
  assert.deepEqual(removedFiles(b), []);
});

test('rowsDone after the flat layout: a waiting note that fails once does not turn the take-over into `none` (the flat layout answers "already taken" the second time)', async () => {
  const db = new MemoryDocDb();
  const flat = createMemoryProvider({ db });
  const part = devicePrefix(DEFAULT_FIRESTORE_ROOT, 'dev-b');
  const partB = createMemoryProvider({ db, prefix: part });
  await seedPerson(flat, 'flat');
  await partB.docDb!().create(PORT_PATH, { from: 'flat', at: iso(DAY), counts: {}, master: false, masterDeviceId: 'dev-a', deviceId: 'dev-b', markedAt: null });
  const b = device('dev-b', { provider: partB });
  let fail = true;
  const t = takeover(b, {
    flat: { provider: flat, identity: { provider: 'memory', id: 'db', root: '' } },
    identity: { provider: 'memory', id: 'db', root: part },
    applyWaiting: async () => ({ blocked: fail ? 'the store is away' : null }),
  });
  t.begin('dev-a', 'dev-b');
  const s1 = await t.run();
  assert.equal(s1?.state, 'taking');
  assert.equal(s1?.rowsDone, true);
  fail = false;
  const s2 = await t.run();
  assert.equal(s2?.state, 'done');
  assert.equal(s2?.via, 'flat');
  assert.deepEqual(s2?.counts, FULL);
});

// ── section 34, lows: live rows and tombstones apart ──────────────────────────

test('the take-over’s manifest and its log line show live rows and tombstones apart; the state keeps the deleted counts for a retry', async () => {
  // The manifest of a bundle with two deleted reminders among its rows.
  const rows = { reminders: [{ uid: 'a' }, { uid: 'b', deletedAt: iso(0) }, { uid: 'c', deletedAt: iso(DAY) }], briefingItems: [{ uid: 'i' }], briefingRuns: [], dailyLogs: [] };
  const m = personBundle({ self: 'dev-b', from: { provider: 'peer', device: 'dev-a' }, rows, now: new Date(NOW) }).manifest;
  assert.deepEqual(m.counts, { reminders: 3, briefingItems: 1, briefingRuns: 0, dailyLogs: 0 });
  assert.deepEqual(m.deleted, { reminders: 2, briefingItems: 0, briefingRuns: 0, dailyLogs: 0 });

  const a = device('dev-a');
  const b = device('dev-b');
  await seedPerson(a.provider, 'A');
  await a.provider.writer().upsertReminder(P, reminderTombstone(null, 'r1', P, iso(DAY)));
  await a.provider.writer().upsertReminder(P, reminderTombstone(null, 'r2', P, iso(2 * DAY)));
  await link(a, b);
  const lines: string[] = [];
  const states: TakeoverState[] = [];
  const t = takeover(b, { log: (l) => lines.push(l), states });
  t.begin('dev-a', 'dev-b');
  const s = await t.run();
  assert.equal(s?.state, 'done');
  // 232 rows, two of them tombstones: both numbers, not one that counts the deleted as notes.
  const took = lines.find((l) => l.includes('took over the notes and Briefing'));
  assert.ok(took?.endsWith(': 232 (230 live, 2 deleted) row(s)'), took);
  assert.deepEqual(s?.deleted, { reminders: 2, briefingItems: 0, briefingRuns: 0, dailyLogs: 0 });
  assert.deepEqual(readTakeover(b.dir)?.deleted, s?.deleted);
  // The step before the waiting notes keeps them too (a retry after a blocked note logs the same).
  assert.deepEqual(states.find((x) => x.rowsDone)?.deleted, s?.deleted);
  // With none deleted the line is as it was.
  const c = device('dev-c');
  const d = device('dev-d');
  await seedPerson(c.provider, 'C');
  await link(c, d);
  const lines2: string[] = [];
  const t2 = takeover(d, { log: (l) => lines2.push(l) });
  t2.begin('dev-c', 'dev-d');
  await t2.run();
  assert.ok(lines2.find((l) => l.includes('took over'))?.endsWith(': 232 row(s)'));
});
