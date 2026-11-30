// Which cards need you, per project (lib/needsYou.ts): an Inbox ask, waiting on you, or an overdue uncleared custom reminder.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cardNeedsYou, hasOverdueReminder, needsYouByProject } from '@/lib/needsYou';
import type { ReminderDoc, WorkUnitDoc } from '@/lib/types';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const card = (unitId: string, projectId: string | undefined, extra: Partial<WorkUnitDoc> = {}): WorkUnitDoc =>
  ({ unitId, projectId, inbox: null, waiting: null, ...extra }) as WorkUnitDoc;
const rem = (unitId: string, projectId: string, dueAt: string, extra: Partial<ReminderDoc> = {}): ReminderDoc =>
  ({ uid: `${projectId}-${unitId}-${dueAt}`, kind: 'custom', unitId, projectId, dueAt, cleared: false, createdAt: '', ...extra }) as ReminderDoc;

test('an Inbox ask, a wait on you, an overdue reminder: each counts; a calm card does not', () => {
  const inbox = card('A', 'p-1', { inbox: { needsYou: true, stopped: false, since: null, threads: [] } });
  const waiting = card('B', 'p-1', { waiting: { active: true, tool: 'AskUserQuestion', since: '', sessionId: 's' } });
  const overdue = card('C', 'p-1');
  const calm = card('D', 'p-1', { inbox: { needsYou: false, stopped: false, since: null, threads: [] }, waiting: { active: false, tool: '', since: '', sessionId: '' } });
  const reminders = [rem('C', 'p-1', '2026-11-30T11:00:00Z')];
  assert.equal(cardNeedsYou(inbox, reminders, NOW), true);
  assert.equal(cardNeedsYou(waiting, reminders, NOW), true);
  assert.equal(cardNeedsYou(overdue, reminders, NOW), true);
  assert.equal(cardNeedsYou(calm, reminders, NOW), false);
});

test('a reminder counts only when uncleared, custom, due, and of the card’s own project and unit', () => {
  const c = card('KAR-12', 'p-1');
  assert.equal(hasOverdueReminder(c, [rem('KAR-12', 'p-1', '2026-11-30T13:00:00Z')], NOW), false, 'not due yet');
  assert.equal(hasOverdueReminder(c, [rem('KAR-12', 'p-1', '2026-11-30T11:00:00Z', { cleared: true })], NOW), false, 'cleared');
  assert.equal(hasOverdueReminder(c, [rem('KAR-12', 'p-1', '2026-11-30T11:00:00Z', { kind: 'pause' })], NOW), false, 'a pause is not a reminder');
  assert.equal(hasOverdueReminder(c, [rem('KAR-12', 'p-2', '2026-11-30T11:00:00Z')], NOW), false, 'the other project’s KAR-12');
  assert.equal(hasOverdueReminder(c, [rem('KAR-13', 'p-1', '2026-11-30T11:00:00Z')], NOW), false, 'another unit');
  assert.equal(hasOverdueReminder(c, [rem('KAR-12', 'p-1', '2026-11-30T12:00:00Z')], NOW), true, 'due now');
});

test('counts per project; cards with no project are not counted', () => {
  const units = [
    card('A', 'p-1', { waiting: { active: true, tool: 'Inbox', since: '', sessionId: '' } }),
    card('B', 'p-1', { inbox: { needsYou: true, stopped: true, since: null, threads: [] } }),
    card('A', 'p-2', { waiting: { active: true, tool: 'Inbox', since: '', sessionId: '' } }),
    card('C', 'p-2'),
    card('OLD', undefined, { waiting: { active: true, tool: 'Inbox', since: '', sessionId: '' } }),
  ];
  const m = needsYouByProject(units, [rem('C', 'p-2', '2026-11-30T09:00:00Z')], NOW);
  assert.equal(m.get('p-1'), 2);
  assert.equal(m.get('p-2'), 2);
  assert.equal(m.size, 2);
});
