// `ks-flow port-store` (lib/port-store.ts) over the memory provider: a fixture
// store with two devices, an orphan row and person-level rows, exported to a
// bundle and imported into empty stores. Nothing here touches a real store, a
// real data folder or a real config folder: every folder is a temp folder, and
// the "daemon is running" answer is injected.
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { COPY_BLOCK } from './copy-gate.js';
import { findPocketbaseBin, startPocketbase } from './db/pb-kit.test.js';
import { MemoryDocDb } from './db/docdb.js';
import { createMemoryProvider } from './db/providers/memory.js';
import type { BackupRunDoc, BackupUnitDoc, BriefingItemDoc, BriefingRunDoc, DailyLogDoc, DbProvider, DeviceCommandDoc, DeviceDoc, MasterEventDoc, ReminderDoc, SessionDoc, WorkUnitDoc } from './db/types.js';
import {
  type Bundle,
  daemonSign,
  deviceFileName,
  exportLines,
  exportStore,
  importBundle,
  importLines,
  type ImportOptions,
  bundleSettings,
  planSettings,
  timeMs,
  launchdSign,
  newerInTarget,
  planColl,
  readBundle,
  runPortStore,
  sameStore,
  type StoreIdentity,
  stableJson,
  storeIdentity,
  writeBundle,
} from './port-store.js';
import { stampAll, stampChanged } from './person-rows.js';
import { applyPersonWrite, personAccess } from './peer/ops.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';

const made: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ksf-port-'));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const T = (n: number): string => new Date(Date.UTC(2026, 10, 29, 12, 0, n)).toISOString();
const A = 'dev-a';
const B = 'dev-b';
const P = 'proj';

const FROM: StoreIdentity = { provider: 'memory', id: 'the-shared-firestore' };
const NEW_A: StoreIdentity = { provider: 'memory', id: 'a-own-store' };
const NEW_B: StoreIdentity = { provider: 'memory', id: 'b-own-store' };

const unit = (id: string, deviceId?: string, updatedAt = T(1)): WorkUnitDoc => ({ unitId: id, ...(deviceId ? { deviceId } : {}), type: 'ticket', identifier: id, title: `${id} title`, updatedAt }) as WorkUnitDoc;
const session = (id: string, deviceId?: string): SessionDoc => ({ sessionId: id, ...(deviceId ? { deviceId } : {}), inProject: true, archived: false, updatedAt: T(1) }) as SessionDoc;
const bUnit = (uid: string, deviceId?: string): BackupUnitDoc => ({ uid, ...(deviceId ? { deviceId } : {}), identifier: uid, sessions: {}, workflow: null, lastArchivedAt: T(1) }) as unknown as BackupUnitDoc;
const bRun = (uid: string, deviceId?: string): BackupRunDoc => ({ uid, ...(deviceId ? { deviceId } : {}), startedAt: T(2), trigger: 'manual', scope: 'x', pid: 1 }) as BackupRunDoc;
const mEvent = (uid: string, deviceId?: string): MasterEventDoc => ({ uid, ...(deviceId ? { deviceId } : {}), at: T(3), kind: 'request', reason: 'x', by: 'daemon' }) as MasterEventDoc;
const cmd = (uid: string, to: string): DeviceCommandDoc => ({ uid, to, from: { deviceId: A, by: 'cli' }, command: 'ping', args: {}, createdAt: T(4), status: 'ok' });
const reminder = (uid: string): ReminderDoc => ({ uid, projectId: P, kind: 'note', text: `note ${uid}`, createdAt: T(5) });
const item = (uid: string): BriefingItemDoc => ({ uid, key: `slack:C:${uid}`, groupKey: `slack:C:${uid}`, title: uid, dueAt: T(9), status: 'open', updatedAt: T(5) }) as unknown as BriefingItemDoc;
const bRunDoc = (uid: string): BriefingRunDoc => ({ uid, trigger: 'manual', slot: null, startedAt: T(6), endedAt: null, status: 'ok', slackCursor: null, added: 0, updated: 0, summary: null, error: null });
const daily = (date: string): DailyLogDoc => ({ uid: date, date, logInAt: null, logOffAt: null, logIn: null, logOff: null, sessions: [], updatedAt: T(7) });
const device = (deviceId: string, name: string, label: string): Partial<DeviceDoc> => ({ deviceId, name, label, defaultName: name, platform: 'darwin', daemonVersion: '0.9.0', lastSeenAt: T(8) });

const BLOCKS = {
  briefing: { enabled: true },
  notes: { enabled: true },
  reminders: { enabled: true },
  gcsArchive: { enabled: false },
  transcriptBackup: { enabled: true },
};

/** A shared store as the owner's Firestore is: two devices' rows, orphan rows (no deviceId), person-level rows. */
async function sharedStore(order: 'forward' | 'reverse' = 'forward'): Promise<DbProvider> {
  const p = createMemoryProvider();
  const w = p.writer();
  const d = p.devices();
  const seq = <T,>(xs: T[]): T[] => (order === 'forward' ? xs : [...xs].reverse());
  await d.mergeDevice(A, device(A, 'Mac A', 'A'));
  await d.mergeDevice(B, device(B, 'Mac B', 'B'));
  for (const u of seq([unit('KAR-1', A), unit('KAR-2', B), unit('KAR-3', A), unit('KAR-9')])) await w.upsertWorkUnit(P, u);
  for (const s of seq([session('S-a', A), session('S-b', B), session('S-n')])) await w.upsertSession(P, s);
  for (const x of seq([bUnit('U-a', A), bUnit('U-b', B), bUnit('U-n')])) await p.backups().upsertBackupUnit(P, x);
  for (const x of seq([bRun('R-a', A), bRun('R-b', B), bRun('R-n')])) await p.backups().upsertBackupRun(P, x);
  for (const x of seq([mEvent('E-a', A), mEvent('E-b', B), mEvent('E-n')])) await p.briefing().upsertMasterEvent(P, x);
  for (const x of seq([cmd('c-a', A), cmd('c-b', B)])) await d.addDeviceCommandOnce(x);
  for (const x of seq([reminder('r1'), reminder('r2')])) await w.upsertReminder(P, x);
  for (const x of seq([item('i1'), item('i2'), item('i3')])) await p.briefing().upsertBriefingItem(P, x);
  await p.briefing().upsertBriefingRun(P, bRunDoc('br1'));
  for (const x of seq([daily('2026-11-28'), daily('2026-11-29')])) await p.briefing().upsertDailyLog(P, x);
  await p.slackNames().putSlackNames({ U1: 'Ana', C1: 'general' });
  await d.createSettings({ ...BLOCKS, masterDeviceId: A, sharedUpdatedAt: T(10) });
  return p;
}

/** The exporting device's data folder: its board-settings.json (the live shared settings). */
function dataDirWith(file: Record<string, unknown> = { ...BLOCKS, sharedUpdatedAt: T(20), masterDeviceId: A, masterAt: T(15), removeCommand: 'local' }): string {
  const dir = tmp();
  writeBoardSettings(dir, file);
  return dir;
}

async function exportOf(p: DbProvider, o: { self?: string; own?: boolean; orphansTo?: string; dataDir?: string; now?: Date } = {}): Promise<Bundle> {
  return exportStore({
    provider: p,
    projectId: P,
    self: o.self ?? A,
    own: o.own ?? false,
    orphansTo: o.orphansTo,
    boardSettings: readBoardSettings(o.dataDir ?? dataDirWith()),
    from: FROM,
    schemaVersion: 2,
    now: o.now ?? new Date(T(30)),
  });
}

const rowsOf = (b: Bundle, device: string, coll: string): Array<Record<string, unknown>> => ((b.files[deviceFileName(device)] as Record<string, unknown>)[coll] as Array<Record<string, unknown>>) ?? [];
const idsOf = (rows: Array<Record<string, unknown>>, key: string): string[] => rows.map((r) => String(r[key]));

/** The bundle written to a folder, as import reads it. */
function bundleDir(b: Bundle): string {
  const dir = join(tmp(), 'bundle');
  writeBundle(dir, b);
  return dir;
}

interface ImportCtx {
  target?: StoreIdentity;
  self?: string;
  as?: string;
  write?: boolean;
  force?: boolean;
  dataDir?: string;
  daemon?: string | null;
  provider?: DbProvider;
  mode?: 'merge' | 'exact';
  exactColls?: ImportOptions['exactColls'];
  settings?: ImportOptions['settings'];
  now?: () => Date;
}
async function importInto(dir: string, c: ImportCtx = {}): Promise<{ r: Awaited<ReturnType<typeof importBundle>>; provider: DbProvider; dataDir: string }> {
  const provider = c.provider ?? createMemoryProvider();
  const dataDir = c.dataDir ?? tmp();
  const o: ImportOptions = {
    provider,
    projectId: P,
    self: c.self ?? A,
    as: c.as,
    bundleDir: dir,
    dataDir,
    write: c.write ?? false,
    force: c.force ?? false,
    target: c.target ?? NEW_A,
    daemonSign: async () => c.daemon ?? null,
    ...(c.mode ? { mode: c.mode } : {}),
    ...(c.exactColls ? { exactColls: c.exactColls } : {}),
    ...(c.settings ? { settings: c.settings } : {}),
    ...(c.now ? { now: c.now } : {}),
  };
  return { r: await importBundle(o), provider, dataDir };
}

/** Every own-row read of a device, as counts: what a daemon on this store would see. */
async function seen(p: DbProvider, self: string): Promise<Record<string, number>> {
  return {
    workUnits: (await p.source().getWorkUnits(P, self)).length,
    sessions: (await p.source().getSessions(P, self)).length,
    backupUnits: (await p.backups().getBackupUnits(P, self)).length,
    backupRuns: (await p.backups().getBackupRuns(P, self)).length,
    masterEvents: (await p.briefing().getAllMasterEvents(P, self)).length,
    deviceCommands: (await p.devices().getDeviceCommands(self)).length,
    reminders: (await p.writer().getReminders(P)).length,
    briefingItems: (await p.briefing().getBriefingItems(P)).length,
    briefingRuns: (await p.briefing().getBriefingRuns(P)).length,
    dailyLogs: (await p.briefing().getDailyLogs(P)).length,
    slack: Object.keys(await p.slackNames().getSlackNames()).length,
  };
}

describe('export: the whole store', () => {
  test('one file per device, person-level rows, settings, Slack names, and counts that add up', async () => {
    const b = await exportOf(await sharedStore());
    assert.deepEqual(Object.keys(b.files).sort(), [deviceFileName(A), deviceFileName(B), 'person.json', 'settings.json', 'slack_names.json']);
    const m = b.manifest;
    assert.equal(m.v, 1);
    assert.equal(m.own, false);
    assert.equal(m.exportedBy, A);
    assert.equal(m.exportedAt, T(30));
    assert.deepEqual(m.from, FROM);
    assert.equal(m.schemaVersion, 2);
    assert.equal(m.masterDeviceId, A);
    assert.deepEqual(m.devices.map((d) => [d.deviceId, d.name, d.label, d.file]), [[A, 'Mac A', 'A', deviceFileName(A)], [B, 'Mac B', 'B', deviceFileName(B)]]);
    // Device A: its own rows and the orphans (the default is the exporting device).
    assert.deepEqual(idsOf(rowsOf(b, A, 'workUnits'), 'unitId'), ['KAR-1', 'KAR-3', 'KAR-9']);
    assert.deepEqual(idsOf(rowsOf(b, B, 'workUnits'), 'unitId'), ['KAR-2']);
    assert.deepEqual(idsOf(rowsOf(b, A, 'sessions'), 'sessionId'), ['S-a', 'S-n']);
    assert.deepEqual(idsOf(rowsOf(b, A, 'backupUnits'), 'uid'), ['U-a', 'U-n']);
    assert.deepEqual(idsOf(rowsOf(b, A, 'backupRuns'), 'uid'), ['R-a', 'R-n']);
    assert.deepEqual(idsOf(rowsOf(b, A, 'masterEvents'), 'uid'), ['E-a', 'E-n']);
    assert.deepEqual(idsOf(rowsOf(b, B, 'deviceCommands'), 'uid'), ['c-b']);
    assert.deepEqual(idsOf(rowsOf(b, A, 'deviceCommands'), 'uid'), ['c-a']);
    assert.equal(((b.files[deviceFileName(A)] as Record<string, unknown>).record as DeviceDoc).name, 'Mac A');
    // Counts: per device, orphans apart, and in total.
    assert.deepEqual(m.orphans, { to: A, counts: { workUnits: 1, sessions: 1, backupUnits: 1, backupRuns: 1, masterEvents: 1, deviceCommands: 0, record: 0 } });
    assert.equal(m.files[deviceFileName(A)].workUnits, 3);
    assert.equal(m.files[deviceFileName(B)].workUnits, 1);
    assert.equal(m.counts.workUnits, 4);
    assert.equal(m.counts.deviceCommands, 2);
    assert.equal(m.counts.reminders, 2);
    assert.equal(m.counts.briefingItems, 3);
    assert.equal(m.counts.dailyLogs, 2);
    assert.equal(m.counts.slackNames, 2);
    assert.equal(m.counts.record, 2);
    const person = b.files['person.json'] as Record<string, unknown[]>;
    assert.deepEqual([person.reminders.length, person.briefingItems.length, person.briefingRuns.length, person.dailyLogs.length], [2, 3, 1, 2]);
    assert.deepEqual((b.files['slack_names.json'] as { names: Record<string, string> }).names, { C1: 'general', U1: 'Ana' });
  });

  test('--orphans names the device that gets the rows with no deviceId; they are counted apart', async () => {
    const b = await exportOf(await sharedStore(), { orphansTo: B });
    assert.deepEqual(idsOf(rowsOf(b, B, 'workUnits'), 'unitId'), ['KAR-2', 'KAR-9']);
    assert.deepEqual(idsOf(rowsOf(b, A, 'workUnits'), 'unitId'), ['KAR-1', 'KAR-3']);
    assert.equal(b.manifest.orphans.to, B);
    assert.equal(b.manifest.orphans.counts.workUnits, 1);
    assert.equal(b.manifest.orphans.counts.sessions, 1);
  });

  test('an orphan target that is not a known device still gets a file', async () => {
    const b = await exportOf(await sharedStore(), { orphansTo: 'dev-new' });
    assert.ok(b.files[deviceFileName('dev-new')]);
    assert.equal(((b.files[deviceFileName('dev-new')] as Record<string, unknown>).record), null);
    assert.deepEqual(idsOf(rowsOf(b, 'dev-new', 'workUnits'), 'unitId'), ['KAR-9']);
  });

  test('two exports of the same store are byte-equal apart from exportedAt, whatever order the rows went in', async () => {
    const one = await exportOf(await sharedStore('forward'), { now: new Date(T(30)) });
    const two = await exportOf(await sharedStore('reverse'), { now: new Date(T(99)) });
    const d1 = bundleDir(one);
    const d2 = bundleDir(two);
    assert.deepEqual(readdirSync(d1).sort(), readdirSync(d2).sort());
    for (const f of readdirSync(d1)) {
      const strip = (dir: string): string => readFileSync(join(dir, f), 'utf8').replace(/"exportedAt": "[^"]+"/, '"exportedAt": "X"');
      assert.equal(strip(d1), strip(d2), `${f} differs`);
    }
  });

  test('the folder is private (0700), its files too (0600), and a folder that holds something is refused', async () => {
    const b = await exportOf(await sharedStore());
    const dir = bundleDir(b);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
    assert.throws(() => writeBundle(dir, b), /not empty/);
    // The manifest is the last file written: a folder without it is no bundle.
    assert.ok(readdirSync(dir).includes('manifest.json'));
    const half = tmp();
    writeFileSync(join(half, 'person.json'), '{}');
    assert.throws(() => readBundle(half), /no manifest\.json/);
  });

  test('the settings come from this device\'s board-settings.json: blocks, master and when it was chosen', async () => {
    const b = await exportOf(await sharedStore());
    const s = b.files['settings.json'] as Record<string, unknown>;
    assert.deepEqual(s.briefing, BLOCKS.briefing);
    assert.equal(s.sharedUpdatedAt, T(20));
    assert.equal(s.masterDeviceId, A);
    assert.equal(s.masterAt, T(15));
    assert.equal('removeCommand' in s, false, 'a local block is not shared');
  });

  test('the store\'s meta/settings is used when it is newer or the file has none', async () => {
    const p = await sharedStore();
    const empty = dataDirWith({});
    const b = await exportOf(p, { dataDir: empty });
    const s = b.files['settings.json'] as Record<string, unknown>;
    assert.equal(s.sharedUpdatedAt, T(10));
    assert.equal(s.masterDeviceId, A);
    assert.equal(s.masterAt, null);
    const older = dataDirWith({ briefing: { enabled: false }, sharedUpdatedAt: T(5), masterDeviceId: B, masterAt: T(6) });
    const c = await exportOf(p, { dataDir: older });
    assert.deepEqual((c.files['settings.json'] as Record<string, unknown>).briefing, BLOCKS.briefing, 'the newer save is the store\'s');
    assert.equal((c.files['settings.json'] as Record<string, unknown>).masterDeviceId, B, 'the file\'s master device is the live one');
  });

  test('a store with 520 master events exports all of them (no page cap, no limit)', async () => {
    const p = createMemoryProvider();
    for (let i = 0; i < 520; i++) await p.briefing().upsertMasterEvent(P, { ...mEvent(`E${String(i).padStart(4, '0')}`, A), at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() });
    const b = await exportOf(p);
    assert.equal(rowsOf(b, A, 'masterEvents').length, 520);
  });
});

describe('export --own', () => {
  test('only this device\'s rows and, on the master device, the person-level rows', async () => {
    const p = await sharedStore();
    const mine = await exportOf(p, { self: A, own: true });
    assert.deepEqual(Object.keys(mine.files).sort(), [deviceFileName(A), 'person.json', 'settings.json', 'slack_names.json']);
    assert.equal(mine.manifest.own, true);
    assert.deepEqual(idsOf(rowsOf(mine, A, 'workUnits'), 'unitId'), ['KAR-1', 'KAR-3', 'KAR-9'], 'its own and the orphan');
    assert.deepEqual(idsOf(rowsOf(mine, A, 'deviceCommands'), 'uid'), ['c-a']);
    assert.deepEqual(mine.manifest.devices.map((d) => d.deviceId), [A]);
    assert.equal(mine.manifest.counts.reminders, 2);
  });

  test('a device that is not the master leaves person.json out', async () => {
    const p = await sharedStore();
    const other = await exportOf(p, { self: B, own: true });
    assert.deepEqual(Object.keys(other.files).sort(), [deviceFileName(B), 'settings.json', 'slack_names.json']);
    assert.deepEqual(idsOf(rowsOf(other, B, 'workUnits'), 'unitId'), ['KAR-2', 'KAR-9'], 'the orphan row counts as its own (rule 1)');
    assert.deepEqual(idsOf(rowsOf(other, B, 'deviceCommands'), 'uid'), ['c-b']);
    assert.equal(other.manifest.files['person.json'], undefined);
    assert.equal(other.manifest.masterDeviceId, A);
  });

  test('a device with no rows and no record still gets its (empty) file', async () => {
    const other = await exportOf(createMemoryProvider(), { self: 'dev-z', own: true });
    assert.deepEqual(other.manifest.devices.map((d) => d.deviceId), ['dev-z']);
    assert.equal(other.manifest.counts.workUnits, 0);
  });
});

describe('import', () => {
  test('device A into an empty store: its own rows only, the person-level rows (A is the master), names and settings', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const { r, provider, dataDir } = await importInto(dir, { self: A, write: true });
    assert.equal(r.refused, null);
    assert.equal(r.wrote, true);
    assert.equal(r.missing, 0);
    assert.equal(r.checked, true);
    assert.deepEqual(await seen(provider, A), { workUnits: 3, sessions: 2, backupUnits: 2, backupRuns: 2, masterEvents: 2, deviceCommands: 1, reminders: 2, briefingItems: 3, briefingRuns: 1, dailyLogs: 2, slack: 2 });
    assert.deepEqual((await provider.source().getWorkUnits(P)).map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-9']);
    // Every row carries this device (an orphan gets it here).
    assert.ok((await provider.source().getWorkUnits(P)).every((u) => u.deviceId === A));
    assert.ok((await provider.backups().getBackupRuns(P)).every((u) => u.deviceId === A));
    assert.ok((await provider.devices().getDeviceCommands(A)).every((c) => c.to === A));
    assert.equal((await provider.devices().getDevice(A))?.name, 'Mac A');
    assert.equal((await provider.devices().getDevice(B)), null);
    // Settings: the blocks, when they were saved, the master device and when it was chosen (the export time).
    const f = readBoardSettings(dataDir);
    assert.deepEqual(f.briefing, BLOCKS.briefing);
    assert.equal(f.sharedUpdatedAt, T(20));
    assert.equal(f.masterDeviceId, A);
    assert.equal(f.masterAt, T(30));
  });

  test('device B into an empty store: its own rows only, no person-level rows (B is not the master)', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const { r, provider, dataDir } = await importInto(dir, { self: B, write: true, target: NEW_B });
    assert.equal(r.refused, null);
    assert.deepEqual(await seen(provider, B), { workUnits: 1, sessions: 1, backupUnits: 1, backupRuns: 1, masterEvents: 1, deviceCommands: 1, reminders: 0, briefingItems: 0, briefingRuns: 0, dailyLogs: 0, slack: 2 });
    assert.ok(r.notes.some((n) => /person\.json: left out, the master device is dev-a/.test(n)));
    assert.equal(readBoardSettings(dataDir).masterDeviceId, A, 'the master device is still A');
  });

  test('a dry run (the default) writes nothing, to the store or to board-settings.json, and says so', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const dataDir = tmp();
    const before = JSON.stringify(readBoardSettings(dataDir));
    const { r, provider } = await importInto(dir, { self: A, dataDir });
    assert.equal(r.dryRun, true);
    assert.equal(r.wrote, false);
    assert.equal(r.refused, null);
    assert.deepEqual(await seen(provider, A), { workUnits: 0, sessions: 0, backupUnits: 0, backupRuns: 0, masterEvents: 0, deviceCommands: 0, reminders: 0, briefingItems: 0, briefingRuns: 0, dailyLogs: 0, slack: 0 });
    assert.equal(await provider.devices().getDevice(A), null);
    assert.equal(JSON.stringify(readBoardSettings(dataDir)), before);
    const w = r.colls.find((c) => c.coll === 'workUnits')!;
    assert.equal(w.add.length, 3);
    assert.equal(w.stamped, 1);
    const text = importLines(r, readBundle(dir).manifest, dir);
    assert.equal(text.last[text.last.length - 1], 'Dry run: nothing was written. Run again with --write.');
  });

  test('a second run with the same bundle changes nothing and says so', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const first = await importInto(dir, { self: A, write: true });
    const writesBefore = (await first.provider.source().getWorkUnits(P)).length;
    const again = await importInto(dir, { self: A, write: true, provider: first.provider, dataDir: first.dataDir });
    assert.equal(again.r.refused, null, 'the rows are the bundle\'s own: not a refusal');
    assert.equal(again.r.nothingToDo, true);
    assert.equal(again.r.wrote, false);
    assert.equal((await again.provider.source().getWorkUnits(P)).length, writesBefore);
    const m = readBundle(dir).manifest;
    assert.match(importLines(again.r, m, dir).last.join('\n'), /Nothing to do: the store already holds everything in this bundle\. Nothing was written\./);
    // With --force too.
    const forced = await importInto(dir, { self: A, write: true, force: true, provider: first.provider, dataDir: first.dataDir });
    assert.equal(forced.r.nothingToDo, true);
  });

  test('a target that already holds rows is refused unless --force; --force merges by id and keeps a newer target row', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const provider = createMemoryProvider();
    // The target holds KAR-1 (newer than the bundle's), KAR-3 (older) and a card the bundle does not have.
    await provider.writer().upsertWorkUnit(P, { ...unit('KAR-1', A, T(50)), title: 'edited here' });
    await provider.writer().upsertWorkUnit(P, { ...unit('KAR-3', A, T(0)), title: 'stale here' });
    await provider.writer().upsertWorkUnit(P, unit('KAR-77', A, T(1)));

    const refused = await importInto(dir, { self: A, write: true, provider });
    assert.match(refused.r.refused ?? '', /already holds rows .*3 cards.*--force/);
    assert.equal((await provider.source().getWorkUnits(P)).length, 3, 'nothing written');
    assert.equal((await provider.source().getWorkUnits(P)).find((u) => u.unitId === 'KAR-1')?.title, 'edited here');

    const forced = await importInto(dir, { self: A, write: true, force: true, provider });
    assert.equal(forced.r.refused, null);
    const units = await provider.source().getWorkUnits(P);
    assert.deepEqual(units.map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-77', 'KAR-9']);
    assert.equal(units.find((u) => u.unitId === 'KAR-1')?.title, 'edited here', 'the newer target row stays');
    assert.equal(units.find((u) => u.unitId === 'KAR-3')?.title, 'KAR-3 title', 'the older target row is replaced');
    const plan = forced.r.colls.find((c) => c.coll === 'workUnits')!;
    assert.deepEqual([plan.add.length, plan.replace.length, plan.keep], [1, 1, 1]);
  });

  test('E, the merge rule (planColl, mode merge): an incoming timed row replaces a target with no time; both timed, the later wins; an incoming row with no time keeps the target; a time more than five minutes ahead is not readable on either side', () => {
    const NOW = Date.parse('2026-11-30T12:00:00.000Z');
    const t = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString();
    const row = (id: string, text: string, updatedAt?: string): Record<string, unknown> => ({ uid: id, text, ...(updatedAt ? { updatedAt } : {}) });
    const held = [
      row('untimed-target', 'here'),
      row('older-target', 'here', t(30)),
      row('newer-target', 'here', t(1)),
      row('untimed-incoming', 'here', t(30)),
      row('neither', 'here'),
      row('future-target', 'here', t(-10)),
      row('future-incoming', 'here', t(30)),
      row('garbled-target', 'here', 'yesterday'),
    ];
    const incoming = [
      row('untimed-target', 'there', t(60)),
      row('older-target', 'there', t(10)),
      row('newer-target', 'there', t(10)),
      row('untimed-incoming', 'there'),
      row('neither', 'there'),
      row('future-target', 'there', t(60)),
      row('future-incoming', 'there', t(-10)),
      row('garbled-target', 'there', t(60)),
    ];
    const plan = planColl('reminders', incoming, held, (r) => String(r.uid), false, NOW);
    assert.deepEqual(plan.replace.map((r) => r.uid).sort(), ['future-target', 'garbled-target', 'older-target', 'untimed-target']);
    assert.equal(plan.keep, 3, 'newer-target, untimed-incoming, neither');
    // An incoming person-level row with a time ahead of the clock is never stored: skipped, counted, not looked for by the read-back (section 36, M1).
    assert.equal(plan.skipped, 1, 'future-incoming');
    assert.equal(plan.ids.includes('future-incoming'), false);
    assert.deepEqual([plan.remove.length, plan.add.length], [0, 0]);
    // A merge with a tombstone: the later delete replaces the note; an earlier one clears nothing, the note stays live, and only the delete's time is kept in it (section 36, M5).
    const tomb = (updatedAt: string): Record<string, unknown> => ({ uid: 'n', updatedAt, deletedAt: updatedAt });
    assert.equal(planColl('reminders', [tomb(t(1))], [row('n', 'here', t(5))], (r) => String(r.uid), false, NOW).replace.length, 1);
    const earlier = planColl('reminders', [tomb(t(9))], [row('n', 'here', t(5))], (r) => String(r.uid), false, NOW).replace;
    assert.deepEqual([earlier.length, earlier[0].text, earlier[0].deletedAt, (earlier[0].fieldAt as Record<string, string>).deletedAt], [1, 'here', undefined, t(9)]);
  });

  test('the merge (planColl, mode merge) keeps the target on an equal time, whatever the content; person.write is the one that applies it', () => {
    const NOW = Date.parse('2026-11-30T12:00:00.000Z');
    const same = new Date(NOW - 5 * 60_000).toISOString();
    const plan = planColl('reminders', [{ uid: 'n', text: 'there', updatedAt: same }], [{ uid: 'n', text: 'here', updatedAt: same }], (r) => String(r.uid), false, NOW);
    assert.deepEqual([plan.replace.length, plan.keep, plan.same], [0, 1, 0]);
  });

  test('F: an exact import counts a target row as newer there when its time is readable and the incoming one has none or an earlier one (never when the target has none)', () => {
    const row = (id: string, updatedAt?: string): Record<string, unknown> => ({ uid: id, x: 'differs', ...(updatedAt ? { updatedAt } : {}) });
    const held = [row('a', '2026-11-30T10:00:00.000Z'), row('b', '2026-11-30T10:00:00.000Z'), row('c', '2026-11-30T10:00:00.000Z'), row('d'), row('e', 'garbled')];
    const incoming = [row('a'), row('b', '2026-11-30T09:00:00.000Z'), row('c', '2026-11-30T11:00:00.000Z'), row('d', '2026-11-30T09:00:00.000Z'), row('e')].map((r) => ({ ...r, x: 'incoming' }));
    const plan = planColl('reminders', incoming, held, (r) => String(r.uid), true);
    assert.equal(plan.replace.length, 5);
    assert.equal(plan.newerThere, 2, 'a (none incoming) and b (earlier incoming)');
    assert.equal(newerInTarget('2026-11-30T10:00:00.000Z', undefined), true);
    assert.equal(newerInTarget('2026-11-30T10:00:00.000Z', 'garbled'), true);
    assert.equal(newerInTarget(undefined, '2026-11-30T10:00:00.000Z'), false);
    assert.equal(newerInTarget(undefined, undefined), false);
  });

  test('merge: a time more than five minutes ahead of this process’s clock is not readable and does not win (a row five minutes ahead or less still does); a target row that far ahead counts as none, so a readable incoming row replaces it', async () => {
    const now = (): Date => new Date(T(30));
    const at = (s: number): string => T(30 + s);
    const incoming = createMemoryProvider();
    for (const [id, when] of [['KAR-1', at(299)], ['KAR-2', at(301)], ['KAR-3', at(3600)], ['KAR-4', at(10)]] as const) await incoming.writer().upsertWorkUnit(P, unit(id, A, when));
    const dir = bundleDir(await exportOf(incoming));
    const make = async (): Promise<DbProvider> => {
      const provider = createMemoryProvider();
      for (const id of ['KAR-1', 'KAR-2', 'KAR-3']) await provider.writer().upsertWorkUnit(P, { ...unit(id, A, T(0)), title: 'old here' });
      // KAR-4 is held here with a time far ahead: that time is not readable, so the incoming row (readable) replaces it.
      await provider.writer().upsertWorkUnit(P, { ...unit('KAR-4', A, at(3600)), title: 'ahead here' });
      return provider;
    };
    const provider = await make();
    const { r } = await importInto(dir, { self: A, write: true, force: true, provider, now });
    const titles = Object.fromEntries((await provider.source().getWorkUnits(P)).map((u) => [u.unitId, u.title]));
    assert.equal(titles['KAR-1'], 'KAR-1 title', 'five minutes less one second ahead: readable, later than the target’s, wins');
    assert.equal(titles['KAR-2'], 'old here', 'one second past five minutes: not readable, kept');
    assert.equal(titles['KAR-3'], 'old here', 'an hour ahead: kept');
    assert.equal(titles['KAR-4'], 'KAR-4 title', 'the target’s own time is the one far ahead: it does not shield the row');
    const plan = r.colls.find((c) => c.coll === 'workUnits')!;
    assert.deepEqual([plan.replace.length, plan.keep], [2, 2]);
    // The clock decides: with a clock an hour later every one of them is readable and the later ones win.
    const later = await make();
    await importInto(dir, { self: A, write: true, force: true, provider: later, now: () => new Date(T(30 + 7200)) });
    const t2 = Object.fromEntries((await later.source().getWorkUnits(P)).map((u) => [u.unitId, u.title]));
    assert.deepEqual([t2['KAR-1'], t2['KAR-2'], t2['KAR-3']], ['KAR-1 title', 'KAR-2 title', 'KAR-3 title']);
  });

  test('a target row that differs and has no updatedAt to compare is kept, and counted', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const provider = createMemoryProvider();
    await provider.writer().upsertReminder(P, { ...reminder('r1'), text: 'changed here' });
    const { r } = await importInto(dir, { self: A, write: true, force: true, provider });
    assert.equal((await provider.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'changed here');
    assert.equal(r.colls.find((c) => c.coll === 'reminders')!.keep, 1);
  });

  test('the store the bundle came from is refused, with or without --write; so is an --own bundle from the same store', async () => {
    const whole = bundleDir(await exportOf(await sharedStore()));
    const a = await importInto(whole, { target: FROM, write: true });
    assert.match(a.r.refused ?? '', /exported from the store this device uses now/);
    assert.equal(a.r.wrote, false);
    const dry = await importInto(whole, { target: FROM });
    assert.match(dry.r.refused ?? '', /exported from the store this device uses now/);
    const own = bundleDir(await exportOf(await sharedStore(), { own: true }));
    assert.match((await importInto(own, { target: FROM })).r.refused ?? '', /exported from the store/);
    // An --own bundle into a different store is the intended use.
    assert.equal((await importInto(own, { target: NEW_A, write: true })).r.refused, null);
  });

  test('two stores of one kind are told apart: a Firestore with another root, two Macs\' PocketBases', () => {
    const fs = (root: string): StoreIdentity => storeIdentity({ dbProvider: 'firestore', firestoreMode: 'cloud', gcpProjectId: 'ks-flow' }, { deviceId: A, projectId: P, root });
    assert.equal(sameStore(fs(''), fs('')), true);
    assert.equal(sameStore(fs(''), fs('ksflow/dev-a')), false);
    const pb = (device: string, project = 'p'): StoreIdentity => storeIdentity({ dbProvider: 'pocketbase', pocketbaseUrl: 'http://127.0.0.1:8090' }, { deviceId: device, projectId: project, pocketbaseDir: '/Users/x/pb_data' });
    assert.equal(sameStore(pb(A), pb(A)), true);
    assert.equal(sameStore(pb(A), pb(B)), false, 'the same URL and folder on two Macs are two stores');
    assert.equal(sameStore(pb(A), pb(A, 'q')), false);
    assert.equal(sameStore(pb(A), fs('')), false);
    assert.deepEqual(fs('').project, 'ks-flow');
  });

  test('--write refuses while the daemon runs, with the sentence to stop it; a dry run only notes it', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const w = await importInto(dir, { write: true, daemon: 'the launchd agent com.ksflow.ingester is loaded, running, pid 7' });
    assert.match(w.r.refused ?? '', /daemon is running \(the launchd agent com\.ksflow\.ingester is loaded, running, pid 7\)\. Run "ks-flow stop" first/);
    assert.equal(w.r.wrote, false);
    assert.deepEqual(await seen(w.provider, A), { workUnits: 0, sessions: 0, backupUnits: 0, backupRuns: 0, masterEvents: 0, deviceCommands: 0, reminders: 0, briefingItems: 0, briefingRuns: 0, dailyLogs: 0, slack: 0 });
    const dry = await importInto(dir, { daemon: 'x' });
    assert.equal(dry.r.refused, null);
  });

  test('--write refuses while the copy gate holds, and says so (not "behind on the data format")', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const provider = { ...createMemoryProvider(), outbox: () => ({ writeBlock: () => null, copyHold: async () => COPY_BLOCK, pending: () => 0 }) } as unknown as DbProvider;
    const { r } = await importInto(dir, { write: true, provider });
    assert.match(r.refused ?? '', /may not write to the store now: ks-flow is copying its data into this Mac's own part of the store\./);
    assert.match(r.refused ?? '', /Start ks-flow \(ks-flow start\), wait until the copy is done, stop it \(ks-flow stop\), then import again\./);
    assert.doesNotMatch(r.refused ?? '', /behind on the data format|Update ks-flow first/);
  });

  test('--write refuses on a write block an older daemon left in the status file, without telling a current build to update', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const provider = { ...createMemoryProvider(), outbox: () => ({ writeBlock: () => 'behind on the data format', copyHold: async () => null, pending: () => 0 }) } as unknown as DbProvider;
    const { r } = await importInto(dir, { write: true, provider });
    assert.match(r.refused ?? '', /may not write to the store now \(behind on the data format\)\. Start ks-flow once/);
    assert.doesNotMatch(r.refused ?? '', /Update ks-flow first/);
  });

  test('a device the bundle has no file for is refused, naming the files it has and --as', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const { r } = await importInto(dir, { self: 'dev-new', write: true });
    assert.match(r.refused ?? '', /no file for device dev-new\. It has files for: dev-a \(Mac A\), dev-b \(Mac B\)\. .*--as <deviceId>/);
  });

  test('--as takes another device\'s file: its rows are stamped with this device; the master moves with it', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    // This Mac's id changed to dev-new; it was Mac A, the master.
    const { r, provider, dataDir } = await importInto(dir, { self: 'dev-new', as: A, write: true });
    assert.equal(r.refused, null);
    assert.deepEqual((await provider.source().getWorkUnits(P, 'dev-new')).map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-9']);
    assert.ok((await provider.source().getWorkUnits(P)).every((u) => u.deviceId === 'dev-new'));
    assert.equal((await provider.writer().getReminders(P)).length, 2, 'A was the master: the person-level rows come too');
    assert.equal((await provider.devices().getDevice('dev-new'))?.name, 'Mac A');
    assert.equal(readBoardSettings(dataDir).masterDeviceId, 'dev-new');
  });

  test('settings: a board-settings.json saved later is left alone; the master is taken only when the file has none or an older choice', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const newer = tmp();
    writeBoardSettings(newer, { briefing: { enabled: false }, sharedUpdatedAt: T(99), masterDeviceId: B, masterAt: T(99), removeCommand: 'mine' });
    const keep = await importInto(dir, { self: A, write: true, dataDir: newer });
    const f = readBoardSettings(newer);
    assert.deepEqual(f.briefing, { enabled: false });
    assert.equal(f.masterDeviceId, B);
    assert.equal(f.removeCommand, 'mine');
    assert.equal(keep.r.settings.next, null);

    const older = tmp();
    writeBoardSettings(older, { briefing: { enabled: false }, sharedUpdatedAt: T(1), masterDeviceId: B, masterAt: T(2), removeCommand: 'mine' });
    await importInto(dir, { self: A, write: true, dataDir: older });
    const g = readBoardSettings(older);
    assert.deepEqual(g.briefing, BLOCKS.briefing);
    assert.equal(g.masterDeviceId, A);
    assert.equal(g.masterAt, T(30));
    assert.equal(g.removeCommand, 'mine', 'the local blocks stay');

    // A file with a master but no masterAt: the bundle's choice is newer than none.
    const noAt = tmp();
    writeBoardSettings(noAt, { masterDeviceId: B });
    await importInto(dir, { self: A, write: true, dataDir: noAt });
    assert.equal(readBoardSettings(noAt).masterDeviceId, A);
  });

  test('the device record: a name or label the target lacks is filled in; one it has is kept', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const provider = createMemoryProvider();
    await provider.devices().mergeDevice(A, { deviceId: A, name: 'Renamed here' } as Partial<DeviceDoc>);
    const { r } = await importInto(dir, { self: A, write: true, force: true, provider });
    assert.equal(r.record, 'fill');
    const rec = await provider.devices().getDevice(A);
    assert.equal(rec?.name, 'Renamed here');
    assert.equal(rec?.label, 'A');
  });

  test('--own bundle into an empty store: the Mac\'s rows arrive once', async () => {
    const dir = bundleDir(await exportOf(await sharedStore(), { self: B, own: true }));
    const first = await importInto(dir, { self: B, target: NEW_B, write: true });
    assert.equal(first.r.refused, null);
    // Its own rows and the rows with no device (rule 1: they count as its own).
    assert.deepEqual(await seen(first.provider, B), { workUnits: 2, sessions: 2, backupUnits: 2, backupRuns: 2, masterEvents: 2, deviceCommands: 1, reminders: 0, briefingItems: 0, briefingRuns: 0, dailyLogs: 0, slack: 2 });
    const again = await importInto(dir, { self: B, target: NEW_B, write: true, provider: first.provider, dataDir: first.dataDir });
    assert.equal(again.r.nothingToDo, true);
  });

  test('a bundle of another version, or that is not one, is refused with a sentence', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...m, v: 2 }));
    assert.throws(() => readBundle(dir), /version 2; this ks-flow reads version 1/);
    assert.throws(() => readBundle(tmp()), /not a bundle/);
  });

  test('the person-level rows of a master device whose --own bundle has none are noted, not invented', async () => {
    // Exported on B (not the master), imported as the master A: the bundle has no file for A.
    const dir = bundleDir(await exportOf(await sharedStore(), { self: B, own: true }));
    const { r } = await importInto(dir, { self: A });
    assert.match(r.refused ?? '', /no file for device dev-a/);
  });
});

// ── exact mode: the incoming set wins (a take-over from a linked old master, a store switch's arrival) ──

describe('import, mode exact', () => {
  /** The bundle of device A (the master) as a store switch makes it, and a target already holding it (a store A used before). */
  async function arrivalOver(): Promise<{ dir: string; provider: DbProvider; dataDir: string }> {
    const dir = bundleDir(await exportOf(await sharedStore(), { own: true }));
    const first = await importInto(dir, { self: A, write: true });
    assert.equal(first.r.refused, null);
    return { dir, provider: first.provider, dataDir: first.dataDir };
  }
  const exact = (dir: string, over: Partial<ImportCtx> = {}): Promise<Awaited<ReturnType<typeof importInto>>> => importInto(dir, { self: A, write: true, force: true, mode: 'exact', settings: 'none', ...over });
  const plan = (r: Awaited<ReturnType<typeof importBundle>>, coll: string) => r.colls.find((c) => c.coll === coll)!;

  test('a differing row is replaced whatever its updatedAt says, a target row the bundle does not hold goes, equal rows are left alone', async () => {
    const { dir, provider } = await arrivalOver();
    const w = provider.writer();
    // A card that is newer here, a card the bundle does not hold, a card of another device (never read, never touched).
    await w.upsertWorkUnit(P, { ...unit('KAR-1', A, T(99)), title: 'newer here' });
    await w.upsertWorkUnit(P, unit('KAR-GONE', A));
    await w.upsertWorkUnit(P, unit('KAR-B', B));
    // Reminders, notes and runs have no updatedAt: one edited here, one deleted here, one new here.
    await w.upsertReminder(P, { ...reminder('r1'), text: 'edited here' });
    await w.deleteReminder(P, 'r2');
    await w.upsertReminder(P, reminder('r-new'));
    await provider.briefing().upsertBriefingRun(P, bRunDoc('br-extra'));
    await provider.devices().addDeviceCommandOnce(cmd('c-extra', A));
    await provider.slackNames().putSlackNames({ U9: 'Only here' });
    const before = await provider.writer().getReminders(P);
    assert.equal(before.length, 2);

    const { r } = await exact(dir, { provider });
    assert.equal(r.refused, null);
    assert.equal(r.wrote, true);
    assert.equal(r.checked, true);
    assert.deepEqual([r.missing, r.mismatch, r.waiting], [0, 0, 0]);
    // The plan, collection by collection.
    assert.deepEqual([plan(r, 'workUnits').add.length, plan(r, 'workUnits').replace.length, plan(r, 'workUnits').same, plan(r, 'workUnits').remove.length, plan(r, 'workUnits').keep], [0, 1, 2, 1, 0]);
    assert.deepEqual([plan(r, 'reminders').add.length, plan(r, 'reminders').replace.length, plan(r, 'reminders').remove.length], [1, 1, 1]);
    // The store now holds exactly the bundle's rows.
    const units = await provider.source().getWorkUnits(P, A);
    assert.deepEqual(units.map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-9']);
    assert.equal(units.find((u) => u.unitId === 'KAR-1')?.title, 'KAR-1 title');
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid).sort(), ['r1', 'r2']);
    assert.equal((await provider.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'note r1');
    assert.deepEqual((await provider.briefing().getBriefingRuns(P)).map((x) => x.uid), ['br1']);
    assert.deepEqual((await provider.devices().getDeviceCommands(A)).map((x) => x.uid), ['c-a']);
    // Never touched: another device's card, the Slack names (a cache: merged), the device record.
    assert.ok(await provider.devices().getWorkUnit('KAR-B'));
    assert.deepEqual(Object.keys(await provider.slackNames().getSlackNames()).sort(), ['C1', 'U1', 'U9']);
    assert.equal((await provider.devices().getDevice(A))?.name, 'Mac A');
    // A second run is a no-op: nothing to add, replace or remove.
    const again = await exact(dir, { provider });
    assert.equal(again.r.nothingToDo, true);
  });

  test('the same bundle in the default mode keeps the target-only rows and a newer or incomparable target row (merge is unchanged)', async () => {
    const { dir, provider } = await arrivalOver();
    const w = provider.writer();
    await w.upsertWorkUnit(P, { ...unit('KAR-1', A, T(99)), title: 'newer here' });
    await w.upsertWorkUnit(P, unit('KAR-GONE', A));
    await w.upsertReminder(P, { ...reminder('r1'), text: 'edited here' });
    await w.upsertReminder(P, reminder('r-new'));
    const { r } = await importInto(dir, { self: A, write: true, force: true, provider, settings: 'none' });
    assert.equal(r.refused, null);
    assert.ok(r.colls.every((c) => c.remove.length === 0 && c.emptyKept === 0 && !c.exact));
    assert.deepEqual((await provider.source().getWorkUnits(P, A)).map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-9', 'KAR-GONE']);
    assert.equal((await provider.source().getWorkUnits(P, A)).find((u) => u.unitId === 'KAR-1')?.title, 'newer here');
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid).sort(), ['r-new', 'r1', 'r2']);
    assert.equal((await provider.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'edited here');
  });

  test('`ks-flow port-store import` is always a merge: a target-only row survives it, and it takes no mode', async () => {
    const out = join(tmp(), 'b');
    const base = {
      dataDir: dataDirWith(),
      self: A,
      projectId: P,
      identity: NEW_A,
      schemaVersion: 2,
      daemonSign: async () => null,
      now: () => new Date(T(30)),
    };
    await runPortStore(['export', '--out', out], { ...base, provider: await sharedStore(), identity: FROM });
    const provider = createMemoryProvider();
    await provider.writer().upsertWorkUnit(P, unit('KAR-ONLY-HERE', A));
    await provider.writer().upsertReminder(P, reminder('r-only-here'));
    await provider.writer().upsertReminder(P, { ...reminder('r1'), text: 'edited here' });
    const wr = await runPortStore(['import', out, '--write', '--force'], { ...base, provider });
    assert.equal(wr.code, 0);
    assert.ok((await provider.source().getWorkUnits(P, A)).some((u) => u.unitId === 'KAR-ONLY-HERE'));
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid).sort(), ['r-only-here', 'r1', 'r2']);
    assert.equal((await provider.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'edited here');
    // There is no option that asks for it.
    const bad = await runPortStore(['import', out, '--write', '--mode', 'exact'], { ...base, provider });
    assert.equal(bad.code, 2);
    assert.match(bad.err[0], /unknown option --mode/);
    const bad2 = await runPortStore(['import', out, '--write', '--exact'], { ...base, provider });
    assert.equal(bad2.code, 2);
  });

  test('guard B: an incoming collection that is empty removes nothing, says so in the plan and the lines, and the others are still exact', async () => {
    // A bundle whose person-level reminders are empty (a Mac that lost its notes); its cards and briefing items are whole.
    const src = await sharedStore();
    await src.writer().deleteReminder(P, 'r1');
    await src.writer().deleteReminder(P, 'r2');
    const dir = bundleDir(await exportOf(src, { own: true }));
    const provider = createMemoryProvider();
    await provider.writer().upsertReminder(P, reminder('r1'));
    await provider.writer().upsertReminder(P, reminder('r2'));
    await provider.writer().upsertReminder(P, reminder('r3'));
    await provider.writer().upsertWorkUnit(P, unit('KAR-GONE', A));
    const { r } = await exact(dir, { provider });
    assert.equal(r.refused, null);
    assert.equal(r.checked, true);
    assert.equal(r.mismatch, 0, 'the read-back does not count the rows guard B kept');
    const rem = plan(r, 'reminders');
    assert.equal(rem.bundle, 0);
    assert.equal(rem.emptyKept, 3);
    assert.deepEqual(rem.remove, []);
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid).sort(), ['r1', 'r2', 'r3']);
    // A collection with rows is exact as before: the stray card went.
    assert.deepEqual((await provider.source().getWorkUnits(P, A)).map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-9']);
    const lines = importLines(r, readBundle(dir).manifest, dir).body.join('\n');
    assert.match(lines, /kept 3 reminders and notes: the incoming set was empty/);
  });

  test('guard B on a whole device file: no cards in the bundle, so none of the target\'s cards is removed', async () => {
    const src = createMemoryProvider();
    await src.devices().mergeDevice(A, device(A, 'Mac A', 'A'));
    await src.writer().upsertReminder(P, reminder('r1'));
    await src.devices().createSettings({ ...BLOCKS, masterDeviceId: A, sharedUpdatedAt: T(10) });
    const dir = bundleDir(await exportOf(src, { own: true }));
    const provider = createMemoryProvider();
    await provider.writer().upsertWorkUnit(P, unit('KAR-1', A));
    await provider.briefing().upsertMasterEvent(P, mEvent('E-1', A));
    await provider.writer().upsertReminder(P, reminder('r-extra'));
    const { r } = await exact(dir, { provider });
    assert.equal(r.refused, null);
    assert.equal(plan(r, 'workUnits').emptyKept, 1);
    assert.equal(plan(r, 'masterEvents').emptyKept, 1);
    assert.equal((await provider.source().getWorkUnits(P, A)).length, 1);
    assert.equal((await provider.briefing().getAllMasterEvents(P, A)).length, 1);
    // The reminders: the bundle holds one, so the extra one goes.
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid), ['r1']);
  });

  test('guard A: a bundle that is not whole (a file does not hold what its manifest counts) writes nothing, not even a row that would be added', async () => {
    const b = await exportOf(await sharedStore(), { own: true });
    // The manifest says person.json holds 3 reminders; the file holds 2.
    (b.manifest.files['person.json'] as Record<string, number>).reminders = 3;
    const provider = createMemoryProvider();
    await provider.writer().upsertReminder(P, reminder('r-here'));
    const { r } = await exact(bundleDir(b), { provider });
    assert.match(r.refused ?? '', /the bundle is not whole: person\.json holds 2 reminders and notes, and its manifest says 3/);
    assert.equal(r.wrote, false);
    assert.deepEqual(await seen(provider, A), { workUnits: 0, sessions: 0, backupUnits: 0, backupRuns: 0, masterEvents: 0, deviceCommands: 0, reminders: 1, briefingItems: 0, briefingRuns: 0, dailyLogs: 0, slack: 0 });
    // The device file too.
    const c = await exportOf(await sharedStore(), { own: true });
    (c.manifest.files[deviceFileName(A)] as Record<string, number>).workUnits = 1;
    const other = createMemoryProvider();
    const { r: r2 } = await exact(bundleDir(c), { provider: other });
    assert.match(r2.refused ?? '', /device-dev-a\.json holds 3 cards, and its manifest says 1/);
    assert.equal((await seen(other, A)).workUnits, 0);
    // The default mode does not check (the port tool's older bundles keep working).
    const loose = await importInto(bundleDir(b), { self: A, write: true });
    assert.equal(loose.r.refused, null);
  });

  test('guard A: a bundle file that cannot be read stops the import before anything is written', async () => {
    const dir = bundleDir(await exportOf(await sharedStore(), { own: true }));
    writeFileSync(join(dir, 'person.json'), '{ "v": 1, "reminders": [');
    const provider = createMemoryProvider();
    await provider.writer().upsertWorkUnit(P, unit('KAR-GONE', A));
    await assert.rejects(exact(dir, { provider }), /person\.json is missing or not valid JSON/);
    assert.deepEqual((await provider.source().getWorkUnits(P, A)).map((u) => u.unitId), ['KAR-GONE']);
  });

  test('exactColls: only the named collections are exact; the others of the same file merge', async () => {
    const { dir, provider } = await arrivalOver();
    const w = provider.writer();
    await w.upsertWorkUnit(P, unit('KAR-GONE', A));
    await w.upsertReminder(P, reminder('r-new'));
    const { r } = await exact(dir, { provider, exactColls: ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'] });
    assert.equal(r.refused, null);
    assert.ok(plan(r, 'workUnits').exact === false);
    assert.ok(plan(r, 'reminders').exact === true);
    assert.deepEqual((await provider.source().getWorkUnits(P, A)).map((u) => u.unitId).sort(), ['KAR-1', 'KAR-3', 'KAR-9', 'KAR-GONE']);
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid).sort(), ['r1', 'r2']);
  });

  test('a collection the bundle does not bring is never touched: a non-master device file has no person.json, so the target\'s notes stay', async () => {
    const dir = bundleDir(await exportOf(await sharedStore(), { self: B, own: true }));
    const provider = createMemoryProvider();
    await provider.writer().upsertReminder(P, reminder('r-mine'));
    await provider.briefing().upsertBriefingItem(P, item('i-mine'));
    await provider.writer().upsertWorkUnit(P, unit('KAR-GONE', B));
    const { r } = await exact(dir, { provider, self: B, target: NEW_B });
    assert.equal(r.refused, null);
    assert.deepEqual((await provider.writer().getReminders(P)).map((x) => x.uid), ['r-mine']);
    assert.deepEqual((await provider.briefing().getBriefingItems(P)).map((x) => x.uid), ['i-mine']);
    assert.ok(!r.colls.some((c) => c.coll === 'reminders'));
    assert.ok(!(await provider.source().getWorkUnits(P, B)).some((u) => u.unitId === 'KAR-GONE'), 'the device collections it brings are exact');
  });

  test('nothing is removed in a dry run; the plan says how many would go', async () => {
    const { dir, provider } = await arrivalOver();
    await provider.writer().upsertWorkUnit(P, unit('KAR-GONE', A));
    const { r } = await importInto(dir, { self: A, write: false, force: true, mode: 'exact', provider, settings: 'none' });
    assert.equal(r.dryRun, true);
    assert.equal(r.nothingToDo, false);
    assert.equal(plan(r, 'workUnits').remove.length, 1);
    assert.equal((await provider.source().getWorkUnits(P, A)).length, 4);
    assert.match(importLines(r, readBundle(dir).manifest, dir).body.join('\n'), /cards +3 in the bundle: .*1 to remove/);
  });
});

describe('the command', () => {
  const deps = async (extra: Partial<Parameters<typeof runPortStore>[1]> = {}): Promise<Parameters<typeof runPortStore>[1]> => ({
    dataDir: dataDirWith(),
    self: A,
    projectId: P,
    provider: await sharedStore(),
    identity: FROM,
    schemaVersion: 2,
    daemonSign: async () => null,
    now: () => new Date(T(30)),
    ...extra,
  });

  test('usage errors: no verb, an unknown option, a missing value, an extra argument', async () => {
    const d = await deps();
    assert.equal((await runPortStore([], d)).code, 2);
    assert.equal((await runPortStore(['frobnicate'], d)).code, 2);
    const unknown = await runPortStore(['export', '--nope'], d);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err[0], /unknown option --nope/);
    assert.match((await runPortStore(['export', '--out'], d)).err[0], /--out needs a value/);
    assert.equal((await runPortStore(['export', 'extra'], d)).code, 2);
    assert.equal((await runPortStore(['import'], d)).code, 2);
    assert.equal((await runPortStore(['import', 'a', 'b'], d)).code, 2);
    assert.match((await runPortStore(['import', 'a', '--as'], d)).err[0], /--as needs a value/);
  });

  test('export writes the folder and prints one line per file; import prints the plan and the last line', async () => {
    const out = join(tmp(), 'b');
    const e = await runPortStore(['export', '--out', out], await deps());
    assert.equal(e.code, 0);
    assert.ok(e.out.some((l) => l.startsWith('  device-dev-a.json  Mac A (A): 3 cards, 2 sessions')));
    assert.ok(e.out.some((l) => l.startsWith('  person.json  2 reminders and notes, 3 briefing items')));
    assert.ok(e.out.some((l) => l === `Written to ${out}`));
    assert.equal(statSync(out).mode & 0o777, 0o700);
    const twice = await runPortStore(['export', '--out', out], await deps());
    assert.equal(twice.code, 1);
    assert.match(twice.err[0], /not empty/);

    const dry = await runPortStore(['import', out], await deps({ identity: NEW_A, provider: createMemoryProvider() }));
    assert.equal(dry.code, 0);
    assert.equal(dry.out[dry.out.length - 1], 'Dry run: nothing was written. Run again with --write.');
    const wr = await runPortStore(['import', out, '--write'], await deps({ identity: NEW_A, provider: createMemoryProvider() }));
    assert.equal(wr.code, 0);
    assert.equal(wr.out[wr.out.length - 1], 'Written. Checked: every row is in the store.');
    const refused = await runPortStore(['import', out, '--write'], await deps({ identity: FROM }));
    assert.equal(refused.code, 1);
    assert.match(refused.err.join('\n'), /^Refused: .*\nNothing was written\.$/);
  });

  test('a dry run says to stop the daemon first when it runs', async () => {
    const out = join(tmp(), 'b');
    await runPortStore(['export', '--out', out], await deps());
    const dry = await runPortStore(['import', out], await deps({ identity: NEW_A, provider: createMemoryProvider(), daemonSign: async () => 'something answers on its door port 4327' }));
    assert.equal(dry.code, 0);
    assert.ok(dry.out.some((l) => /Before --write, run "ks-flow stop": the ks-flow daemon is running \(something answers on its door port 4327\)\./.test(l)));
  });

  test('the default folder is <dataDir>/port/<timestamp>', async () => {
    const d = await deps();
    const e = await runPortStore(['export'], d);
    assert.equal(e.code, 0);
    assert.ok(readdirSync(join(d.dataDir, 'port')).length === 1);
    assert.match(e.out.find((l) => l.startsWith('Written to'))!, /port\/2026-11-29T12-00-30-000Z$/);
  });

  test('35: the merge of person-level rows (planColl, mode merge) goes field by field: an archive queued before a run lands with the run’s evidence; a push-due the same; of two copies each field comes from the later; an older copy changes nothing', () => {
    const NOW = Date.parse('2026-11-30T12:00:00.000Z');
    const t = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString();
    const base = stampAll({ uid: 'i1', key: 'k', title: 'text', dueAt: t(-60), dueSetByYou: false, dueHistory: [], pushedCount: 0, evidence: [], status: 'open', archivedAt: null, resolution: null, archiveNote: null, createdAt: t(600) }, t(600));
    const edit = (over: Record<string, unknown>, at: string): Record<string, unknown> => stampChanged(base, { ...base, ...over }, at);
    const merge = (incoming: Record<string, unknown>, held: Record<string, unknown>, coll: 'briefingItems' | 'reminders' | 'dailyLogs' = 'briefingItems') => planColl(coll, [incoming], [held], (r) => String(r.uid), false, NOW);
    // The master holds the run's update (T2: the evidence); the other Mac's copy has the archive (T1 < T2).
    const held = edit({ evidence: [{ at: t(5), text: 'looks done' }] }, t(5));
    const archived = edit({ status: 'archived', archivedAt: t(20), resolution: 'done' }, t(20));
    let plan = merge(archived, held);
    assert.equal(plan.replace.length, 1);
    assert.equal(plan.replace[0].status, 'archived');
    assert.deepEqual(plan.replace[0].evidence, [{ at: t(5), text: 'looks done' }]);
    assert.equal((plan.replace[0].fieldAt as Record<string, string>).evidence, t(5));
    assert.equal(plan.replace[0].updatedAt, t(5));
    // A push-due, the same.
    plan = merge(edit({ dueAt: t(-900), dueSetByYou: true, pushedCount: 1 }, t(20)), edit({ title: 'run text' }, t(5)));
    assert.equal(plan.replace[0].dueAt, t(-900));
    assert.equal(plan.replace[0].title, 'run text');
    // Newer evidence over older; older over newer changes nothing.
    plan = merge(edit({ evidence: [{ at: t(2), text: 'new' }] }, t(2)), edit({ evidence: [{ at: t(9), text: 'old' }] }, t(9)));
    assert.deepEqual(plan.replace[0].evidence, [{ at: t(2), text: 'new' }]);
    plan = merge(edit({ evidence: [] }, t(30)), edit({ evidence: [{ at: t(9), text: 'old' }] }, t(9)));
    assert.deepEqual([plan.replace.length, plan.keep], [0, 1]);
    // The same row on both sides is "already there".
    assert.equal(merge(held, { ...held }).same, 1);
    // A daily log: a log-in on one Mac and a log-off on the other both stay.
    const day = stampAll({ uid: '2026-11-30', date: '2026-11-30', logInAt: null, logOffAt: null, logIn: null, logOff: null, sessions: [] }, t(600));
    const inHere = stampChanged(day, { ...day, logIn: { plan: 1 }, logInAt: t(500) }, t(500));
    const offThere = stampChanged(day, { ...day, logOff: { archived: 2 }, logOffAt: t(10) }, t(10));
    plan = merge(offThere, inHere, 'dailyLogs');
    assert.deepEqual([plan.replace[0].logIn, plan.replace[0].logOff], [{ plan: 1 }, { archived: 2 }]);
    // An exact import (a store move) is still the incoming row, whole.
    plan = planColl('briefingItems', [archived], [held], (r) => String(r.uid), true, NOW);
    assert.deepEqual(plan.replace, [archived]);
  });

  test('a Briefing run left running (no updatedAt) takes its finished copy in a merge: the finished copy has a readable time', () => {
    const NOW = Date.parse('2026-11-30T12:00:00.000Z');
    const running = { uid: 'run1', status: 'running', startedAt: T(1), endedAt: null };
    const finished = { ...running, status: 'ok', endedAt: T(2), updatedAt: T(2) };
    const plan = planColl('briefingRuns', [finished], [running], (r) => String(r.uid), false, NOW + 3_600_000 * 24 * 365);
    assert.equal(plan.replace.length, 1);
    // And an older copy (the same run, started) does not undo a later one.
    const started = { ...running, updatedAt: T(1) };
    assert.equal(planColl('briefingRuns', [started], [finished], (r) => String(r.uid), false, NOW + 3_600_000 * 24 * 365).keep, 1);
  });

  test('counts show live rows and tombstones apart: the export, the import and the counts question', async () => {
    const p = await sharedStore();
    // Two deleted notes and one deleted Briefing item among the person-level rows.
    for (const id of ['d1', 'd2']) await p.writer().upsertReminder(P, { uid: id, projectId: P, kind: 'note', createdAt: T(5), updatedAt: T(6), deletedAt: T(6) });
    await p.briefing().upsertBriefingItem(P, { uid: 'id1', key: 'slack:C:id1', groupKey: 'g', status: 'archived', createdAt: T(5), updatedAt: T(6), deletedAt: T(6) } as unknown as BriefingItemDoc);
    const b = await exportOf(p);
    assert.deepEqual(b.manifest.deleted, { reminders: 2, briefingItems: 1, briefingRuns: 0, dailyLogs: 0 });
    assert.equal(b.manifest.files['person.json'].reminders, 4, 'the manifest counts every row, a tombstone too (the whole-bundle check)');
    const lines = exportLines(b, '/x', FROM).join('\n');
    assert.match(lines, /person\.json .*4 \(2 live, 2 deleted\) reminders and notes, 4 \(3 live, 1 deleted\) briefing items, 1 briefing run, 2 daily logs/);
    const dir = bundleDir(b);
    const { r } = await importInto(dir, { self: A, write: false });
    assert.match(importLines(r, readBundle(dir).manifest, dir).body.join('\n'), /reminders and notes +4 \(2 live, 2 deleted\) in the bundle: 4 \(2 live, 2 deleted\) to add/);
    const plan = r.colls.find((c) => c.coll === 'reminders')!;
    assert.deepEqual(plan.deleted, { bundle: 2, held: 0, add: 2, replace: 0, remove: 0 });
    // The counts question's lines (lib/store-switch.ts planLines) say the same.
    const { planLines } = await import('./store-switch.js');
    assert.match(planLines(r.colls).join('\n'), /reminders: 4 \(2 live, 2 deleted\) to add, 0 to replace, 0 to remove \(4 \(2 live, 2 deleted\) incoming, 0 there now\)/);
  });

  test('exportLines names a device that is not the master when person.json is left out', async () => {
    const b = await exportOf(await sharedStore(), { self: B, own: true });
    const lines = exportLines(b, '/x', FROM).join('\n');
    assert.match(lines, /person\.json {2}not written: this device is not the master device \(it is dev-a\)/);
    assert.match(lines, /Only you can read this folder/);
  });
});

describe('is the daemon running', () => {
  const printed = 'gui/501/com.ksflow.ingester = {\n\tactive count = 1\n\tstate = running\n\tpid = 4242\n}\n';
  test('launchctl output: loaded with its state and pid; not loaded is null', () => {
    assert.equal(launchdSign(printed), 'the launchd agent com.ksflow.ingester is loaded, running, pid 4242');
    assert.equal(launchdSign('state = waiting\n'), 'the launchd agent com.ksflow.ingester is loaded, waiting');
    assert.equal(launchdSign(null), null);
  });
  test('the agent first, then the door port, else null', async () => {
    const listening = async (p: number): Promise<boolean> => p === 4327;
    assert.match((await daemonSign({ launchctl: () => printed, doorPort: 4327, listening })) ?? '', /launchd agent/);
    assert.equal(await daemonSign({ launchctl: () => null, doorPort: 4327, listening }), 'something answers on its door port 4327');
    assert.equal(await daemonSign({ launchctl: () => null, doorPort: 4328, listening }), null);
  });
});

test('stableJson: keys sorted at every level, array order kept, undefined dropped, one trailing newline', () => {
  assert.equal(stableJson({ b: 1, a: { d: [3, 1], c: undefined } }), '{\n  "a": {\n    "d": [\n      3,\n      1\n    ]\n  },\n  "b": 1\n}\n');
});

test('deviceFileName is safe whatever the id holds', () => {
  assert.equal(deviceFileName('abc123'), 'device-abc123.json');
  assert.equal(deviceFileName('../../etc/x y'), 'device-.._.._etc_x_y.json');
});

// The same tool into and out of a real PocketBase: a throwaway server on a free
// port and a temp folder (lib/db/pb-kit.test.ts), only when a binary is already on
// this Mac. The point is that the rows survive PocketBase's own columns and
// come back equal, so a second import is "nothing to do" there too.
const pbBin = findPocketbaseBin();
describe('through a real PocketBase', { skip: pbBin ? false : 'no PocketBase binary on this Mac (set KS_TEST_POCKETBASE_BIN); nothing is downloaded' }, () => {
  let server: { provider: DbProvider; stop: () => void } | null = null;
  before(async () => {
    server = await startPocketbase(pbBin!);
  });
  after(() => server?.stop());
  const PB: StoreIdentity = { provider: 'pocketbase', url: 'http://127.0.0.1:1', dataDir: '/tmp/x', device: A, project: P };

  test('import into PocketBase (own rows, person rows, names, record), checked, and a second run changes nothing', async () => {
    const dir = bundleDir(await exportOf(await sharedStore()));
    const first = await importInto(dir, { self: A, write: true, target: PB, provider: server!.provider });
    assert.equal(first.r.refused, null);
    assert.equal(first.r.checked, true);
    assert.equal(first.r.missing, 0);
    assert.deepEqual(await seen(server!.provider, A), { workUnits: 3, sessions: 2, backupUnits: 2, backupRuns: 2, masterEvents: 2, deviceCommands: 1, reminders: 2, briefingItems: 3, briefingRuns: 1, dailyLogs: 2, slack: 2 });
    assert.equal((await server!.provider.devices().getDevice(A))?.name, 'Mac A');
    const again = await importInto(dir, { self: A, write: true, target: PB, provider: server!.provider, dataDir: first.dataDir });
    assert.equal(again.r.refused, null);
    assert.equal(again.r.nothingToDo, true, 'every row reads back equal to the bundle');
  });

  test('exact import into PocketBase: edited rows come back, rows the bundle does not hold go (every kind of delete), read back both ways', async () => {
    const pb = server!.provider;
    const dir = bundleDir(await exportOf(await sharedStore(), { own: true }));
    const first = await importInto(dir, { self: A, write: true, force: true, target: PB, provider: pb, settings: 'none' });
    assert.equal(first.r.refused, null);
    // Stray rows of every kind this device owns, and edits to rows the bundle holds.
    await pb.writer().upsertWorkUnit(P, unit('KAR-PB-GONE', A));
    await pb.writer().upsertSession(P, session('S-pb-gone', A));
    await pb.backups().upsertBackupUnit(P, bUnit('U-pb-gone', A));
    await pb.backups().upsertBackupRun(P, bRun('R-pb-gone', A));
    await pb.briefing().upsertMasterEvent(P, mEvent('E-pb-gone', A));
    await pb.devices().addDeviceCommandOnce(cmd('c-pb-gone', A));
    await pb.writer().upsertReminder(P, reminder('r-pb-gone'));
    await pb.writer().upsertReminder(P, { ...reminder('r1'), text: 'edited on PocketBase' });
    await pb.briefing().upsertBriefingItem(P, item('i-pb-gone'));
    await pb.briefing().upsertBriefingRun(P, bRunDoc('br-pb-gone'));
    await pb.briefing().upsertDailyLog(P, daily('2026-01-01'));
    await pb.devices().deleteWorkUnit('KAR-3');
    const { r } = await importInto(dir, { self: A, write: true, force: true, target: PB, provider: pb, settings: 'none', mode: 'exact', dataDir: first.dataDir });
    assert.equal(r.refused, null);
    assert.equal(r.checked, true);
    assert.deepEqual([r.missing, r.mismatch, r.waiting], [0, 0, 0]);
    assert.deepEqual(await seen(pb, A), { workUnits: 3, sessions: 2, backupUnits: 2, backupRuns: 2, masterEvents: 2, deviceCommands: 1, reminders: 2, briefingItems: 3, briefingRuns: 1, dailyLogs: 2, slack: 2 });
    assert.equal((await pb.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'note r1');
    assert.ok(await pb.devices().getWorkUnit('KAR-3'));
    const again = await importInto(dir, { self: A, write: true, force: true, target: PB, provider: pb, settings: 'none', mode: 'exact', dataDir: first.dataDir });
    assert.equal(again.r.nothingToDo, true);
  });

  test('export --own from PocketBase gives the same rows that went in', async () => {
    const original = await exportOf(await sharedStore(), { self: A });
    const fromPb = await exportStore({ provider: server!.provider, projectId: P, self: A, own: true, boardSettings: readBoardSettings(dataDirWith()), from: PB, schemaVersion: 2, now: new Date(T(30)) });
    for (const c of ['workUnits', 'sessions', 'backupUnits', 'backupRuns', 'masterEvents', 'deviceCommands']) {
      assert.equal(stableJson(rowsOf(fromPb, A, c)), stableJson(
        rowsOf(original, A, c).map((r) => (c === 'deviceCommands' ? { ...r, to: A } : { ...r, deviceId: A })),
      ), c);
    }
    assert.equal(stableJson(fromPb.files['person.json']), stableJson(original.files['person.json']));
    assert.equal(stableJson(fromPb.files['slack_names.json']), stableJson(original.files['slack_names.json']));
    // And the other way: from PocketBase into a Firestore-shaped store, the bundle's `from` says where it came from.
    assert.deepEqual(fromPb.manifest.from, PB);
    const back = await importInto(bundleDir(fromPb), { self: A, target: NEW_A, write: true });
    assert.equal(back.r.refused, null);
    assert.deepEqual(await seen(back.provider, A), await seen(server!.provider, A));
  });
});

test('times are compared as times, not as text: 2026-11-30T10:00:00+05:30 is before 2026-11-30T05:00:00Z (rows, the bundle\'s settings, the master, the blocks)', async () => {
  const IST = '2026-11-30T10:00:00+05:30';
  const Z = '2026-11-30T05:00:00Z';
  assert.ok(IST > Z, 'as text it would win');
  assert.ok(timeMs(IST)! < timeMs(Z)!);
  assert.equal(timeMs('not a time'), null);
  // A merge import: the incoming row is older as a time, so the target's row is kept.
  const src = createMemoryProvider();
  await src.writer().upsertWorkUnit(P, { unitId: 'KAR-T', deviceId: A, title: 'incoming', updatedAt: IST } as unknown as WorkUnitDoc);
  const dir = bundleDir(await exportOf(src, { own: true }));
  const target = createMemoryProvider();
  await target.writer().upsertWorkUnit(P, { unitId: 'KAR-T', deviceId: A, title: 'there', updatedAt: Z } as unknown as WorkUnitDoc);
  // The clock is injected: these times are of one day, and a time more than five minutes ahead of the real clock would not be readable.
  const clock = (): Date => new Date('2026-12-01T00:00:00Z');
  const { r } = await importInto(dir, { provider: target, write: true, force: true, now: clock });
  assert.equal(r.colls.find((c) => c.coll === 'workUnits')?.keep, 1);
  assert.equal((await target.devices().getWorkUnit('KAR-T'))?.title, 'there');
  // The other way round, the incoming row is newer as a time and replaces.
  const src2 = createMemoryProvider();
  await src2.writer().upsertWorkUnit(P, { unitId: 'KAR-T', deviceId: A, title: 'incoming', updatedAt: Z } as unknown as WorkUnitDoc);
  const t2 = createMemoryProvider();
  await t2.writer().upsertWorkUnit(P, { unitId: 'KAR-T', deviceId: A, title: 'there', updatedAt: IST } as unknown as WorkUnitDoc);
  await importInto(bundleDir(await exportOf(src2, { own: true })), { provider: t2, write: true, force: true, now: clock });
  assert.equal((await t2.devices().getWorkUnit('KAR-T'))?.title, 'incoming');
  // The settings: a bundle's blocks saved at IST are older than the file's at Z; its master is not newer than a masterAt of Z.
  const plan = planSettings({ sharedUpdatedAt: Z, masterAt: Z, masterDeviceId: 'x' }, { sharedUpdatedAt: IST, briefing: { enabled: true } }, IST, 'y');
  assert.deepEqual([plan.blocks, plan.master], [false, false]);
  const plan2 = planSettings({ sharedUpdatedAt: IST, masterAt: IST, masterDeviceId: 'x' }, { sharedUpdatedAt: Z, briefing: { enabled: true } }, Z, 'y');
  assert.deepEqual([plan2.blocks, plan2.master], [true, true]);
  // bundleSettings: the store's copy saved at Z is newer than the file's at IST.
  assert.deepEqual((bundleSettings({ sharedUpdatedAt: IST, briefing: { enabled: false } }, { sharedUpdatedAt: Z, briefing: { enabled: true } } as never) as { briefing: unknown }).briefing, { enabled: true });
  assert.deepEqual((bundleSettings({ sharedUpdatedAt: Z, briefing: { enabled: false } }, { sharedUpdatedAt: IST, briefing: { enabled: true } } as never) as { briefing: unknown }).briefing, { enabled: false });
});

// ── section 36, M2: a door write between a merge import's read and its write ──

/** A source store whose note r1 the bundle carries newer (text at T(40)), and a target holding the older r1 (T(20)). */
async function m2Stores(): Promise<{ dir: string; target: DbProvider }> {
  const src = await sharedStore();
  await src.writer().upsertReminder(P, stampAll({ ...reminder('r1'), text: 'newer text' }, T(40)) as ReminderDoc);
  const dir = bundleDir(await exportOf(src));
  const target = createMemoryProvider();
  await target.writer().upsertReminder(P, stampAll({ ...reminder('r1'), text: 'older text' }, T(20)) as ReminderDoc);
  return { dir, target };
}

/** The door's person.write over a store (lib/peer/ops.ts applyPersonWrite through personAccess, as the daemon wires it). */
const doorOf = (p: DbProvider) => personAccess({ projectId: P, writer: p.writer(), briefing: p.briefing(), topics: { set: () => true, delete: () => true } });
const doorPatch = { coll: 'reminders', op: 'patch', id: 'r1', doc: { done: true, fieldAt: { done: T(50) }, updatedAt: T(50) } };

test('36 M2: a door patch that lands between a merge import’s read and its write survives: the import reads each person row again and merges onto it field by field', async () => {
  const { dir, target } = await m2Stores();
  const w = target.writer();
  let reads = 0;
  const realGet = w.getReminders.bind(w);
  // The plan's read returns the row as it was; the door's patch lands right after it (another writer: no lock between them).
  const wrapped = {
    ...w,
    getReminders: async (projectId: string): Promise<ReminderDoc[]> => {
      const rows = await realGet(projectId);
      if (++reads === 1) {
        const r = await applyPersonWrite(doorOf(target), doorPatch, () => Date.parse(T(60)));
        assert.deepEqual(r, { ok: true, applied: true });
      }
      return rows;
    },
  };
  const provider = { ...target, writer: () => wrapped } as DbProvider;
  const { r } = await importInto(dir, { provider, write: true, force: true, settings: 'none', now: () => new Date(T(60)) });
  assert.equal(r.refused, null);
  const r1 = (await realGet(P)).find((x) => x.uid === 'r1')!;
  assert.equal(r1.text, 'newer text', 'the import’s newer field');
  assert.equal(r1.done, true, 'the door’s patch, made after the import read the row, is kept');
});

test('37 M4: the import takes the person lock per row, not across the whole import: a door patch made while it runs lands between two rows (the import is not held for its length, the door is not held for the import’s), and both changes stay', async () => {
  const src = await sharedStore();
  for (const id of ['r1', 'r2', 'r3']) await src.writer().upsertReminder(P, stampAll({ ...reminder(id), text: `newer ${id}` }, T(40)) as ReminderDoc);
  const dir = bundleDir(await exportOf(src));
  const target = createMemoryProvider();
  for (const id of ['r1', 'r2', 'r3']) await target.writer().upsertReminder(P, stampAll({ ...reminder(id), text: `older ${id}` }, T(20)) as ReminderDoc);
  const order: string[] = [];
  const w = target.writer();
  let door: Promise<unknown> | null = null;
  const wrapped = {
    ...w,
    upsertReminder: async (projectId: string, doc: ReminderDoc): Promise<void> => {
      order.push(`import ${doc.uid}`);
      // The door's patch arrives while the first row is written (the import holds the lock for that row only).
      if (doc.uid === 'r1') {
        door = applyPersonWrite(doorOf(target), doorPatch, () => Date.parse(T(60))).then((x) => {
          order.push('door written');
          return x;
        });
      }
      await w.upsertReminder(projectId, doc);
    },
  };
  const provider = { ...target, writer: () => wrapped } as DbProvider;
  const { r } = await importInto(dir, { provider, write: true, force: true, settings: 'none', now: () => new Date(T(60)) });
  assert.equal(r.refused, null);
  assert.deepEqual(await door, { ok: true, applied: true });
  assert.deepEqual(order, ['import r1', 'door written', 'import r2', 'import r3'], 'the door ran between rows 1 and 2, before the import was over');
  const rows = new Map((await w.getReminders(P)).map((x) => [x.uid, x]));
  assert.deepEqual([...rows.values()].map((x) => x.text).sort(), ['newer r1', 'newer r2', 'newer r3']);
  assert.equal(rows.get('r1')!.done, true, 'the door’s patch is kept');
});

test('36 (after slice R): a merge import of N person-level rows re-reads each with one single-row read before writing it, and reads no whole person collection between its plan and its read-back', async () => {
  const src = await sharedStore();
  const newer = (r: Record<string, unknown>): Record<string, unknown> => stampAll(r, T(40));
  const older = (r: Record<string, unknown>): Record<string, unknown> => stampAll(r, T(20));
  await src.writer().upsertReminder(P, newer({ ...reminder('r1'), text: 'newer' }) as unknown as ReminderDoc);
  await src.writer().upsertReminder(P, newer({ ...reminder('r2'), text: 'newer' }) as unknown as ReminderDoc);
  await src.briefing().upsertBriefingItem(P, newer({ ...item('i1'), title: 'newer' }) as unknown as BriefingItemDoc);
  await src.briefing().upsertDailyLog(P, newer({ ...daily('2026-11-29'), logIn: 'newer' }) as unknown as DailyLogDoc);
  const dir = bundleDir(await exportOf(src));
  // The target holds older copies of four of them; the bundle's other person rows are new to it.
  const db = new MemoryDocDb();
  const target = createMemoryProvider({ db });
  await target.writer().upsertReminder(P, older({ ...reminder('r1'), text: 'older' }) as unknown as ReminderDoc);
  await target.writer().upsertReminder(P, older({ ...reminder('r2'), text: 'older' }) as unknown as ReminderDoc);
  await target.briefing().upsertBriefingItem(P, older({ ...item('i1'), title: 'older' }) as unknown as BriefingItemDoc);
  await target.briefing().upsertDailyLog(P, older({ ...daily('2026-11-29'), logIn: 'older' }) as unknown as DailyLogDoc);
  // Every read and write of the store, in order (the DocDb the memory provider runs on, as Firestore's does).
  const PERSON = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'];
  const events: Array<{ kind: 'list' | 'get' | 'write'; coll: string; id?: string }> = [];
  const realGet = db.get.bind(db);
  const realList = db.list.bind(db);
  const realWrite = db.write.bind(db);
  db.get = (path) => (events.push({ kind: 'get', coll: path.split('/')[0], id: path.split('/')[1] }), realGet(path));
  db.list = (coll, ...rest) => (events.push({ kind: 'list', coll }), realList(coll, ...rest));
  db.write = (ops) => {
    for (const o of ops) events.push({ kind: 'write', coll: o.path.split('/')[0], id: o.path.split('/')[1] });
    return realWrite(ops);
  };
  const { r } = await importInto(dir, { provider: target, write: true, force: true, settings: 'none', now: () => new Date(T(60)) });
  assert.equal(r.refused, null);
  const plans = r.colls.filter((c) => PERSON.includes(c.coll));
  const written = plans.flatMap((c) => [...c.add, ...c.replace].map((x) => `${c.coll}/${String(c.coll === 'dailyLogs' ? x.uid ?? x.date : x.uid)}`));
  assert.equal(plans.reduce((n, c) => n + c.replace.length, 0), 4, 'the four older copies are replaced');
  assert.ok(written.length > 4, 'and the rows the target lacks are added');
  const personWrites = events.map((e, i) => ({ ...e, i })).filter((e) => e.kind === 'write' && PERSON.includes(e.coll));
  const first = personWrites[0].i;
  const last = personWrites[personWrites.length - 1].i;
  const gets = events.filter((e) => e.kind === 'get' && PERSON.includes(e.coll)).map((e) => `${e.coll}/${e.id}`);
  assert.deepEqual([...gets].sort(), [...written].sort(), 'one single-row read per row written, N in all');
  const lists = (from: number, to: number): string[] => events.slice(from, to).filter((e) => e.kind === 'list' && PERSON.includes(e.coll)).map((e) => e.coll);
  assert.deepEqual(lists(0, first).sort(), [...PERSON].sort(), 'the plan reads each person collection once');
  assert.deepEqual(lists(first, last + 1), [], 'no whole person collection is read while the rows are written');
  assert.deepEqual(lists(last + 1, events.length).sort(), [...PERSON].sort(), 'the read-back reads each once more');
  // Each row's read comes just before its write.
  for (const w of personWrites) {
    const before = events.slice(0, w.i).filter((e) => e.kind === 'get' && PERSON.includes(e.coll)).pop();
    assert.equal(`${before?.coll}/${before?.id}`, `${w.coll}/${w.id}`);
  }
  assert.equal((await target.writer().getReminder(P, 'r1'))?.text, 'newer');
  assert.equal((await target.briefing().getBriefingItem(P, 'i1'))?.title, 'newer');
});

test('36 M1: a merge import skips an incoming person-level row with a time ahead of its clock and says so in its result (`skippedFuture`), and the read-back does not look for it', async () => {
  const src = await sharedStore();
  await src.writer().upsertReminder(P, stampAll({ ...reminder('ahead') }, new Date(Date.parse(T(60)) + 3_600_000).toISOString()) as ReminderDoc);
  const dir = bundleDir(await exportOf(src));
  const { r, provider } = await importInto(dir, { write: true, force: true, settings: 'none', now: () => new Date(T(60)) });
  assert.equal(r.refused, null);
  assert.equal(r.skippedFuture, 1);
  assert.equal(r.colls.find((c) => c.coll === 'reminders')!.skipped, 1);
  assert.equal(r.missing, 0, 'the skipped row is not counted missing');
  assert.equal((await provider.writer().getReminders(P)).some((x) => x.uid === 'ahead'), false);
  assert.match(importLines(r, readBundle(dir).manifest, dir).body.join('\n'), /1 skipped \(a time more than five minutes ahead of this Mac's clock\)/);
  // An exact import (a store move) is not a person-level merge: it takes the row as it is.
  const exact = await importInto(dir, { write: true, force: true, settings: 'none', mode: 'exact', now: () => new Date(T(60)) });
  assert.equal(exact.r.skippedFuture, 0);
});
