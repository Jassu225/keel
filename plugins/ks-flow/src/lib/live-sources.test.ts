import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { liveSources, MASTER_LINK_LISTENERS, MASTER_LISTENERS, MASTER_OWN_LISTENERS, masterListenerWanted } from './live-sources.js';
import { LiveMirror } from './live-mirror.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');

function seeded(): MemoryDocDb {
  return new MemoryDocDb({
    'meta/settings': { masterDeviceId: 'dev-a' },
    'devices/dev-a': { defaultName: 'A', name: 'Studio', label: 'B' },
    'devices/dev-b': { defaultName: 'B' },
    'workUnits/KAR-1': { unitId: 'KAR-1', deviceId: 'dev-a' },
    'reminders/r1': { uid: 'r1', kind: 'note' },
    'briefingItems/i1': { uid: 'i1', status: 'open', archivedAt: null },
    'briefingItems/i2': { uid: 'i2', status: 'archived', archivedAt: '2026-11-16T00:00:00Z' },
    'briefingItems/i3': { uid: 'i3', status: 'archived', archivedAt: '2026-08-01T00:00:00Z' },
    'briefingRuns/b1': { uid: 'b1', startedAt: '2026-11-16T00:00:00Z' },
    'briefingRuns/b2': { uid: 'b2', startedAt: '2026-11-17T00:00:00Z' },
    'dailyLogs/2026-11-16': { uid: '2026-11-16', date: '2026-11-16' },
    'backupRuns/old': { uid: 'old', startedAt: '2026-11-01T00:00:00Z', deviceId: 'dev-a' },
    'backupRuns/new': { uid: 'new', startedAt: '2026-11-16T00:00:00Z' },
    'backupRuns/theirs': { uid: 'theirs', startedAt: '2026-11-17T00:00:00Z', deviceId: 'dev-b' },
    'backupUnits/u1': { identifier: 'KAR-1', deviceId: 'dev-a' },
    'backupUnits/u2': { identifier: 'KAR-2', deviceId: 'dev-b' },
  });
}

function first<T>(spec: { attach: (d: (v: T) => void, e: (err: Error) => void) => () => void }): T {
  let got: T | undefined;
  let called = false;
  const stop = spec.attach(
    (v) => {
      if (!called) got = v;
      called = true;
    },
    () => {},
  );
  stop();
  assert.ok(called);
  return got as T;
}

test('liveSources: null where the store cannot listen', () => {
  assert.equal(liveSources(undefined, 'dev-a'), null);
});

test('liveSources: each listener sees what its job reads, and only this device’s own rows', () => {
  const db = seeded();
  const src = liveSources(db, 'dev-a', () => NOW)!;
  const self = first(src.self);
  assert.equal(self?.deviceId, 'dev-a');
  assert.equal(self?.name, 'Studio');
  assert.equal(first(liveSources(db, 'dev-new', () => NOW)!.self), null, 'no row yet');
  assert.deepEqual(first(src.reminders).map((r) => r.uid), ['r1']);
  assert.deepEqual(first(src.openItems).map((i) => i.uid), ['i1'], 'only open items');
  assert.deepEqual(first(src.recentItems).map((i) => i.uid), ['i2'], 'archived in the last 60 days');
  assert.deepEqual(first(src.briefingRuns).map((r) => r.uid), ['b2', 'b1'], 'newest first');
  assert.deepEqual(first(src.dailyLogs).map((r) => r.uid), ['2026-11-16']);
  assert.deepEqual(first(src.backupRuns).map((r) => r.uid), ['new', 'old'], "newest first; another device's run left out");
  assert.deepEqual(first(src.backupUnits).map((u) => u.uid), ['u1'], 'uid from the doc id; own only');
  for (const name of MASTER_LISTENERS) assert.ok(name in src, name);
  // Nothing of another device is listened to any more.
  for (const gone of ['settings', 'devices', 'foreignCards', 'masterRequests', 'deviceCommands']) assert.equal(gone in src, false, gone);
});

test('masterListenerWanted: the master’s own listeners need no link; the three that only feed other devices need one', () => {
  assert.deepEqual([...MASTER_OWN_LISTENERS, ...MASTER_LINK_LISTENERS], [...MASTER_LISTENERS]);
  for (const n of MASTER_OWN_LISTENERS) {
    assert.equal(masterListenerWanted(n, { master: true, linked: false }), true, `${n} runs on a master with no link`);
    assert.equal(masterListenerWanted(n, { master: true, linked: true }), true);
    assert.equal(masterListenerWanted(n, { master: false, linked: true }), false);
  }
  for (const n of MASTER_LINK_LISTENERS) {
    assert.equal(masterListenerWanted(n, { master: true, linked: false }), false, `${n} does not run with no link`);
    assert.equal(masterListenerWanted(n, { master: true, linked: true }), true);
    assert.equal(masterListenerWanted(n, { master: false, linked: true }), false);
    assert.equal(masterListenerWanted(n, { master: false, linked: false }), false);
  }
});

test('on a Mac with no link only the reminders and open items are followed; the first link starts the other three, the last one stops them', () => {
  const db = seeded();
  const src = liveSources(db, 'dev-a');
  assert.ok(src);
  const mirror = new LiveMirror({});
  for (const name of MASTER_LISTENERS) mirror.add((src as unknown as Record<string, Parameters<LiveMirror['add']>[0]>)[name], false);
  const sync = (linked: boolean): string[] => {
    for (const name of MASTER_LISTENERS) mirror.want(name, masterListenerWanted(name, { master: true, linked }));
    mirror.ensure();
    return mirror.status().filter((s) => s.state !== 'off').map((s) => s.name).sort();
  };
  try {
    assert.deepEqual(sync(false), ['openItems', 'reminders']);
    assert.deepEqual(sync(true), ['briefingRuns', 'dailyLogs', 'openItems', 'recentItems', 'reminders']);
    assert.deepEqual(sync(false), ['openItems', 'reminders']);
  } finally {
    mirror.stopAll();
  }
});
