// lib/phasemodel.ts — the board's twin of src/lib/phasemodel.ts's
// derivePhaseModel (web can't import src/): the board's COLUMNS, derived from
// every card in the store, whichever device wrote it. (Before devices, the
// daemon derived them from its own cards into meta/project; with several
// devices each daemon would derive different columns.) Keep the templates and
// the rules identical to src's: src/lib/phasemodel.spec.ts checks that both
// give the same columns.
//
// phaseModel = the ordered union of {number,name} across every card's
// phases, seeded by the type template so unreached phases still render as
// empty columns. Observed names override template names for the same number.
import type { PhaseRef } from './types';

const TICKET_TEMPLATE: PhaseRef[] = [
  { number: 0, name: 'ticket-initialization' },
  { number: 1, name: 'context-creation' },
  { number: 2, name: 'codebase-research' },
  { number: 9, name: 'implementation-plan-creation' },
  { number: 10, name: 'implementation' },
];

const PROJECT_TEMPLATE: PhaseRef[] = [
  { number: 0, name: 'project-initialization' },
  { number: 1, name: 'context-creation' },
  { number: 2, name: 'codebase-research' },
  { number: 3, name: 'prd-creation' },
  { number: 4, name: 'user-stories' },
  { number: 5, name: 'prototype-creation' },
  { number: 6, name: 'product-requirements' },
  { number: 7, name: 'tad-creation' },
  { number: 8, name: 'linear-tickets-creation' },
  { number: 9, name: 'implementation-plan-creation' },
  { number: 10, name: 'implementation' },
];

/** What derivePhaseModel reads of a card. */
export interface PhaseModelUnit {
  type: 'ticket' | 'project' | 'unit';
  phases?: PhaseRef[] | null;
}

export function derivePhaseModel(units: PhaseModelUnit[]): PhaseRef[] {
  const types = new Set(units.map((u) => u.type));
  const byNumber = new Map<number, string>();

  // Seed from the relevant template(s) first (lowest precedence).
  const seeds: PhaseRef[] = [];
  // A unit (work that did not come from a tracker) runs the ticket phases.
  if (types.has('ticket') || types.has('unit') || types.size === 0) seeds.push(...TICKET_TEMPLATE);
  if (types.has('project')) seeds.push(...PROJECT_TEMPLATE);
  for (const s of seeds) if (!byNumber.has(s.number)) byNumber.set(s.number, s.name);

  // Observed phases override the seed name for that number.
  for (const u of units) for (const p of u.phases ?? []) byNumber.set(p.number, p.name);

  return [...byNumber.entries()]
    .map(([number, name]) => ({ number, name }))
    .sort((a, b) => a.number - b.number);
}

/**
 * The number a column's heading shows. Cards keep the plan as 9 and the
 * implementation as 10 (src/lib/stateyaml.ts storedNumber), while the workflow
 * has called them 3 and 4 since version 2. With phases 3-8 of the retired
 * project workflow on screen, the stored numbers stay, or two columns would be 3.
 */
export function headingNumber(number: number, shown: ReadonlyArray<Pick<PhaseRef, 'number'>>): number {
  if (shown.some((c) => c.number >= 3 && c.number <= 8)) return number;
  return number === 9 ? 3 : number === 10 ? 4 : number;
}

/**
 * The workflow version a card's ticket or unit is in (keel's
 * WORKFLOW-VERSIONS.md), from the state.yaml the card carries; null without one.
 * No `version:` is version 1, unless the plan and the implementation are there
 * only under version 2's numbers (an older keel dropped the key): the same rule
 * as workflowVersion in keel's scripts/lib/workflow-types.ts.
 */
export function workflowVersion(state: Record<string, unknown> | null | undefined): number | null {
  if (!state) return null;
  const stated = Number(state.version);
  if (stated) return stated;
  const phases = Array.isArray(state.phases) ? (state.phases as ({ number?: unknown; name?: unknown } | null)[]) : [];
  const has = (plan: number, implement: number): boolean =>
    phases.some((p) => (p?.name === 'implementation-plan-creation' && p.number === plan) || (p?.name === 'implementation' && p.number === implement));
  return has(3, 4) && !has(9, 10) ? 2 : 1;
}
