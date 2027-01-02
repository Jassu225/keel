// lib/sessionState.ts: whether a card's session works now (Claude Code by its last activity, Codex by Keel's record of the turn), and the running sessions of both apps.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { runningSessions, sessionWorking, subagentWorking } from '@/lib/sessionState';
import type { LiveSession, SessionDoc } from '@/lib/types';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const at = (minAgo: number): string => new Date(NOW - minAgo * 60_000).toISOString();
const doc = (d: Partial<SessionDoc>): SessionDoc => ({ sessionId: 's', activity: 'idle', lastActivity: null, ...d }) as SessionDoc;

test('Claude Code: the last five minutes count, the daemon\'s snapshot flag does not', () => {
  assert.equal(sessionWorking(doc({ lastActivity: at(1) }), NOW), true);
  assert.equal(sessionWorking(doc({ lastActivity: at(6), activity: 'active' }), NOW), false);
  assert.equal(sessionWorking(doc({ lastActivity: at(30), subagentActivity: at(1) }), NOW), true);
});

test('Codex: a long quiet turn works, a finished one doesn\'t, a subagent at work does', () => {
  assert.equal(sessionWorking(doc({ app: 'codex', lastActivity: at(20), activity: 'active' }), NOW), true);
  assert.equal(sessionWorking(doc({ app: 'codex', lastActivity: at(0) }), NOW), false);
  const sub = doc({ app: 'codex', lastActivity: at(3), subagentActivity: at(1) });
  assert.equal(sessionWorking(sub, NOW), true);
  assert.equal(subagentWorking(sub, NOW), true);
});

test('running sessions: both apps, newest first; an older daemon names no Codex ones', () => {
  const s = (pid: number, startedAt: string): LiveSession => ({ pid, startedAt }) as LiveSession;
  assert.deepEqual(runningSessions({ liveSessions: [s(1, at(9))], codexSessions: [s(2, at(3))] }).map((x) => x.pid), [2, 1]);
  assert.deepEqual(runningSessions({ liveSessions: [s(1, at(9))], agentSessions: [{ ...s(3, at(1)), app: 'grok' }] }).map((x) => x.pid), [3, 1]);
  assert.deepEqual(runningSessions({}), []);
});
