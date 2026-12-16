// The board derives its columns itself (web/lib/phasemodel.ts) with a twin of
// src/lib/phasemodel.ts's derivePhaseModel: both must give the same columns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PhaseEntry, WorkUnitDoc } from './db/types.js';
import { derivePhaseModel } from './phasemodel.js';
import { derivePhaseModel as boardDerivePhaseModel, headingNumber, workflowVersion } from '../../web/lib/phasemodel.ts';

const unit = (type: 'ticket' | 'project' | 'unit', phases: Array<[number, string]>): WorkUnitDoc =>
  ({
    unitId: `${type}-${phases.length}`,
    type,
    phases: phases.map(([number, name]): PhaseEntry => ({ number, name, status: 'COMPLETED', startedAt: null, endedAt: null })),
  }) as WorkUnitDoc;

const cases: Array<[string, WorkUnitDoc[]]> = [
  ['no cards', []],
  ['tickets only', [unit('ticket', [[0, 'ticket-initialization'], [1, 'Context']]), unit('ticket', [[10, 'Implementation']])]],
  ['projects only', [unit('project', [[3, 'PRD'], [12, 'extra-phase']])]],
  ['mixed, observed names win, later card wins a name', [
    unit('ticket', [[2, 'research A']]),
    unit('project', [[2, 'research B'], [7, 'TAD']]),
  ]],
  ['a card with no phases', [unit('ticket', [])]],
  ['units only', [unit('unit', [[1, 'Context'], [10, 'Implementation']])]],
  ['unit and project', [unit('unit', [[2, 'research U']]), unit('project', [[3, 'PRD']])]],
];

for (const [name, units] of cases) {
  test(`derivePhaseModel twins agree: ${name}`, () => {
    assert.deepEqual(boardDerivePhaseModel(units), derivePhaseModel(units));
  });
}

test('derivePhaseModel: seeded by the template, observed names override, sorted', () => {
  const cols = derivePhaseModel([unit('ticket', [[1, 'Context'], [5, 'odd']])]);
  assert.deepEqual(cols.map((c) => c.number), [0, 1, 2, 5, 9, 10]);
  assert.equal(cols.find((c) => c.number === 1)!.name, 'Context');
});

test('derivePhaseModel: a unit card seeds the ticket phases, like a ticket', () => {
  const asTicket = derivePhaseModel([unit('ticket', [])]);
  const asUnit = derivePhaseModel([unit('unit', [])]);
  assert.deepEqual(asUnit, asTicket);
  assert.deepEqual(asUnit.map((c) => c.number), [0, 1, 2, 9, 10]);
  assert.deepEqual(boardDerivePhaseModel([unit('unit', [])]), asUnit);
  // Next to a project, the union of both.
  assert.deepEqual(derivePhaseModel([unit('unit', []), unit('project', [])]).map((c) => c.number), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("column headings show version 2's numbers (3, 4), except beside the old project workflow's own 3-8", () => {
  const ticket = [0, 1, 2, 9, 10].map((number) => ({ number }));
  assert.deepEqual(ticket.map((c) => headingNumber(c.number, ticket)), [0, 1, 2, 3, 4]);
  const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((number) => ({ number }));
  assert.deepEqual(all.map((c) => headingNumber(c.number, all)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('a card shows the workflow version its state.yaml is in', () => {
  const at = (number: number, name: string) => ({ number, name });
  assert.equal(workflowVersion(null), null);
  assert.equal(workflowVersion({ version: 2, phases: [] }), 2);
  assert.equal(workflowVersion({ phases: [at(1, 'context-creation')] }), 1);
  assert.equal(workflowVersion({ phases: [at(3, 'implementation-plan-creation')] }), 2);
  assert.equal(workflowVersion({ phases: [at(9, 'implementation-plan-creation'), at(4, 'implementation')] }), 1);
});
