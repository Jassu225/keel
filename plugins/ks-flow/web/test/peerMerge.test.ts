// The merges the hooks use (lib/peerMerge.ts), the rule-1 filter, the queue
// overlay, and the feed built from the daemon's files (lib/peersFeed.ts).
import assert from 'node:assert/strict';
import { rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { liveCardTest } from '@/lib/liveunits';
import {
  EMPTY_PEERS,
  MASTER_UNREACHABLE_HINT,
  applyPeersSnap,
  doorLineKind,
  masterUnreachable,
  isOwnRow,
  isSelfMaster,
  mergeActivity,
  mergeBoard,
  mergeBriefing,
  newestVersions,
  overlayPersonWrites,
  ownRows,
  queuedCommands,
  settingsView,
  type PeersData,
} from '@/lib/peerMerge';
import { enqueueCall } from '@/lib/peers';
import { PeersFeed, peerBackupRuns, peersFeedKeys, type FeedKey } from '@/lib/peersFeed';
import type { BriefingItemDoc, DeviceDoc, MasterEventDoc, ReminderDoc, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { contentOf, daemonPeerModule, tempDataDir, writeJson, writeLinks, writePeer } from './helpers';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
/** components/DeviceChip.tsx isDeviceStale (a .tsx file node cannot load): not seen for 5 min. */
const isDeviceStale = (d: Pick<DeviceDoc, 'lastSeenAt'>, now: number): boolean => !(now - Date.parse(d.lastSeenAt) <= 5 * 60_000);
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const dev = (deviceId: string, extra: Partial<DeviceDoc> = {}): DeviceDoc =>
  ({ deviceId, defaultName: deviceId, platform: '', daemonVersion: '', lastSeenAt: ago(0), projectPath: '', commonDir: '', worktreePaths: [], inboxUrl: null, inboxRunning: false, linearCheckedAt: null, ...extra }) as DeviceDoc;
const card = (unitId: string, extra: Partial<WorkUnitDoc> = {}): WorkUnitDoc => ({ unitId, worktreeDir: `/w/${unitId}`, ...extra }) as WorkUnitDoc;
const peersWith = (p: Partial<PeersData>): PeersData => ({ ...EMPTY_PEERS, ready: true, settings: settingsView({ masterDeviceId: 'A' }, 'A'), ...p });

test('rule 1: own rows only; a row with no deviceId is this device’s and gets its id', () => {
  assert.equal(isOwnRow({ deviceId: 'A' }, 'A'), true);
  assert.equal(isOwnRow({}, 'A'), true);
  assert.equal(isOwnRow({ deviceId: 'B' }, 'A'), false);
  const rows = ownRows([card('u1', { deviceId: 'A' }), card('u2'), card('u3', { deviceId: 'B' })], 'A');
  assert.deepEqual(rows.map((r) => [r.unitId, r.deviceId]), [['u1', 'A'], ['u2', 'A']]);
});

test('mergeBoard: own rows, then the linked devices’; own wins a card in both; other devices’ store rows are dropped', () => {
  const own = {
    devices: [dev('A'), dev('B', { name: 'stale copy in a shared store' })],
    workUnits: [card('u1', { deviceId: 'A' }), card('u2'), card('u9', { deviceId: 'B' }), card('moved', { deviceId: 'A' })],
    sessions: [{ sessionId: 's1', deviceId: 'B' } as SessionDoc, { sessionId: 's2' } as SessionDoc],
    reminders: [{ uid: 'r-own' } as ReminderDoc],
  };
  const peers = peersWith({
    devices: [dev('B', { name: 'Mini' })],
    cards: [card('u9', { deviceId: 'B', title: 'from B' } as Partial<WorkUnitDoc>), card('moved', { deviceId: 'B' })],
    sessions: [{ sessionId: 's1', deviceId: 'B' } as SessionDoc],
  });
  const m = mergeBoard(own, peers, 'A');
  assert.deepEqual(m.devices.map((d) => [d.deviceId, d.name ?? null]), [['A', null], ['B', 'Mini']]);
  assert.deepEqual(m.workUnits.map((u) => [u.unitId, u.deviceId]), [['u1', 'A'], ['u2', 'A'], ['moved', 'A'], ['u9', 'B']]);
  assert.equal((m.workUnits.find((u) => u.unitId === 'u9') as WorkUnitDoc & { title?: string }).title, 'from B');
  assert.deepEqual(m.sessions.map((s) => s.sessionId), ['s2', 's1']);
  // This device is the master: its own reminders.
  assert.deepEqual(m.reminders.map((r) => r.uid), ['r-own']);
});

test('mergeBoard and mergeBriefing with the master elsewhere: the person-level lists are the master’s', () => {
  const peers = peersWith({
    settings: settingsView({ masterDeviceId: 'B' }, 'A'),
    reminders: [{ uid: 'r-b' } as ReminderDoc],
    briefingItems: [{ uid: 'i1', status: 'open' } as BriefingItemDoc],
    briefingRuns: [{ uid: 'old', startedAt: '2026-11-01' }, { uid: 'new', startedAt: '2026-11-29' }] as never,
  });
  const own = { devices: [], workUnits: [], sessions: [], reminders: [{ uid: 'r-own' } as ReminderDoc] };
  assert.equal(isSelfMaster(peers.settings, 'A'), false);
  assert.deepEqual(mergeBoard(own, peers, 'A').reminders.map((r) => r.uid), ['r-b']);
  const b = mergeBriefing({ items: [{ uid: 'mine' } as BriefingItemDoc], runs: [], dailyLogs: [] }, peers, 'A');
  assert.deepEqual(b.items.map((i) => i.uid), ['i1']);
  assert.deepEqual(b.runs.map((r) => r.uid), ['new', 'old']);
  // Settings not known yet: what the own store gave.
  assert.equal(isSelfMaster(null, 'A'), null);
  assert.deepEqual(mergeBoard(own, { ...peers, settings: null }, 'A').reminders.map((r) => r.uid), ['r-own']);
});

test('a deleted reminder or Briefing item (a tombstone) is never shown: on the master device from its own store, elsewhere from the master’s copy and the waiting writes', () => {
  const gone = { deletedAt: ago(0), updatedAt: ago(0) };
  const own = { devices: [], workUnits: [], sessions: [], reminders: [{ uid: 'r-live' } as ReminderDoc, { uid: 'r-gone', ...gone } as ReminderDoc] };
  // This device is the master.
  const here = peersWith({});
  assert.deepEqual(mergeBoard(own, here, 'A').reminders.map((r) => r.uid), ['r-live']);
  const ownItems = { items: [{ uid: 'i-live', status: 'open' } as BriefingItemDoc, { uid: 'i-gone', status: 'open', ...gone } as BriefingItemDoc], runs: [], dailyLogs: [] };
  assert.deepEqual(mergeBriefing(ownItems, here, 'A').items.map((i) => i.uid), ['i-live']);
  // The master is elsewhere: its copy (an older master may still publish a tombstone).
  const there = peersWith({ settings: settingsView({ masterDeviceId: 'B' }, 'A'), reminders: own.reminders, briefingItems: ownItems.items });
  assert.deepEqual(mergeBoard(own, there, 'A').reminders.map((r) => r.uid), ['r-live']);
  assert.deepEqual(mergeBriefing(ownItems, there, 'A').items.map((i) => i.uid), ['i-live']);
  // The waiting writes laid over a copy: a queued tombstone hides the row, the copy's own tombstone stays hidden.
  const docs: Array<Record<string, unknown>> = [{ uid: 'a' }, { uid: 'b', ...gone }, { uid: 'c' }];
  assert.deepEqual(overlayPersonWrites(docs, [], 'reminders').map((d) => d.uid), ['a', 'c']);
  const queue = [{ op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'c', doc: { uid: 'c', ...gone } }, createdAt: '' }];
  assert.deepEqual(overlayPersonWrites(docs, queue, 'reminders').map((d) => d.uid), ['a']);
});

test('mergeActivity: own master events and the commands sent here, plus the linked devices’, newest first', () => {
  const own = {
    masterEvents: [{ uid: 'e1', at: '2026-11-29T10:00', deviceId: 'A' }, { uid: 'eB', at: '2026-11-29T11:00', deviceId: 'B' }] as MasterEventDoc[],
    deviceCommands: [
      { uid: 'c1', to: 'A', createdAt: '2026-11-29T09:00' },
      { uid: 'c2', to: 'B', createdAt: '2026-11-29T09:30' },
    ] as never,
  };
  const peers = peersWith({
    masterEvents: [{ uid: 'e2', at: '2026-11-29T11:30', deviceId: 'B' } as MasterEventDoc],
    commands: [{ uid: 'c3', to: 'B', createdAt: '2026-11-29T10:00' }] as never,
  });
  const m = mergeActivity(own, peers, 'A');
  assert.deepEqual(m.masterEvents.map((e) => e.uid), ['e2', 'e1']);
  assert.deepEqual(m.deviceCommands.map((c) => c.uid), ['c3', 'c1']);
});

test('settingsView: the five blocks and the master; no master in the file = this device', () => {
  const v = settingsView({ masterDeviceId: 'B', masterAt: 'm', sharedUpdatedAt: 's', notes: { enabled: true }, removeCommand: 'rm', briefing: 'bad' }, 'A');
  assert.deepEqual(v, { masterDeviceId: 'B', masterAt: 'm', sharedUpdatedAt: 's', notes: { enabled: true } });
  assert.equal(settingsView({}, 'A').masterDeviceId, 'A');
});

test('overlayPersonWrites: queued sets and deletes in order, re-filtered; queuedCommands show as waiting', () => {
  const docs: Array<Record<string, unknown>> = [{ uid: 'a', text: 'old' }, { uid: 'b', text: 'b' }];
  const queue = [
    { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'a', doc: { uid: 'a', text: 'new' } }, createdAt: '' },
    { op: 'person.write', args: { coll: 'reminders', op: 'delete', id: 'b' }, createdAt: '' },
    { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'c', doc: { uid: 'c', text: 'c', hidden: true } }, createdAt: '' },
    { op: 'person.write', args: { coll: 'briefingItems', op: 'delete', id: 'a' }, createdAt: '' },
    { op: 'command.post', args: { doc: { uid: 'cmd', to: 'B', command: 'ping', status: 'queued' } }, createdAt: '' },
  ];
  const out = overlayPersonWrites(docs, queue, 'reminders', 'uid', (d) => d.hidden !== true);
  assert.deepEqual(contentOf(out, true), [{ uid: 'a', text: 'new' }]);
  assert.equal(overlayPersonWrites(docs, [], 'reminders'), docs);
  const cmds = queuedCommands(queue);
  assert.deepEqual(cmds.map((c) => [c.uid, c.status]), [['cmd', 'queued']]);
});

test('newestVersions: the newest release (dev builds and forgotten devices left out) and data format', () => {
  const n = newestVersions([
    dev('A', { daemonVersion: '0.9.3', schemaVersion: 2 }),
    dev('B', { daemonVersion: '0.10.0', schemaVersion: 2 }),
    dev('C', { daemonVersion: '0.11.0', devBuild: true, schemaVersion: 3 }),
    dev('D', { daemonVersion: '9.0.0', forgotten: true, schemaVersion: 9 }),
  ]);
  assert.deepEqual(n, { version: '0.10.0', schemaVersion: 3 });
});

test('liveCardTest: this device’s cards stay live by worktreeDir while its own record is missing', () => {
  const units = [card('u1', { deviceId: 'A' }), card('u2', { deviceId: 'B' })];
  const noSelf = liveCardTest([dev('B', { worktreePaths: ['/w/u2'] })], true, 'A');
  assert.deepEqual(units.map(noSelf), [true, true]);
  const withSelf = liveCardTest([dev('A', { worktreePaths: [] }), dev('B', { worktreePaths: ['/w/u2'], forgotten: true })], true, 'A');
  assert.deepEqual(units.map(withSelf), [false, false]);
});

test('applyPeersSnap: lists by key, the one-doc keys, unknown keys ignored', () => {
  let d = applyPeersSnap(EMPTY_PEERS, 'device', [dev('B')]);
  d = applyPeersSnap(d, 'settings', [{ masterDeviceId: 'B' }]);
  d = applyPeersSnap(d, 'door', []);
  d = applyPeersSnap(d, 'nonsense', [1]);
  assert.equal(d.devices[0].deviceId, 'B');
  assert.equal(d.settings?.masterDeviceId, 'B');
  assert.equal(d.door, null);
});

// ── the feed, from files ──────────────────────────────────────────────────────

const keysOf = (keys: FeedKey[]): Record<string, FeedKey> => Object.fromEntries(keys.map((k) => [k.key, k]));

test('feed: an away device has lastSeenAt = seenAt (stale after 5 min), a forgotten one is marked, its cards stamped', () => {
  const t = tempDataDir();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: 'http://b' }, { deviceId: 'D', address: 'http://d' }]);
    writePeer(t.dir, 'B', {
      online: false,
      seenAt: ago(20 * 60_000),
      error: 'no answer',
      topics: { device: { B: { deviceId: 'B', name: 'Mini', daemonVersion: '0.9.3', schemaVersion: 1 } }, cards: { u9: { unitId: 'u9' } } },
    });
    writePeer(t.dir, 'C', { forgotten: true, seenAt: ago(86_400_000), topics: { cards: { old: { unitId: 'old', deviceId: 'C' } } } });
    writePeer(t.dir, 'D', { online: true, seenAt: ago(5_000), hello: { version: '0.9.3', schemaVersion: 2 } });
    writeJson(join(t.dir, 'version-status.json'), { schemaVersion: 2 });
    const k = keysOf(peersFeedKeys(t.dir, 'A', NOW));
    const devices = k.device.docs as unknown as DeviceDoc[];
    const b = devices.find((d) => d.deviceId === 'B')!;
    assert.equal(b.lastSeenAt, ago(20 * 60_000));
    assert.equal(isDeviceStale(b, NOW), true);
    assert.equal(isDeviceStale(devices.find((d) => d.deviceId === 'D')!, NOW), false);
    assert.equal(devices.find((d) => d.deviceId === 'C')!.forgotten, true);
    const states = Object.fromEntries((k.states.docs as Array<Record<string, unknown>>).map((s) => [s.deviceId, s]));
    assert.equal(states.B.online, false);
    assert.equal(states.B.needsUpdate, 'them');
    assert.equal(states.B.name, 'Mini');
    assert.equal(states.C.linked, false);
    assert.equal(states.C.forgotten, true);
    assert.equal(states.D.online, true);
    assert.equal(states.D.needsUpdate, null);
    assert.deepEqual((k.cards.docs as unknown as WorkUnitDoc[]).map((u) => [u.unitId, u.deviceId]), [['u9', 'B'], ['old', 'C']]);
    // No master elsewhere: the person-level keys are empty; the settings say this device.
    assert.deepEqual(k.reminders.docs, []);
    assert.equal((k.settings.docs[0] as { masterDeviceId: string }).masterDeviceId, 'A');
    // No token anywhere in the feed.
    assert.ok(!JSON.stringify(Object.values(k)).includes('out-B'));
  } finally {
    t.done();
  }
});

test('feed: the master elsewhere — its person-level topics, with this device’s waiting writes laid over them', () => {
  const t = tempDataDir();
  try {
    writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'B', masterAt: ago(0) });
    writeLinks(t.dir, [{ deviceId: 'B', address: 'http://b' }]);
    writePeer(t.dir, 'B', {
      seenAt: ago(60 * 60_000),
      topics: {
        reminders: { r1: { uid: 'r1', text: 'old' } },
        briefingItems: { i1: { uid: 'i1', status: 'open' }, i2: { uid: 'i2', status: 'open' } },
        dailyLogs: { d1: { uid: 'd1' } },
      },
    });
    enqueueCall(t.dir, 'B', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'r1', doc: { uid: 'r1', text: 'new' } } }, NOW);
    enqueueCall(t.dir, 'B', { op: 'person.write', args: { coll: 'reminders', op: 'set', id: 'r2', doc: { uid: 'r2', text: 'made while away' } } }, NOW);
    // Archived long ago: falls out of the Briefing window.
    enqueueCall(t.dir, 'B', { op: 'person.write', args: { coll: 'briefingItems', op: 'set', id: 'i2', doc: { uid: 'i2', status: 'archived', archivedAt: '2020-01-01' } } }, NOW);
    const k = keysOf(peersFeedKeys(t.dir, 'A', NOW));
    assert.deepEqual(contentOf(k.reminders.docs, true), [{ uid: 'r1', text: 'new' }, { uid: 'r2', text: 'made while away' }]);
    assert.equal(k.reminders.overlaid, true);
    assert.deepEqual(k.briefingItems.docs.map((d) => d.uid), ['i1']);
    assert.deepEqual(k.dailyLogs.docs, [{ uid: 'd1' }]);
    assert.equal(k.dailyLogs.overlaid, false);
    const states = k.states.docs as Array<{ queued: number }>;
    assert.equal(states[0].queued, 3);
  } finally {
    t.done();
  }
});

test('PeersFeed: whole lists first, then deltas; whole again while calls wait; nothing when nothing changed', () => {
  const t = tempDataDir();
  try {
    writeLinks(t.dir, [{ deviceId: 'B', address: 'http://b' }]);
    writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'B' });
    writePeer(t.dir, 'B', { online: true, seenAt: ago(1_000), topics: { cards: { u1: { unitId: 'u1', title: 'one' } }, reminders: { r1: { uid: 'r1' } } } });
    const events: Array<[string, { key: string; docs?: unknown[]; set?: unknown[]; del?: string[] }]> = [];
    const feed = new PeersFeed(t.dir, 'A', (e, d) => events.push([e, d as never]), { now: () => NOW });
    feed.tick(true);
    const first = events.splice(0);
    assert.ok(first.every(([e]) => e === 'snap'));
    assert.ok(first.some(([, d]) => d.key === 'peers.cards'));
    // Nothing changed: nothing sent.
    assert.equal(feed.tick(false), false);
    feed.tick(true);
    assert.deepEqual(events.splice(0), []);
    // A card changes and one goes: one delta.
    writePeer(t.dir, 'B', { online: true, seenAt: ago(1_000), topics: { cards: { u2: { unitId: 'u2' } }, reminders: { r1: { uid: 'r1' } } } });
    feed.tick(false);
    const cards = events.filter(([, d]) => d.key === 'peers.cards');
    assert.deepEqual(cards, [['delta', { key: 'peers.cards', set: [{ unitId: 'u2', deviceId: 'B' }], del: ['u1'] }]]);
    events.length = 0;
    // A write waits for the master: the reminders go whole.
    enqueueCall(t.dir, 'B', { op: 'person.write', args: { coll: 'reminders', op: 'delete', id: 'r1' } }, NOW);
    feed.tick(false);
    const rem = events.filter(([, d]) => d.key === 'peers.reminders');
    assert.deepEqual(rem, [['snap', { key: 'peers.reminders', docs: [], idField: 'uid' }]]);
  } finally {
    t.done();
  }
});

test('peerBackupRuns: a finished run keeps its outcome; an unfinished one runs only while its device was heard from', () => {
  const t = tempDataDir();
  try {
    writePeer(t.dir, 'B', { seenAt: ago(60_000), topics: { backupRuns: { r1: { uid: 'r1', outcome: 'ok' }, r2: { uid: 'r2' } } } });
    writePeer(t.dir, 'C', { seenAt: ago(60 * 60_000), topics: { backupRuns: { r3: { uid: 'r3' } } } });
    const runs = Object.fromEntries(peerBackupRuns(t.dir, 'A', NOW).map((r) => [r.uid, [r.status, r.deviceId]]));
    assert.deepEqual(runs, { r1: ['ok', 'B'], r2: ['running', 'B'], r3: ['interrupted', 'C'] });
  } finally {
    t.done();
  }
});

test('Settings → Devices, the door line: neutral with no link; amber only when a Mac is linked and the door has a problem', () => {
  const door = (o: Partial<{ address: string | null; published: boolean; error: string | null; restart: boolean }> = {}) => ({ port: 4327, tailnetPort: 8460, address: null, published: false, error: null, updatedAt: '', ...o });
  // No Mac linked: the Tailscale reason is nothing to worry about.
  assert.equal(doorLineKind(door({ error: 'no device is linked yet: the door is published on the tailnet when you link one' }), false), 'no-link');
  assert.equal(doorLineKind(door({ address: 'https://x.ts.net:8460', published: true }), false), 'no-link');
  // A Mac is linked.
  assert.equal(doorLineKind(door({ address: 'https://x.ts.net:8460', published: true }), true), 'reachable');
  assert.equal(doorLineKind(door({ address: 'https://x.ts.net:8460', published: false, error: 'HTTPS is not enabled' }), true), 'unpublished');
  assert.equal(doorLineKind(door({ error: 'Tailscale is not running' }), true), 'no-address');
  assert.equal(doorLineKind(door({ error: 'the door could not open on port 4327: the port is taken by another program' }), true), 'no-address');
  // No door.json yet: neutral with no link (nothing needs the door), amber when a Mac is linked (the daemon is not running).
  assert.equal(doorLineKind(null, false), 'no-link');
  assert.equal(doorLineKind(null, true), 'daemon');
  // A new board with an old daemon: restart, with or without a link.
  assert.equal(doorLineKind(door({ restart: true }), false), 'restart');
  assert.equal(doorLineKind(door({ restart: true }), true), 'restart');
});

test('the feed says "restart" when the daemon runs (a fresh version-status.json) but door.json is missing or long unwritten; never when the daemon is not running or the door is fresh', () => {
  const t = tempDataDir();
  try {
    const status = join(t.dir, 'version-status.json');
    const touch = (file: string, at: number): void => utimesSync(file, new Date(at), new Date(at));
    const door = (updatedAt: string) => ({ v: 1, port: 4327, tailnetPort: 8460, address: null, published: false, error: null, updatedAt });
    const doorKey = (): Array<Record<string, unknown>> => keysOf(peersFeedKeys(t.dir, 'A', NOW)).door.docs as Array<Record<string, unknown>>;
    // No status file: no daemon known, no door.json: the door is "not open yet" (no door doc at all).
    assert.deepEqual(doorKey(), []);
    // The daemon is running (status rewritten a minute ago), no door.json: an older daemon.
    writeJson(status, { schemaVersion: 2 });
    touch(status, NOW - 60_000);
    assert.equal(doorKey()[0].restart, true);
    // door.json written 2 minutes ago: this daemon opened it, nothing to restart.
    writeJson(join(t.dir, 'door.json'), door(new Date(NOW - 120_000).toISOString()));
    assert.equal(doorKey()[0].restart, undefined);
    // door.json not rewritten for 30 minutes while the daemon runs: an older daemon's file.
    writeJson(join(t.dir, 'door.json'), door(new Date(NOW - 30 * 60_000).toISOString()));
    assert.equal(doorKey()[0].restart, true);
    // The daemon stopped (status 10 minutes old): that is "not running", not "restart".
    touch(status, NOW - 10 * 60_000);
    assert.equal(doorKey()[0].restart, undefined);
    writeJson(join(t.dir, 'door.json'), door(new Date(NOW - 30 * 60_000).toISOString()));
    rmSync(join(t.dir, 'door.json'));
    assert.deepEqual(doorKey(), []);
  } finally {
    t.done();
  }
});

test('a master that is neither this Mac nor linked, not even forgotten: the board says so, with the daemon’s own sentence', async () => {
  const state = (deviceId: string) => ({ deviceId });
  assert.equal(masterUnreachable(null, 'A', []), false);
  assert.equal(masterUnreachable('A', 'A', []), false);
  assert.equal(masterUnreachable('B', 'A', [state('B')]), false);
  assert.equal(masterUnreachable('B', 'A', [state('C'), state('B')]), false, 'a forgotten device has a state too');
  assert.equal(masterUnreachable('gone', 'A', [state('B')]), true);
  const daemon = await daemonPeerModule('../master-device');
  assert.equal(MASTER_UNREACHABLE_HINT, daemon.MASTER_UNREACHABLE_HINT);
  for (const [m, known] of [['B', ['B']], ['gone', ['B', 'C']], [null, []], ['A', []]] as const) {
    assert.equal(masterUnreachable(m, 'A', known.map(state)), daemon.masterUnreachable({ master: m, self: 'A', known }), String(m));
  }
});

test('E: overlayPersonWrites lays a queued patch over the row there: only its fields change, after a waiting set before it too; a patch for no row shows nothing; a null dueAt clears it', () => {
  const docs: Array<Record<string, unknown>> = [{ uid: 'a', text: 'a', done: false, dueAt: 'soon' }];
  const q = (args: Record<string, unknown>) => ({ op: 'person.write', args, createdAt: '' });
  const out = overlayPersonWrites(
    docs,
    [
      q({ coll: 'reminders', op: 'patch', id: 'a', doc: { done: true, updatedAt: 't1' } }),
      q({ coll: 'reminders', op: 'patch', id: 'a', doc: { dueAt: null, updatedAt: 't2' } }),
      q({ coll: 'reminders', op: 'set', id: 'n', doc: { uid: 'n', text: 'made while away' } }),
      q({ coll: 'reminders', op: 'patch', id: 'n', doc: { done: true } }),
      q({ coll: 'reminders', op: 'patch', id: 'ghost', doc: { done: true } }),
    ],
    'reminders',
    'uid',
    undefined,
    NOW,
  );
  assert.deepEqual(contentOf(out, true), [{ uid: 'a', text: 'a', done: true }, { uid: 'n', text: 'made while away', done: true }]);
});

test('D parity: the board’s overlayPersonWrites and the daemon’s overlayQueued (src/lib/person-rows.ts, loaded by path) give the same rows for the same copy and queue, field by field', async () => {
  const daemon = (await daemonPeerModule('../person-rows')) as { overlayQueued: (d: Array<Record<string, unknown>>, q: Array<{ op: string; args: Record<string, unknown>; createdAt?: string }>, coll: string, idField: string, nowMs: number) => Array<Record<string, unknown>> };
  const q = (args: Record<string, unknown>, op = 'person.write', createdAt = ago(500)) => ({ op, args, createdAt });
  // A row as a create stamps it: every field and its set time at `at` (a row with field times and no set time is hidden: section 37).
  const timed = (row: Record<string, unknown>, at: string, setAt = at): Record<string, unknown> => ({ ...row, fieldAt: { ...Object.fromEntries(Object.keys(row).filter((k) => k !== 'uid').map((k) => [k, at])), setAt }, updatedAt: at });
  const reminders: Array<Record<string, unknown>> = [
    { uid: 'a', kind: 'note', text: 'a', done: false, dueAt: 'soon', updatedAt: ago(5_000) },
    timed({ uid: 'b', kind: 'note', text: 'b' }, ago(4_000)),
    { uid: 'c', kind: 'custom', unitId: 'KAR-1', dueAt: 'soon', updatedAt: ago(3_000) },
    { uid: 'dead', kind: 'note', updatedAt: ago(2_000), deletedAt: ago(2_000) },
    // Made long ago, its text edited on the master 100 ms ago.
    timed({ uid: 'newer', kind: 'note', text: 'edited on the master' }, ago(100), ago(9_000)),
  ];
  const items: Array<Record<string, unknown>> = [
    { uid: 'i1', status: 'open', dueAt: 'x', updatedAt: ago(5_000) },
    timed({ uid: 'i2', status: 'open', dueAt: 'y', dueHistory: [{ at: ago(9_000), to: 'y', by: 'master' }] }, ago(4_000)),
  ];
  const cases: Array<[Array<Record<string, unknown>>, string, Array<ReturnType<typeof q>>]> = [
    [reminders, 'reminders', []],
    [reminders, 'reminders', [q({ coll: 'reminders', op: 'delete', id: 'a', updatedAt: 't' })]],
    [reminders, 'reminders', [q({ coll: 'reminders', op: 'patch', id: 'b', doc: { done: true, updatedAt: 't1' } }), q({ coll: 'reminders', op: 'patch', id: 'a', doc: { dueAt: null, updatedAt: ago(1_000) } })]],
    [reminders, 'reminders', [q({ coll: 'reminders', op: 'set', id: 'n', doc: { uid: 'n', kind: 'note', text: 'new' } }), q({ coll: 'reminders', op: 'patch', id: 'n', doc: { done: true } }), q({ coll: 'reminders', op: 'patch', id: 'ghost', doc: { done: true } })]],
    [reminders, 'reminders', [q({ coll: 'reminders', op: 'set', id: 'a', doc: { uid: 'a', kind: 'note', deletedAt: ago(10) } }), q({ coll: 'reminders', op: 'patch', id: 'dead', doc: { text: 'back?' } })]],
    [reminders, 'reminders', [q({ coll: 'reminders', op: 'delete', id: 'b' }), q({ coll: 'reminders', op: 'patch', id: 'b', doc: { text: 'x' } }, 'person.write', ago(400)), q({ coll: 'reminders', op: 'set', id: 'b', doc: { uid: 'b', kind: 'note', text: 'again' } }, 'person.write', ago(300))]],
    [reminders, 'reminders', [q({ coll: 'briefingItems', op: 'delete', id: 'a' }), q({ coll: 'reminders', op: 'delete', id: 'a' }, 'command.post'), q({ coll: 'reminders', op: 'set', id: 'a', doc: 'text' })]],
    // A queued patch older than the master's own later edit of the same field shows the master's; of another field, both.
    [reminders, 'reminders', [q({ coll: 'reminders', op: 'patch', id: 'newer', doc: { text: 'stale', done: true, fieldAt: { text: ago(200), done: ago(200) }, updatedAt: ago(200) } })]],
    [items, 'briefingItems', [q({ coll: 'briefingItems', op: 'patch', id: 'i1', doc: { status: 'archived', archivedAt: 't', resolution: 'done', archiveNote: null, updatedAt: 't1' } })]],
    [items, 'briefingItems', [q({ coll: 'briefingItems', op: 'patch', id: 'i2', doc: { dueAt: 'later', dueSetByYou: true, pushedCount: 1, dueHistory: [{ at: ago(600), to: 'later', by: 'you' }], updatedAt: ago(600) } }), q({ coll: 'briefingItems', op: 'set', id: 'i3', doc: { uid: 'i3', status: 'open' } })]],
  ];
  for (const [docs, coll, queue] of cases) {
    const mine = overlayPersonWrites(docs, queue, coll, 'uid', undefined, NOW);
    assert.deepEqual(mine, daemon.overlayQueued(docs, queue, coll, 'uid', NOW), `${coll} ${JSON.stringify(queue.map((x) => x.args))}`);
  }
  // The master's later edit of the text stands over the stale queued patch; the patch's done lands.
  const r = overlayPersonWrites(reminders, cases[7][2], 'reminders', 'uid', undefined, NOW).find((x) => x.uid === 'newer')!;
  assert.deepEqual([r.text, r.done], ['edited on the master', true]);
});
