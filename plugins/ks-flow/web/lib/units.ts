import type { WorkUnitDoc } from './types';

// Linear statuses treated as "done" → the Done column, whatever phase the unit
// reached.
const DONE_STATUSES = new Set([
  'done',
  'completed',
  'complete',
  'canceled',
  'cancelled',
  'merged',
  'closed',
  'archived',
]);

/** A phase that needs no more work: finished, or skipped on purpose. */
const PHASE_OVER = new Set(['COMPLETED', 'SKIPPED']);

/**
 * A unit (work that did not come from a tracker) is Done when every phase in
 * its state.yaml is complete (docs/ks-flow-multi-project-spec.md D10): at least
 * one phase, each COMPLETED or SKIPPED, and one of them COMPLETED. Nothing of
 * Linear applies to it.
 */
export function isUnitDone(u: Pick<WorkUnitDoc, 'phases'>): boolean {
  const phases = u.phases ?? [];
  if (phases.length === 0) return false;
  if (!phases.every((p) => PHASE_OVER.has(String(p.status ?? '')))) return false;
  return phases.some((p) => p.status === 'COMPLETED');
}

/** Finished: a unit by its phases; a ticket or project by a done status name, or Linear's completed/canceled state type once synced. */
export const isDone = (u: Pick<WorkUnitDoc, 'type' | 'phases' | 'linearStatus' | 'linearStatusType'>): boolean =>
  u.type === 'unit'
    ? isUnitDone(u)
    : (!!u.linearStatus && DONE_STATUSES.has(u.linearStatus.trim().toLowerCase())) ||
      u.linearStatusType === 'completed' ||
      u.linearStatusType === 'canceled';

/** The board's swimlanes: a unit sits in the Tickets lane (same columns); there is no lane of its own. */
export type Lane = 'ticket' | 'project';
export const laneOf = (u: Pick<WorkUnitDoc, 'type'>): Lane => (u.type === 'project' ? 'project' : 'ticket');
