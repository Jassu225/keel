// Settings → Devices request parsing (lib/devicesdb.ts parseChanges): the master project change.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DevicesError, parseChanges } from '@/lib/devicesdb';

test('masterProject: a project id, or null for automatic; it needs no deviceId', () => {
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterProject', projectId: 'karma-ccc333' }] }), [{ action: 'masterProject', projectId: 'karma-ccc333' }]);
  assert.deepEqual(parseChanges({ changes: [{ action: 'masterProject', projectId: null }] }), [{ action: 'masterProject', projectId: null }]);
});

test('masterProject: anything else than a project id or null is a 400', () => {
  for (const projectId of [undefined, '', 'Not An Id', 'a/b', 5]) {
    assert.throws(
      () => parseChanges({ changes: [{ action: 'masterProject', projectId }] }),
      (e: unknown) => e instanceof DevicesError && e.status === 400,
      String(projectId),
    );
  }
});

test('masterProject can ride with a device change in one request', () => {
  const list = parseChanges({ changes: [{ action: 'master', deviceId: 'dev-a' }, { action: 'masterProject', projectId: 'zeta-aaa111' }] });
  assert.deepEqual(list.map((c) => c.action), ['master', 'masterProject']);
});
