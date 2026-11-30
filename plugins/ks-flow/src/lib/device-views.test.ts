// `ks-flow devices` and `ks-flow peers` from files: this device's own record and
// the linked devices' mirror files, never another device's store row. The JSON
// shapes and the Markdown header are what agents parse; they are pinned here.
import { strict as assert } from 'node:assert';
import { after, test } from 'node:test';
import type { DeviceDoc, PeerSession } from './db/types.js';
import { docFromRow, findDevice, knownDevices, writeDevicesCache, type DeviceRow } from './device-list.js';
import { devicesText, devicesView, peersText, peersView } from './device-views.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { writeJsonAtomic } from './peer/layout.js';
import { iso, writePeer } from './cli-kit.test.js';
import { join } from 'node:path';

after(cleanTmp);

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const SELF = { deviceId: 'dev-me', defaultName: 'My Mac' };
const sess = (p: Partial<PeerSession> & { sessionId: string }): PeerSession => ({
  name: null,
  bridgeSessionId: null,
  pid: 1,
  unitId: null,
  title: null,
  folder: 'f',
  tmuxPane: null,
  startedAt: iso(NOW - 60_000),
  status: null,
  statusAt: null,
  waiting: null,
  ...p,
});
const own = (over: Partial<DeviceDoc> = {}): DeviceDoc => ({
  deviceId: 'dev-me',
  defaultName: 'My Mac',
  label: 'A',
  platform: 'darwin',
  daemonVersion: '1.0.0',
  lastSeenAt: iso(NOW - 10_000),
  projectPath: '/p',
  commonDir: '/p/.git',
  worktreePaths: [],
  inboxUrl: null,
  inboxRunning: false,
  linearCheckedAt: null,
  ...over,
});
const row = (over: Partial<DeviceRow> & { deviceId: string }): DeviceRow => ({ label: null, name: over.deviceId, lastSeenAt: iso(NOW - 10_000), self: false, master: false, forgotten: false, stale: false, sessions: [], ...over });

/** A folder with one linked device's mirror files. */
function withPeer(over: Parameters<typeof writePeer>[2] = {}): string {
  const dir = tmpDir();
  writePeer(dir, 'dev-b', { name: 'Studio', online: true, seenAt: NOW - 5_000, device: { label: 'B', name: 'Studio', defaultName: 'Studio', sessions: [sess({ sessionId: 's1', name: 'B:KAR-7', unitId: 'KAR-7', title: 'Fix it', pid: 7, bridgeSessionId: 'br1', status: 'busy' })] }, ...over }, NOW);
  return dir;
}

test('knownDevices: this device first, then the linked ones from their mirror files; forgotten marked; this device never doubled', async () => {
  const dir = withPeer();
  writePeer(dir, 'dev-x', { forgotten: true, online: false, name: 'Old', device: { label: 'X' } }, NOW);
  writePeer(dir, 'dev-me', { name: 'a stale copy of me' }, NOW);
  const list = await knownDevices({ dataDir: dir, self: SELF, readOwn: async () => own(), now: NOW });
  assert.deepEqual(list.map((d) => d.deviceId), ['dev-me', 'dev-b', 'dev-x']);
  assert.equal(list[0].label, 'A');
  assert.equal(list[1].label, 'B');
  assert.equal(list[1].lastSeenAt, iso(NOW), 'online: seen now');
  assert.equal(list[2].forgotten, true);
});

test('knownDevices: this device’s record from its store; else the daemon’s cache; else the identity alone', async () => {
  const dir = tmpDir();
  const fromStore = await knownDevices({ dataDir: dir, self: SELF, readOwn: async () => own({ label: 'S' }), now: NOW });
  assert.equal(fromStore[0].label, 'S');
  // The store throws: the cache's row of this device.
  writeDevicesCache(dir, { updatedAt: iso(NOW - 120_000), self: 'dev-me', devices: [row({ deviceId: 'dev-me', label: 'C', name: 'Cached', sessions: [sess({ sessionId: 'c1' })] })] });
  const fromCache = await knownDevices({ dataDir: dir, self: SELF, readOwn: async () => Promise.reject(new Error('offline')), now: NOW });
  assert.equal(fromCache[0].label, 'C');
  assert.equal(fromCache[0].sessions?.length, 1);
  // A store with no row of this device (null) falls back the same way; no cache either: the identity.
  const bare = await knownDevices({ dataDir: tmpDir(), self: SELF, readOwn: async () => null, now: NOW });
  assert.equal(bare.length, 1);
  assert.equal(bare[0].deviceId, 'dev-me');
  assert.equal(bare[0].defaultName, 'My Mac');
  assert.equal(bare[0].label, null);
});

test('knownDevices reads no store but this device’s: readOwn is the only store call', async () => {
  let calls = 0;
  await knownDevices({ dataDir: withPeer(), self: SELF, readOwn: async () => (calls++, own()), now: NOW });
  assert.equal(calls, 1);
});

test('docFromRow keeps what a cache row has', () => {
  const d = docFromRow(row({ deviceId: 'd', label: 'Q', name: 'Studio', forgotten: true, sessions: [sess({ sessionId: 's' })] }));
  assert.deepEqual({ id: d.deviceId, label: d.label, name: d.name, forgotten: d.forgotten, n: d.sessions?.length }, { id: 'd', label: 'Q', name: 'Studio', forgotten: true, n: 1 });
});

test('findDevice: label, id (or 6+ leading characters), name; "self"; forgotten devices are not found', () => {
  const devices = [own(), { ...own({ deviceId: 'dev-bbbbbbbb', label: 'B', name: 'Studio' }) }, own({ deviceId: 'dev-old', label: 'O', forgotten: true })];
  assert.equal(findDevice(devices, 'b', 'dev-me')?.deviceId, 'dev-bbbbbbbb');
  assert.equal(findDevice(devices, 'dev-bbbbbbbb', 'dev-me')?.deviceId, 'dev-bbbbbbbb');
  assert.equal(findDevice(devices, 'dev-b', 'dev-me')?.deviceId, undefined, 'under 6 characters');
  assert.equal(findDevice(devices, 'dev-bbb', 'dev-me')?.deviceId, 'dev-bbbbbbbb');
  assert.equal(findDevice(devices, 'STUDIO', 'dev-me')?.deviceId, 'dev-bbbbbbbb');
  assert.equal(findDevice(devices, 'here', 'dev-me')?.deviceId, 'dev-me');
  assert.equal(findDevice(devices, 'O', 'dev-me'), null);
});

test('devices: from the daemon’s cache when there is one (the json shape is unchanged)', async () => {
  const dir = tmpDir();
  writeDevicesCache(dir, { updatedAt: iso(NOW - 180_000), self: 'dev-me', devices: [row({ deviceId: 'dev-b', label: 'B', name: 'Studio' }), row({ deviceId: 'dev-me', label: 'A', name: 'My Mac', master: true })] });
  const v = await devicesView({ dataDir: dir, self: SELF, now: NOW, readOwn: async () => Promise.reject(new Error('must not be read')) });
  assert.deepEqual(Object.keys(v), ['source', 'updatedAt', 'self', 'devices']);
  assert.equal(v.source, 'cache');
  assert.equal(v.updatedAt, iso(NOW - 180_000));
  assert.deepEqual(v.devices.map((d) => [d.deviceId, d.self]), [['dev-me', true], ['dev-b', false]], 'this device first');
  assert.deepEqual(Object.keys(v.devices[0]).sort(), ['deviceId', 'forgotten', 'label', 'lastSeenAt', 'master', 'name', 'self', 'sessions', 'stale']);
  const text = devicesText(v, NOW);
  assert.match(text, /^ +LABEL +NAME +DEVICE +LAST SEEN/);
  assert.match(text, /\nas of 3m ago \(the daemon's cache; --live reads this device's store and the link files now\)$/);
});

test('devices --live, and no cache: built from this device’s store row, the link files and board-settings.json’s master', async () => {
  const dir = withPeer();
  writeJsonAtomic(join(dir, 'board-settings.json'), { masterDeviceId: 'dev-b' });
  writeDevicesCache(dir, { updatedAt: iso(NOW), self: 'dev-me', devices: [row({ deviceId: 'dev-me', name: 'cached' })] });
  const live = await devicesView({ dataDir: dir, self: SELF, now: NOW, live: true, readOwn: async () => own() });
  assert.equal(live.source, 'store');
  assert.equal(live.updatedAt, iso(NOW));
  assert.deepEqual(live.devices.map((d) => [d.deviceId, d.master]), [['dev-me', false], ['dev-b', true]]);
  assert.match(devicesText(live, NOW), /^ +LABEL/);
  assert.doesNotMatch(devicesText(live, NOW), /as of/);
});

test('peers --json: the same top-level keys and row keys as before; this device’s sessions from its store, the linked device’s from its mirror', async () => {
  const dir = withPeer();
  const mine = own({ sessions: [sess({ sessionId: 'm1', name: 'A:KAR-1', pid: 4242, unitId: 'KAR-1', title: 'Mine', status: 'idle', tmuxPane: '%3' })] });
  const r = await peersView({ dataDir: dir, self: SELF, now: NOW, callerPid: 4242, readOwn: async () => mine });
  assert.ok('view' in r);
  const v = r.view;
  assert.deepEqual(Object.keys(v), ['source', 'updatedAt', 'self', 'rows']);
  assert.equal(v.source, 'store');
  assert.equal(v.self, 'dev-me');
  assert.deepEqual(Object.keys(v.rows[0]), ['device', 'session', 'state', 'address', 'you']);
  assert.deepEqual(Object.keys(v.rows[0].device), ['deviceId', 'label', 'name', 'self', 'stale', 'lastSeenAt']);
  assert.deepEqual(v.rows.map((x) => [x.device.deviceId, x.session?.name, x.state, x.address, x.you]), [
    ['dev-me', 'A:KAR-1', 'idle', 'A:KAR-1', true],
    ['dev-b', 'B:KAR-7', 'working', 'bridge:br1', false],
  ]);
});

test('peers --md: the header and the rows as agents show them', async () => {
  const dir = withPeer();
  const r = await peersView({ dataDir: dir, self: SELF, now: NOW, callerPid: null, readOwn: async () => own() });
  assert.ok('view' in r);
  const md = peersText(r.view, 'md', NOW).split('\n');
  assert.equal(md[0], '| Device | Peer | Ticket | Title | State | Address | Pane | Started |');
  assert.equal(md[1], '|---|---|---|---|---|---|---|---|');
  assert.match(md[2], /^\| A · My Mac \(this Mac\) \| — \| — \| {2}\| no sessions \|/);
  assert.match(md[3], /^\| B · Studio \| `B:KAR-7` \| KAR-7 \| Fix it \| working \| `bridge:br1` \| — \| 1m ago \|$/);
  assert.equal(md.length, 4);
  assert.doesNotMatch(md.join('\n'), /as of/);
});

test('peers: the store cannot answer: this device’s row from the daemon’s cache, "as of" says so; with no cache it is an error', async () => {
  const dir = withPeer();
  writeDevicesCache(dir, { updatedAt: iso(NOW - 600_000), self: 'dev-me', devices: [row({ deviceId: 'dev-me', label: 'A', name: 'My Mac', lastSeenAt: iso(NOW - 30_000), sessions: [sess({ sessionId: 'c1', name: 'A:KAR-2', unitId: 'KAR-2', status: 'busy' })] })] });
  const r = await peersView({ dataDir: dir, self: SELF, now: NOW, callerPid: null, readOwn: async () => Promise.reject(new Error('no answer in 10s')) });
  assert.ok('view' in r);
  assert.equal(r.view.source, 'cache');
  assert.equal(r.view.updatedAt, iso(NOW - 600_000));
  assert.equal(r.view.rows[0].session?.name, 'A:KAR-2');
  assert.equal(r.view.rows[1].session?.name, 'B:KAR-7', 'the linked device still comes from its mirror');
  assert.match(peersText(r.view, 'md', NOW), /\n\n\(as of 10m ago: the daemon's cache, the store could not be read\)$/);
  assert.match(peersText(r.view, 'text', NOW), /\nas of 10m ago \(the daemon's cache: the store could not be read\)$/);

  const none = await peersView({ dataDir: tmpDir(), self: SELF, now: NOW, callerPid: null, readOwn: async () => Promise.reject(new Error('offline')) });
  assert.deepEqual(none, { error: "can't read the store (offline) and the daemon has no devices cache yet" });
});

test('peers: a linked device that is away is shown stale with "last seen", from its mirror', async () => {
  const dir = withPeer({ online: false, seenAt: NOW - 3 * 3_600_000 });
  const r = await peersView({ dataDir: dir, self: SELF, now: NOW, callerPid: null, readOwn: async () => own() });
  assert.ok('view' in r);
  const b = r.view.rows.find((x) => x.device.deviceId === 'dev-b')!;
  assert.equal(b.device.stale, true);
  assert.equal(b.state, 'last seen 3h ago');
});
