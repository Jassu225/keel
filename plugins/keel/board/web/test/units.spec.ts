// A unit (work that did not come from a tracker): Done by its last phase, in the Tickets lane (lib/units.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { isDone, isUnitDone, laneOf } from '@/lib/units';
import type { WorkUnitDoc } from '@/lib/types';

/** Phases as state.yaml lists them: [number, status] pairs. */
const ph = (...p: [number, string][]): NonNullable<WorkUnitDoc['phases']> => p.map(([number, status]) => ({ number, name: `p${number}`, status }));
const unit = (phases: WorkUnitDoc['phases'], extra: Partial<WorkUnitDoc> = {}): WorkUnitDoc =>
  ({ type: 'unit', linearStatus: null, phases, ...extra }) as WorkUnitDoc;

test('a unit is Done when its last phase (Implement, 10) is COMPLETED', () => {
  assert.equal(isUnitDone(unit(ph([0, 'COMPLETED'], [1, 'COMPLETED'], [2, 'COMPLETED'], [9, 'COMPLETED'], [10, 'COMPLETED']))), true);
  assert.equal(isDone(unit(ph([0, 'COMPLETED'], [10, 'COMPLETED']))), true);
});

test('a new unit (only phase 0, COMPLETED at once) is not Done', () => {
  assert.equal(isDone(unit(ph([0, 'COMPLETED']))), false);
  assert.equal(isDone(unit(ph([0, 'COMPLETED'], [1, 'COMPLETED'], [2, 'COMPLETED']))), false);
});

test('Implement not finished: not Done', () => {
  assert.equal(isDone(unit(ph([0, 'COMPLETED'], [9, 'COMPLETED'], [10, 'IN_PROGRESS']))), false);
  assert.equal(isDone(unit(ph([10, 'REVISITING']))), false);
  assert.equal(isDone(unit(ph([10, 'SKIPPED']))), false);
  assert.equal(isDone(unit([])), false);
  assert.equal(isDone(unit(undefined)), false);
});

test('a unit ignores Linear fields; a ticket still goes by them', () => {
  assert.equal(isDone(unit(ph([1, 'IN_PROGRESS']), { linearStatus: 'Done', linearStatusType: 'completed' })), false);
  assert.equal(isDone({ type: 'ticket', phases: ph([1, 'IN_PROGRESS']), linearStatus: 'Done', linearStatusType: null }), true);
  assert.equal(isDone({ type: 'ticket', phases: ph([1, 'COMPLETED']), linearStatus: 'In Progress', linearStatusType: 'started' }), false);
  assert.equal(isDone({ type: 'project', phases: [], linearStatus: null, linearStatusType: 'canceled' }), true);
});

test('lanes: a unit sits in the Tickets lane; there is no unit lane', () => {
  assert.equal(laneOf({ type: 'ticket' }), 'ticket');
  assert.equal(laneOf({ type: 'unit' }), 'ticket');
  assert.equal(laneOf({ type: 'project' }), 'project');
});
