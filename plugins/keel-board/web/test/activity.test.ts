// The Activity Log's Project column (lib/activity.ts rowProject): a backup run's own project; Briefing, Log-in / Log-off and Master rows are the master project's.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { activityRows, rowProject, type BackupRun } from '@/lib/activity';
import type { BriefingRunDoc, MasterEventDoc } from '@/lib/types';

const backup = (uid: string, projectId?: string): BackupRun =>
  ({ uid, projectId, startedAt: '2026-12-01T10:00:00Z', trigger: 'daily', scope: 'all', status: 'ok' }) as BackupRun;

test('Activity: a backup run names its own project, one from before projects none', () => {
  const rows = activityRows([backup('1', 'zeta-aaa111'), backup('2')], [], []);
  assert.deepEqual(rows.map((r) => rowProject(r, 'karma-ccc333')).sort(), [null, 'zeta-aaa111']);
});

test('Activity: Briefing, Log-in, Log-off and Master rows are the master project’s', () => {
  const runs = (['schedule', 'log-in', 'log-off'] as const).map((trigger, i) => ({ uid: `r${i}`, trigger, startedAt: '2026-12-01T09:00:00Z', status: 'ok' }) as unknown as BriefingRunDoc);
  const events = [{ uid: 'm1', at: '2026-12-01T08:00:00Z', kind: 'start', reason: '', by: 'daemon' } as MasterEventDoc];
  const rows = activityRows([], runs, events);
  assert.equal(rows.length, 4);
  for (const r of rows) assert.equal(rowProject(r, 'karma-ccc333'), 'karma-ccc333');
  for (const r of rows) assert.equal(rowProject(r, null), null);
});
