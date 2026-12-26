import { test } from 'node:test';
import assert from 'node:assert/strict';
import { announcePatch, marketplaceVersions, newerAnnounced } from './release-announce.js';

test('marketplaceVersions reads name → version', () => {
  const json = JSON.stringify({ plugins: [{ name: 'keel', version: '1.2.2' }, { name: 'keel-board', version: '0.4.1' }, { name: 'x' }] });
  assert.deepEqual(marketplaceVersions(json), { keel: '1.2.2', 'keel-board': '0.4.1' });
  assert.deepEqual(marketplaceVersions('not json'), {});
});

test('announcePatch only goes up', () => {
  assert.deepEqual(announcePatch(null, { keel: '1.2.2' }), { keel: '1.2.2' });
  assert.equal(announcePatch({ keel: '1.2.2' }, { keel: '1.2.2' }), null, 'same: nothing');
  assert.equal(announcePatch({ keel: '1.2.10' }, { keel: '1.2.9' }), null, 'lower: nothing');
  assert.deepEqual(announcePatch({ keel: '1.2.1', 'keel-board': '0.4.1' }, { keel: '1.2.2', 'keel-board': '0.4.0' }), {
    keel: '1.2.2',
    'keel-board': '0.4.1',
  });
});

test('newerAnnounced compares with the installed versions', () => {
  const ann = { keel: '1.2.2', 'keel-board': '0.4.1', 'keel-master': '0.2.0' };
  assert.deepEqual(newerAnnounced(ann, { keel: '1.2.1', 'keel-board': '0.4.1', 'keel-master': null }), [
    { plugin: 'keel', installed: '1.2.1', announced: '1.2.2' },
  ]);
  assert.deepEqual(newerAnnounced(null, { keel: '1.0.0' }), []);
});

test('newerAnnounced: a leftover keel-board entry never makes this Mac behind, lower or higher', () => {
  // keel-board's version here is keel's (board/'s manifest); the store's old entry is what was left of the plugin.
  for (const old of ['0.53.1', '2.99.0', 'not-a-version']) {
    assert.deepEqual(newerAnnounced({ keel: '2.54.0', 'keel-board': old }, { keel: '2.54.0', 'keel-board': '2.54.0' }), [], old);
  }
  assert.deepEqual(newerAnnounced({ keel: '2.55.0', 'keel-board': '0.53.1' }, { keel: '2.54.0', 'keel-board': '2.54.0' }), [
    { plugin: 'keel', installed: '2.54.0', announced: '2.55.0' },
  ]);
});
