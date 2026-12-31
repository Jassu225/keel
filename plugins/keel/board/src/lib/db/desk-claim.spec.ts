// The Firestore provider's claimDeskRefs, over the board tests' fake Firestore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('claimDeskRefs: writers racing on one card get different references and one card number; an item with one, or not in the store, takes nothing', async () => {
  process.env.KEEL_BOARD_DATA = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-claim-'));
  Object.assign(process.env, { DB_PROVIDER: 'firestore', FIRESTORE_MODE: 'emulator', FIREBASE_PROJECT_ID: 'fake', KEEL_TRY: '' });
  const { Firestore } = await import('firebase-admin/firestore');
  const { FakeFirestore } = await import('../../../web/test/fakeFirestore.js');
  const { loadConfig } = await import('../config.js');
  const { createProvider } = await import('./index.js');
  const fake = new FakeFirestore();
  fake.install(Firestore.prototype);
  const store = createProvider(loadConfig()).briefing();
  assert.ok(store.claimDeskRefs);
  fake.set('projects/kar', { uid: 'kar', unitPrefix: 'KS', nextDesk: 3 });
  for (const u of ['a', 'b', 'c']) fake.set(`briefingItems/${u}`, { uid: u, key: u, groupKey: 'g', projectId: 'kar', receivedAt: '2026-12-01' });
  fake.set('briefingItems/other', { uid: 'other', key: 'other', groupKey: 'g', projectId: 'aw', ref: 'AW-D9.8', groupRef: 'AW-D9' });
  const card = { counterProject: 'kar', prefix: 'KS', atLeast: 1 };
  const got = await Promise.all(['a', 'b', 'c'].map((u) => store.claimDeskRefs!('any', u, card)));
  assert.deepEqual(got.map((r) => r!.ref).sort(), ['KS-D3.1', 'KS-D3.2', 'KS-D3.3']);
  assert.ok(fake.retries > 0, 'they did race');
  assert.equal(await store.claimDeskRefs!('any', 'a', card), null);
  assert.equal(await store.claimDeskRefs!('any', 'queued', card), null);
  assert.equal(fake.docs.get('projects/kar')!.nextDesk, 4);
  assert.equal(fake.docs.get('briefingItems/b')!.groupKey, 'g', 'the rest of the item stays');
});
