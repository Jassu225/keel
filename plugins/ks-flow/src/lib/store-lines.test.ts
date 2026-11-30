// The `devices:` line of `ks-flow status`: the sentence about the old shared
// layout is Firestore's; on PocketBase, before the daemon's first heartbeat, it
// says the device record is not there yet.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { devicesLine } from './store-lines.js';

const base = { deviceCount: null, masterDeviceId: null, self: 'dev-a' };

test('PocketBase before the first heartbeat never mentions the old shared layout', () => {
  const line = devicesLine({ ...base, firestore: false, setUp: false });
  assert.doesNotMatch(line, /old shared layout|copied|copies/);
  assert.match(line, /record is not in the store yet/);
  assert.match(line, /first heartbeat/);
});

test('Firestore before the copy keeps its sentence about the old shared layout', () => {
  assert.match(devicesLine({ ...base, firestore: true, setUp: false }), /not copied yet .* old shared layout/);
});

test('set up: the count and the master, the same on both stores', () => {
  for (const firestore of [true, false]) {
    assert.equal(devicesLine({ firestore, setUp: true, deviceCount: 2, masterDeviceId: 'dev-a', self: 'dev-a' }), '  devices: set up, 2 device(s) (master device dev-a, this one)');
    assert.equal(devicesLine({ firestore, setUp: true, deviceCount: null, masterDeviceId: 'dev-b', self: 'dev-a' }), '  devices: set up (master device dev-b)');
  }
});
