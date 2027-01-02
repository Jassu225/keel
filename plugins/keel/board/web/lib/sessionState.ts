// lib/sessionState.ts — what a card's sessions are doing, the same for every app.
import type { LiveSession, SessionDoc, WorkUnitDoc } from './types';

/**
 * A Claude Code session counts as working if it wrote within this window. Worked out on
 * the board's own ticking clock, so the glow ends by itself: the daemon's `activity` flag
 * of such a session is a snapshot no timer takes again.
 */
const ACTIVE_WINDOW_MS = 5 * 60_000;

const recent = (iso: string | null | undefined, now: number): boolean => !!iso && now - Date.parse(iso) < ACTIVE_WINDOW_MS;

/** A subagent is the one at work (the main agent may sit idle meanwhile). */
export function subagentWorking(s: SessionDoc, now: number): boolean {
  return recent(s.subagentActivity, now) && (s.subagentActivity ?? '') > (s.lastActivity ?? '');
}

/**
 * Whether a session is working now. Claude Code: by its last activity. The others: `activity`
 * is Keel's own record of the turn, so a long quiet turn counts and a finished one stops
 * at once; its subagents count by their last activity.
 */
export function sessionWorking(s: SessionDoc, now: number): boolean {
  if (s.app && s.app !== 'claude') return s.activity === 'active' || subagentWorking(s, now);
  return recent(s.lastActivity, now) || recent(s.subagentActivity, now);
}

/** The processes running in a card's worktree, of every app, newest first. */
export function runningSessions(u: Pick<WorkUnitDoc, 'liveSessions' | 'codexSessions' | 'agentSessions'>): LiveSession[] {
  return [...(u.liveSessions ?? []), ...(u.codexSessions ?? []), ...(u.agentSessions ?? [])].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
