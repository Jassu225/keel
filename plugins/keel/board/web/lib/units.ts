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

/** The last phase of the unit (and ticket) workflow: Implement. */
export const LAST_UNIT_PHASE = 10;

/**
 * A unit (work that did not come from a tracker) is Done when its last phase,
 * Implement (10), is COMPLETED (the owner: "Done when their last phase
 * (Implement) is finished"; docs/ks-flow-multi-project-spec.md D10). Not "every
 * phase listed is complete": state.yaml lists only the phases reached so far,
 * and a new unit's one phase (0, initialization) is COMPLETED at once. Nothing
 * of Linear applies to it.
 */
export function isUnitDone(u: Pick<WorkUnitDoc, 'phases'>): boolean {
  return (u.phases ?? []).some((p) => p.number === LAST_UNIT_PHASE && p.status === 'COMPLETED');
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
