// lib/needsYou.ts — which cards need you, per project: the three signals a card
// shows today (an Inbox ask: `inbox.needsYou`; waiting on you: `waiting.active`;
// an uncleared custom reminder that is overdue), counted once here for the
// project switcher. Pure.
import type { ReminderDoc, WorkUnitDoc } from './types';

/** The card has an uncleared custom reminder (of its own project and unit) whose time has passed. */
export function hasOverdueReminder(
  u: Pick<WorkUnitDoc, 'unitId' | 'projectId'>,
  reminders: readonly ReminderDoc[],
  now: number,
): boolean {
  return reminders.some(
    (r) =>
      r.kind === 'custom' &&
      !r.cleared &&
      r.unitId === u.unitId &&
      (r.projectId || undefined) === (u.projectId || undefined) &&
      r.dueAt != null &&
      Date.parse(r.dueAt) <= now,
  );
}

export function cardNeedsYou(
  u: Pick<WorkUnitDoc, 'unitId' | 'projectId' | 'inbox' | 'waiting'>,
  reminders: readonly ReminderDoc[],
  now: number,
): boolean {
  return !!u.inbox?.needsYou || !!u.waiting?.active || hasOverdueReminder(u, reminders, now);
}

/** Cards that need you, by project id. Cards with no project are not counted (they show nowhere). */
export function needsYouByProject(
  units: readonly Pick<WorkUnitDoc, 'unitId' | 'projectId' | 'inbox' | 'waiting'>[],
  reminders: readonly ReminderDoc[],
  now: number,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const u of units) {
    if (!u.projectId) continue;
    if (cardNeedsYou(u, reminders, now)) out.set(u.projectId, (out.get(u.projectId) ?? 0) + 1);
  }
  return out;
}
