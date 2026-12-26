// joinUnit: a card's lastActivity from its sessions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinUnit } from './join.js';
import type { SessionDoc, WorkUnitDoc } from './db/types.js';

const unit = { worktreeDir: '/w/KAR-1', lastActivity: '2026-12-09T08:00:00.000Z' } as WorkUnitDoc;
const session = (over: Partial<SessionDoc>): SessionDoc =>
  ({ sessionId: 's1', inProject: true, worktreePath: '/w/KAR-1', cwd: '/w/KAR-1', lastActivity: '2026-12-09T09:00:00.000Z', ...over }) as SessionDoc;

test('joinUnit: a subagent at work while the main agent waits keeps the card active', () => {
  const j = joinUnit(unit, [session({ subagentActivity: '2026-12-09T09:30:00.000Z' })]);
  assert.equal(j.lastActivity, '2026-12-09T09:30:00.000Z');
});

test('joinUnit: older subagent activity leaves the main agent\'s time', () => {
  const j = joinUnit(unit, [session({ subagentActivity: '2026-12-09T08:30:00.000Z' })]);
  assert.equal(j.lastActivity, '2026-12-09T09:00:00.000Z');
});
