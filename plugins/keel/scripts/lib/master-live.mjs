// master-live.mjs — whether a project's master runs, in whichever app it runs
// (docs/app-neutral-setup-plan.md, "Step 9"): the one answer for the launcher, the restart
// (scripts/master-pid.mjs), keel-board's daemon and its board.
//
// The master's record is session.json in its folder; its `app` says where it runs (absent: Claude
// Code, every record from before keel 2.35.0). Asked of the wrong app a live master looks gone, and
// a second one would be started beside it.
//   claude  the recorded pid runs `claude`, else the interactive process with its session id in
//           ~/.claude/sessions/<pid>.json (no pid yet: the module fills it in once loaded; a dead
//           one: the session was resumed). Busy or idle is the module's heartbeat.json.
//   codex   keel's live record of the thread, <keel data>/codex-sessions/<id>.live.json: the pid,
//           still the process that started then, in the master's folder. Busy or idle is its
//           `status`, so a Codex master needs no heartbeat. A turn that fails (an API error, the
//           usage limit) runs no Stop hook, so a record saying busy is checked against the end of
//           the session's own log (`log`), where Codex writes that the turn is over.
// An app this copy doesn't know: null (it can't say).
//
// The same file, byte for byte, is in
//   plugins/keel/scripts/lib/  plugins/keel-board/src/lib/  plugins/keel-board/web/lib/
// (plugins never import each other's files): change all copies together (master-live.spec.ts).
//
// Plain ESM, Node built-ins only: `node` runs it with no build step.
import { execFileSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pluginDir } from './keel-home.mjs';

/** @typedef {{ sessionId: string, pid?: number | null, cwd?: string, app?: string | null }} MasterRecord */
/** @typedef {{ pid: number, busy: boolean | null }} MasterProcess `busy`: null when the app's own record doesn't say (Claude Code: the heartbeat does). */
/** @typedef {{ sessionId: string, at: string, busy: boolean }} Beat */
/**
 * For tests: the folders, and what `ps` would say.
 * @typedef {{ claudeSessions?: string, codexSessions?: string, isClaude?: (pid: number) => boolean, startOf?: (pid: number) => string | null | undefined, now?: number }} MasterDeps
 */

/** How often a Codex master's beat moves (the module's heartbeat does every 30 s). */
const BEAT_MS = 30_000;

/** The app a master runs in. @param {{ app?: string | null } | null | undefined} session @returns {string} */
export const masterApp = (session) => session?.app || 'claude';

/** @param {string} path @returns {any} */
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};
/** @param {string} p */
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
/** @param {string} s */
const squash = (s) => s.trim().replace(/\s+/g, ' ');
/** @param {number} pid @param {string} what */
const ps = (pid, what) =>
  execFileSync('ps', ['-p', String(pid), '-o', what], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 4000,
    env: { ...process.env, TZ: 'UTC' }, // lstart in UTC, as keel's hook records it
  });

/** Whether `pid` is a running Claude Code process: `ps` shows a command containing "claude". @param {number} pid */
export function pidIsClaude(pid) {
  if (!(pid > 0)) return false;
  try {
    return ps(pid, 'command=').includes('claude');
  } catch {
    return false; // ps exits 1 for no such process
  }
}

/** When `pid` started; null: no such process; undefined: ps could not say. @param {number} pid @returns {string | null | undefined} */
function startOf(pid) {
  try {
    return squash(ps(pid, 'lstart=')) || null;
  } catch (e) {
    return /** @type {{ status?: number }} */ (e).status === 1 ? null : undefined;
  }
}

/** @param {MasterRecord} session @param {MasterDeps} deps @returns {MasterProcess | null} */
function claudeMaster(session, deps) {
  const isClaude = deps.isClaude ?? pidIsClaude;
  if (session.pid && isClaude(session.pid)) return { pid: session.pid, busy: null };
  const dir = deps.claudeSessions ?? join(homedir(), '.claude', 'sessions');
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(/* turbopackIgnore: true */ dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    // no folder: no session
  }
  for (const n of names) {
    const f = readJson(join(dir, n));
    if (f?.kind === 'interactive' && f.sessionId === session.sessionId && typeof f.pid === 'number' && isClaude(f.pid)) return { pid: f.pid, busy: null };
  }
  return null;
}

/** How long a record must have said busy before the log is asked: a new turn's start is in there by then. */
const TURN_SETTLE_MS = 30_000;
const LOG_TAIL = 256 * 1024;

/** Whether the last thing a Codex session's log says about turns is that one ended. @param {unknown} path */
function turnOver(path) {
  if (typeof path !== 'string' || !path.endsWith('.jsonl')) return false;
  let fd;
  try {
    fd = openSync(/* turbopackIgnore: true */ path, 'r');
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, LOG_TAIL));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    const turns = buf.toString('utf8').match(/"type":"event_msg","payload":\{"type":"(?:task_started|task_complete|turn_aborted)"/g);
    return !!turns && !turns[turns.length - 1]?.includes('task_started');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** @param {MasterRecord} session @param {MasterDeps} deps @returns {MasterProcess | null} */
function codexMaster(session, deps) {
  if (!/^[\w-]+$/.test(session.sessionId)) return null;
  const r = readJson(join(deps.codexSessions ?? join(pluginDir('keel', 'data'), 'codex-sessions'), `${session.sessionId}.live.json`));
  if (r?.sessionId !== session.sessionId || !Number.isInteger(r.pid) || r.pid <= 0) return null;
  if (typeof r.procStart !== 'string' || typeof r.cwd !== 'string') return null;
  // Another folder: not this project's master, whatever the record's id says.
  const here = real(r.cwd);
  if (!here || here !== real(session.cwd ?? '')) return null;
  const started = (deps.startOf ?? startOf)(r.pid);
  // ps could not say: the record is trusted, as keel-board's list of Codex sessions does.
  if (started !== undefined && (started === null || squash(started) !== squash(r.procStart))) return null;
  if (r.status === 'busy') return { pid: r.pid, busy: !((deps.now ?? Date.now()) - Date.parse(r.statusAt) > TURN_SETTLE_MS && turnOver(r.log)) };
  return { pid: r.pid, busy: r.status === 'idle' ? false : null };
}

/**
 * The master's live process, or null when none runs.
 * @param {MasterRecord | null | undefined} session @param {MasterDeps} [deps] @returns {MasterProcess | null}
 */
export function masterProcess(session, deps = {}) {
  if (!session || typeof session.sessionId !== 'string') return null;
  const app = masterApp(session);
  return app === 'claude' ? claudeMaster(session, deps) : app === 'codex' ? codexMaster(session, deps) : null;
}

/**
 * The master's heartbeat: Claude Code's is the file its module writes, as it is; a Codex master's is
 * made from its live process, fresh for as long as that runs (in steps of 30 s, so a status built from
 * it doesn't change on every read).
 * @param {MasterRecord | null | undefined} session @param {Beat | null} file heartbeat.json @param {MasterProcess | null} proc @param {number} now
 * @returns {Beat | null}
 */
export function masterBeat(session, file, proc, now) {
  if (!session || masterApp(session) === 'claude') return file;
  if (!proc || proc.busy === null) return null;
  return { sessionId: session.sessionId, at: new Date(Math.floor(now / BEAT_MS) * BEAT_MS).toISOString(), busy: proc.busy };
}
