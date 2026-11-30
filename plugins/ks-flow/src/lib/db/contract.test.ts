// The provider contract (docs/ks-flow-links-spec.md section 7): what every
// store provider must offer the daemon, asserted once and run against each.
//
//   memory       createMemoryProvider(): the Firestore provider's code
//                (lib/db/docstores.ts) over MemoryDocDb
//   memory part  the same, in a device's part of a database
//                (`ksFlowDevices/<id>/…`, lib/db/rooted.ts), as Firestore runs it
//   docDb        docDeviceStore over MemoryDocDb: the device side Firestore uses
//   pocketbase   createPocketbaseProvider() against a real PocketBase server,
//                only when a binary is already on this Mac (nothing is
//                downloaded) and a free port can be had; otherwise skipped
//
// Firestore itself is never reached: its provider is lib/db/docstores.ts over
// firestoreDocDb under rootedDocDb, which the two memory harnesses run over
// the in-memory fake.
import { strict as assert } from 'node:assert';
import { after, before, describe, test } from 'node:test';
import { findPocketbaseBin, startPocketbase } from './pb-kit.test.js';
import { docDeviceStore } from './devicestore.js';
import { MemoryDocDb } from './docdb.js';
import { ownRows } from './own.js';
import { createMemoryProvider } from './providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from './rooted.js';
import type {
  BackupRunDoc,
  BackupUnitDoc,
  BriefingItemDoc,
  BriefingRunDoc,
  DailyLogDoc,
  DbProvider,
  DeviceCommandDoc,
  DeviceStore,
  MasterEventDoc,
  SessionDoc,
  WorkUnitDoc,
} from './types.js';

// ── fixtures ────────────────────────────────────────────────────────────────

const T = (n: number): string => new Date(Date.UTC(2026, 10, 29, 12, 0, n)).toISOString();

function cmd(uid: string, over: Partial<DeviceCommandDoc> = {}): DeviceCommandDoc {
  return {
    uid,
    to: 'dev-b',
    from: { deviceId: 'dev-a', by: 'ks-master' },
    command: 'ping',
    args: {},
    createdAt: T(10),
    status: 'queued',
    ...over,
  };
}

/** A doc with only the fields the reads care about; the rest of a real doc plays no part. */
function unit(unitId: string, deviceId?: string): WorkUnitDoc {
  return { unitId, ...(deviceId ? { deviceId } : {}), type: 'ticket', identifier: unitId, title: unitId, updatedAt: T(0) } as WorkUnitDoc;
}
function session(sessionId: string, deviceId?: string, inProject = true): SessionDoc {
  return { sessionId, ...(deviceId ? { deviceId } : {}), inProject, archived: false, updatedAt: T(0) } as SessionDoc;
}
function backupUnit(uid: string, deviceId?: string): BackupUnitDoc {
  return { uid, ...(deviceId ? { deviceId } : {}), identifier: uid, sessions: {}, workflow: null, lastArchivedAt: T(0) } as unknown as BackupUnitDoc;
}
function backupRun(uid: string, startedAt: string, deviceId?: string): BackupRunDoc {
  return { uid, ...(deviceId ? { deviceId } : {}), startedAt, trigger: 'manual', scope: 'x', pid: 1 } as BackupRunDoc;
}
function masterEvent(uid: string, at: string, deviceId?: string): MasterEventDoc {
  return { uid, ...(deviceId ? { deviceId } : {}), at, kind: 'request', reason: 'x', by: 'daemon' } as MasterEventDoc;
}

const ids = (rows: Array<Record<string, unknown>>, key: string): string[] => rows.map((r) => String(r[key])).sort();

// ── harnesses ───────────────────────────────────────────────────────────────

interface Harness {
  name: string;
  devices(): DeviceStore;
  /** The whole provider, where the harness has one (the own-rows reads live on it). */
  provider?(): DbProvider;
  /** Put a card in the store the way the daemon does. */
  putUnit(doc: WorkUnitDoc): Promise<void>;
  skip?: string;
}

function memoryHarness(): Harness {
  const p = createMemoryProvider();
  return { name: 'memory provider', devices: () => p.devices(), provider: () => p, putUnit: (d) => p.writer().upsertWorkUnit('p', d) };
}

function partHarness(): Harness {
  const db = new MemoryDocDb();
  // Another device's part and the flat layout in the same database: never seen by this harness.
  void createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, 'dev-other') }).writer().upsertWorkUnit('p', unit('OTHER-1', 'dev-other'));
  void db.write([{ op: 'set', path: 'workUnits/FLAT-1', data: { unitId: 'FLAT-1' } }]);
  const p = createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, 'dev-a') });
  return { name: 'memory provider, one device’s part', devices: () => p.devices(), provider: () => p, putUnit: (d) => p.writer().upsertWorkUnit('p', d) };
}

function docDbHarness(): Harness {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  return {
    name: 'docDeviceStore over MemoryDocDb',
    devices: () => store,
    putUnit: (d) => db.write([{ op: 'set', path: `workUnits/${d.unitId}`, data: JSON.parse(JSON.stringify(d)) as Record<string, unknown> }]),
  };
}

// ── the contract ────────────────────────────────────────────────────────────

function contract(h: Harness): void {
  test('device commands: add once, list by `to`, oldest first', async () => {
    const d = h.devices();
    await d.addDeviceCommandOnce(cmd('c2', { createdAt: T(20) }));
    await d.addDeviceCommandOnce(cmd('c1', { createdAt: T(10) }));
    await d.addDeviceCommandOnce(cmd('x1', { to: 'dev-a', createdAt: T(5) }));
    assert.deepEqual((await d.getDeviceCommands('dev-b')).map((c) => c.uid), ['c1', 'c2']);
    assert.deepEqual((await d.getDeviceCommands('dev-a')).map((c) => c.uid), ['x1']);
    assert.deepEqual(await d.getDeviceCommands('nobody'), []);
    // The port tool's read: every device's commands, oldest first.
    assert.deepEqual((await d.getAllDeviceCommands()).map((c) => c.uid), ['x1', 'c1', 'c2']);

    // addDeviceCommandOnce adds a new uid and leaves an existing one alone.
    assert.equal(await d.addDeviceCommandOnce(cmd('c3', { createdAt: T(30), note: 'first' })), true);
    assert.equal(await d.addDeviceCommandOnce(cmd('c3', { createdAt: T(31), note: 'again' })), false);
    const c3 = (await d.getDeviceCommands('dev-b')).find((c) => c.uid === 'c3')!;
    assert.equal(c3.note, 'first');
    assert.equal(c3.createdAt, T(30));
    assert.deepEqual((await d.getDeviceCommands('dev-b')).map((c) => c.uid), ['c1', 'c2', 'c3']);
  });

  test('settings: mergeSettings creates meta/settings when missing, changes only the given fields, and a null clears a block', async () => {
    const d = h.devices();
    await d.mergeSettings({ briefing: { enabled: true }, notes: { enabled: false }, sharedUpdatedAt: T(1) });
    let got = (await d.getSettings()) as unknown as Record<string, unknown>;
    assert.deepEqual(got.briefing, { enabled: true });
    assert.equal(got.sharedUpdatedAt, T(1));
    await d.mergeSettings({ reminders: { enabled: true }, notes: null });
    got = (await d.getSettings()) as unknown as Record<string, unknown>;
    assert.deepEqual(got.briefing, { enabled: true }, 'a field not in the patch is left as it was');
    assert.deepEqual(got.reminders, { enabled: true });
    assert.equal(got.notes ?? null, null);
  });

  test('device commands: one command by uid is one document read; none, or one for another device, is null', async () => {
    const d = h.devices();
    await d.addDeviceCommandOnce(cmd('o1', { note: 'mine', createdAt: T(50) }));
    await d.addDeviceCommandOnce(cmd('o2', { to: 'dev-a', createdAt: T(51) }));
    const one = await d.getDeviceCommand('dev-b', 'o1');
    assert.equal(one?.uid, 'o1');
    assert.equal(one?.note, 'mine');
    assert.equal(one?.createdAt, T(50));
    assert.equal(await d.getDeviceCommand('dev-b', 'nope'), null);
    assert.equal(await d.getDeviceCommand('dev-b', 'o2'), null, 'a command for another device is not ours to read');
    assert.equal((await d.getDeviceCommand('dev-a', 'o2'))?.uid, 'o2');
    // It follows the command through its states.
    assert.equal(await d.claimDeviceCommand('o1', T(52)), true);
    assert.equal((await d.getDeviceCommand('dev-b', 'o1'))?.status, 'running');
    await d.updateDeviceCommand('o1', { status: 'ok', message: 'done' });
    const end = await d.getDeviceCommand('dev-b', 'o1');
    assert.deepEqual([end?.status, end?.message], ['ok', 'done']);
  });

  test('device commands: claim takes a queued one once', async () => {
    const d = h.devices();
    await d.addDeviceCommandOnce(cmd('k1'));
    assert.equal(await d.claimDeviceCommand('k1', T(40)), true);
    assert.equal(await d.claimDeviceCommand('k1', T(41)), false);
    const got = (await d.getDeviceCommands('dev-b')).find((c) => c.uid === 'k1')!;
    assert.equal(got.status, 'running');
    assert.equal(got.startedAt, T(40));
    assert.equal(await d.claimDeviceCommand('missing', T(42)), false);
    // A command that already ended is not claimable either.
    await d.addDeviceCommandOnce(cmd('k2', { status: 'ok' }));
    assert.equal(await d.claimDeviceCommand('k2', T(43)), false);
  });

  test('device commands: update merges, delete removes', async () => {
    const d = h.devices();
    await d.addDeviceCommandOnce(cmd('u1', { args: { ticket: 'KAR-1' }, command: 'start-ticket' }));
    await d.updateDeviceCommand('u1', { status: 'ok', endedAt: T(50), message: 'done', output: 'out', exitCode: 0 });
    const got = (await d.getDeviceCommands('dev-b')).find((c) => c.uid === 'u1')!;
    assert.equal(got.status, 'ok');
    assert.equal(got.endedAt, T(50));
    assert.equal(got.message, 'done');
    assert.equal(got.exitCode, 0);
    // What the patch did not name is kept.
    assert.equal(got.command, 'start-ticket');
    assert.deepEqual(got.args, { ticket: 'KAR-1' });
    assert.deepEqual(got.from, { deviceId: 'dev-a', by: 'ks-master' });
    assert.equal(got.to, 'dev-b');

    await d.deleteDeviceCommand('u1');
    assert.equal((await d.getDeviceCommands('dev-b')).some((c) => c.uid === 'u1'), false);
    await d.deleteDeviceCommand('u1'); // already gone: no error
  });

  test('deleteWorkUnit removes one card and leaves the others', async () => {
    const d = h.devices();
    await h.putUnit(unit('KAR-1', 'dev-a'));
    await h.putUnit(unit('KAR-2', 'dev-a'));
    assert.ok(await d.getWorkUnit('KAR-1'));
    await d.deleteWorkUnit('KAR-1');
    assert.equal(await d.getWorkUnit('KAR-1'), null);
    assert.ok(await d.getWorkUnit('KAR-2'));
    await d.deleteWorkUnit('KAR-1'); // already gone: no error
    await d.deleteWorkUnit('KAR-never'); // never there: no error
    await d.deleteWorkUnit('KAR-2'); // leave the store as it was (the memory provider ignores the project id)
  });

  test('meta/port and meta/left (a store move): none is null; a set writes the whole record; delete removes it; meta/settings is not touched', async () => {
    const d = h.devices();
    assert.equal(await d.getMeta('port'), null);
    assert.equal(await d.getMeta('left'), null);
    await d.setMeta('left', { at: T(60), to: { provider: 'firestore', project: 'p-123456' }, gone: undefined });
    assert.deepEqual(await d.getMeta('left'), { at: T(60), to: { provider: 'firestore', project: 'p-123456' } });
    await d.setMeta('left', { at: T(61), to: { provider: 'pocketbase' } });
    assert.deepEqual(await d.getMeta('left'), { at: T(61), to: { provider: 'pocketbase' } }, 'a set replaces the whole record');
    await d.setMeta('port', { from: 'switch', at: T(62), fromStore: { provider: 'pocketbase' } });
    assert.equal((await d.getMeta('port'))?.from, 'switch');
    await d.deleteMeta('left');
    assert.equal(await d.getMeta('left'), null);
    assert.equal((await d.getMeta('port'))?.from, 'switch', 'the other record stays');
    await d.deleteMeta('left'); // already gone: no error
    await d.deleteMeta('port');
    assert.equal(await d.getMeta('port'), null);
  });
}

/** Rule 1: the reads of device-owned collections, for a provider that has them all. */
function ownRowsContract(h: Harness): void {
  // A project of its own, so the cards the other tests left do not show here.
  const P = 'own-rows';
  test('own rows: a device id keeps its rows and rows without one', async () => {
    const p = h.provider!();
    const w = p.writer();
    const src = p.source();
    await w.upsertWorkUnit(P, unit('W-a', 'dev-a'));
    await w.upsertWorkUnit(P, unit('W-b', 'dev-b'));
    await w.upsertWorkUnit(P, unit('W-n'));
    assert.deepEqual(ids(await src.getWorkUnits(P, 'dev-a'), 'unitId'), ['W-a', 'W-n']);
    assert.deepEqual(ids(await src.getWorkUnits(P, 'dev-b'), 'unitId'), ['W-b', 'W-n']);
    assert.deepEqual(ids(await src.getWorkUnits(P, 'dev-c'), 'unitId'), ['W-n']);
    assert.deepEqual(ids(await src.getWorkUnits(P), 'unitId'), ['W-a', 'W-b', 'W-n']);

    await w.upsertSession(P, session('S-a', 'dev-a'));
    await w.upsertSession(P, session('S-b', 'dev-b'));
    await w.upsertSession(P, session('S-n'));
    await w.upsertSession(P, session('S-a-out', 'dev-a', false)); // not in the project: never read
    assert.deepEqual(ids(await src.getSessions(P, 'dev-a'), 'sessionId'), ['S-a', 'S-n']);
    assert.deepEqual(ids(await src.getSessions(P), 'sessionId'), ['S-a', 'S-b', 'S-n']);

    const b = p.backups();
    await b.upsertBackupUnit(P, backupUnit('U-a', 'dev-a'));
    await b.upsertBackupUnit(P, backupUnit('U-b', 'dev-b'));
    await b.upsertBackupUnit(P, backupUnit('U-n'));
    assert.deepEqual(ids(await b.getBackupUnits(P, 'dev-a'), 'uid'), ['U-a', 'U-n']);
    assert.deepEqual(ids(await b.getBackupUnits(P), 'uid'), ['U-a', 'U-b', 'U-n']);

    await b.upsertBackupRun(P, backupRun('R-a', T(1), 'dev-a'));
    await b.upsertBackupRun(P, backupRun('R-b', T(2), 'dev-b'));
    await b.upsertBackupRun(P, backupRun('R-n', T(3)));
    assert.deepEqual((await b.getBackupRuns(P, 'dev-a')).map((r) => r.uid), ['R-n', 'R-a']); // newest first
    assert.deepEqual((await b.getBackupRuns(P)).map((r) => r.uid), ['R-n', 'R-b', 'R-a']);

    const m = p.briefing();
    await m.upsertMasterEvent(P, masterEvent('E-a', T(1), 'dev-a'));
    await m.upsertMasterEvent(P, masterEvent('E-n', T(2)));
    await m.upsertMasterEvent(P, masterEvent('E-b', T(3), 'dev-b'));
    assert.deepEqual((await m.getMasterEvents(P, 200, 'dev-a')).map((e) => e.uid), ['E-n', 'E-a']);
    assert.deepEqual((await m.getMasterEvents(P)).map((e) => e.uid), ['E-b', 'E-n', 'E-a']);
    // The limit counts own rows: the newest event is another device's.
    assert.deepEqual((await m.getMasterEvents(P, 1, 'dev-a')).map((e) => e.uid), ['E-n']);
    assert.deepEqual((await m.getMasterEvents(P, 1)).map((e) => e.uid), ['E-b']);
  });
}

/**
 * The deletes the exact import needs (lib/port-store.ts, mode 'exact'): one row
 * of each collection goes and the others stay; a row that is not there, or was
 * already deleted, is not an error. A project of its own keeps the rows other
 * tests left out of the counts.
 */
function deletesContract(h: Harness): void {
  const P = 'deletes';
  // The memory provider ignores the project id, so rows other tests left are in every read: look at this test's rows only.
  const mine = (rows: Array<Record<string, unknown>>, key: string): string[] => ids(rows, key).filter((x) => x.startsWith('D-') || x.startsWith('2031-'));
  test('deletes: one row of each collection goes, the others stay, and deleting again (or a row never there) is no error', async () => {
    const p = h.provider!();
    const w = p.writer();
    const src = p.source();
    const b = p.backups();
    const m = p.briefing();

    await w.upsertSession(P, session('D-S1', 'dev-a'));
    await w.upsertSession(P, session('D-S2', 'dev-a'));
    await w.deleteSession(P, 'D-S1');
    await w.deleteSession(P, 'D-S1');
    await w.deleteSession(P, 'D-never');
    assert.deepEqual(mine(await src.getSessions(P), 'sessionId'), ['D-S2']);

    await b.upsertBackupUnit(P, backupUnit('D-U1', 'dev-a'));
    await b.upsertBackupUnit(P, backupUnit('D-U2', 'dev-a'));
    await b.deleteBackupUnit(P, 'D-U1');
    await b.deleteBackupUnit(P, 'D-U1');
    await b.deleteBackupUnit(P, 'D-never');
    assert.deepEqual(mine(await b.getBackupUnits(P), 'uid'), ['D-U2']);

    await b.upsertBackupRun(P, backupRun('D-R1', T(1), 'dev-a'));
    await b.upsertBackupRun(P, backupRun('D-R2', T(2), 'dev-a'));
    await b.deleteBackupRun(P, 'D-R1');
    await b.deleteBackupRun(P, 'D-R1');
    await b.deleteBackupRun(P, 'D-never');
    assert.deepEqual(mine(await b.getBackupRuns(P), 'uid'), ['D-R2']);

    await m.upsertMasterEvent(P, masterEvent('D-E1', T(1), 'dev-a'));
    await m.upsertMasterEvent(P, masterEvent('D-E2', T(2), 'dev-a'));
    await m.deleteMasterEvent(P, 'D-E1');
    await m.deleteMasterEvent(P, 'D-E1');
    await m.deleteMasterEvent(P, 'D-never');
    assert.deepEqual(mine(await m.getAllMasterEvents(P), 'uid'), ['D-E2']);

    const item = (uid: string): BriefingItemDoc => ({ uid, key: uid, groupKey: 'g', status: 'open', dueAt: T(5), updatedAt: T(5) }) as unknown as BriefingItemDoc;
    await m.upsertBriefingItem(P, item('D-I1'));
    await m.upsertBriefingItem(P, item('D-I2'));
    await m.deleteBriefingItem(P, 'D-I1');
    await m.deleteBriefingItem(P, 'D-I1');
    await m.deleteBriefingItem(P, 'D-never');
    assert.deepEqual(mine(await m.getBriefingItems(P), 'uid'), ['D-I2']);
    assert.equal(await m.getBriefingItem(P, 'D-I1'), null);
    // An upsert after a delete makes the row again (a cached id must not point at the deleted row).
    await m.upsertBriefingItem(P, item('D-I1'));
    assert.deepEqual(mine(await m.getBriefingItems(P), 'uid'), ['D-I1', 'D-I2']);

    const run = (uid: string, at: string): BriefingRunDoc => ({ uid, startedAt: at, status: 'ok' }) as unknown as BriefingRunDoc;
    await m.upsertBriefingRun(P, run('D-B1', T(1)));
    await m.upsertBriefingRun(P, run('D-B2', T(2)));
    await m.deleteBriefingRun(P, 'D-B1');
    await m.deleteBriefingRun(P, 'D-B1');
    await m.deleteBriefingRun(P, 'D-never');
    assert.deepEqual(mine(await m.getBriefingRuns(P), 'uid'), ['D-B2']);

    const log = (date: string): DailyLogDoc => ({ uid: date, date, updatedAt: T(1) }) as unknown as DailyLogDoc;
    await m.upsertDailyLog(P, log('2031-01-01'));
    await m.upsertDailyLog(P, log('2031-01-02'));
    await m.deleteDailyLog(P, '2031-01-01');
    await m.deleteDailyLog(P, '2031-01-01');
    await m.deleteDailyLog(P, '2031-12-31');
    assert.deepEqual(mine(await m.getDailyLogs(P), 'uid'), ['2031-01-02']);

    // The deletes that were already there, for the same exact import.
    await w.upsertReminder(P, { uid: 'D-r1', projectId: P, kind: 'note', createdAt: T(1) } as never);
    await w.upsertReminder(P, { uid: 'D-r2', projectId: P, kind: 'note', createdAt: T(1) } as never);
    await w.deleteReminder(P, 'D-r1');
    assert.deepEqual(mine(await w.getReminders(P), 'uid'), ['D-r2']);
    // The single-row reads of the four person-level collections (a merge import's re-read): the row, a tombstone too, or null.
    assert.equal((await w.getReminder(P, 'D-r2'))?.uid, 'D-r2');
    assert.equal(await w.getReminder(P, 'D-r1'), null);
    assert.equal(await w.getReminder(P, 'D-never'), null);
    await w.upsertReminder(P, { uid: 'D-r3', projectId: P, kind: 'note', createdAt: T(1), updatedAt: T(2), deletedAt: T(2) } as never);
    assert.equal((await w.getReminder(P, 'D-r3'))?.deletedAt, T(2));
    assert.equal((await m.getBriefingItem(P, 'D-I2'))?.uid, 'D-I2');
    assert.equal((await m.getBriefingRun(P, 'D-B2'))?.uid, 'D-B2');
    assert.equal(await m.getBriefingRun(P, 'D-B1'), null);
    assert.equal((await m.getDailyLog(P, '2031-01-02'))?.uid, '2031-01-02');
    assert.equal(await m.getDailyLog(P, '2031-01-01'), null);
  });
}

/** The port tool's reads (`ks-flow port-store export`): whole collections, no limit, and the Slack name cache. */
function wholeReadsContract(h: Harness): void {
  const P = 'whole-reads';
  test('whole reads: every master event with no limit (past a page and the default 200), own or all', async () => {
    const m = h.provider!().briefing();
    const N = 520; // more than PocketBase's page cap (500) and the default limit (200)
    // The memory provider ignores the project id, so rows the other tests left count too: compare with what was there.
    const before = (await m.getAllMasterEvents(P)).length;
    for (let i = 0; i < N; i++) await m.upsertMasterEvent(P, masterEvent(`E${String(i).padStart(4, '0')}`, new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString(), i % 2 ? 'dev-a' : i % 5 === 0 ? undefined : 'dev-b'));
    const all = await m.getAllMasterEvents(P);
    assert.equal(all.length, before + N);
    assert.equal(all[0].uid, 'E0519', 'newest first');
    assert.equal(new Set(all.map((e) => e.uid)).size, before + N);
    const mine = await m.getAllMasterEvents(P, 'dev-a');
    assert.equal(mine.length, all.filter((e) => !e.deviceId || e.deviceId === 'dev-a').length);
    assert.ok(mine.every((e) => !e.deviceId || e.deviceId === 'dev-a'));
    assert.ok(mine.length > 200, 'the own read has no limit either');
  });

  test('whole reads: the Slack name cache, write and read back, an id updated in place', async () => {
    const s = h.provider!().slackNames();
    assert.deepEqual(await s.getSlackNames(), {});
    await s.putSlackNames({ U1: 'Ana', C1: 'general' });
    await s.putSlackNames({ U1: 'Ana B', U2: 'Bo' });
    await s.putSlackNames({ '': 'ignored', U3: '' });
    assert.deepEqual(await s.getSlackNames(), { U1: 'Ana B', C1: 'general', U2: 'Bo' });
  });
}

for (const make of [memoryHarness, partHarness, docDbHarness]) {
  const h = make();
  describe(h.name, () => {
    contract(h);
    if (h.provider) {
      ownRowsContract(h);
      wholeReadsContract(h);
      deletesContract(h);
    }
  });
}

const pbBin = findPocketbaseBin();
describe('pocketbase provider', { skip: pbBin ? false : 'no PocketBase binary on this Mac (set KS_TEST_POCKETBASE_BIN); nothing is downloaded' }, () => {
  let server: { provider: DbProvider; stop: () => void } | null = null;
  const h: Harness = {
    name: 'pocketbase',
    devices: () => server!.provider.devices(),
    provider: () => server!.provider,
    putUnit: (d) => server!.provider.writer().upsertWorkUnit('p', d),
  };
  before(async () => {
    server = await startPocketbase(pbBin!);
  });
  after(() => server?.stop());
  contract(h);
  ownRowsContract(h);
  wholeReadsContract(h);
  deletesContract(h);
});

// ── the pieces the contract leans on ────────────────────────────────────────

test('ownRows: no device id returns every row; a device id drops other devices only', () => {
  const rows = [{ id: 1, deviceId: 'a' }, { id: 2, deviceId: 'b' }, { id: 3 }, { id: 4, deviceId: '' }];
  assert.deepEqual(ownRows(rows).map((r) => r.id), [1, 2, 3, 4]);
  assert.deepEqual(ownRows(rows, 'a').map((r) => r.id), [1, 3, 4]);
  assert.deepEqual(ownRows(rows, 'z').map((r) => r.id), [3, 4]);
});

test('MemoryDocDb.list with a where filter reads like a live query', async () => {
  const db = new MemoryDocDb({ 'c/1': { to: 'a' }, 'c/2': { to: 'b' }, 'c/3': {} });
  assert.deepEqual((await db.list('c', undefined, [{ field: 'to', op: '==', value: 'a' }])).map((d) => d.id), ['1']);
  assert.deepEqual((await db.list('c', undefined, [{ field: 'to', op: '!=', value: 'a' }])).map((d) => d.id), ['2']); // the doc without the field is left out
  assert.deepEqual((await db.list('c')).map((d) => d.id), ['1', '2', '3']);
});
