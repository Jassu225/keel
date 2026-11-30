// Tests for lib/master-device.ts (gating, master request expiry and the once-per-uid gate) and
// the master status read ported into lib/master.ts, against the in-memory DocDb.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MasterRequestDoc } from './db/types.js';
import { briefingRefusal, isMasterDevice, MASTER_UNREACHABLE_HINT, MasterRequestGate, masterUnreachable, masterUnreachableText, notMasterMessage, requestExpired } from './master-device.js';
import { masterStatusOf, masterStatusSig, readMasterStatus, takeStartRequest, writeStartRequest } from './master.js';

const NOW = Date.parse('2026-11-16T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const BRIEFING = { enabled: true, schedule: ['06:00'] };

test('isMasterDevice: only the chosen device; this device when none is chosen', () => {
  assert.equal(isMasterDevice('dev-a', 'dev-a'), true);
  assert.equal(isMasterDevice('dev-a', 'dev-b'), false);
  assert.equal(isMasterDevice('dev-a', 'dev-c'), false);
  assert.equal(isMasterDevice(null, 'dev-b'), true); // no master device known: one device is its own
  assert.equal(isMasterDevice('', 'dev-b'), true);
});

test('requestExpired: older than 15 min (or no readable time) is dropped', () => {
  assert.equal(requestExpired({ createdAt: ago(14 * 60_000) }, NOW), false);
  assert.equal(requestExpired({ createdAt: ago(15 * 60_000 + 1) }, NOW), true);
  assert.equal(requestExpired({ createdAt: 'garbage' }, NOW), true);
});

test('MasterRequestGate: each uid handled once, in order, expired ones flagged', async () => {
  const seen: Array<[string, boolean]> = [];
  const gate = new MasterRequestGate((req, expired) => {
    seen.push([req.uid, expired]);
  }, undefined, () => NOW);
  const r1: MasterRequestDoc = { uid: 'r1', trigger: 'button', from: 'dev-b', createdAt: ago(60_000) };
  const r2: MasterRequestDoc = { uid: 'r2', trigger: 'start', from: 'dev-c', createdAt: ago(20 * 60_000) };
  // A queued call delivered twice at the same moment: still one handling.
  const [a, b, c] = await Promise.all([gate.take(r1), gate.take(r1), gate.take(r2)]);
  assert.deepEqual(a, { handled: true, expired: false });
  assert.deepEqual(b, { handled: false, expired: false });
  assert.deepEqual(c, { handled: true, expired: true });
  assert.deepEqual(seen, [
    ['r1', false],
    ['r2', true],
  ]);
  assert.deepEqual(await gate.take(r1), { handled: false, expired: false }, 'later too');
});

test('MasterRequestGate: a failing handler is logged and still counts as handled', async () => {
  const logs: string[] = [];
  const handled: string[] = [];
  const gate = new MasterRequestGate(
    (req) => {
      handled.push(req.uid);
      if (req.uid === 'bad') throw new Error('boom');
    },
    (m) => logs.push(m),
    () => NOW,
  );
  const req: MasterRequestDoc = { uid: 'bad', trigger: 'button', from: 'dev-b', createdAt: ago(1000) };
  assert.deepEqual(await gate.take(req), { handled: true, expired: false });
  assert.deepEqual(await gate.take(req), { handled: false, expired: false });
  assert.deepEqual(handled, ['bad']);
  assert.match(logs.join('\n'), /failed \(boom\)/);
});

test('masterStatusOf: the board states; a heartbeat of another session does not count', () => {
  const session = { v: 1 as const, sessionId: 's1', pid: 77, tmuxPane: '%1', cwd: '/x', startedAt: ago(3_600_000), handoff: null };
  const base = { now: NOW, session, bridgeSessionId: 'br-1', pending: [], briefing: BRIEFING };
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
  for (const k of ['state', 'session', 'heartbeat', 'alive', 'heartbeatAgeMs', 'bridgeSessionId', 'pending', 'briefing', 'heartbeatAt', 'pid', 'publishedAt'])
    assert.ok(k in none, k);
  // The signature ignores the age and the read time.
  const later = masterStatusOf({ ...base, now: NOW + 5000, pid: 77, heartbeat: { sessionId: 's1', at: ago(10_000), busy: false } });
  assert.equal(masterStatusSig(later), masterStatusSig(live));
});

test('readMasterStatus + writeStartRequest: files in, status out; a remote start names its device', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksflow-master-'));
  writeFileSync(
    join(dir, 'session.json'),
    JSON.stringify({ v: 1, sessionId: 's1', pid: 4242, tmuxPane: null, cwd: '/x', startedAt: ago(3_600_000), handoff: null }),
  );
  writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ sessionId: 's1', at: ago(5000), busy: false }));
  mkdirSync(join(dir, 'requests'));
  writeFileSync(join(dir, 'requests', `${ago(1000)}-button.json`), JSON.stringify({ trigger: 'button', createdAt: ago(1000) }));
  const st = readMasterStatus(dir, { now: NOW, briefing: BRIEFING, isClaude: (pid) => pid === 4242 });
  assert.equal(st.state, 'live');
  assert.equal(st.pid, 4242);
  assert.deepEqual(st.pending, [`${ago(1000)}-button.json`]);
  writeStartRequest(dir, { by: 'board', from: 'Laptop B' });
  const press = takeStartRequest(dir);
  assert.equal(press?.by, 'board');
  assert.equal(press?.from, 'Laptop B');
  assert.equal(takeStartRequest(dir), null);
});

test('masterUnreachable: a master that is neither this device nor linked (a forgotten device is still known); none named is this device', () => {
  const self = 'dev-a';
  assert.equal(masterUnreachable({ master: null, self, known: [] }), false, 'no master named: this device is its own');
  assert.equal(masterUnreachable({ master: undefined, self, known: [] }), false);
  assert.equal(masterUnreachable({ master: self, self, known: [] }), false);
  assert.equal(masterUnreachable({ master: 'dev-b', self, known: ['dev-b'] }), false, 'linked');
  assert.equal(masterUnreachable({ master: 'dev-b', self, known: ['dev-c', 'dev-b'] }), false, 'a forgotten device is in the list too');
  assert.equal(masterUnreachable({ master: 'dev-gone', self, known: [] }), true);
  assert.equal(masterUnreachable({ master: 'dev-gone', self, known: ['dev-b', 'dev-c'] }), true);
});

test('the master-unreachable sentence ends the problem entry and the refused Briefing command, word for word', () => {
  assert.equal(MASTER_UNREACHABLE_HINT, 'Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer).');
  assert.ok(masterUnreachableText('dev-gone').endsWith(MASTER_UNREACHABLE_HINT));
  assert.ok(notMasterMessage('dev-gone', null, true).endsWith(MASTER_UNREACHABLE_HINT));
  assert.match(notMasterMessage('dev-gone', 'Studio', true), /Studio, dev-gone\) is not linked with it/);
  // The ordinary refusal (the master is linked, only elsewhere) is as it was.
  assert.ok(!notMasterMessage('dev-b', 'Studio').includes(MASTER_UNREACHABLE_HINT));
});

test('briefingRefusal: none on the master or with no master named; the plain sentence when the master is linked; the unreachable one, with the hint, when it is not', () => {
  assert.equal(briefingRefusal({ master: null, self: 'dev-a', masterName: null, known: [] }), null);
  assert.equal(briefingRefusal({ master: 'dev-a', self: 'dev-a', masterName: null, known: [] }), null);
  assert.equal(briefingRefusal({ master: 'dev-b', self: 'dev-a', masterName: 'Studio', known: ['dev-b'] }), notMasterMessage('dev-b', 'Studio'));
  const gone = briefingRefusal({ master: 'dev-gone', self: 'dev-a', masterName: null, known: ['dev-b'] });
  assert.ok(gone?.endsWith(MASTER_UNREACHABLE_HINT));
});
