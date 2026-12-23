// lib/codex-sessions.ts — the Codex sessions running right now, for `keel-board peers`.
//
// Codex has no session files of its own like Claude Code's ~/.claude/sessions. keel's
// hook (plugins/keel/scripts/keel-hook) writes one live record per running session:
// <keel plugin data>/codex-sessions/<session id>.live.json
//   { sessionId, pid, procStart, cwd, startedAt, status: busy|idle, statusAt, name }
// and removes it at SessionEnd. A crash leaves the file, so a record counts only while
// its pid is alive AND that process started at procStart (the rule of claude-sessions.ts);
// a stale file is ignored here, never deleted (keel's own 30 day clean-up does that).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { alive, squash, startTimes } from './claude-sessions.js';
import type { LiveProcess } from './claude-sessions.js';
import type { SessionDoc } from './db/types.js';
import { pluginDir } from './keel-home.mjs';

/** Where keel's hook writes the records. */
export function codexSessionsDir(): string {
  return join(pluginDir('keel', 'data'), 'codex-sessions');
}

export interface CodexReadDeps {
  dir?: string;
  /** pid → `ps lstart` (UTC, spaces squeezed); null when `ps` couldn't run (records are then trusted on the pid alone). */
  startOf?: (pids: number[]) => Map<number, string> | null;
  isAlive?: (pid: number) => boolean;
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

/**
 * Live Codex sessions as `LiveProcess`es, newest first. The status stays busy/idle (what
 * Claude uses), so `peerState` shows working/idle for both. No Remote Control, no tmux.
 */
export function readCodexProcesses(deps: CodexReadDeps = {}): LiveProcess[] {
  const dir = deps.dir ?? codexSessionsDir();
  const isAlive = deps.isAlive ?? alive;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.live.json'));
  } catch {
    return [];
  }
  const found: LiveProcess[] = [];
  for (const f of files) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    } catch {
      continue; // mid-write: the next scan picks it up
    }
    const pid = Number(r.pid);
    if (!pid || typeof r.sessionId !== 'string' || typeof r.cwd !== 'string' || typeof r.procStart !== 'string') continue;
    if (!isAlive(pid)) continue;
    const startedAt = isoOrNull(r.startedAt);
    found.push({
      pid,
      sessionId: r.sessionId,
      cwd: r.cwd,
      procStart: squash(r.procStart),
      startedAt: startedAt ? new Date(startedAt).toISOString() : new Date(0).toISOString(),
      tmuxPane: null,
      name: strOrNull(r.name),
      bridgeSessionId: null,
      status: r.status === 'busy' || r.status === 'idle' ? r.status : null,
      statusAt: isoOrNull(r.statusAt),
    });
  }
  const starts = found.length ? (deps.startOf ?? startTimes)(found.map((s) => s.pid)) : null;
  return found
    .filter((s) => !starts || starts.get(s.pid) === s.procStart)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** What the stop reminders read of a session, for a Codex one (it has no transcript the daemon follows): where it runs and its name. */
export const codexStopDoc = (p: LiveProcess): SessionDoc =>
  ({ sessionId: p.sessionId, cwd: p.cwd, worktreePath: p.cwd, title: p.name, gitBranch: null, lastActivity: null }) as unknown as SessionDoc;

/** Whether a Codex session took up work again after it stopped at `stoppedMs`: a newer turn is running (the record's own stamp, whole seconds). */
export const codexResumed = (p: LiveProcess, stoppedMs: number): boolean =>
  p.status === 'busy' && !!p.statusAt && Date.parse(p.statusAt) > stoppedMs;
