// Each device in its own part of one Firestore database
// (docs/ks-flow-links-spec.md section 13), modelled with ONE MemoryDocDb: the
// providers are the Firestore provider's code (lib/db/docstores.ts) under
// rootedDocDb, the way providers/firestore.ts builds them. Nothing here
// touches a real store or a real data folder: the outboxes live in temp folders.
import { strict as assert } from 'node:assert';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { Outbox, type DocStore } from './db/outbox.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix, isPersonLevelPath, refusePersonWrites, rootedDocDb } from './db/rooted.js';
import type { BackupRunDoc, BackupUnitDoc, DbProvider, DeviceCommandDoc, DeviceDoc, MasterEventDoc, ReminderDoc, SessionDoc, WorkUnitDoc } from './db/types.js';
import { cardOwnerFrom, moveCardVia, ownerLookup, type LinkedCard } from './card-owner.js';
import { releaseCardIn } from './peer/ops.js';
import { CardOwners } from './ownership.js';

const made: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksf-parts-'));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const P = 'proj';
const A = 'dev-a';
const B = 'dev-b';
const PA = devicePrefix(DEFAULT_FIRESTORE_ROOT, A);
const PB = devicePrefix(DEFAULT_FIRESTORE_ROOT, B);
const T = (n: number): string => new Date(Date.UTC(2026, 10, 29, 12, 0, n)).toISOString();

function twoParts(db = new MemoryDocDb()): { db: MemoryDocDb; a: DbProvider; b: DbProvider; flat: DbProvider } {
  return { db, a: createMemoryProvider({ db, prefix: PA }), b: createMemoryProvider({ db, prefix: PB }), flat: createMemoryProvider({ db }) };
}

/** Write the same ids into every collection, with this device's content. */
async function writeAll(p: DbProvider, self: string, tag: string): Promise<void> {
  const w = p.writer();
  await w.upsertWorkUnit(P, { unitId: 'KAR-1', deviceId: self, type: 'ticket', identifier: 'KAR-1', title: `card ${tag}`, updatedAt: T(1) } as WorkUnitDoc);
  await w.upsertSession(P, { sessionId: 'S-1', deviceId: self, inProject: true, archived: false, title: `session ${tag}`, updatedAt: T(1) } as unknown as SessionDoc);
  // The backup index row keyed by unit: the main checkout has the same folder name on both Macs (finding 1).
  await p.backups().upsertBackupUnit(P, { uid: 'main', deviceId: self, identifier: 'main', worktreePath: `/${tag}/main`, transcriptDir: 'x', sessions: {}, workflow: null, lastArchivedAt: T(1) } as BackupUnitDoc);
  await p.backups().upsertBackupRun(P, { uid: 'R-1', deviceId: self, startedAt: T(2), trigger: 'daily', scope: tag, pid: 1 } as BackupRunDoc);
  await p.briefing().upsertMasterEvent(P, { uid: 'E-1', deviceId: self, at: T(3), kind: 'start', reason: tag, by: 'daemon' } as MasterEventDoc);
  await p.devices().addDeviceCommandOnce({ uid: 'c-1', to: self, from: { deviceId: self, by: 'cli' }, command: 'ping', args: {}, createdAt: T(4), status: 'queued', note: tag } as DeviceCommandDoc);
  await w.upsertReminder(P, { uid: 'r-1', projectId: P, kind: 'note', text: `note ${tag}`, createdAt: T(5) } as ReminderDoc);
  await p.devices().createSettings({ masterDeviceId: self, sharedUpdatedAt: T(6), notes: { tag } });
  await p.devices().mergeDevice(self, { name: `Mac ${tag}` } as Partial<DeviceDoc>);
  await p.slackNames().putSlackNames({ U1: `name ${tag}` });
}

/** Everything a device reads back from its store. */
async function readAll(p: DbProvider, self: string): Promise<Record<string, unknown>> {
  return {
    cards: (await p.source().getWorkUnits(P)).map((u) => u.title),
    sessions: (await p.source().getSessions(P)).map((s) => s.title),
    backupUnits: (await p.backups().getBackupUnits(P)).map((u) => u.worktreePath),
    backupRuns: (await p.backups().getBackupRuns(P)).map((r) => r.scope),
    masterEvents: (await p.briefing().getMasterEvents(P)).map((e) => e.reason),
    commands: (await p.devices().getAllDeviceCommands()).map((c) => c.note),
    reminders: (await p.writer().getReminders(P)).map((r) => r.text),
    settings: (await p.devices().getSettings())?.notes,
    record: (await p.devices().getDevices()).map((d) => d.name),
    ownRecord: (await p.devices().getDevice(self))?.name,
    slack: await p.slackNames().getSlackNames(),
  };
}

test('the root: two devices in one database neither see nor overwrite each other’s rows, in every collection', async () => {
  const { db, a, b, flat } = twoParts();
  await writeAll(a, A, 'A');
  await writeAll(b, B, 'B');
  // Each device sees only its own, though every id is the same on both.
  assert.deepEqual(await readAll(a, A), {
    cards: ['card A'],
    sessions: ['session A'],
    backupUnits: ['/A/main'],
    backupRuns: ['A'],
    masterEvents: ['A'],
    commands: ['A'],
    reminders: ['note A'],
    settings: { tag: 'A' },
    record: ['Mac A'],
    ownRecord: 'Mac A',
    slack: { U1: 'name A' },
  });
  assert.deepEqual((await readAll(b, B)).cards, ['card B']);
  assert.deepEqual((await readAll(b, B)).slack, { U1: 'name B' });
  assert.deepEqual((await readAll(b, B)).settings, { tag: 'B' });
  // B writing again (a second sweep, a new note) leaves A's rows as they were.
  const before = JSON.stringify(await readAll(a, A));
  await writeAll(b, B, 'B2');
  await b.devices().deleteWorkUnit('KAR-1');
  await b.writer().deleteReminder(P, 'r-1');
  assert.equal(JSON.stringify(await readAll(a, A)), before);
  // Every document lies in one of the two parts; the flat layout is empty.
  for (const path of db.docs.keys()) assert.ok(path.startsWith(`${PA}/`) || path.startsWith(`${PB}/`), path);
  assert.deepEqual(await readAll(flat, A), { cards: [], sessions: [], backupUnits: [], backupRuns: [], masterEvents: [], commands: [], reminders: [], settings: undefined, record: [], ownRecord: undefined, slack: {} });
});

test('the root: a listener (watch) of one device’s collection never fires with the other’s docs', async () => {
  const { db, a, b } = twoParts();
  const seen: string[][] = [];
  const stop = a.docDb!().watch!('backupUnits', [], (docs) => seen.push(docs.map((d) => String(d.data.worktreePath))));
  await writeAll(b, B, 'B');
  await writeAll(a, A, 'A');
  stop();
  assert.ok(seen.every((list) => list.every((p) => p === '/A/main')), JSON.stringify(seen));
  assert.deepEqual(seen.at(-1), ['/A/main']);
  void db;
});

test('rootedDocDb and devicePrefix: plain segments only; person-level paths are known by the part', () => {
  assert.equal(PA, 'ksFlowDevices/dev-a');
  assert.throws(() => devicePrefix('ksFlowDevices', 'a/b'));
  assert.throws(() => devicePrefix('a/b', 'dev-a'));
  assert.equal(isPersonLevelPath(`${PA}/reminders/r1`, PA), true);
  assert.equal(isPersonLevelPath(`${PA}/briefingItems/i1`, PA), true);
  assert.equal(isPersonLevelPath(`${PA}/workUnits/K`, PA), false);
  assert.equal(isPersonLevelPath('reminders/r1', PA), false, 'a flat (0.9) path is applied as it is');
  assert.equal(isPersonLevelPath(`${PB}/reminders/r1`, PA), false);
  const db = new MemoryDocDb();
  assert.equal(rootedDocDb(db, ''), db, 'no prefix: the DocDb itself');
});

/** An outbox over the fake database whose store can be switched offline. */
function outboxOver(db: MemoryDocDb, opts: { refuse?: (e: { path: string }) => string | null } = {}) {
  const state = { online: true };
  const store: DocStore = {
    async apply(ops) {
      if (!state.online) throw Object.assign(new Error('getaddrinfo ENOTFOUND firestore.googleapis.com'), { code: 'ENOTFOUND' });
      await db.write(ops);
    },
  };
  const dir = join(tmp(), 'outbox');
  const ob = new Outbox(dir, store, { log: () => {}, settleMs: 0, refuse: opts.refuse });
  return { ob, dir, state };
}

test('the outbox: entries keep the full path of the part; an old flat entry from 0.9 is applied flat', async () => {
  const db = new MemoryDocDb();
  const { ob, dir, state } = outboxOver(db);
  const a = createMemoryProvider({ db, prefix: PA, outbox: ob });
  state.online = false;
  await a.writer().upsertReminder(P, { uid: 'r-1', projectId: P, kind: 'note', text: 'offline', createdAt: T(1) });
  await a.writer().upsertWorkUnit(P, { unitId: 'KAR-1', title: 'offline card' } as WorkUnitDoc);
  const paths = ob.entries().map((e) => e.entry.path);
  assert.deepEqual(paths, [`${PA}/reminders/r-1`, `${PA}/workUnits/KAR-1`]);
  // A file 0.9 left behind: a flat path.
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '0000000000001-0000001-000000.json'), JSON.stringify({ op: 'set', path: 'reminders/r-old', data: { uid: 'r-old', text: 'from 0.9' }, at: T(0), reason: 'network' }));
  state.online = true;
  const r = await ob.flush();
  assert.equal(r.applied, 3);
  assert.equal(r.remaining, 0);
  assert.equal((await db.get('reminders/r-old'))?.text, 'from 0.9', 'applied to the flat layout, as it is');
  assert.equal(await db.get(`${PA}/reminders/r-old`), null);
  assert.equal((await db.get(`${PA}/reminders/r-1`))?.text, 'offline');
  assert.equal((await db.get(`${PA}/workUnits/KAR-1`))?.title, 'offline card');
});

test('the outbox: a queued person-level write of the part goes to failed/ when this device is not the master at flush time', async () => {
  const db = new MemoryDocDb();
  let master = true;
  const { ob, dir, state } = outboxOver(db, { refuse: refusePersonWrites(PA, () => master) });
  const a = createMemoryProvider({ db, prefix: PA, outbox: ob });
  state.online = false;
  await a.writer().upsertReminder(P, { uid: 'r-1', projectId: P, kind: 'note', text: 'queued', createdAt: T(1) });
  await a.writer().upsertWorkUnit(P, { unitId: 'KAR-1', title: 'card' } as WorkUnitDoc);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '0000000000001-0000001-000000.json'), JSON.stringify({ op: 'set', path: 'reminders/r-old', data: { uid: 'r-old' }, at: T(0), reason: 'network' }));
  master = false; // the master moved to another device while the write waited
  state.online = true;
  const r = await ob.flush();
  assert.equal(r.failed, 1);
  assert.equal(r.applied, 2);
  assert.equal(await db.get(`${PA}/reminders/r-1`), null, 'not written');
  assert.ok(await db.get(`${PA}/workUnits/KAR-1`), 'its own card is written');
  assert.ok(await db.get('reminders/r-old'), 'a flat 0.9 entry is not this rule’s');
  assert.equal(readdirSync(join(dir, 'failed')).length, 1);
});

// ── a card moved between two devices in one database ────────────────────────

const cardOf = (p: DbProvider) => async (unitId: string) => p.devices().getWorkUnit(unitId);
async function cardsTopic(p: DbProvider, deviceId: string): Promise<LinkedCard[]> {
  return (await p.source().getWorkUnits(P)).map((u) => ({ deviceId, id: u.unitId, doc: u as unknown as Record<string, unknown> }));
}
const devicesOf = (worktreesB: string[]): DeviceDoc[] =>
  [
    { deviceId: A, defaultName: 'Mac A', worktreePaths: [] },
    { deviceId: B, defaultName: 'Mac B', worktreePaths: worktreesB },
  ] as unknown as DeviceDoc[];

test('card-move between two devices in one database: no shared row; the old owner’s row goes on release, the new owner’s is whole', async () => {
  const { db, a, b } = twoParts();
  const full = { unitId: 'KAR-7', deviceId: B, type: 'ticket', identifier: 'KAR-7', title: 'The ticket', worktreeDir: '/wt/KAR-7', linearStatus: 'In Progress', updatedAt: T(1) } as WorkUnitDoc;
  await b.writer().upsertWorkUnit(P, full);
  const ownersB = new CardOwners(B, async () => ({ exists: false, deviceId: null }));
  const release = releaseCardIn({ self: B, store: b.devices(), topics: { delete: () => true }, owned: (u, by) => ownersB.set(u, by) });
  const info = cardOwnerFrom({ unitId: 'KAR-7', self: { deviceId: A, defaultName: 'Mac A' }, own: await cardOf(a)('KAR-7'), linked: await cardsTopic(b, B), devices: devicesOf([]) });
  const res = await moveCardVia({
    info,
    release: async (_owner, id) => release(id, A),
    refresh: () => {},
  });
  assert.equal(res.moved, true, res.message);
  // A's daemon on the RefreshCard: the owner looked up again (own part, then B's topic), then it writes the whole card.
  const owners = new CardOwners(A, async (u) => ownerLookup(u, await cardOf(a)(u), await cardsTopic(b, B), A));
  assert.deepEqual(await owners.decide('KAR-7'), { write: true, owner: null });
  await a.writer().upsertWorkUnit(P, { ...full, deviceId: A });
  assert.equal(await db.get(`${PB}/workUnits/KAR-7`), null, 'gone from the old owner’s part');
  assert.equal(await db.get('workUnits/KAR-7'), null, 'nothing in the flat layout');
  assert.deepEqual(await db.get(`${PA}/workUnits/KAR-7`), JSON.parse(JSON.stringify({ ...full, deviceId: A })), 'whole, not a `{ deviceId }` stub');
  assert.equal(ownersB.known('KAR-7'), A);
});

test('card-move with the old owner away: the release waits, and nothing is overwritten meanwhile', async () => {
  const { db, a, b } = twoParts();
  const full = { unitId: 'KAR-8', deviceId: B, type: 'ticket', identifier: 'KAR-8', title: 'Away', worktreeDir: '/wt/KAR-8', updatedAt: T(1) } as WorkUnitDoc;
  await b.writer().upsertWorkUnit(P, full);
  const queued: string[] = [];
  const info = cardOwnerFrom({ unitId: 'KAR-8', self: { deviceId: A, defaultName: 'Mac A' }, own: null, linked: await cardsTopic(b, B), devices: devicesOf([]) });
  const res = await moveCardVia({ info, release: async (_o, id) => (queued.push(id), { queued: true }), refresh: () => {} });
  assert.equal(res.moved, true);
  assert.equal(res.queued, true);
  // A's daemon: B's last copy still shows the card, so A leaves it alone.
  const ownersA = new CardOwners(A, async (u) => ownerLookup(u, await cardOf(a)(u), await cardsTopic(b, B), A));
  assert.deepEqual(await ownersA.decide('KAR-8'), { write: false, owner: B });
  assert.deepEqual(await db.get(`${PB}/workUnits/KAR-8`), JSON.parse(JSON.stringify(full)), 'B’s row as it was');
  assert.equal(await db.get(`${PA}/workUnits/KAR-8`), null);
  // B is back: the queued release runs; its topic drops the card; A looks again and writes it.
  await releaseCardIn({ self: B, store: b.devices(), topics: { delete: () => true }, owned: () => {} })(queued[0], A);
  ownersA.forget('KAR-8');
  assert.deepEqual(await ownersA.decide('KAR-8'), { write: true, owner: null });
});
