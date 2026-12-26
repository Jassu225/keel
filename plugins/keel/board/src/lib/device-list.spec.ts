// Tests for lib/device-list.ts (`keel board devices`): rows, order, the table.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceDoc, PeerSession } from './db/types.js';
import { cleanSessions, formatDevices, listDevices, readDevicesCache, refreshRows, writeDevicesCache } from './device-list.js';

const NOW = Date.parse('2026-11-17T12:00:00.000Z');
const masterOn = (deviceId: string, projectId = 'proj-1') => ({ [projectId]: { deviceId, stopped: false, stoppedAt: null } });
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const sess = (p: Partial<PeerSession> & { sessionId: string }): PeerSession => ({
  name: null,
  bridgeSessionId: null,
  pid: 1,
  unitId: null,
  title: null,
  folder: 'f',
  tmuxPane: null,
  startedAt: ago(60_000),
  status: null,
  statusAt: null,
  waiting: null,
  ...p,
});
const dev = (p: Partial<DeviceDoc> & { deviceId: string }): DeviceDoc => ({
  defaultName: `Mac ${p.deviceId}`,
  platform: 'darwin',
  daemonVersion: '0.4.0',
  lastSeenAt: ago(30_000),
  projectPath: '/p',
  commonDir: '/p/.git',
  worktreePaths: [],
  inboxUrl: null,
  inboxRunning: false,
  linearCheckedAt: null,
  ...p,
});

test('listDevices: this device first, then by label (none last), with every flag', () => {
  const rows = listDevices(
    [
      dev({ deviceId: 'd3', label: null, lastSeenAt: ago(10 * 60_000) }),
      dev({ deviceId: 'd2', label: 'B', name: 'Mini' }),
      dev({ deviceId: 'd1', label: 'A10' }),
      dev({ deviceId: 'd4', label: 'A2', forgotten: true }),
      dev({ deviceId: 'me', label: 'C' }),
      dev({ deviceId: 'd5', label: 'A' }),
    ],
    'me',
    masterOn('d2'),
    NOW,
  );
  assert.deepEqual(
    rows.map((r) => r.deviceId),
    ['me', 'd5', 'd4', 'd1', 'd2', 'd3'],
  );
  assert.deepEqual(rows[0], {
    label: 'C',
    name: 'Mac me',
    deviceId: 'me',
    lastSeenAt: ago(30_000),
    self: true,
    master: false,
    masterProjects: [],
    forgotten: false,
    stale: false,
    sessions: [],
  });
  const byId = new Map(rows.map((r) => [r.deviceId, r]));
  assert.equal(byId.get('d2')!.name, 'Mini', 'the user name over the default name');
  assert.equal(byId.get('d2')!.master, true);
  assert.deepEqual(byId.get('d2')!.masterProjects, ['proj-1']);
  assert.equal(byId.get('d3')!.stale, true);
  assert.equal(byId.get('d3')!.label, null);
  assert.equal(byId.get('d4')!.forgotten, true);
});

test('listDevices: several projects on one device; the published masters ride along', () => {
  const status = { state: 'live', heartbeatAt: null, bridgeSessionId: null, pid: 7 };
  const rows = listDevices(
    [dev({ deviceId: 'a', masters: { 'proj-1': status, 'proj-2': { ...status, state: 'down' } } }), dev({ deviceId: 'b' })],
    'b',
    { 'proj-2': { deviceId: 'a', stopped: true, stoppedAt: ago(1000) }, 'proj-1': { deviceId: 'a', stopped: false, stoppedAt: null }, 'proj-3': { deviceId: null, stopped: false, stoppedAt: null } },
    NOW,
  );
  const a = rows.find((r) => r.deviceId === 'a')!;
  assert.equal(a.master, true);
  assert.deepEqual(a.masterProjects, ['proj-1', 'proj-2']);
  assert.equal((a.masters!['proj-2'] as { state: string }).state, 'down');
  const b = rows.find((r) => r.deviceId === 'b')!;
  assert.equal(b.master, false);
  assert.equal(b.masters, undefined);
  // And it survives the cache file.
  const dir = mkdtempSync(join(tmpdir(), 'ksf-devcache-'));
  writeDevicesCache(dir, { updatedAt: ago(0), self: 'b', devices: rows });
  assert.deepEqual(readDevicesCache(dir)!.devices, rows);
});

test('listDevices: carries each device’s published projectPlugins through the store docs and the cache file; junk and empty are left out', () => {
  const rows = listDevices(
    [
      dev({ deviceId: 'a', label: 'A', projectPlugins: { 'p-1': ['keel', 'keel-board'], 'p-2': [] } }),
      dev({ deviceId: 'b', label: 'B' }),
      dev({ deviceId: 'c', label: 'C', projectPlugins: {} }),
      dev({ deviceId: 'd', label: 'D', projectPlugins: { x: 'nope', y: ['keel', 3] } as unknown as Record<string, string[]> }),
    ],
    'a',
    null,
    NOW,
  );
  const by = (id: string) => rows.find((r) => r.deviceId === id)!;
  assert.deepEqual(by('a').projectPlugins, { 'p-1': ['keel', 'keel-board'], 'p-2': [] });
  assert.equal('projectPlugins' in by('b'), false);
  assert.equal('projectPlugins' in by('c'), false);
  assert.deepEqual(by('d').projectPlugins, { y: ['keel'] });
  const dir = mkdtempSync(join(tmpdir(), 'ksf-devcache-'));
  writeDevicesCache(dir, { updatedAt: ago(0), self: 'a', devices: rows });
  assert.deepEqual(readDevicesCache(dir)!.devices, rows);
});

test('listDevices: never seen counts as stale', () => {
  const [r] = listDevices([dev({ deviceId: 'x', lastSeenAt: '' })], 'y', null, NOW);
  assert.equal(r.stale, true);
  assert.equal(r.lastSeenAt, null);
  assert.equal(r.master, false);
});

test('formatDevices: an aligned table, this device marked', () => {
  const rows = listDevices(
    [dev({ deviceId: 'aaaa', label: 'A' }), dev({ deviceId: 'bb', label: 'B', name: 'Long name here', lastSeenAt: ago(3 * 3600_000) })],
    'bb',
    masterOn('aaaa'),
    NOW,
  );
  const lines = formatDevices(rows, NOW).split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\s+LABEL\s+NAME\s+DEVICE\s+LAST SEEN$/);
  assert.match(lines[1], /^\*\s+B\s+Long name here\s+bb\s+3h ago\s+this device, stale$/);
  assert.match(lines[2], /^\s+A\s+Mac aaaa\s+aaaa\s+just now\s+master \(proj-1\)$/);
  const col = lines[0].indexOf('DEVICE');
  assert.equal(lines[1].indexOf('bb'), col);
  assert.equal(lines[2].indexOf('aaaa', lines[2].indexOf('Mac aaaa') + 8), col);
  assert.match(formatDevices([], NOW), /No device/);
});

test('cleanSessions: entries without a session id dropped; not an array = []', () => {
  const a = sess({ sessionId: 's1', name: 'A:KAR-1' });
  assert.deepEqual(cleanSessions([a, null, 3, { name: 'x' }]), [a]);
  assert.deepEqual(cleanSessions(undefined), []);
  assert.deepEqual(cleanSessions('nope'), []);
});

test("listDevices: carries each device's published sessions; none = []", () => {
  const a = sess({ sessionId: 's1' });
  const rows = listDevices([dev({ deviceId: 'a', sessions: [a] }), dev({ deviceId: 'b' })], 'a', null, NOW);
  assert.deepEqual(rows[0].sessions, [a]);
  assert.deepEqual(rows[1].sessions, []);
});

test('devices.json: written, read back; self and stale recomputed against now; bad files read as null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-devcache-'));
  assert.equal(readDevicesCache(dir), null);
  const rows = listDevices(
    [dev({ deviceId: 'me', label: 'A', sessions: [sess({ sessionId: 's1' })] }), dev({ deviceId: 'peer', label: 'B' })],
    'me',
    masterOn('peer'),
    NOW,
  );
  writeDevicesCache(dir, { updatedAt: ago(0), self: 'me', devices: rows });
  const back = readDevicesCache(dir)!;
  assert.deepEqual(back, { updatedAt: ago(0), self: 'me', devices: rows });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8'))), ['updatedAt', 'self', 'devices']);
  // Ten minutes later, read by the peer's id (KEEL_DEVICE_ID override): every device stale, peer first.
  const later = refreshRows(back.devices, 'peer', NOW + 10 * 60_000);
  assert.deepEqual(
    later.map((r) => [r.deviceId, r.self, r.stale]),
    [
      ['peer', true, true],
      ['me', false, true],
    ],
  );
  writeFileSync(join(dir, 'devices.json'), '{"devices": []}');
  assert.equal(readDevicesCache(dir), null, 'no updatedAt');
  writeFileSync(join(dir, 'devices.json'), '{nope');
  assert.equal(readDevicesCache(dir), null);
  writeFileSync(
    join(dir, 'devices.json'),
    JSON.stringify({ updatedAt: ago(0), self: 'me', devices: [{ deviceId: 'x', sessions: [{ sessionId: 'n' }, 3] }, { label: 'Z' }] }),
  );
  assert.deepEqual(readDevicesCache(dir)!.devices, [
    {
      label: null,
      name: 'x',
      deviceId: 'x',
      lastSeenAt: null,
      self: false,
      master: false,
      masterProjects: [],
      forgotten: false,
      stale: false,
      sessions: [{ sessionId: 'n' }],
    },
  ]);
});

test('formatDevices: devices only (sessions: keel board peers); "as of" from the cache', () => {
  const rows = listDevices([dev({ deviceId: 'me', label: 'A', sessions: [sess({ sessionId: 's1' })] })], 'me', null, NOW);
  const lines = formatDevices(rows, NOW, ago(3 * 60_000)).split('\n');
  assert.equal(lines.length, 3);
  assert.doesNotMatch(lines.join('\n'), /sessions:/);
  assert.match(lines[2], /^as of 3m ago/);
  assert.doesNotMatch(formatDevices(rows, NOW), /as of/);
  assert.match(formatDevices([], NOW, ago(0)), /No device[\s\S]*as of just now/);
});
