// The store's copy of the shared settings (lib/settings-store.ts): what is
// written, when, and what a file that lost its blocks gets back. In-memory
// stores and throwaway folders only.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createMemoryProvider } from './db/providers/memory.js';
import type { SettingsDoc } from './db/types.js';
import { hasNoBlocks, restoreFromStore, sharedPatch, sharedSig } from './settings-store.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const BLOCKS = { briefing: { enabled: true, schedule: ['06:00'] }, notes: { enabled: true }, reminders: { enabled: true }, gcsArchive: { enabled: true, bucket: 'b' }, transcriptBackup: { enabled: true } };
const AT = '2026-11-28T10:00:00.000Z';

test('sharedPatch: the five blocks and sharedUpdatedAt, a missing block as null; nothing else of the file', () => {
  const p = sharedPatch({ ...BLOCKS, sharedUpdatedAt: AT, masterDeviceId: 'dev-b', masterAt: AT, removeCommand: 'x', notes: undefined });
  assert.deepEqual(Object.keys(p).sort(), ['briefing', 'gcsArchive', 'notes', 'reminders', 'sharedUpdatedAt', 'transcriptBackup']);
  assert.equal(p.notes, null);
  assert.equal(p.sharedUpdatedAt, AT);
  assert.equal('masterDeviceId' in p, false);
  assert.equal('removeCommand' in p, false);
});

test('sharedSig changes exactly with the blocks or sharedUpdatedAt, not with key order or other fields', () => {
  const a = sharedSig({ ...BLOCKS, sharedUpdatedAt: AT });
  assert.equal(sharedSig({ sharedUpdatedAt: AT, transcriptBackup: BLOCKS.transcriptBackup, briefing: { schedule: ['06:00'], enabled: true }, notes: BLOCKS.notes, reminders: BLOCKS.reminders, gcsArchive: BLOCKS.gcsArchive, masterDeviceId: 'x' }), a);
  assert.notEqual(sharedSig({ ...BLOCKS, briefing: { enabled: false }, sharedUpdatedAt: AT }), a);
  assert.notEqual(sharedSig({ ...BLOCKS, sharedUpdatedAt: '2026-11-29T00:00:00.000Z' }), a);
  assert.notEqual(sharedSig({ ...BLOCKS, notes: undefined, sharedUpdatedAt: AT }), a);
});

test('restoreFromStore: a file with none of the five blocks gets the store’s, never masterDeviceId; a file with any is left alone', () => {
  const store = { ...BLOCKS, masterDeviceId: 'dev-old', sharedUpdatedAt: AT } as unknown as SettingsDoc;
  const lost = restoreFromStore({ masterDeviceId: 'dev-b', masterAt: AT, removeCommand: 'rm' }, store);
  assert.deepEqual(lost, { masterDeviceId: 'dev-b', masterAt: AT, removeCommand: 'rm', ...BLOCKS, sharedUpdatedAt: AT });
  assert.equal(restoreFromStore({}, store)?.masterDeviceId, undefined, 'the store’s master is not restored');
  assert.equal(restoreFromStore({ notes: { enabled: false } }, store), null, 'a file that has one block is the person’s');
  assert.equal(restoreFromStore({}, null), null);
  assert.equal(restoreFromStore({}, { masterDeviceId: 'dev-a' } as SettingsDoc), null, 'the store has none either');
  assert.equal(hasNoBlocks({ masterDeviceId: 'x' }), true);
  assert.equal(hasNoBlocks({ briefing: {} }), false);
});

test('mergeSettings on a store: the blocks land in meta/settings, only the given fields change, a null clears a block', async () => {
  const store = createMemoryProvider().devices();
  await store.createSettings({ masterDeviceId: 'dev-a', schemaVersion: 2, version: '0.10.0' } as SettingsDoc);
  await store.mergeSettings(sharedPatch({ ...BLOCKS, sharedUpdatedAt: AT }));
  const got = (await store.getSettings()) as unknown as Record<string, unknown>;
  assert.deepEqual(got.briefing, BLOCKS.briefing);
  assert.equal(got.sharedUpdatedAt, AT);
  assert.equal(got.masterDeviceId, 'dev-a', 'the rest of the doc is left');
  assert.equal(got.schemaVersion, 2);
  await store.mergeSettings(sharedPatch({ ...BLOCKS, notes: undefined, sharedUpdatedAt: AT }));
  assert.equal(((await store.getSettings()) as unknown as Record<string, unknown>).notes, null);
  // It creates meta/settings when there is none.
  const fresh = createMemoryProvider().devices();
  await fresh.mergeSettings(sharedPatch({ ...BLOCKS, sharedUpdatedAt: AT }));
  assert.deepEqual(((await fresh.getSettings()) as unknown as Record<string, unknown>).gcsArchive, BLOCKS.gcsArchive);
});

test('a lost data folder: the file is written from the store at start, and what the board saves goes back into the store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-settings-'));
  made.push(dir);
  const store = createMemoryProvider().devices();
  // 1. The file is saved: the daemon writes its blocks to the store.
  writeBoardSettings(dir, { ...BLOCKS, sharedUpdatedAt: AT, masterDeviceId: 'dev-a' });
  await store.mergeSettings(sharedPatch(readBoardSettings(dir)));
  // 2. The data folder is lost and comes back empty (a master is chosen again by the person, not restored).
  rmSync(join(dir, 'board-settings.json'));
  assert.deepEqual(readBoardSettings(dir), {});
  const next = restoreFromStore(readBoardSettings(dir), await store.getSettings());
  assert.ok(next);
  writeBoardSettings(dir, next);
  const back = readBoardSettings(dir);
  assert.deepEqual(back.gcsArchive, BLOCKS.gcsArchive);
  assert.equal(back.sharedUpdatedAt, AT);
  assert.equal(back.masterDeviceId, undefined);
  // 3. The signature of the restored file is the store's: nothing is written again.
  assert.equal(sharedSig(back), sharedSig((await store.getSettings()) as unknown as Record<string, unknown>));
});
