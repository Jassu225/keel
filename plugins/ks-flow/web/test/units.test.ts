// A unit (work that did not come from a tracker): Done by its phases, in the Tickets lane (lib/units.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isDone, isUnitDone, laneOf } from '@/lib/units';
import type { WorkUnitDoc } from '@/lib/types';

const ph = (...statuses: string[]): NonNullable<WorkUnitDoc['phases']> => statuses.map((status, i) => ({ number: i + 1, name: `p${i + 1}`, status }));
const unit = (phases: WorkUnitDoc['phases'], extra: Partial<WorkUnitDoc> = {}): WorkUnitDoc =>
  ({ type: 'unit', linearStatus: null, phases, ...extra }) as WorkUnitDoc;

test('a unit is Done when every phase is complete', () => {
  assert.equal(isUnitDone(unit(ph('COMPLETED', 'COMPLETED', 'COMPLETED', 'COMPLETED'))), true);
  assert.equal(isDone(unit(ph('COMPLETED', 'COMPLETED'))), true);
});

test('one phase still open (or revisited) and it is not Done', () => {
  assert.equal(isDone(unit(ph('COMPLETED', 'IN_PROGRESS'))), false);
  assert.equal(isDone(unit(ph('COMPLETED', 'NOT_STARTED'))), false);
  assert.equal(isDone(unit(ph('COMPLETED', 'REVISITING'))), false);
  assert.equal(isDone(unit(ph('COMPLETED', 'INVALIDATED'))), false);
});

test('skipped phases do not hold it up, but all-skipped or no phases is not Done', () => {
  assert.equal(isDone(unit(ph('COMPLETED', 'SKIPPED', 'COMPLETED'))), true);
  assert.equal(isDone(unit(ph('SKIPPED', 'SKIPPED'))), false);
  assert.equal(isDone(unit([])), false);
  assert.equal(isDone(unit(undefined)), false);
});

test('a unit ignores Linear fields; a ticket still goes by them', () => {
  assert.equal(isDone(unit(ph('IN_PROGRESS'), { linearStatus: 'Done', linearStatusType: 'completed' })), false);
  assert.equal(isDone({ type: 'ticket', phases: ph('IN_PROGRESS'), linearStatus: 'Done', linearStatusType: null }), true);
  assert.equal(isDone({ type: 'ticket', phases: ph('COMPLETED'), linearStatus: 'In Progress', linearStatusType: 'started' }), false);
  assert.equal(isDone({ type: 'project', phases: [], linearStatus: null, linearStatusType: 'canceled' }), true);
});

test('lanes: a unit sits in the Tickets lane; there is no unit lane', () => {
  assert.equal(laneOf({ type: 'ticket' }), 'ticket');
  assert.equal(laneOf({ type: 'unit' }), 'ticket');
  assert.equal(laneOf({ type: 'project' }), 'project');
});
