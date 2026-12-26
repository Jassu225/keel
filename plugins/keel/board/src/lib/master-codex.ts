// lib/master-codex.ts — a project's master that runs in Codex, from the daemon's side.
//
// Claude Code's master has keel-master's module: it polls requests/ and submits each as a turn when
// idle, and its restart ends the session itself. Codex has no such module, so the daemon does both
// (docs/app-neutral-setup-plan.md, step 9b):
//   requests   with the live record saying idle, one request is moved to done/ and its turn queued into
//              the thread (`codex queue`). The turn is built from the file's trigger and slot, never from
//              its text. Moved first: the other order would deliver twice after a daemon restart.
//              codex-queue.json holds the last one queued until the session is seen to have taken it: Codex
//              also accepts a message for a thread its window has left (/new), and nothing would run it.
//   restart    `keel master restart|stop` in the master writes `.ask.json` into its handoffs folder and
//              the daemon runs the command. Codex's sandbox may hide the session's own process, and that
//              folder is the one place only the master's session can write: that is what proves who asks.
import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { childEnv } from './child-env.js';
import { pluginDir } from './keel-home.mjs';
import { ksScriptsDir, LOGIN_PRELUDE, pendingRequests, type MasterSession, type Trigger } from './master.js';
import { masterApp, type MasterProcess } from './master-live.mjs';

/** How long a queued request may wait for its turn to begin, with none other sent meanwhile: Codex takes a queued message up to ~10 s later, and says idle until then. Longer than QUEUE_TIMEOUT_MS. */
export const QUEUE_GAP_MS = 90_000;
/** An ask older than this is dropped: it was meant for a moment that has passed. */
export const ASK_MAX_AGE_MS = 10 * 60_000;
const QUEUE_TIMEOUT_MS = 60_000;
const SLOT = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The turn a request becomes; null for a trigger this version doesn't know. */
export function codexTurn(trigger: string | null, slot: string | null): string | null {
  switch (trigger as Trigger | null) {
    case 'schedule':
      return `$keel-master:briefing schedule${slot && SLOT.test(slot) ? ` ${slot}` : ''}`;
    case 'button':
      return '$keel-master:briefing button';
    case 'catchup':
      return '$keel-master:briefing catchup';
    case 'restart':
      return '$keel-master:restart requested from the board';
    case 'stop':
      return '$keel-master:stop requested from the board';
    default:
      return null;
  }
}

export interface Pending {
  name: string;
  trigger: string | null;
  createdAt: number;
}

/**
 * Which request goes next and which are dropped: keel-master's rules (hooks/master.ts `plan`). Oldest first;
 * one per trigger; a `restart` or `stop` from before this master started was meant for an earlier one; a
 * `stop` goes first and makes the others moot.
 */
export function planRequests(pending: readonly Pending[], startedAt: number | null): { take: Pending | null; drop: Pending[] } {
  const live: Pending[] = [];
  const drop: Pending[] = [];
  for (const p of [...pending].sort((a, b) => a.name.localeCompare(b.name))) {
    const stale = (p.trigger === 'restart' || p.trigger === 'stop') && startedAt !== null && p.createdAt < startedAt;
    if (stale || codexTurn(p.trigger, null) === null) drop.push(p);
    else live.push(p);
  }
  const stop = live.find((p) => p.trigger === 'stop');
  if (stop) return { take: stop, drop: [...drop, ...live.filter((p) => p !== stop)] };
  const take = live[0] ?? null;
  return { take, drop: [...drop, ...live.filter((p) => p !== take && p.trigger === take?.trigger)] };
}

const readJson = (path: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

export type Queue = (threadId: string, text: string) => Promise<{ ok: true } | { ok: false; why: string }>;

/** `codex queue` through the login shell, with the codex keel itself would use (lib/apps.sh). */
export const queueToCodex: Queue = (threadId, text) =>
  new Promise((resolve) => {
    const scripts = ksScriptsDir();
    if (!scripts) return resolve({ ok: false, why: 'plugins/keel/scripts not found' });
    const line = `${LOGIN_PRELUDE} . "$0/lib/apps.sh"; exec "$(keel_app_bin codex || echo codex)" queue --thread "$1" --message "$2"`;
    const child = spawn('/bin/zsh', ['-c', line, scripts, threadId, text], { stdio: ['ignore', 'ignore', 'pipe'], env: childEnv(), timeout: QUEUE_TIMEOUT_MS });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    child.on('error', (e: Error) => resolve({ ok: false, why: e.message }));
    child.on('close', (code, signal) =>
      code === 0 ? resolve({ ok: true }) : resolve({ ok: false, why: `codex queue: ${signal ?? `exit ${code}`}${err.trim() ? `: ${err.trim().split('\n').pop()}` : ''}` }),
    );
  });

/** The session's live record (keel's hook) as one string that changes whenever a turn begins or ends; null when there is none (the session ended). */
function markOf(sessionId: string): string | null {
  const r = readJson(join(pluginDir('keel', 'data'), 'codex-sessions', `${sessionId}.live.json`));
  return r ? `${String(r.status)} ${String(r.statusAt)}` : null;
}

export interface DeliverDeps {
  queue?: Queue;
  mark?: (sessionId: string) => string | null;
  now?: number;
  log: (...a: unknown[]) => void;
}

interface Queued {
  sessionId: string;
  name: string;
  trigger: string;
  at: number;
  /** The session's mark when it was queued. */
  was: string | null;
}

/** The last queued request: `wait` while its turn may still begin; a reason once it won't; null when it began, or there is none. */
function settleQueued(dir: string, now: number, mark: (sessionId: string) => string | null): { last: Queued; wait: true } | { last: Queued; wait: false; why: string } | null {
  const file = join(dir, 'codex-queue.json');
  const last = readJson(file) as Queued | null;
  if (!last || typeof last.sessionId !== 'string' || typeof last.at !== 'number') return null;
  const is = mark(last.sessionId);
  // A restart or stop ends the session it runs in: its record going is how it succeeds.
  const began = is === null ? last.trigger === 'restart' || last.trigger === 'stop' : is !== last.was;
  if (!began && is !== null && now - last.at < QUEUE_GAP_MS) return { last, wait: true };
  rmSync(file, { force: true });
  if (began) return null;
  const why = is === null ? 'the master ended before it started it' : 'Codex accepted it, but the master did not start it. Is its window on a new thread (/new)? Type anything there, then ask again';
  return { last, wait: false, why };
}

/**
 * Give an idle Codex master its next request. Does nothing for a Claude Code master (its module takes them), a
 * busy one, one whose thread has not claimed the record yet, or while the last one's turn has not begun.
 * Resolves to the request that was queued or failed, else null.
 */
export async function deliverRequest(
  dir: string,
  session: MasterSession | null,
  proc: MasterProcess | null,
  deps: DeliverDeps,
): Promise<{ trigger: string; error: string | null } | null> {
  const now = deps.now ?? Date.now();
  const mark = deps.mark ?? markOf;
  const done = join(dir, 'done');
  // First, whoever is the master by now: the thread it went to may have been left or replaced.
  const queued = settleQueued(dir, now, mark);
  if (queued?.wait) return null;
  if (queued) {
    writeFileSync(join(done, `${queued.last.name}.dropped`), `${queued.why}\n`);
    deps.log(`master: ${queued.last.trigger} not taken by Codex thread ${queued.last.sessionId}: ${queued.why}`);
    return { trigger: queued.last.trigger, error: queued.why };
  }
  if (!session || masterApp(session) !== 'codex' || proc?.busy !== false) return null;
  const pending = pendingRequests(dir);
  if (!pending.length) return null;
  const started = Date.parse(session.startedAt);
  const { take, drop } = planRequests(pending, Number.isFinite(started) ? started : null);
  mkdirSync(done, { recursive: true });
  const claim = (name: string): boolean => {
    try {
      renameSync(join(dir, 'requests', name), join(done, name));
      return true;
    } catch {
      return false; // gone meanwhile
    }
  };
  for (const p of drop) claim(p.name);
  if (!take) return null;
  const slot = readJson(join(dir, 'requests', take.name))?.slot;
  const text = codexTurn(take.trigger, typeof slot === 'string' ? slot : null)!;
  if (!claim(take.name)) return null;
  const queuedFile = join(dir, 'codex-queue.json');
  writeFileSync(queuedFile, JSON.stringify({ sessionId: session.sessionId, name: take.name, trigger: take.trigger!, at: now, was: mark(session.sessionId) } satisfies Queued));
  const r = await (deps.queue ?? queueToCodex)(session.sessionId, text);
  if (r.ok) {
    deps.log(`master: queued into Codex thread ${session.sessionId}: ${text}`);
    return { trigger: take.trigger!, error: null };
  }
  rmSync(queuedFile, { force: true });
  // Never silent, and never sent again: it may have been queued before it failed.
  writeFileSync(join(done, `${take.name}.dropped`), `${r.why}\n`);
  deps.log(`master: ${text} not queued (${r.why})`);
  return { trigger: take.trigger!, error: r.why };
}

/** The file `keel master restart|stop` leaves for the daemon (claude-keel-restart), inside the handoffs folder. */
export const ASK_FILE = '.ask.json';

/** Tell the master that the restart or stop it asked for did not happen: it was told to wait, and nothing else would ask again. */
export async function tellAskFailed(session: MasterSession, why: string, deps: { queue?: Queue; log: (...a: unknown[]) => void }): Promise<void> {
  const r = await (deps.queue ?? queueToCodex)(session.sessionId, `Keel: what you asked keel-board's daemon for did not happen: ${why}. You are still running. If you still want it, bring your handoff up to date and run the command again; if it fails twice, tell the user.`);
  if (!r.ok) deps.log(`master: could not tell Codex thread ${session.sessionId} (${r.why})`);
}

/**
 * Take a Codex master's ask to be restarted or stopped: the command to run, `{ error }` when it is refused, null
 * when there is none. It must come from this very start (`launch`: an older window still open has another). It names a handoff by file name only; that file must be a plain file of the handoffs folder,
 * written since this master started. The ask is deleted either way.
 */
export function takeAsk(
  dir: string,
  projectId: string,
  session: MasterSession | null,
  now: number = Date.now(),
): { what: 'restart' | 'stop'; cmd: readonly string[] } | { error: string; stranger?: true } | null {
  if (!session || masterApp(session) !== 'codex') return null;
  const handoffs = join(dir, 'handoffs');
  const path = join(handoffs, ASK_FILE);
  let plain = false;
  try {
    plain = lstatSync(path).isFile();
  } catch {
    return null;
  }
  const ask = plain ? readJson(path) : null;
  try {
    unlinkSync(path);
  } catch {
    return { error: 'the ask could not be removed, so it was not run' }; // else it would run again on every tick
  }
  const started = Date.parse(session.startedAt);
  const at = typeof ask?.at === 'string' ? Date.parse(ask.at) : NaN;
  const what = ask?.what;
  if (what !== 'restart' && what !== 'stop') return { error: 'an ask that names neither restart nor stop' };
  if (!session.launch || ask?.launch !== session.launch) return { error: `a ${what} asked by another session than the master`, stranger: true };
  if (!Number.isFinite(at) || now - at > ASK_MAX_AGE_MS || !Number.isFinite(started) || at < started) return { error: `the ${what} was asked more than 10 minutes ago, or before this master started` };
  const name = ask?.handoff;
  if (typeof name !== 'string' || !/^[\w][\w.-]*\.md$/.test(name)) return { error: `a ${what} without a handoff` };
  const file = join(handoffs, name);
  try {
    const st = lstatSync(file);
    if (!st.isFile() || dirname(file) !== handoffs) return { error: `a ${what} whose handoff is not a file of the handoffs folder` };
    if (st.mtimeMs < started) return { error: `a ${what} whose handoff is older than this master` };
  } catch {
    return { error: `a ${what} whose handoff is not there` };
  }
  return { what, cmd: ['claude-keel-restart', '--master', '--project', projectId, '--handoff', file, ...(what === 'stop' ? ['--stop'] : [])] };
}
