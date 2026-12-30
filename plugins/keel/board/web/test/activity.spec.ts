// The Activity Log's Project column (lib/activity.ts rowProject): a backup run's own project, a master event's own project; a Briefing or Log-in / Log-off row's own project, a run from before it was stamped the old master project's; an event from before one master per project takes the selected project. Master events are filtered to the selected project.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { activityRows, briefingRunsOfProject, masterEventsOfProject, masterEventLabel, rowDevice, rowProject, type BackupRun } from '@/lib/activity';
import type { BriefingRunDoc, MasterEventDoc } from '@/lib/types';

const backup = (uid: string, projectId?: string): BackupRun =>
  ({ uid, projectId, startedAt: '2026-12-01T10:00:00Z', trigger: 'daily', scope: 'all', status: 'ok' }) as BackupRun;

test('Activity: a backup run names its own project, one from before projects none', () => {
  const rows = activityRows([backup('1', 'zeta-aaa111'), backup('2')], [], []);
  assert.deepEqual(rows.map((r) => rowProject(r, 'karma-ccc333')).sort(), [null, 'zeta-aaa111']);
});

test('Activity: a Master row with no project takes the fallback (the selected project)', () => {
  const events = [{ uid: 'm1', at: '2026-12-01T08:00:00Z', kind: 'start', reason: '', by: 'daemon' } as MasterEventDoc];
  const rows = activityRows([], [], events);
  assert.equal(rowProject(rows[0]!, 'karma-ccc333'), 'karma-ccc333');
  assert.equal(rowProject(rows[0]!, null), null);
});

const run = (uid: string, trigger: BriefingRunDoc['trigger'], projectId?: string | null): BriefingRunDoc =>
  ({ uid, trigger, startedAt: '2026-12-01T09:00:00Z', status: 'ok', ...(projectId === undefined ? {} : { projectId }) }) as unknown as BriefingRunDoc;

test('Activity: Briefing, Log-in and Log-off rows name the run’s own project; one with none is the old master project’s', () => {
  const rows = activityRows([], [run('a', 'schedule', 'zeta-aaa111'), run('b', 'log-in', 'zeta-aaa111'), run('c', 'log-off', 'zeta-aaa111'), run('d', 'schedule'), run('e', 'button', null)], []);
  const by = (uid: string) => rows.find((r) => r.key === `briefing:${uid}`)!;
  for (const u of ['a', 'b', 'c']) assert.equal(rowProject(by(u), 'karma-ccc333', 'karma-ccc333'), 'zeta-aaa111');
  for (const u of ['d', 'e']) assert.equal(rowProject(by(u), 'zeta-aaa111', 'karma-ccc333'), 'karma-ccc333');
  // No legacy project known: shown empty, never the selected project.
  assert.equal(rowProject(by('d'), 'zeta-aaa111', null), null);
});

test('Desk: the selected project’s briefing runs only; a run with no projectId is the old master project’s', () => {
  const runs = [run('a', 'schedule', 'zeta-aaa111'), run('b', 'schedule', 'karma-ccc333'), run('c', 'schedule')];
  assert.deepEqual(briefingRunsOfProject(runs, 'karma-ccc333', 'karma-ccc333').map((r) => r.uid), ['b', 'c']);
  assert.deepEqual(briefingRunsOfProject(runs, 'zeta-aaa111', 'karma-ccc333').map((r) => r.uid), ['a']);
  assert.deepEqual(briefingRunsOfProject(runs, 'zeta-aaa111', null).map((r) => r.uid), ['a']);
  assert.deepEqual(briefingRunsOfProject(runs, null, 'karma-ccc333'), []);
});

const ev = (uid: string, projectId?: string | null): MasterEventDoc =>
  ({ uid, at: '2026-12-01T08:00:00Z', kind: 'start', reason: '', by: 'daemon', ...(projectId === undefined ? {} : { projectId }) }) as MasterEventDoc;

test('Activity: a master event names its own project', () => {
  const rows = activityRows([], [], [ev('a', 'zeta-aaa111')]);
  assert.equal(rowProject(rows[0]!, 'karma-ccc333'), 'zeta-aaa111');
});

test('Activity: master events of the selected project; one with no projectId shows under every project; none selected = all', () => {
  const events = [ev('a', 'karma-ccc333'), ev('b', 'zeta-aaa111'), ev('c'), ev('d', null)];
  assert.deepEqual(masterEventsOfProject(events, 'karma-ccc333').map((e) => e.uid), ['a', 'c', 'd']);
  assert.deepEqual(masterEventsOfProject(events, 'zeta-aaa111').map((e) => e.uid), ['b', 'c', 'd']);
  assert.deepEqual(masterEventsOfProject(events, 'other-eee555').map((e) => e.uid), ['c', 'd']);
  assert.deepEqual(masterEventsOfProject(events, null).map((e) => e.uid), ['a', 'b', 'c', 'd']);
});

test('Activity: a plugin change is a Plugins row, with its device, whichever project is selected', () => {
  const e = { ...ev('p', 'zeta-aaa111'), kind: 'plugins', reason: 'added keel-browser', result: 'ok', deviceId: 'mac-b' } as MasterEventDoc;
  const [row] = activityRows([], [], masterEventsOfProject([e, ev('m', 'zeta-aaa111')], 'karma-ccc333'));
  assert.equal(row?.type, 'plugins');
  assert.equal(rowDevice(row!), 'mac-b');
  assert.equal(rowProject(row!, 'karma-ccc333'), 'zeta-aaa111');
  assert.equal(masterEventLabel(e), 'Plugin list');
});

test('Activity: the catch-up and stop requests are labelled', () => {
  assert.equal(masterEventLabel({ kind: 'request', trigger: 'catchup' }), 'Request · Catch-up');
  assert.equal(masterEventLabel({ kind: 'request', trigger: 'stop' }), 'Request · Stop');
  assert.equal(masterEventLabel({ kind: 'request', trigger: 'schedule', slot: '06:00' }), 'Request · Scheduled 06:00');
});

test('Activity: a catch-up briefing run is labelled and stays a Briefing row', async () => {
  const { briefingTriggerLabel, briefingType } = await import('@/lib/activity');
  const run = { trigger: 'catchup', slot: null } as unknown as BriefingRunDoc;
  assert.equal(briefingTriggerLabel(run), 'Catch-up');
  assert.equal(briefingType(run), 'briefing');
});
