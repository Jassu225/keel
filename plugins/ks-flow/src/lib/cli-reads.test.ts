// What the command-line tools read of other devices now: their mirrored topics
// (cards, device, backupRuns), and what they read of the store: own rows only.
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import { loadArchiveIndex } from './archive-index.js';
import { boardSummary, context, type BriefingEnv } from './briefing/cli.js';
import { linkedBackupRuns, listRuns } from './backup-runs.js';
import { linkedCardsFromFiles } from './card-owner.js';
import { createMemoryProvider } from './db/providers/memory.js';
import type { BackupRunDoc, BackupUnitDoc, DeviceDoc, WorkUnitDoc } from './db/types.js';
import { knownDevices } from './device-list.js';
import { cardsOfLinks } from './liveunits.js';
import { isMasterDevice, notMasterMessage } from './master-device.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { iso, writePeer } from './cli-kit.test.js';

after(cleanTmp);
const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const unit = (id: string, over: Partial<WorkUnitDoc> = {}): WorkUnitDoc =>
  ({ unitId: id, identifier: id, title: `${id} title`, type: 'ticket', linearStatus: 'In Progress', worktreeDir: `/wt/${id}`, currentPhase: { number: 10, name: 'Implementation' }, pr: null, waiting: null, ...over }) as WorkUnitDoc;

test('cardsOfLinks: own cards (a row with no owner is this device’s) and each linked device’s mirrored cards; a forgotten device’s are left out', () => {
  const devices = [{ deviceId: 'dev-b' }, { deviceId: 'dev-x', forgotten: true }] as DeviceDoc[];
  const list = cardsOfLinks(
    [unit('KAR-1'), unit('KAR-2', { deviceId: 'dev-a' })],
    [
      { deviceId: 'dev-b', id: 'KAR-3', doc: unit('KAR-3') as unknown as Record<string, unknown> },
      { deviceId: 'dev-x', id: 'KAR-4', doc: unit('KAR-4') as unknown as Record<string, unknown> },
      { deviceId: 'dev-a', id: 'KAR-5', doc: unit('KAR-5') as unknown as Record<string, unknown> },
    ],
    devices,
    'dev-a',
  );
  assert.deepEqual(list.map((u) => [u.unitId, u.deviceId]), [['KAR-1', 'dev-a'], ['KAR-2', 'dev-a'], ['KAR-3', 'dev-b']]);
});

test('briefing context board: a linked device’s card is live by its mirrored device record; a forgotten one’s never', async () => {
  const dir = tmpDir();
  writePeer(dir, 'dev-b', { online: true, device: { worktreePaths: ['/wt/KAR-3'], name: 'B' }, topics: { cards: { 'KAR-3': unit('KAR-3') as unknown as Record<string, unknown>, 'KAR-9': unit('KAR-9', { worktreeDir: '/wt/gone' }) as unknown as Record<string, unknown> } } }, NOW);
  writePeer(dir, 'dev-x', { forgotten: true, device: { worktreePaths: ['/wt/KAR-4'] }, topics: { cards: { 'KAR-4': unit('KAR-4') as unknown as Record<string, unknown> } } }, NOW);
  const self = { deviceId: 'dev-a', defaultName: 'A' };
  const devices = await knownDevices({ dataDir: dir, self, readOwn: async () => ({ deviceId: 'dev-a', defaultName: 'A', worktreePaths: ['/wt/KAR-1'] }) as DeviceDoc, now: NOW });
  const units = cardsOfLinks([unit('KAR-1')], linkedCardsFromFiles(dir, NOW), devices, 'dev-a');
  const s = boardSummary(devices, units);
  assert.deepEqual(s.units.map((u) => u.identifier), ['KAR-1', 'KAR-3']);

  // …and through context(): the same board.
  const provider = createMemoryProvider();
  const env: BriefingEnv = { store: provider.briefing(), projectId: 'p', settings: { names: [], halfTime: 0.5, schedule: [] } as unknown as BriefingEnv['settings'], now: () => new Date(NOW) };
  assert.deepEqual((await context(env, s)).board.units.map((u) => u.identifier), ['KAR-1', 'KAR-3']);
});

test('the Briefing is the master device’s: a device that is not the master refuses with one clear sentence; no master known means this device', () => {
  assert.equal(isMasterDevice(null, 'dev-a'), true);
  assert.equal(isMasterDevice('dev-a', 'dev-a'), true);
  assert.equal(isMasterDevice('dev-b', 'dev-a'), false);
  assert.equal(
    notMasterMessage('dev-b', 'Studio'),
    'this device is not the master device. The Briefing lives on the master device (Studio, dev-b): run this command there. To make this device the master, choose it in Settings → Devices.',
  );
  assert.match(notMasterMessage('dev-b', null), /master device \(dev-b\)/);
});

test('listRuns: this device’s rows from its store plus the linked devices’ mirrored backupRuns; another device’s unfinished run is running while it is fresh', async () => {
  const dir = tmpDir();
  const run = (uid: string, over: Partial<BackupRunDoc> = {}): BackupRunDoc => ({ uid, startedAt: iso(NOW - 60_000), trigger: 'daily', scope: 'all live worktrees', pid: 4242, ...over }) as BackupRunDoc;
  writePeer(dir, 'dev-b', { online: true, seenAt: NOW - 1_000, topics: { backupRuns: { 'b-run': run('b-run', { pid: 1, startedAt: iso(NOW - 30_000) }) as unknown as Record<string, unknown>, 'b-ok': run('b-ok', { deviceId: 'dev-b', startedAt: iso(NOW - 3_600_000), outcome: 'ok', endedAt: iso(NOW - 3_500_000) }) as unknown as Record<string, unknown> } } }, NOW);
  writePeer(dir, 'dev-c', { online: false, seenAt: NOW - 3_600_000, topics: { backupRuns: { 'c-run': run('c-run', { deviceId: 'dev-c', startedAt: iso(NOW - 50_000) }) as unknown as Record<string, unknown> } } }, NOW);
  const provider = createMemoryProvider();
  await provider.backups().upsertBackupRun('p', run('a-run', { deviceId: 'dev-a', startedAt: iso(NOW - 40_000), outcome: 'partial', endedAt: iso(NOW - 10_000) }));
  await provider.backups().upsertBackupRun('p', run('other-run', { deviceId: 'dev-z' })); // a shared store's row of another device: not read
  const devices = await knownDevices({ dataDir: dir, self: { deviceId: 'dev-a', defaultName: 'A' }, now: NOW });
  const lastSeen = new Map(devices.map((d) => [d.deviceId, d.lastSeenAt]));
  const runs = await listRuns(provider.backups(), 'p', { self: 'dev-a', lastSeen, alive: () => false, now: NOW }, linkedBackupRuns(dir, NOW));
  assert.deepEqual(runs.map((r) => [r.uid, r.deviceId, r.status]), [
    ['b-run', 'dev-b', 'running'],
    ['a-run', 'dev-a', 'partial'],
    ['c-run', 'dev-c', 'interrupted'],
    ['b-ok', 'dev-b', 'ok'],
  ]);
});

test('loadArchiveIndex: this device’s unit entries only (a store holds a device’s own rows)', async () => {
  const provider = createMemoryProvider();
  const u = (identifier: string, deviceId?: string): BackupUnitDoc => ({ uid: identifier, identifier, worktreePath: `/wt/${identifier}`, transcriptDir: '', sessions: {}, workflow: null, lastArchivedAt: iso(NOW), ...(deviceId ? { deviceId } : {}) }) as BackupUnitDoc;
  await provider.backups().upsertBackupUnit('p', u('KAR-1', 'dev-a'));
  await provider.backups().upsertBackupUnit('p', u('KAR-2', 'dev-b'));
  await provider.backups().upsertBackupUnit('p', u('KAR-3'));
  const mine = await loadArchiveIndex(provider.backups(), 'p', 'dev-a');
  assert.deepEqual(Object.keys(mine.units).sort(), ['KAR-1', 'KAR-3']);
});
