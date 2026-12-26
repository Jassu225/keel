// A project's master files and where its master runs (lib/masterFiles.ts): one folder per project under <dataDir>/master/,
// and masterTarget's per-project answer (placeOf) from meta/settings.masters, with the retired fields as the fallback.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { masterDirOf, masterStatus, placeOf, pocketbaseTarget, remoteMasterStatus, writeRequest, writeStartRequest, type MasterTarget } from '@/lib/masterFiles';
import type { DeviceDoc } from '@/lib/types';

const KARMA = 'karma-ccc333';
const ZETA = 'zeta-aaa111';
const data = (): string => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-masterfiles-'));
  process.env.KEEL_BOARD_DATA = d;
  return d;
};

test('masterDirOf: <dataDir>/master/<projectId>; an id that is not a project id throws', () => {
  const d = data();
  assert.equal(masterDirOf(KARMA), join(d, 'master', KARMA));
  for (const bad of ['', '..', '../x', 'a/b', 'Not An Id']) assert.throws(() => masterDirOf(bad), /not a project id/, bad);
});

test('writeRequest: the request lands in the project’s own requests/, with a prompt; one pending per trigger, per project', () => {
  const d = data();
  const a = writeRequest(KARMA, 'restart');
  assert.equal(a.dropped, false);
  const files = readdirSync(join(d, 'master', KARMA, 'requests'));
  assert.equal(files.length, 1);
  const body = JSON.parse(readFileSync(join(d, 'master', KARMA, 'requests', files[0]!), 'utf8')) as { trigger: string; prompt: string };
  assert.equal(body.trigger, 'restart');
  assert.match(body.prompt, /^\/keel-master:restart/);
  // The same trigger again for the same project is dropped, for another project it is its own.
  assert.equal(writeRequest(KARMA, 'restart').dropped, true);
  assert.equal(writeRequest(ZETA, 'restart').dropped, false);
  assert.equal(writeRequest(KARMA, 'button').dropped, false);
  assert.equal(existsSync(join(d, 'master', 'requests')), false); // nothing at the old, flat place
});

test('writeStartRequest: start-request.json in the project’s folder only', () => {
  const d = data();
  const r = writeStartRequest(ZETA);
  assert.equal(r.dropped, false);
  assert.equal(existsSync(join(d, 'master', ZETA, 'start-request.json')), true);
  assert.equal(existsSync(join(d, 'master', KARMA, 'start-request.json')), false);
  assert.equal(existsSync(join(d, 'master', 'start-request.json')), false);
});

test('masterStatus: a project with no session.json is none, another project’s session does not count', () => {
  const d = data();
  mkdirSync(join(d, 'master', KARMA), { recursive: true });
  writeFileSync(
    join(d, 'master', KARMA, 'session.json'),
    JSON.stringify({ v: 1, sessionId: 's1', pid: null, tmuxPane: null, cwd: '/x', startedAt: new Date().toISOString(), handoff: null }),
  );
  // Just launched, no pid yet: starting. The other project has nothing.
  assert.equal(masterStatus(KARMA).state, 'starting');
  assert.equal(masterStatus(ZETA).state, 'none');
  assert.equal(masterStatus(ZETA).session, null);
});

test('masterStatus: pending lists only this project’s requests', () => {
  data();
  writeRequest(KARMA, 'button');
  assert.equal(masterStatus(KARMA).pending.length, 1);
  assert.equal(masterStatus(ZETA).pending.length, 0);
});

const masters = {
  [KARMA]: { deviceId: 'dev-a', stopped: false, stoppedAt: null },
  [ZETA]: { deviceId: 'dev-b', stopped: true, stoppedAt: '2026-12-01T10:00:00Z' },
};

test('placeOf (masterTarget): each project’s own device, here or elsewhere, and whether it is stopped', () => {
  assert.deepEqual(placeOf({ masters }, KARMA, 'dev-a', null), { place: 'here', deviceId: 'dev-a', stopped: false });
  assert.deepEqual(placeOf({ masters }, KARMA, 'dev-b', null), { place: 'elsewhere', deviceId: 'dev-a', stopped: false });
  assert.deepEqual(placeOf({ masters }, ZETA, 'dev-a', null), { place: 'elsewhere', deviceId: 'dev-b', stopped: true });
  assert.deepEqual(placeOf({ masters }, ZETA, 'dev-b', null), { place: 'here', deviceId: 'dev-b', stopped: true });
});

test('placeOf: a project with no entry, or no device, has none', () => {
  assert.equal(placeOf({ masters }, 'other-ddd444', 'dev-a', null).place, 'none');
  assert.equal(placeOf({ masters: { [KARMA]: { deviceId: null, stopped: false, stoppedAt: null } } }, KARMA, 'dev-a', null).place, 'none');
  // `masters` present: the retired field is not read.
  assert.equal(placeOf({ masters: {}, masterDeviceId: 'dev-a', masterProjectId: KARMA }, KARMA, 'dev-a', KARMA).place, 'none');
});

test('placeOf: while `masters` is absent, masterDeviceId is the master of masterProjectId, else of the effective project', () => {
  assert.deepEqual(placeOf({ masterDeviceId: 'dev-a', masterProjectId: ZETA }, ZETA, 'dev-a', KARMA), { place: 'here', deviceId: 'dev-a', stopped: false });
  assert.equal(placeOf({ masterDeviceId: 'dev-a', masterProjectId: ZETA }, KARMA, 'dev-a', KARMA).place, 'none');
  assert.equal(placeOf({ masterDeviceId: 'dev-a' }, KARMA, 'dev-b', KARMA).place, 'elsewhere');
  assert.equal(placeOf({ masterDeviceId: 'dev-a' }, ZETA, 'dev-b', KARMA).place, 'none');
  assert.equal(placeOf(null, KARMA, 'dev-a', KARMA).place, 'none');
});

test('remoteMasterStatus: reads devices/<id>.masters[projectId], not another project’s', () => {
  data();
  const NOW = Date.parse('2026-12-01T12:00:00Z');
  const device = {
    deviceId: 'dev-b',
    defaultName: 'Mini',
    lastSeenAt: new Date(NOW - 10_000).toISOString(),
    masters: {
      [KARMA]: { state: 'busy', alive: true, heartbeatAt: new Date(NOW - 5_000).toISOString(), bridgeSessionId: 'br1', pid: 5 },
      [ZETA]: { state: 'down', alive: false, heartbeatAt: null, bridgeSessionId: null, pid: null },
    },
  } as unknown as DeviceDoc;
  const target: Extract<MasterTarget, { local: false }> = { local: false, masterDeviceId: 'dev-b', self: 'dev-a', device, stopped: false };
  const k = remoteMasterStatus(target, KARMA, NOW);
  assert.equal(k.state, 'busy');
  assert.equal(k.heartbeatAgeMs, 5_000);
  assert.equal(k.device?.offline, false);
  assert.equal(remoteMasterStatus(target, ZETA, NOW).state, 'down');
  assert.equal(remoteMasterStatus(target, 'other-ddd444', NOW).state, 'none');
  // A device with no published masters: none (an old 0.14 device only had `master`).
  const old = { ...target, device: { ...device, masters: undefined } as unknown as DeviceDoc };
  assert.equal(remoteMasterStatus(old, KARMA, NOW).state, 'none');
  assert.equal(remoteMasterStatus({ ...target, stopped: true }, KARMA, NOW).stopped, true);
});

test('pocketbaseTarget: the settings row still decides no master / stopped; a row with no master set up leaves this device’s files', () => {
  data();
  const none = { local: true, masterDeviceId: null, stopped: false };
  assert.deepEqual(pocketbaseTarget(null, KARMA), none);
  assert.deepEqual(pocketbaseTarget(undefined, KARMA), none);
  assert.deepEqual(pocketbaseTarget({}, KARMA), none);
  // `masters` present: a project with no entry has none; one with an entry is this device's, stopped or not.
  const masters = { [KARMA]: { deviceId: 'dev-a', stopped: true, stoppedAt: null }, [ZETA]: { deviceId: null, stopped: false, stoppedAt: null } };
  assert.deepEqual(pocketbaseTarget({ masters }, KARMA), { local: true, masterDeviceId: 'dev-a', stopped: true });
  assert.deepEqual(pocketbaseTarget({ masters }, ZETA), { local: true, masterDeviceId: null, none: true, stopped: false });
  assert.deepEqual(pocketbaseTarget({ masters }, 'other-ddd444'), { local: true, masterDeviceId: null, none: true, stopped: false });
  // The retired fields, until `masters` is filled in.
  assert.equal(pocketbaseTarget({ masterDeviceId: 'dev-a', masterProjectId: KARMA }, KARMA).masterDeviceId, 'dev-a');
  assert.equal((pocketbaseTarget({ masterDeviceId: 'dev-a', masterProjectId: KARMA }, ZETA) as { none?: boolean }).none, true);
});
