// Tests for lib/master-device.ts (gating, masterRequests expiry and queue) and
// the master status read ported into lib/master.ts, against the in-memory DocDb.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import type { MasterRequestDoc } from './db/types.js';
import { effectiveMasterProject, fillMastersOnce, isMasterDevice, masterStopChange, mastersFillIn, MasterRequestQueue, mastersOnDevice, requestExpired, requestProject, runProject, runsOfProject, unfollowedMasters } from './master-device.js';
import { masterStatusOf, masterStatusSig, readMasterStatus, takeStartRequest, writeStartRequest } from './master.js';

const NOW = Date.parse('2026-11-16T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const BRIEFING = { enabled: true, schedule: ['06:00'], applies: true };
const master = (deviceId: string | null, stopped = false) => ({ deviceId, stopped, stoppedAt: stopped ? '2026-11-16T10:00:00.000Z' : null });

test('isMasterDevice: a project’s master is on the device its entry names; nothing else is', () => {
  const settings = { masters: { 'karma-a1': master('dev-a'), 'works-b2': master('dev-b'), 'none-c3': master(null) } };
  assert.equal(isMasterDevice(settings, 'karma-a1', 'dev-a'), true);
  assert.equal(isMasterDevice(settings, 'karma-a1', 'dev-b'), false);
  assert.equal(isMasterDevice(settings, 'works-b2', 'dev-b'), true);
  assert.equal(isMasterDevice(settings, 'none-c3', 'dev-a'), false, 'deviceId null: no master');
  assert.equal(isMasterDevice(settings, 'unknown-d4', 'dev-a'), false, 'no entry: no master');
  assert.equal(isMasterDevice({}, 'karma-a1', 'dev-a'), false, 'masters absent: none until the fill-in');
  assert.equal(isMasterDevice(null, 'karma-a1', 'dev-a'), false, 'no meta/settings: none');
  assert.deepEqual(mastersOnDevice(settings, 'dev-a'), ['karma-a1']);
  assert.deepEqual(mastersOnDevice({ masters: { b: master('d'), a: master('d') } }, 'd'), ['a', 'b']);
  assert.deepEqual(mastersOnDevice({}, 'd'), []);
});

const rows = [
  { uid: 'alpha-111', name: 'Alpha' },
  { uid: 'karma-222', name: 'Karma' },
];
const followed = [
  { id: 'alpha-111', name: 'Alpha', roots: ['/work/alpha'] },
  { id: 'karma-222', name: 'Karma', roots: ['/work/karma/'] },
];

test('effectiveMasterProject: the setting, else the folder of KEEL_PROJECT_ROOT_PATH, else the first followed by name, else the first row', () => {
  assert.equal(effectiveMasterProject({ masterProjectId: 'alpha-111', rootPath: '/work/karma', followed, rows }), 'alpha-111');
  assert.equal(effectiveMasterProject({ masterProjectId: 'gone-999', rootPath: '/work/karma', followed, rows }), 'karma-222', 'a setting that names no project is skipped');
  assert.equal(effectiveMasterProject({ rootPath: '/work/karma', followed, rows }), 'karma-222');
  assert.equal(effectiveMasterProject({ masterProjectId: null, rootPath: '/elsewhere', followed, rows }), 'alpha-111');
  assert.equal(effectiveMasterProject({ followed: [], rows }), 'alpha-111');
  assert.equal(effectiveMasterProject({ followed: [], rows: [] }), null);
});

test('mastersFillIn: the old master device for the old master project, only while masters is absent', () => {
  const ctx = { rootPath: '/work/karma', followed, rows };
  // The project set: any device may fill it in.
  assert.deepEqual(mastersFillIn({ masterDeviceId: 'dev-a', masterProjectId: 'alpha-111' }, 'dev-b', ctx), {
    'alpha-111': { deviceId: 'dev-a', stopped: true, stoppedAt: null },
  });
  // Automatic: the old master device picks (it knows KEEL_PROJECT_ROOT_PATH); another waits.
  assert.deepEqual(mastersFillIn({ masterDeviceId: 'dev-a' }, 'dev-a', ctx), { 'karma-222': { deviceId: 'dev-a', stopped: true, stoppedAt: null } });
  assert.equal(mastersFillIn({ masterDeviceId: 'dev-a', masterProjectId: null }, 'dev-b', ctx), null);
  // Never over an existing masters, even an empty one.
  assert.equal(mastersFillIn({ masterDeviceId: 'dev-a', masterProjectId: 'alpha-111', masters: {} }, 'dev-a', ctx), null);
  assert.equal(mastersFillIn({ masterDeviceId: 'dev-a', masters: { 'x-1': master('dev-b') } }, 'dev-a', ctx), null);
  // Nothing to name.
  assert.equal(mastersFillIn({ masterDeviceId: '' }, 'dev-a', ctx), null);
  assert.equal(mastersFillIn({ masterDeviceId: 'dev-a' }, 'dev-a', { rootPath: null, followed: [], rows: [] }), null);
});

test('mastersFillIn: a merge write into meta/settings keeps everything else and runs once', async () => {
  const db = new MemoryDocDb({ 'meta/settings': { masterDeviceId: 'dev-a', masterProjectId: 'karma-222', schemaVersion: 4, briefing: { enabled: true } } });
  const store = docDeviceStore(db);
  const plan = mastersFillIn((await store.getSettings())!, 'dev-a', { rootPath: null, followed, rows });
  await store.mergeSettings({ masters: plan! });
  const after = (await store.getSettings())!;
  assert.deepEqual(after.masters, { 'karma-222': { deviceId: 'dev-a', stopped: true, stoppedAt: null } });
  assert.equal(after.masterDeviceId, 'dev-a');
  assert.deepEqual(after.briefing, { enabled: true });
  assert.equal(mastersFillIn(after, 'dev-a', { rootPath: null, followed, rows }), null, 'a second pass writes nothing');
});

test('requestProject: the doc’s own project, else the old master project', () => {
  assert.equal(requestProject({ projectId: 'works-b2' }, 'karma-a1'), 'works-b2');
  assert.equal(requestProject({}, 'karma-a1'), 'karma-a1');
  assert.equal(requestProject({ projectId: null }, 'karma-a1'), 'karma-a1');
  assert.equal(requestProject({}, null), null);
});

test('requestExpired: older than 15 min (or no readable time) is dropped', () => {
  assert.equal(requestExpired({ createdAt: ago(14 * 60_000) }, NOW), false);
  assert.equal(requestExpired({ createdAt: ago(15 * 60_000 + 1) }, NOW), true);
  assert.equal(requestExpired({ createdAt: 'garbage' }, NOW), true);
});

test('MasterRequestQueue: each request handled once, expired ones flagged, all deleted', async () => {
  const db = new MemoryDocDb({
    'masterRequests/r1': { uid: 'r1', trigger: 'button', from: 'dev-b', createdAt: ago(60_000) },
    'masterRequests/r2': { uid: 'r2', trigger: 'start', from: 'dev-c', createdAt: ago(20 * 60_000) },
    'masterRequests/r3': { uid: 'r3', trigger: 'restart', from: 'dev-c', createdAt: ago(30_000) },
  });
  const store = docDeviceStore(db);
  const seen: Array<[string, boolean]> = [];
  const q = new MasterRequestQueue(store, (req, expired) => {
    seen.push([req.uid, expired]);
  });
  // A listener delivery and a tick at the same moment: still one handling each.
  const fromWatch = await store.getMasterRequests();
  const [a, b] = await Promise.all([q.take(fromWatch, () => NOW), q.take(undefined, () => NOW)]);
  assert.deepEqual(seen, [
    ['r2', true],
    ['r1', false],
    ['r3', false],
  ]);
  assert.deepEqual(a.expired, ['r2']);
  assert.deepEqual(a.handled, ['r1', 'r3']);
  assert.deepEqual(b, { handled: [], expired: [] });
  assert.deepEqual(await store.getMasterRequests(), []);
});

test('MasterRequestQueue: only the requests for a project whose master is here; the others stay for their device', async () => {
  const db = new MemoryDocDb({
    'masterRequests/r1': { uid: 'r1', trigger: 'button', from: 'dev-b', createdAt: ago(60_000), projectId: 'karma-a1' },
    'masterRequests/r2': { uid: 'r2', trigger: 'restart', from: 'dev-b', createdAt: ago(60_000), projectId: 'works-b2' },
    'masterRequests/r3': { uid: 'r3', trigger: 'start', from: 'dev-b', createdAt: ago(30_000) }, // no project: the old master project
    'masterRequests/r4': { uid: 'r4', trigger: 'start', from: 'dev-b', createdAt: ago(20 * 60_000), projectId: 'works-b2' },
  });
  const store = docDeviceStore(db);
  const settings = { masters: { 'karma-a1': master('dev-a'), 'works-b2': master('dev-b') } };
  const legacy = 'karma-a1';
  const take = async (self: string) => {
    const seen: string[] = [];
    const q = new MasterRequestQueue(
      store,
      (req) => {
        seen.push(req.uid);
      },
      () => {},
      (req) => {
        const p = requestProject(req, req.projectId ? null : legacy);
        return !!p && isMasterDevice(settings, p, self);
      },
    );
    await q.take(undefined, () => NOW);
    return seen;
  };
  assert.deepEqual(await take('dev-a'), ['r1', 'r3']);
  assert.deepEqual((await store.getMasterRequests()).map((r) => r.uid), ['r2'], 'the other device’s live doc is untouched; its expired one is deleted by any device');
  assert.deepEqual(await take('dev-b'), ['r2']);
  assert.deepEqual(await store.getMasterRequests(), []);
});

test('MasterRequestQueue: an expired request nobody accepts is deleted by any device, without being handled; a live one is left', async () => {
  const db = new MemoryDocDb({
    'masterRequests/old': { uid: 'old', trigger: 'button', from: 'dev-b', createdAt: ago(20 * 60_000), projectId: 'orphan-z9' },
    'masterRequests/live': { uid: 'live', trigger: 'button', from: 'dev-b', createdAt: ago(60_000), projectId: 'orphan-z9' },
    'masterRequests/nodate': { uid: 'nodate', trigger: 'button', from: 'dev-b', createdAt: 'garbage', projectId: 'orphan-z9' },
  });
  const store = docDeviceStore(db);
  const handled: string[] = [];
  const q = new MasterRequestQueue(store, (req) => void handled.push(req.uid), () => {}, () => false);
  const out = await q.take(undefined, () => NOW);
  assert.deepEqual(handled, [], 'never handled: no master of that project is here');
  assert.deepEqual(out.expired.sort(), ['nodate', 'old']);
  assert.deepEqual((await store.getMasterRequests()).map((r) => r.uid), ['live']);
});

test('unfollowedMasters: projects whose master is assigned here but this Mac does not follow', () => {
  const settings = { masters: { 'karma-a1': master('dev-a'), 'works-b2': master('dev-a'), 'other-c3': master('dev-b') } };
  assert.deepEqual(unfollowedMasters(settings, 'dev-a', new Set(['karma-a1'])), ['works-b2']);
  assert.deepEqual(unfollowedMasters(settings, 'dev-a', new Set(['karma-a1', 'works-b2'])), []);
  assert.deepEqual(unfollowedMasters(null, 'dev-a', new Set()), []);
});

test('fillMastersOnce: writes only while masters is absent, in one transaction', async () => {
  const db = new MemoryDocDb({ 'meta/settings': { masterDeviceId: 'dev-a', masterProjectId: 'karma-222', schemaVersion: 4, briefing: { enabled: true } } });
  const store = docDeviceStore(db);
  const ctx = { rootPath: null, followed, rows };
  // This daemon's copy of the settings was stale: a person has set a master meanwhile.
  await store.mergeSettings({ masters: { 'alpha-111': master('dev-b', true) } });
  assert.equal(await fillMastersOnce(store, 'dev-a', ctx), null, 'masters exist: nothing written');
  assert.deepEqual((await store.getSettings())!.masters, { 'alpha-111': master('dev-b', true) });
  // Absent: filled in, once.
  const fresh = docDeviceStore(new MemoryDocDb({ 'meta/settings': { masterDeviceId: 'dev-a', masterProjectId: 'karma-222', schemaVersion: 4 } }));
  assert.deepEqual(await fillMastersOnce(fresh, 'dev-a', ctx), { 'karma-222': { deviceId: 'dev-a', stopped: true, stoppedAt: null } });
  assert.equal(await fillMastersOnce(fresh, 'dev-a', ctx), null, 'the second pass writes nothing');
  // A store without transactions: read again, then write — still never over an existing one.
  const noTx = { getSettings: store.getSettings, mergeSettings: store.mergeSettings };
  assert.equal(await fillMastersOnce(noTx, 'dev-a', ctx), null);
  // No meta/settings at all: nothing (it is never created here).
  assert.equal(await fillMastersOnce(docDeviceStore(new MemoryDocDb({})), 'dev-a', ctx), null);
});

test('masterStopChange: the entry the board writes; refused without a master; unchanged when already so', () => {
  const now = new Date('2026-11-16T12:00:00.000Z');
  const settings = { masters: { 'karma-a1': master('dev-a'), 'none-c3': master(null) } };
  assert.deepEqual(masterStopChange(settings, 'karma-a1', true, now), { patch: { masters: { 'karma-a1': { deviceId: 'dev-a', stopped: true, stoppedAt: now.toISOString() } } } });
  assert.deepEqual(masterStopChange({ masters: { 'karma-a1': master('dev-a', true) } }, 'karma-a1', false, now), { patch: { masters: { 'karma-a1': { deviceId: 'dev-a', stopped: false, stoppedAt: null } } } });
  assert.deepEqual(masterStopChange(settings, 'karma-a1', false, now), { unchanged: true });
  assert.ok('error' in masterStopChange(settings, 'none-c3', true, now), 'no master device');
  assert.ok('error' in masterStopChange(settings, 'unknown-d4', true, now), 'no entry');
  assert.ok('error' in masterStopChange({}, 'karma-a1', true, now), 'masters not filled in yet');
  assert.ok('error' in masterStopChange(null, 'karma-a1', true, now), 'no settings');
});

test('masterStopChange merged into the store keeps the other projects\' masters', async () => {
  const store = docDeviceStore(new MemoryDocDb({ 'meta/settings': { masters: { 'karma-a1': master('dev-a'), 'works-b2': master('dev-b', true) } } }));
  const now = new Date('2026-11-16T12:00:00.000Z');
  await store.raiseVersion!((cur) => {
    const r = masterStopChange(cur, 'karma-a1', true, now);
    return 'patch' in r ? r.patch : null;
  });
  assert.deepEqual((await store.getSettings())!.masters, {
    'karma-a1': { deviceId: 'dev-a', stopped: true, stoppedAt: now.toISOString() },
    'works-b2': master('dev-b', true),
  });
});

test('runProject / runsOfProject: an untagged run is the legacy master project\'s', () => {
  const runs = [{ uid: 'a', projectId: 'karma-a1' }, { uid: 'b', projectId: 'works-b2' }, { uid: 'c' }, { uid: 'd', projectId: null }];
  assert.equal(runProject({ projectId: 'karma-a1' }, 'works-b2'), 'karma-a1');
  assert.equal(runProject({}, 'works-b2'), 'works-b2');
  assert.equal(runProject({}, null), null);
  assert.deepEqual(runsOfProject(runs, 'karma-a1', 'karma-a1').map((r) => r.uid), ['a', 'c', 'd']);
  assert.deepEqual(runsOfProject(runs, 'works-b2', 'karma-a1').map((r) => r.uid), ['b']);
  assert.deepEqual(runsOfProject(runs, 'karma-a1', null).map((r) => r.uid), ['a']);
});

test('MasterRequestQueue: a failing handler still deletes the doc; the listener drives it', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  const logs: string[] = [];
  const handled: string[] = [];
  const q = new MasterRequestQueue(
    store,
    (req) => {
      handled.push(req.uid);
      if (req.uid === 'bad') throw new Error('boom');
    },
    (m) => logs.push(m),
  );
  const passes: Array<Promise<unknown>> = [];
  const stop = store.watchMasterRequests!((list) => passes.push(q.take(list, () => NOW)));
  const req: MasterRequestDoc = { uid: 'bad', trigger: 'button', from: 'dev-b', createdAt: ago(1000) };
  await store.addMasterRequest(req);
  await Promise.all(passes);
  await Promise.all(passes); // the delete re-fires the listener with an empty list
  stop();
  assert.deepEqual(handled, ['bad']);
  assert.equal(db.docs.has('masterRequests/bad'), false);
  assert.match(logs.join('\n'), /failed \(boom\)/);
});

test('masterStatusOf: the board states; a heartbeat of another session does not count', () => {
  const session = { v: 1 as const, sessionId: 's1', pid: 77, tmuxPane: '%1', cwd: '/x', startedAt: ago(3_600_000), handoff: null };
  const base = { now: NOW, session, bridgeSessionId: 'br-1', pending: [], briefing: BRIEFING, stopped: false };
  const live = masterStatusOf({ ...base, pid: 77, heartbeat: { sessionId: 's1', at: ago(10_000), busy: false } });
  assert.equal(live.state, 'live');
  assert.equal(live.heartbeatAgeMs, 10_000);
  assert.equal(live.heartbeatAt, ago(10_000));
  assert.equal(live.bridgeSessionId, 'br-1');
  assert.equal(masterStatusOf({ ...base, pid: 77, heartbeat: { sessionId: 's1', at: ago(10_000), busy: true } }).state, 'busy');
  assert.equal(masterStatusOf({ ...base, pid: 77, heartbeat: { sessionId: 'old', at: ago(10_000), busy: false } }).state, 'stale');
  const down = masterStatusOf({ ...base, pid: null, heartbeat: null });
  assert.equal(down.state, 'down');
  assert.equal(down.bridgeSessionId, null);
  const starting = masterStatusOf({ ...base, session: { ...session, pid: null, startedAt: ago(60_000) }, pid: null, heartbeat: null });
  assert.equal(starting.state, 'starting');
  const none = masterStatusOf({ ...base, session: null, pid: null, heartbeat: null });
  assert.equal(none.state, 'none');
  // Every field present (devices/{id}.master is written whole, nulls included).
  for (const k of ['state', 'session', 'heartbeat', 'alive', 'heartbeatAgeMs', 'bridgeSessionId', 'pending', 'briefing', 'stopped', 'heartbeatAt', 'pid', 'publishedAt'])
    assert.ok(k in none, k);
  // The signature ignores the age and the read time.
  const later = masterStatusOf({ ...base, now: NOW + 5000, pid: 77, heartbeat: { sessionId: 's1', at: ago(10_000), busy: false } });
  assert.equal(masterStatusSig(later), masterStatusSig(live));
  // Stopped is part of the status (and of its signature).
  const stopped = masterStatusOf({ ...base, stopped: true, pid: 77, heartbeat: { sessionId: 's1', at: ago(10_000), busy: false } });
  assert.equal(stopped.stopped, true);
  assert.notEqual(masterStatusSig(stopped), masterStatusSig(live));
});

test('readMasterStatus + writeStartRequest: files in, status out; a remote start names its device', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-board-master-'));
  writeFileSync(
    join(dir, 'session.json'),
    JSON.stringify({ v: 1, sessionId: 's1', pid: 4242, tmuxPane: null, cwd: '/x', startedAt: ago(3_600_000), handoff: null }),
  );
  writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ sessionId: 's1', at: ago(5000), busy: false }));
  mkdirSync(join(dir, 'requests'));
  writeFileSync(join(dir, 'requests', `${ago(1000)}-button.json`), JSON.stringify({ trigger: 'button', createdAt: ago(1000) }));
  const st = readMasterStatus(dir, { now: NOW, briefing: BRIEFING, stopped: true, isClaude: (pid) => pid === 4242 });
  assert.equal(st.state, 'live');
  assert.equal(st.stopped, true);
  assert.equal(st.pid, 4242);
  assert.deepEqual(st.pending, [`${ago(1000)}-button.json`]);
  writeStartRequest(dir, { by: 'board', from: 'Laptop B' });
  const press = takeStartRequest(dir);
  assert.equal(press?.by, 'board');
  assert.equal(press?.from, 'Laptop B');
  assert.equal(takeStartRequest(dir), null);
});

test('readMasterStatus: a Codex master is live by its own record, busy or idle from it, with no heartbeat and no Remote Control', () => {
  const home = mkdtempSync(join(tmpdir(), 'keel-board-codex-master-'));
  const dir = join(home, 'master');
  const records = join(home, '.keel/plugins/keel/data/codex-sessions');
  mkdirSync(dir);
  mkdirSync(records, { recursive: true });
  writeFileSync(
    join(dir, 'session.json'),
    JSON.stringify({ v: 1, app: 'codex', sessionId: 't1', pid: process.pid, tmuxPane: null, cwd: home, startedAt: ago(3_600_000), handoff: null }),
  );
  // An earlier Claude Code master's last beat says nothing of this one.
  writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ sessionId: 'old', at: ago(1000), busy: true }));
  const procStart = 'Mon Dec 1 10:00:00 2026';
  writeFileSync(join(home, 'ps'), `#!/bin/bash\necho '${procStart}'\n`, { mode: 0o755 }); // ps is blocked in the Bash sandbox
  const record = (status: string) => writeFileSync(join(records, 't1.live.json'), JSON.stringify({ sessionId: 't1', pid: process.pid, procStart, cwd: home, status }));
  const { HOME, PATH } = process.env;
  Object.assign(process.env, { HOME: home, PATH: `${home}:${PATH}` });
  try {
    const read = () => readMasterStatus(dir, { now: NOW, briefing: BRIEFING });
    record('busy');
    const busy = read();
    assert.deepEqual([busy.state, busy.pid, busy.bridgeSessionId, busy.session?.app], ['busy', process.pid, null, 'codex']);
    record('idle');
    assert.equal(read().state, 'live');
    rmSync(join(records, 't1.live.json'));
    assert.equal(read().state, 'down');
  } finally {
    Object.assign(process.env, { HOME, PATH });
  }
});
