// Each project's own settings (lib/projectsettings.ts) and their mirror
// between meta/settings and board-settings.json (lib/sharedsettings.ts).
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { projectAgent, projectBlock, removeCommandFor, seedEntry, seedPatch } from './projectsettings.js';
import { reconcile } from './sharedsettings.js';
import type { SettingsDoc } from './db/types.js';

const top = {
  gcsArchive: { enabled: true, bucket: 'b1', prefix: 'p' },
  reminders: { enabled: true, stopIntervalMin: 5 },
  transcriptBackup: { enabled: true, hour: 23, minute: 45 },
  briefing: { enabled: true, schedule: ['06:00'], names: ['Jaswanth'], halfTime: ['U1'] },
};

test('projectBlock: the project\'s own block, else the top-level one; no project: the top-level one', () => {
  const s = { ...top, projectSettings: { 'a-1': { gcsArchive: { enabled: false, bucket: 'b2' } } } };
  assert.deepEqual(projectBlock(s, 'a-1', 'gcsArchive'), { enabled: false, bucket: 'b2' });
  assert.deepEqual(projectBlock(s, 'b-2', 'gcsArchive'), top.gcsArchive);
  assert.deepEqual(projectBlock(s, 'a-1', 'reminders'), top.reminders);
  assert.deepEqual(projectBlock(s, null, 'gcsArchive'), top.gcsArchive);
});

test('projectBlock: briefing takes the project\'s enabled and schedule over the global names and halfTime', () => {
  const s = { ...top, projectSettings: { 'a-1': { briefing: { enabled: false, schedule: ['09:00'], names: ['ignored'] } } } };
  assert.deepEqual(projectBlock(s, 'a-1', 'briefing'), { enabled: false, schedule: ['09:00'], names: ['Jaswanth'], halfTime: ['U1'] });
});

test('removeCommandFor: this device\'s command for the project, else the old single one', () => {
  const f = { removeCommand: 'old {{path}}', removeCommands: { 'a-1': 'mine {{path}}', 'b-2': '' } };
  assert.equal(removeCommandFor(f, 'a-1'), 'mine {{path}}');
  assert.equal(removeCommandFor(f, 'b-2'), ''); // set empty on purpose: the default
  assert.equal(removeCommandFor(f, 'c-3'), 'old {{path}}');
  assert.equal(removeCommandFor({}, 'a-1'), '');
});

test('seed: a copy of today\'s blocks (briefing: enabled and schedule only), only for projects without an entry', () => {
  assert.deepEqual(seedEntry(top), {
    gcsArchive: top.gcsArchive,
    reminders: top.reminders,
    transcriptBackup: top.transcriptBackup,
    briefing: { enabled: true, schedule: ['06:00'] },
  });
  const s = { ...top, projectSettings: { 'a-1': { reminders: { enabled: false } } } };
  assert.deepEqual(Object.keys(seedPatch(s, ['a-1', 'b-2', 'b-2'])!.projectSettings), ['b-2']);
  assert.equal(seedPatch(s, ['a-1']), null);
});

const store = (projectSettings: SettingsDoc['projectSettings']): SettingsDoc =>
  ({ masterDeviceId: 'd', sharedUpdatedAt: 'T1', projectSettings }) as SettingsDoc;

test('reconcile: each project by its own stamp — the store\'s newer entry lands, the file\'s newer one is pushed', () => {
  const file = {
    sharedUpdatedAt: 'T1',
    masterDeviceId: 'd',
    projectSettings: {
      'a-1': { reminders: { enabled: false }, updatedAt: '2026-12-08T10:00:00Z' }, // saved here, newer
      'b-2': { reminders: { enabled: true }, updatedAt: '2026-12-08T09:00:00Z' },
    },
  };
  const r = reconcile(
    file,
    store({
      'a-1': { reminders: { enabled: true }, updatedAt: '2026-12-08T09:30:00Z' },
      'b-2': { reminders: { enabled: false }, updatedAt: '2026-12-08T09:45:00Z' }, // saved on the other device, newer
    }),
    { pendingStoreWrite: false },
  );
  assert.deepEqual((r.file!.projectSettings as Record<string, unknown>)['b-2'], { reminders: { enabled: false }, updatedAt: '2026-12-08T09:45:00Z' });
  assert.deepEqual((r.file!.projectSettings as Record<string, unknown>)['a-1'], file.projectSettings['a-1']);
  assert.deepEqual(r.storePatch, { projectSettings: { 'a-1': file.projectSettings['a-1'] } });
});

test('reconcile: a project entry only the store has is mirrored; a newer local one waits while a write is queued', () => {
  const r1 = reconcile({ sharedUpdatedAt: 'T1', masterDeviceId: 'd' }, store({ 'a-1': { gcsArchive: { enabled: true } } }), { pendingStoreWrite: false });
  assert.deepEqual(r1.file!.projectSettings, { 'a-1': { gcsArchive: { enabled: true } } });
  assert.equal(r1.storePatch, null);
  const r2 = reconcile(
    { sharedUpdatedAt: 'T1', masterDeviceId: 'd', projectSettings: { 'a-1': { updatedAt: 'Z9' } } },
    store({ 'a-1': { updatedAt: 'Z1' } }),
    { pendingStoreWrite: true },
  );
  assert.equal(r2.storePatch, null);
  assert.equal(r2.file, null);
});

test('agent: a plain string beside the blocks; a new project is seeded without one; a project that has one keeps it', () => {
  assert.equal(projectAgent({ projectSettings: { 'a-1': { agent: 'codex' } } }, 'a-1'), 'codex');
  for (const s of [{}, { projectSettings: { 'a-1': {} } }, { projectSettings: { 'a-1': { agent: 5 } } }, { projectSettings: { 'a-1': { agent: '' } } }]) assert.equal(projectAgent(s, 'a-1'), undefined);
  assert.equal(projectAgent({ projectSettings: { 'a-1': { agent: 'codex' } } }, null), undefined);
  assert.equal('agent' in seedEntry({ ...top, agent: 'codex' }), false, 'a top-level agent is never copied into a seed');
  assert.equal('agent' in (seedPatch(top, ['a-1'])!.projectSettings['a-1']), false);
  assert.equal(seedPatch({ ...top, projectSettings: { 'a-1': { agent: 'codex' } } }, ['a-1']), null, 'an entry with only an agent is an entry');
});

test('reconcile: the agent travels with its entry — the store\'s lands in the file, a newer local one is pushed, other blocks stay', () => {
  const r1 = reconcile(
    { sharedUpdatedAt: 'T1', masterDeviceId: 'd', projectSettings: { 'a-1': { reminders: { enabled: true }, updatedAt: '2026-12-08T09:00:00Z' } } },
    store({ 'a-1': { reminders: { enabled: true }, agent: 'codex', updatedAt: '2026-12-08T10:00:00Z' } }),
    { pendingStoreWrite: false },
  );
  assert.deepEqual((r1.file!.projectSettings as Record<string, unknown>)['a-1'], { reminders: { enabled: true }, agent: 'codex', updatedAt: '2026-12-08T10:00:00Z' });
  const local = { reminders: { enabled: false }, agent: 'claude', updatedAt: '2026-12-08T11:00:00Z' };
  const r2 = reconcile(
    { sharedUpdatedAt: 'T1', masterDeviceId: 'd', projectSettings: { 'a-1': local } },
    store({ 'a-1': { reminders: { enabled: true }, agent: 'codex', updatedAt: '2026-12-08T10:00:00Z' } }),
    { pendingStoreWrite: false },
  );
  assert.deepEqual(r2.storePatch, { projectSettings: { 'a-1': local } });
  assert.equal(r2.file, null);
});

test('the board\'s copy (web/lib/projectSettings.ts) has the same code as this one', () => {
  const body = (rel: string): string =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/^(\/\/.*\n)+/, '');
  assert.equal(body('../../web/lib/projectSettings.ts'), body('./projectsettings.ts'));
});
