// The header banner's read-only notice while the one-time project move is pending (lib/versioning.ts versionNotices).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { NEEDS_PROJECT_MOVE_MESSAGE, versionNotices } from '@/lib/versioning';
import type { VersionStatus } from '@/lib/types';

const local = (extra: Partial<VersionStatus>): VersionStatus =>
  ({ deviceId: 'A', deviceName: 'A', version: '0.11.0', schemaVersion: 2, dev: false, devReason: null, mode: 'marketplace', storeVersion: '0.11.0', storeSchemaVersion: 1, versionBehind: false, schemaBehind: false, readOnly: false, update: null, updatedAt: '', ...extra }) as VersionStatus;

test('read-only waiting for the project move: a red self-project-move notice, not an update hint', () => {
  const n = versionNotices({ devices: [], settings: null, self: 'A', local: local({ readOnly: true, needsProjectMove: true, readOnlyWhy: 'needs-project-move' }) });
  assert.equal(n.length, 1);
  assert.equal(n[0].key, 'self-project-move');
  assert.equal(n[0].tone, 'red');
  assert.equal(n[0].text, NEEDS_PROJECT_MOVE_MESSAGE);
  assert.match(n[0].text, /keel-board migrate-projects/);
});

test('read-only because behind on the data format is a different, red notice', () => {
  const n = versionNotices({ devices: [], settings: null, self: 'A', local: local({ readOnly: true, schemaBehind: true, schemaVersion: 1, storeSchemaVersion: 2 }) });
  assert.equal(n[0].key, 'self-schema');
});

test('nothing while writable and current', () => {
  assert.deepEqual(versionNotices({ devices: [], settings: null, self: 'A', local: local({}) }), []);
});

test('read-only while the daemon starts (settings-unread): an amber starting notice, not "behind on the data format"', () => {
  const n = versionNotices({ devices: [], settings: null, self: 'A', local: local({ readOnly: true, readOnlyWhy: 'settings-unread', storeSchemaVersion: 0 }) });
  assert.deepEqual(n.map((x) => [x.key, x.tone]), [['self-starting', 'amber']]);
  assert.match(n[0].text, /has not reached the store's settings yet; your changes wait/);
  assert.doesNotMatch(n[0].text, /few seconds/);
});
