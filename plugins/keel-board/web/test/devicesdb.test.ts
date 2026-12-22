// Settings → Masters request parsing (lib/devicesdb.ts parseChanges): a project's master device and its stop / start.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DevicesError, parseChanges, planDevicesChanges, type DevicesChange, type DevicesState, type Merge } from '@/lib/devicesdb';
import { masterApps, masterOnlyPlugins } from '@/lib/projects';
import type { DeviceDoc, SettingsDoc } from '@/lib/types';

const bad = (change: unknown, status = 400): void =>
  assert.throws(() => parseChanges({ changes: [change] }), (e: unknown) => e instanceof DevicesError && e.status === status, JSON.stringify(change));

test('masterDevice: a project id and a device id, or null for no master', () => {
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterDevice', projectId: 'karma-ccc333', deviceId: 'dev-a' }] }), [
    { action: 'masterDevice', projectId: 'karma-ccc333', deviceId: 'dev-a' },
  ]);
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterDevice', projectId: 'karma-ccc333', deviceId: null }] }), [
    { action: 'masterDevice', projectId: 'karma-ccc333', deviceId: null },
  ]);
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterDevice', projectId: 'zeta-aaa111', deviceId: ' dev-b ' }] })[0], {
    action: 'masterDevice',
    projectId: 'zeta-aaa111',
    deviceId: 'dev-b',
  });
});

test('masterDevice: anything else than a project id, and a device id or null, is a 400', () => {
  for (const projectId of [undefined, '', 'Not An Id', 'a/b', 5, null]) bad({ action: 'masterDevice', projectId, deviceId: 'dev-a' });
  for (const deviceId of [undefined, '', '  ', 'a/b', 5]) bad({ action: 'masterDevice', projectId: 'karma-ccc333', deviceId });
});

test('masterStop: a project id and stopped true or false', () => {
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterStop', projectId: 'karma-ccc333', stopped: true }] }), [
    { action: 'masterStop', projectId: 'karma-ccc333', stopped: true },
  ]);
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterStop', projectId: 'karma-ccc333', stopped: false }] }), [
    { action: 'masterStop', projectId: 'karma-ccc333', stopped: false },
  ]);
});

test('masterStop: no project id, or stopped not a boolean, is a 400', () => {
  bad({ action: 'masterStop', stopped: true });
  bad({ action: 'masterStop', projectId: 'karma-ccc333' });
  bad({ action: 'masterStop', projectId: 'karma-ccc333', stopped: 'yes' });
  bad({ action: 'masterStop', projectId: 'a/b', stopped: true });
});

test('the retired master and masterProject actions are gone (a 400)', () => {
  bad({ action: 'master', deviceId: 'dev-a' });
  bad({ action: 'masterProject', projectId: 'karma-ccc333' });
});

test('master actions ride with device changes in one request', () => {
  const list = parseChanges({
    changes: [
      { action: 'rename', deviceId: 'dev-a', name: 'Mini' },
      { action: 'masterDevice', projectId: 'karma-ccc333', deviceId: 'dev-a' },
      { action: 'masterStop', projectId: 'karma-ccc333', stopped: true },
    ],
  });
  assert.deepEqual(list.map((c) => c.action), ['rename', 'masterDevice', 'masterStop']);
});

// ── planDevicesChanges: what Settings → Masters may write (pure) ──────────────

const KARMA = 'karma-ccc333';
const ZETA = 'zeta-aaa111';
const proj = (id: string) => ({ [id]: { path: `/x/${id}`, commonDir: `/x/${id}/.git`, worktreePaths: [] } });
const dev = (deviceId: string, over: Partial<DeviceDoc> = {}): DeviceDoc =>
  ({ deviceId, name: deviceId, lastSeenAt: '2026-12-01T09:00:00Z', projects: { ...proj(KARMA), ...proj(ZETA) }, ...over }) as DeviceDoc;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const AT = new Date(NOW).toISOString();
const known = new Set([KARMA, ZETA]);
const plan = (state: DevicesState, changes: DevicesChange[], legacyProject: string | null = KARMA): Merge[] =>
  planDevicesChanges(state, changes, { now: NOW, knownProjects: known, legacyProject });
const stateOf = (settings: Partial<SettingsDoc>, devices: DeviceDoc[] = [dev('dev-a'), dev('dev-b')], self = 'dev-a'): DevicesState => ({
  devices,
  settings: settings as SettingsDoc,
  self,
});
const refuses = (fn: () => unknown, status: number, re: RegExp): void =>
  assert.throws(fn, (e: unknown) => e instanceof DevicesError && e.status === status && re.test(e.message), String(re));
const settingsMerge = (merges: Merge[]): Record<string, unknown> => merges.find((m) => m.path === 'meta/settings')!.data;

test('masterDevice: only a device that follows the project may run its master (409), the offer and the server agree', () => {
  const state = stateOf({ masters: {} }, [dev('dev-a'), dev('dev-b', { projects: proj(ZETA) })]);
  refuses(() => plan(state, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' }]), 409, /does not follow/);
  const ok = plan(state, [{ action: 'masterDevice', projectId: ZETA, deviceId: 'dev-b' }]);
  assert.deepEqual(settingsMerge(ok).masters, { [ZETA]: { deviceId: 'dev-b', stopped: true, stoppedAt: AT } });
  // A device with no `projects` at all follows nothing.
  refuses(() => plan(stateOf({ masters: {} }, [dev('dev-a', { projects: undefined })]), [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-a' }]), 409, /does not follow/);
});

test('masterDevice: the device it already is stays valid; None is always allowed', () => {
  const state = stateOf({ masters: { [KARMA]: { deviceId: 'dev-b', stopped: false, stoppedAt: null } } }, [dev('dev-a'), dev('dev-b', { projects: {} })]);
  plan(state, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' }]);
  assert.deepEqual(settingsMerge(plan(state, [{ action: 'masterDevice', projectId: KARMA, deviceId: null }])).masters, { [KARMA]: { deviceId: null, stopped: false, stoppedAt: null } });
});

test('masterDevice: a device forgotten in the same request is refused, whatever the order of the changes', () => {
  const stale = '2026-12-01T01:00:00Z';
  const devices = [dev('dev-a'), dev('dev-b', { lastSeenAt: stale })];
  const state = stateOf({ masters: {} }, devices);
  const pick: DevicesChange = { action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' };
  const forget: DevicesChange = { action: 'forget', deviceId: 'dev-b', forgotten: true };
  refuses(() => plan(state, [forget, pick]), 409, /forgotten/);
  refuses(() => plan(state, [pick, forget]), 409, /forgotten|runs a master/);
  // Forgotten before the request and taken back in it: allowed.
  const gone = stateOf({ masters: {} }, [dev('dev-a'), dev('dev-b', { forgotten: true, lastSeenAt: stale })]);
  refuses(() => plan(gone, [pick]), 409, /forgotten/);
  plan(gone, [{ action: 'forget', deviceId: 'dev-b', forgotten: false }, pick]);
});

test('forget: a device that runs a master is refused unless the same request moves the master off it', () => {
  const stale = '2026-12-01T01:00:00Z';
  const state = stateOf({ masters: { [KARMA]: { deviceId: 'dev-b', stopped: false, stoppedAt: null } } }, [dev('dev-a'), dev('dev-b', { lastSeenAt: stale })]);
  refuses(() => plan(state, [{ action: 'forget', deviceId: 'dev-b', forgotten: true }]), 409, /runs a master/);
  plan(state, [{ action: 'forget', deviceId: 'dev-b', forgotten: true }, { action: 'masterDevice', projectId: KARMA, deviceId: 'dev-a' }]);
  plan(state, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-a' }, { action: 'forget', deviceId: 'dev-b', forgotten: true }]);
});

test('a store with no `masters`: another device carries the old master over first (409), as the daemon decides it', () => {
  const old = { masterDeviceId: 'dev-b' };
  // Not this device's master and no masterProjectId: the board must not guess the project.
  refuses(() => plan(stateOf(old), [{ action: 'masterDevice', projectId: ZETA, deviceId: 'dev-a' }]), 409, /Waiting for dev-b to carry the old master over/);
  refuses(() => plan(stateOf(old), [{ action: 'masterStop', projectId: KARMA, stopped: true }]), 409, /Waiting for dev-b/);
  // With masterProjectId set, or when this device is the old master device, it seeds the old master like the daemon.
  const named = plan(stateOf({ ...old, masterProjectId: KARMA }), [{ action: 'masterDevice', projectId: ZETA, deviceId: 'dev-a' }]);
  assert.deepEqual(settingsMerge(named).masters, {
    [KARMA]: { deviceId: 'dev-b', stopped: true, stoppedAt: null },
    [ZETA]: { deviceId: 'dev-a', stopped: true, stoppedAt: AT },
  });
  const mine = plan(stateOf({ masterDeviceId: 'dev-a' }, undefined, 'dev-a'), [{ action: 'masterDevice', projectId: ZETA, deviceId: 'dev-b' }]);
  assert.deepEqual(settingsMerge(mine).masters, {
    [KARMA]: { deviceId: 'dev-a', stopped: true, stoppedAt: null },
    [ZETA]: { deviceId: 'dev-b', stopped: true, stoppedAt: AT },
  });
  // No old master at all: nothing to wait for.
  plan(stateOf({}), [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-a' }]);
});

test('moving the old master’s project also writes masterDeviceId, so a device still on 0.14 stops supervising it (not for None)', () => {
  const state = stateOf({ masterDeviceId: 'dev-a', masterProjectId: KARMA }, undefined, 'dev-a');
  const moved = settingsMerge(plan(state, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' }]));
  assert.equal(moved.masterDeviceId, 'dev-b');
  assert.deepEqual(moved.masters, { [KARMA]: { deviceId: 'dev-b', stopped: true, stoppedAt: AT } });
  // None: masterDeviceId is left as it is.
  assert.equal('masterDeviceId' in settingsMerge(plan(state, [{ action: 'masterDevice', projectId: KARMA, deviceId: null }])), false);
  // Another project's master, and a Stop, leave it alone.
  assert.equal('masterDeviceId' in settingsMerge(plan(state, [{ action: 'masterDevice', projectId: ZETA, deviceId: 'dev-b' }])), false);
  assert.equal('masterDeviceId' in settingsMerge(plan(state, [{ action: 'masterStop', projectId: KARMA, stopped: true }])), false);
  // With no masterProjectId: the project the old master belongs to by the daemon's rule (the effective one).
  const unnamed = stateOf({ masterDeviceId: 'dev-a' }, undefined, 'dev-a');
  assert.equal(settingsMerge(plan(unnamed, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' }], KARMA)).masterDeviceId, 'dev-b');
  assert.equal('masterDeviceId' in settingsMerge(plan(unnamed, [{ action: 'masterDevice', projectId: ZETA, deviceId: 'dev-b' }], KARMA)), false);
  // `masters` already there (format 4): the old fields are still kept in step for a device on 0.14.
  const four = stateOf({ masterDeviceId: 'dev-a', masterProjectId: KARMA, masters: { [KARMA]: { deviceId: 'dev-a', stopped: false, stoppedAt: null } } }, undefined, 'dev-a');
  assert.equal(settingsMerge(plan(four, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' }])).masterDeviceId, 'dev-b');
});

// ── the app a master runs in ─────────────────────────────────────────────────

const mastersIn = (m: Merge[]) => (m.find((x) => x.path === 'meta/settings')?.data as { masters?: Record<string, unknown> } | undefined)?.masters;
const both = [dev('dev-a', { apps: ['claude', 'codex'] }), dev('dev-b')];
const on = (deviceId: string, over = {}) => ({ masters: { [KARMA]: { deviceId, stopped: false, stoppedAt: null, ...over } } });

test('masterApp: an app of the list only', () => {
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterApp', projectId: KARMA, app: 'codex' }] }), [{ action: 'masterApp', projectId: KARMA, app: 'codex' }]);
  bad({ action: 'masterApp', projectId: KARMA, app: 'other' });
  bad({ action: 'masterApp', projectId: 'a/b', app: 'codex' });
  bad({ action: 'masterApp', projectId: KARMA });
});

test('masterApp: written beside the rest of the entry; only an app the device says it has', () => {
  const change: DevicesChange[] = [{ action: 'masterApp', projectId: KARMA, app: 'codex' }];
  assert.deepEqual(mastersIn(plan(stateOf(on('dev-a'), both), change)), { [KARMA]: { deviceId: 'dev-a', stopped: false, stoppedAt: null, app: 'codex' } });
  assert.deepEqual(plan(stateOf(on('dev-a', { app: 'codex' }), both), change), [], 'already so');
  // dev-b publishes no apps (an older device): it would start Claude Code whatever the setting says.
  assert.throws(() => plan(stateOf(on('dev-b'), both), change), (e: unknown) => e instanceof DevicesError && e.status === 409);
});

test('a stop and a change of device keep the app', () => {
  const s = stateOf(on('dev-a', { app: 'codex' }), both);
  const app = (m: Merge[]) => (mastersIn(m)?.[KARMA] as { app?: string }).app;
  assert.equal(app(plan(s, [{ action: 'masterStop', projectId: KARMA, stopped: true }])), 'codex');
  assert.equal(app(plan(s, [{ action: 'masterDevice', projectId: KARMA, deviceId: 'dev-b' }])), 'codex');
});

test('what Settings offers and what the next start uses', () => {
  assert.deepEqual(masterApps({ apps: ['claude', 'codex'] }, 'codex'), { offered: ['claude', 'codex'], next: 'codex' });
  assert.deepEqual(masterApps({ apps: ['claude', 'codex'] }, undefined), { offered: ['claude', 'codex'], next: 'claude' });
  assert.deepEqual(masterApps({ apps: ['codex'] }, 'claude'), { offered: ['codex'], next: 'codex' });
  assert.deepEqual(masterApps({}, 'codex'), { offered: ['claude'], next: 'claude' });
});

test('the project\'s own master plugins, for the note about Codex: none is said when it has none', () => {
  assert.deepEqual(masterOnlyPlugins({ master: { plugins: ['ks-master', 'keel-master'] } }), ['ks-master']);
  for (const p of [undefined, {}, { master: null }, { master: { plugins: 'x' } }]) assert.deepEqual(masterOnlyPlugins(p), []);
});
