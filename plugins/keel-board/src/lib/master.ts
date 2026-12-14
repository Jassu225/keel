// lib/master.ts — the daemon's side of a project's master session
// (docs/briefing.md, "The master" and "Daemon"): the scheduled request files,
// the supervisor that starts or hard-restarts the master, and the stop.
//
// Every project can have its own master, so every project has its own dir,
// <dataDir>/master/<projectId>/ (the same dir keel master start and the
// keel-master mod use, KEEL_MASTER_DIR). Its files:
//   session.json        { v: 1, sessionId, pid, tmuxPane, cwd, startedAt, handoff } — the launcher writes it, the mod fills pid
//   heartbeat.json      { sessionId, at, busy } — the mod, every 30 s
//   requests/<iso>-<trigger>.json  { v: 1, id, trigger, slot, createdAt, prompt } — the daemon writes `schedule`, `catchup` and `stop` ones
//   daemon-state.json   { v: 1, slotAt, lastActionAt, lastAction, wasStopped, stopRequestedAt, missedWhileStopped } — the daemon's own memory across restarts
//   notices.json        { v: 1, items: { <uid>: { hot?, overdue?, lastNag? } } } — the briefing notices the daemon sent
//   launch.log          output of the start/restart commands the daemon runs (append)
//   start-request.json  { v: 1, at, by } — the board's "Start master"; the daemon takes it on its next tick
//
// The decisions (which slot to write, start, restart or stop) are pure functions with
// tests (master.test.ts); the rest is file and process I/O for daemon.ts. What
// the daemon did (starts, restarts, schedule requests) is also kept as history
// in the store's master_events (lib/master-events.ts) for the Activity Log.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchOutcome, type EventOutcome } from './master-events.js';
import { ksPluginRoot } from './ksroot.js';

// ── the commands the daemon runs (plugins/keel/scripts) ──────────────────────
// Kept here, in one place: part D owns these scripts and their flags.
/** The launcher that starts a master (the scripts dir is found by it). */
export const MASTER_START_SCRIPT = 'claude-keel-master';
/**
 * No live master: start the project's (its tmux session, and a window showing it).
 * keel 2.14.0 ignores `--detached` (a master always runs that way); it is still
 * passed so a keel older than this keel-board starts it the same way.
 */
export const masterStartCmd = (projectId: string): readonly string[] => [MASTER_START_SCRIPT, '--project', projectId, '--detached'];

/** A request older than this, with a stale heartbeat, means the master is stuck. */
export const REQUEST_STUCK_MS = 15 * 60_000;
/** A heartbeat older than this is stale (the mod writes one every 30 s). */
export const HEARTBEAT_STALE_MS = 5 * 60_000;
/** A session.json this young with no pid yet is a master still starting up. */
export const START_GRACE_MS = 3 * 60_000;
/** With no pid yet, a heartbeat of the same session this fresh also means
 * "starting", whatever startedAt says (the mod beats every 30 s). */
export const STARTING_BEAT_MS = 2 * 60_000;
/** A schedule slot missed (daemon down, Mac asleep) is still written within this long. */
export const MISSED_SLOT_MS = 6 * 3_600_000;
/** A stop request the session has not acted on within this long: the daemon ends the session. */
export const STOP_GRACE_MS = 3 * 60_000;
/** The most a stop request that was taken (the master is running its stop skill) may take before the daemon ends the session anyway (a wedged session). */
export const STOP_MAX_MS = 20 * 60_000;

export type Trigger = 'schedule' | 'button' | 'restart' | 'catchup' | 'stop';

export interface MasterSession {
  v: 1;
  sessionId: string;
  pid: number | null;
  tmuxPane: string | null;
  cwd: string;
  startedAt: string;
  handoff: string | null;
}

export interface Heartbeat {
  sessionId: string;
  at: string;
  busy: boolean;
}

export interface MasterRequest {
  v: 1;
  id: string;
  trigger: Trigger;
  slot: string | null;
  createdAt: string;
  prompt: string;
}

export interface DaemonState {
  v: 1;
  /** ISO of the newest schedule slot handled (written, or skipped while off). */
  slotAt: string | null;
  /** ISO of the last start/restart the daemon ran. */
  lastActionAt: string | null;
  lastAction: 'start' | 'restart' | null;
  /** The `stopped` flag the daemon last acted on: a change of it is what starts or ends a stop. */
  wasStopped: boolean;
  /** ISO of the stop request it wrote. */
  stopRequestedAt: string | null;
  /** ISO of when the request was seen taken (gone from requests/): the master began its stop skill. The session still alive STOP_GRACE_MS later (and not busy), or STOP_MAX_MS later, is ended. */
  stopTakenAt: string | null;
  /** A scheduled Briefing run came due while the master was stopped: Start writes one `catchup`. */
  missedWhileStopped: boolean;
}

// ── schedule slots ─────────────────────────────────────────────────────────

/** The newest slot at or before `now` (local time), among today's and
 * yesterday's: `{ slot: '06:00', at }`. Null for an empty schedule. */
export function latestSlot(now: Date, schedule: readonly string[]): { slot: string; at: Date } | null {
  let best: { slot: string; at: Date } | null = null;
  for (const slot of schedule) {
    const m = /^(\d{2}):(\d{2})$/.exec(slot);
    if (!m) continue;
    const h = Number(m[1]);
    const min = Number(m[2]);
    let at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min);
    if (at.getTime() > now.getTime()) at = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, h, min);
    if (!best || at.getTime() > best.at.getTime()) best = { slot, at };
  }
  return best;
}

/**
 * What the schedule job does at `now`. Each slot is handled once: written as a
 * request when Briefing applies (`enabled`: on, and the project's profile names
 * a source) and the slot is at most MISSED_SLOT_MS old, else only marked handled
 * (not applying, too old, or the very first run — which arms the clock rather
 * than firing a slot that passed before the feature existed). While the master
 * is `stopped` a slot that would have been written is counted (`missed`), not
 * written. `advanceTo` is the new `slotAt` to remember; null = nothing to do.
 */
export function decideSchedule(input: {
  now: Date;
  schedule: readonly string[];
  enabled: boolean;
  slotAt: string | null;
  stopped?: boolean;
}): { write: { slot: string; at: Date } | null; advanceTo: Date | null; missed: boolean; why: string } {
  const latest = latestSlot(input.now, input.schedule);
  if (!latest) return { write: null, advanceTo: null, missed: false, why: 'no schedule' };
  const handled = input.slotAt ? Date.parse(input.slotAt) : NaN;
  if (Number.isFinite(handled) && handled >= latest.at.getTime()) {
    return { write: null, advanceTo: null, missed: false, why: 'slot already handled' };
  }
  if (!Number.isFinite(handled)) return { write: null, advanceTo: latest.at, missed: false, why: 'first run: armed' };
  if (!input.enabled) return { write: null, advanceTo: latest.at, missed: false, why: 'briefing does not apply' };
  if (input.now.getTime() - latest.at.getTime() > MISSED_SLOT_MS) {
    return { write: null, advanceTo: latest.at, missed: false, why: 'missed by more than 6 h' };
  }
  if (input.stopped) return { write: null, advanceTo: latest.at, missed: true, why: 'master stopped: slot counted as missed' };
  return { write: latest, advanceTo: latest.at, missed: false, why: 'due' };
}

/** The scheduled request's prompt (the keel-master briefing skill: `<trigger> [slot]`). */
export function schedulePrompt(slot: string): string {
  return `/keel-master:briefing schedule ${slot}`;
}

/** The one run after a stop in which slots were missed. */
export const CATCHUP_PROMPT = '/keel-master:briefing catchup';
/** The stop request: the master writes a handoff and ends its session. */
export const STOP_PROMPT = '/keel-master:stop requested from the board';

// ── supervision ────────────────────────────────────────────────────────────

/** What the supervisor does to a master that is not stopped: mark a gone one stopped (it never starts one). */
export type SupervisorAction = 'markStopped';

/**
 * A master that is starting, not down: no live process yet, and session.json has
 * no pid and was written under START_GRACE_MS ago, or the mod is beating for this
 * session (its pid is not recorded nor its process seen yet), or — when
 * `lastActionAt` is given — the daemon ran a start or restart command that long
 * ago and it has not finished starting.
 */
export function masterStarting(input: {
  now: number;
  session: MasterSession | null;
  alive: boolean;
  heartbeat: Heartbeat | null;
  lastActionAt?: number | null;
}): boolean {
  if (input.alive) return false;
  const { now, session } = input;
  if (input.lastActionAt != null && now - input.lastActionAt < START_GRACE_MS) return true;
  if (!session || session.pid !== null) return false;
  const started = Date.parse(session.startedAt);
  // A heartbeat from THIS session (a previous master's last beat says nothing
  // about this one) under STARTING_BEAT_MS old: the mod is running.
  const beatAt = input.heartbeat && input.heartbeat.sessionId === session.sessionId ? Date.parse(input.heartbeat.at) : NaN;
  return (Number.isFinite(started) && now - started < START_GRACE_MS) || (Number.isFinite(beatAt) && now - beatAt < STARTING_BEAT_MS);
}

/** What this session's heartbeat says right now: `busy` / `idle` while it is fresh (under HEARTBEAT_STALE_MS), `none` when missing, stale or another session's. */
export function beatState(now: number, session: MasterSession | null, heartbeat: Heartbeat | null): 'busy' | 'idle' | 'none' {
  if (!session || !heartbeat || heartbeat.sessionId !== session.sessionId) return 'none';
  const at = Date.parse(heartbeat.at);
  if (!Number.isFinite(at) || now - at >= HEARTBEAT_STALE_MS) return 'none';
  return heartbeat.busy ? 'busy' : 'idle';
}

/**
 * What a master that is not stopped needs from its device's daemon. A master
 * is never started or restarted by the daemon on its own (owner's decision): it
 * runs only after Start, and once it is gone (it crashed, exited, the Mac
 * rebooted, or a start failed) it is marked stopped, so it stays down until
 * someone presses Start again. `alive` = session.json names a running Claude
 * process (by pid, or by its session id among live sessions); `lastActionAt` =
 * the daemon's last start command, whose grace counts as starting;
 * `oldestRequestAt` = ms epoch of the oldest file still in requests/.
 * Rules: stopped → nothing; running or still starting → nothing (a request
 * pending > 15 min with a heartbeat older than 5 min, or none, is only
 * reported: Restart is the board's); gone → mark it stopped.
 */
export function decideSupervision(input: {
  now: number;
  stopped?: boolean;
  session: MasterSession | null;
  alive: boolean;
  heartbeat: Heartbeat | null;
  oldestRequestAt: number | null;
  lastActionAt: number | null;
}): { action: SupervisorAction | null; why: string } {
  const { now } = input;
  if (input.stopped) return { action: null, why: 'stopped' };
  if (input.alive) {
    if (input.oldestRequestAt !== null && now - input.oldestRequestAt > REQUEST_STUCK_MS) {
      const beat = input.heartbeat ? Date.parse(input.heartbeat.at) : NaN;
      const beatAge = Number.isFinite(beat) ? now - beat : Infinity;
      if (beatAge > HEARTBEAT_STALE_MS) {
        const mins = Math.round((now - input.oldestRequestAt) / 60_000);
        return {
          action: null,
          why: `stuck: a request pending ${mins} min, heartbeat ${
            Number.isFinite(beatAge) ? `${Math.round(beatAge / 60_000)} min old` : 'missing'
          } (Restart it on the board)`,
        };
      }
    }
    return { action: null, why: 'ok' };
  }
  // Starting, not gone: just launched (by anyone, or by the daemon's start command
  // under its grace) and the mod has not filled pid yet, or the mod is beating for
  // this session but its pid is not recorded (nor its process seen) yet.
  if (masterStarting({ now, session: input.session, alive: false, heartbeat: input.heartbeat, lastActionAt: input.lastActionAt })) {
    return { action: null, why: 'ok' };
  }
  const why = !input.session
    ? 'no master session'
    : input.session.pid
      ? `pid ${input.session.pid} is not running`
      : 'no live process for session.json';
  return { action: 'markStopped', why };
}

/**
 * Whether a "Start master" press should launch one: yes unless a master is
 * running or still starting (the same test as decideSupervision, without the
 * daemon's own last start: a person asked for it).
 */
export function decideManualStart(input: {
  now: number;
  stopped?: boolean;
  session: MasterSession | null;
  alive: boolean;
  heartbeat: Heartbeat | null;
}): { start: boolean; why: string } {
  if (input.stopped) return { start: false, why: 'the master is stopped (Start it on the board first)' };
  const d = decideSupervision({ ...input, oldestRequestAt: null, lastActionAt: null });
  if (d.action === 'markStopped') return { start: true, why: `requested from the board (${d.why})` };
  return { start: false, why: input.alive ? 'the master is already running' : 'the master is still starting' };
}

// ── file I/O ───────────────────────────────────────────────────────────────

/** <dataDir>/master: every project's master dir lives under it. */
export function masterRoot(dataDir: string): string {
  return join(dataDir, 'master');
}

/** One project's master dir (KEEL_MASTER_DIR for its launcher and mod). */
export function masterDir(dataDir: string, projectId: string): string {
  return join(masterRoot(dataDir), projectId);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Write via a dot-file + rename, so a reader (the mod polls every 15 s, and
 * skips dot-files) never sees half a file. */
function writeAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${path.split('/').pop()}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, path);
}

export function readSession(dir: string): MasterSession | null {
  const raw = readJson(join(dir, 'session.json'));
  if (!isObject(raw) || typeof raw.sessionId !== 'string') return null;
  return {
    v: 1,
    sessionId: raw.sessionId,
    pid: typeof raw.pid === 'number' ? raw.pid : null,
    tmuxPane: typeof raw.tmuxPane === 'string' ? raw.tmuxPane : null,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    handoff: typeof raw.handoff === 'string' ? raw.handoff : null,
  };
}

/**
 * The board's "Start master" press, if one is waiting: read and removed in one
 * go (a second tick never sees it). Null when there is none. An unreadable file
 * still counts as a press.
 */
export function takeStartRequest(dir: string): { at: string | null; by: string; from: string | null } | null {
  const path = join(dir, 'start-request.json');
  if (!existsSync(path)) return null;
  const raw = readJson(path);
  try {
    unlinkSync(path);
  } catch {
    // already taken
  }
  return {
    at: isObject(raw) && typeof raw.at === 'string' ? raw.at : null,
    by: isObject(raw) && typeof raw.by === 'string' ? raw.by : 'board',
    // Another device's board asked (masterRequests): its name, for the event.
    from: isObject(raw) && typeof raw.from === 'string' ? raw.from : null,
  };
}

export function readHeartbeat(dir: string): Heartbeat | null {
  const raw = readJson(join(dir, 'heartbeat.json'));
  if (!isObject(raw) || typeof raw.at !== 'string') return null;
  return {
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : '',
    at: raw.at,
    busy: raw.busy === true,
  };
}

export function readDaemonState(dir: string): DaemonState {
  const raw = readJson(join(dir, 'daemon-state.json'));
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  if (!isObject(raw)) return emptyDaemonState();
  return {
    v: 1,
    slotAt: str(raw.slotAt),
    lastActionAt: str(raw.lastActionAt),
    lastAction: raw.lastAction === 'start' || raw.lastAction === 'restart' ? raw.lastAction : null,
    wasStopped: raw.wasStopped === true,
    stopRequestedAt: str(raw.stopRequestedAt),
    stopTakenAt: str(raw.stopTakenAt),
    missedWhileStopped: raw.missedWhileStopped === true,
  };
}

export function emptyDaemonState(): DaemonState {
  return { v: 1, slotAt: null, lastActionAt: null, lastAction: null, wasStopped: false, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: false };
}

export function writeDaemonState(dir: string, state: DaemonState): void {
  writeAtomic(join(dir, 'daemon-state.json'), state);
}

/** notices.json `{ v: 1, items: { <uid>: { hot?, overdue?, lastNag? } } }`:
 * the daemon's own record of the briefing notices it sent (lib/briefing/notices).
 * Kept out of the items so the daemon never writes one. Missing or unreadable
 * → empty (a notice may then be sent once more). */
export function readNotices(dir: string): Record<string, { hot?: string; overdue?: string; lastNag?: string }> {
  const raw = readJson(join(dir, 'notices.json'));
  const out: Record<string, { hot?: string; overdue?: string; lastNag?: string }> = {};
  if (!isObject(raw) || !isObject(raw.items)) return out;
  for (const [uid, n] of Object.entries(raw.items)) {
    if (!isObject(n)) continue;
    const e: { hot?: string; overdue?: string; lastNag?: string } = {};
    for (const k of ['hot', 'overdue', 'lastNag'] as const) if (typeof n[k] === 'string') e[k] = n[k] as string;
    out[uid] = e;
  }
  return out;
}

export function writeNotices(dir: string, items: Record<string, { hot?: string; overdue?: string; lastNag?: string }>): void {
  writeAtomic(join(dir, 'notices.json'), { v: 1, items });
}

/** The pending requests (requests/*.json, dot-files skipped): trigger and when
 * made (createdAt, else the file's mtime). An unreadable file counts with its
 * name's trigger, so it still blocks a duplicate and still ages. */
export function pendingRequests(dir: string): { name: string; trigger: string | null; createdAt: number }[] {
  const reqDir = join(dir, 'requests');
  let names: string[];
  try {
    names = readdirSync(reqDir);
  } catch {
    return [];
  }
  const out: { name: string; trigger: string | null; createdAt: number }[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const path = join(reqDir, name);
    const raw = readJson(path);
    let created = isObject(raw) && typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : NaN;
    if (!Number.isFinite(created)) {
      try {
        created = statSync(path).mtimeMs;
      } catch {
        continue; // taken by the mod between the list and the stat
      }
    }
    const trigger =
      isObject(raw) && typeof raw.trigger === 'string'
        ? raw.trigger
        : (/-([a-z-]+)\.json$/.exec(name)?.[1] ?? null);
    out.push({ name, trigger, createdAt: created });
  }
  return out;
}

/** Write a request file unless one with the same trigger is pending (one per
 * trigger). Returns the written request, or null when it was dropped. */
export function writeRequest(
  dir: string,
  input: { trigger: Trigger; slot: string | null; prompt: string; now?: Date },
): MasterRequest | null {
  if (pendingRequests(dir).some((r) => r.trigger === input.trigger)) return null;
  const createdAt = (input.now ?? new Date()).toISOString();
  const req: MasterRequest = {
    v: 1,
    id: randomUUID(),
    trigger: input.trigger,
    slot: input.slot,
    createdAt,
    prompt: input.prompt,
  };
  writeAtomic(join(dir, 'requests', `${createdAt}-${input.trigger}.json`), req);
  return req;
}

/** Remove the pending request files of one trigger (a stop request, when the master was started again before it ran). Returns how many. */
export function removePendingRequests(dir: string, trigger: Trigger): number {
  let n = 0;
  for (const r of pendingRequests(dir)) {
    if (r.trigger !== trigger) continue;
    try {
      unlinkSync(join(dir, 'requests', r.name));
      n++;
    } catch {
      // taken by the mod meanwhile
    }
  }
  return n;
}

// ── stopping ───────────────────────────────────────────────────────────────

export interface StopDecision {
  /** Write the `stop` request (the stopped flag just turned on and a master lives or is starting). */
  writeStop: boolean;
  /** The master did not stop in time (see decideStop) and the session still lives: end it. */
  kill: boolean;
  /** The stopped flag just turned off: start the master as a Start press does. */
  start: boolean;
  /** …and write one `catchup` request (a scheduled run was missed while stopped and Briefing applies). */
  catchup: boolean;
  /** A stop request still waiting would stop the master just started: remove it. */
  dropStop: boolean;
  next: { wasStopped: boolean; stopRequestedAt: number | null; stopTakenAt: number | null; missedWhileStopped: boolean };
  why: string;
}

/**
 * What the `stopped` flag (meta/settings.masters[id].stopped) asks of the
 * daemon, from the flag it last acted on (`wasStopped`, kept in daemon-state):
 * - turned on, a master lives or is still starting (`starting`: its process
 *   is not seen yet; the mod takes the request once it has loaded) → write the
 *   stop request;
 * - the request is then watched: seen gone from requests/ (`stopPending` false)
 *   = taken, the master runs its stop skill (`stopTakenAt`). The session still
 *   lives STOP_GRACE_MS after that and its heartbeat does not say busy → end it;
 *   whatever the heartbeat says, STOP_MAX_MS after → end it (a wedged session).
 *   A request nobody took while the mod is not beating (`beat` none) for
 *   STOP_GRACE_MS → end it (nothing will take it). A master that beats and is
 *   busy with something else is left to finish and take it. Asked again after
 *   the same wait while it lives;
 * - turned off → start the master, plus one catch-up run when slots were
 *   missed while stopped and Briefing applies. While Briefing's applicability
 *   is still unknown (`briefingApplies` null) the missed flag is kept, and the
 *   catch-up decided on a later call (the not-stopped branch) once it is known.
 * A master someone launched by hand while stopped is left alone.
 */
export function decideStop(input: {
  now: number;
  stopped: boolean;
  wasStopped: boolean;
  alive: boolean;
  /** No live process yet, but a master is launching (masterStarting). */
  starting?: boolean;
  stopRequestedAt: number | null;
  stopTakenAt?: number | null;
  /** A `stop` request file is still in requests/ (default: yes, as long as nothing says otherwise). */
  stopPending?: boolean;
  /** The master's heartbeat now (beatState); default `none`. */
  beat?: 'busy' | 'idle' | 'none';
  missedWhileStopped: boolean;
  briefingApplies: boolean | null;
}): StopDecision {
  const none = { writeStop: false, kill: false, start: false, catchup: false, dropStop: false };
  const takenAt = input.stopTakenAt ?? null;
  const beat = input.beat ?? 'none';
  const keep = { wasStopped: input.stopped, stopRequestedAt: input.stopRequestedAt, stopTakenAt: takenAt, missedWhileStopped: input.missedWhileStopped };
  const lives = input.alive || input.starting === true;
  if (input.stopped) {
    if (!input.wasStopped) {
      if (!lives) return { ...none, next: { ...keep, stopRequestedAt: null, stopTakenAt: null }, why: 'stopped, no master running' };
      return {
        ...none,
        writeStop: true,
        next: { ...keep, stopRequestedAt: input.now, stopTakenAt: null },
        why: input.alive ? 'stopped: asking the master to stop' : 'stopped: the master is still starting, its stop request waits for it',
      };
    }
    if (input.stopRequestedAt === null) return { ...none, next: keep, why: 'stopped' };
    if (!lives) return { ...none, next: { ...keep, stopRequestedAt: null, stopTakenAt: null }, why: 'stopped: the master ended' };
    // Taken: the request left requests/ (the mod took it, or dropped it).
    const taken = takenAt ?? (input.stopPending === false ? input.now : null);
    const next = { ...keep, stopTakenAt: taken };
    if (!input.alive) return { ...none, next, why: 'stopped: waiting for the starting master to take the stop request' };
    let kill = false;
    let why = 'stopped: waiting for the master to stop';
    if (taken !== null) {
      const age = input.now - taken;
      if (age >= STOP_MAX_MS) {
        kill = true;
        why = 'the master did not finish stopping within 20 min: ending its session';
      } else if (age >= STOP_GRACE_MS && beat !== 'busy') {
        kill = true;
        why = 'the master did not stop within 3 min of taking the request: ending its session';
      }
    } else if (beat === 'none' && input.now - input.stopRequestedAt >= STOP_GRACE_MS) {
      kill = true;
      why = 'nothing took the stop request within 3 min (the master is not beating): ending its session';
    }
    if (kill) return { ...none, kill: true, next: { ...next, stopRequestedAt: input.now, stopTakenAt: input.now }, why };
    return { ...none, next, why };
  }
  if (!input.wasStopped) {
    // Started earlier while Briefing's applicability was unknown: decide the catch-up now it is.
    if (input.missedWhileStopped && input.briefingApplies !== null) {
      return {
        ...none,
        catchup: input.briefingApplies,
        next: { ...keep, missedWhileStopped: false },
        why: input.briefingApplies ? 'a run was missed while stopped: catching up' : 'not stopped',
      };
    }
    return { ...none, next: keep, why: 'not stopped' };
  }
  const catchup = input.missedWhileStopped && input.briefingApplies === true;
  const wait = input.missedWhileStopped && input.briefingApplies === null;
  return {
    ...none,
    start: true,
    catchup,
    dropStop: true,
    next: { wasStopped: false, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: wait },
    why: catchup ? 'started again; a run was missed while stopped' : wait ? 'started again; a run was missed while stopped (the catch-up waits for the project\'s sources)' : 'started again',
  };
}

/** The state a project's daemon file starts from when its master has just moved to this device: nothing of an earlier stint here (stop, taken request, missed runs) carries over, `wasStopped` is the flag as it is now (so no stop or start fires for it). The schedule's slot and the last action are kept. */
export function stateOnTakeover(prev: DaemonState, stopped: boolean): DaemonState {
  return { ...prev, wasStopped: stopped, stopRequestedAt: null, stopTakenAt: null, missedWhileStopped: false };
}

/** The tmux session name chars: tmux can't hold `.`, `:` or blanks, so the launcher (lib/master-project.sh kmp_resolve, `tr -c 'A-Za-z0-9_-' '-'`) turns every other byte into `-`. */
export function safeMasterName(name: string): string {
  return Array.from(Buffer.from(name, 'utf8'), (b) => (/[A-Za-z0-9_-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : '-')).join('');
}

/** The project's master tmux session, peer name and Remote Control name: `<safe project name>-master`. */
export function masterTmuxSession(projectName: string): string {
  return `${safeMasterName(projectName)}-master`;
}

/** What endMasterSession runs; replaced in tests. */
export interface EndDeps {
  /** The tmux session name of a pane (null when it cannot be told). */
  paneSession(pane: string): string | null;
  killPane(pane: string): void;
  kill(pid: number): void;
}

const tmuxEnv = (): NodeJS.ProcessEnv => ({ ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}` });

const realEnd: EndDeps = {
  // tmux lives in Homebrew, which launchd's PATH lacks (as the launcher adds).
  paneSession(pane) {
    try {
      return execFileSync('tmux', ['display-message', '-p', '-t', pane, '#{session_name}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: tmuxEnv() }).trim() || null;
    } catch {
      return null;
    }
  },
  killPane(pane) {
    execFileSync('tmux', ['kill-pane', '-t', pane], { stdio: 'ignore', env: tmuxEnv() });
  },
  kill(pid) {
    process.kill(pid, 'SIGTERM');
  },
};

/**
 * End a master session that did not stop: its tmux pane — only when the pane
 * sits in the project's own master tmux session `tmuxSession` (never a terminal
 * the master was run from by hand, as keel session restart --stop checks) — then
 * its process (SIGTERM). Returns what was done, for the log.
 */
export function endMasterSession(session: MasterSession | null, pid: number | null, tmuxSession: string | null = null, deps: EndDeps = realEnd): string {
  const done: string[] = [];
  if (session?.tmuxPane) {
    const pane = session.tmuxPane;
    const inSession = tmuxSession ? deps.paneSession(pane) : null;
    if (tmuxSession && inSession === tmuxSession) {
      try {
        deps.killPane(pane);
        done.push(`killed tmux pane ${pane}`);
      } catch {
        done.push(`tmux pane ${pane} not killed`);
      }
    } else done.push(`tmux pane ${pane} left (not in ${tmuxSession ?? 'the master tmux session'})`);
  }
  const target = pid ?? session?.pid ?? null;
  if (target) {
    try {
      deps.kill(target);
      done.push(`SIGTERM to ${target}`);
    } catch {
      done.push(`pid ${target} not signalled`);
    }
  }
  return done.join(', ') || 'nothing to end';
}

// ── processes ──────────────────────────────────────────────────────────────

/** Whether `pid` is a running Claude process (the same test keel master start
 * uses: `ps` shows a command containing "claude"). */
export function pidIsClaude(pid: number): boolean {
  try {
    const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return cmd.includes('claude');
  } catch {
    return false; // ps exits 1 for no such process
  }
}

let scriptsDirCache: string | null = null;

/**
 * The keel plugin's scripts/, where keel master start and keel session restart live.
 * KEEL_SCRIPTS_DIR overrides; else the keel plugin's folder (lib/ksroot.ts: the
 * registry, then `claude plugin list`; clone or installed); else walk up from
 * this file to a dir holding ks/scripts (running from the repo); else ask the
 * login shell (the commands on PATH). A miss is not cached: the next action
 * looks again.
 */
export function ksScriptsDir(): string | null {
  if (scriptsDirCache) return scriptsDirCache;
  const has = (d: string) => existsSync(join(d, MASTER_START_SCRIPT));
  const env = process.env.KEEL_SCRIPTS_DIR;
  if (env && has(env)) return (scriptsDirCache = env);
  const ksRoot = ksPluginRoot('keel');
  if (ksRoot && has(join(ksRoot, 'scripts'))) return (scriptsDirCache = join(ksRoot, 'scripts'));
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const cand = join(dir, 'keel', 'scripts');
    if (has(cand)) return (scriptsDirCache = cand);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  try {
    const found = execFileSync('/bin/zsh', ['-c', `${LOGIN_PRELUDE} command -v ${MASTER_START_SCRIPT}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (found) scriptsDirCache = dirname(found);
  } catch {
    // not on the login shell's PATH either
  }
  return scriptsDirCache;
}

// The user's shell setup, for PATH (tmux, jq, claude live in Homebrew and
// ~/.local, which launchd's PATH lacks) — the same prelude lib/notify uses.
const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

/**
 * Run a supervisor command (masterStartCmd) from
 * plugins/keel/scripts through the login shell's PATH, detached so it outlives a
 * daemon restart. Its output goes to `<masterDir>/launch.log` (append), not to
 * pipes: a pipe to the daemon would SIGPIPE the command if the daemon exited
 * while it ran (the restart command can outlive a daemon restart). The exit
 * code is logged when the daemon is still around to see it.
 *
 * `onDone` (once): `{result: 'failed', detail}` when the command could not be
 * launched, else its exit through `launchOutcome` — what the Activity Log's
 * master event records. Never called when the daemon exits first.
 */
export function runMasterCommand(
  cmd: readonly string[],
  masterDirPath: string,
  log: (...a: unknown[]) => void,
  onDone?: (outcome: EventOutcome) => void,
): void {
  let reported = false;
  const done = (o: EventOutcome): void => {
    if (reported) return;
    reported = true;
    try {
      onDone?.(o);
    } catch (e) {
      log('master: onDone failed', (e as Error)?.message);
    }
  };
  const dir = ksScriptsDir();
  if (!dir) {
    log(`master: cannot run ${cmd.join(' ')} — plugins/keel/scripts not found (set KEEL_SCRIPTS_DIR)`);
    done({ result: 'failed', detail: 'plugins/keel/scripts not found (set KEEL_SCRIPTS_DIR)' });
    return;
  }
  const [name, ...args] = cmd;
  const script = join(dir, name!);
  const logPath = join(masterDirPath, 'launch.log');
  let out: number;
  try {
    mkdirSync(masterDirPath, { recursive: true });
    out = openSync(logPath, 'a');
    writeSync(out, `\n── ${new Date().toISOString()} ${cmd.join(' ')}\n`);
  } catch (e) {
    log(`master: cannot open ${logPath}:`, (e as Error).message);
    done({ result: 'failed', detail: `cannot open ${logPath}: ${(e as Error).message}` });
    return;
  }
  // The daemon's own node first: the scripts run `node …/datadir.mjs`.
  // The login shell (zsh -c sourcing the profile) is what puts tmux/claude on
  // PATH under launchd. The shell string is fixed: the script and its args go
  // in as argv ($0 "$@"), never interpolated into it.
  const prelude = `${LOGIN_PRELUDE} export PATH="$KEEL_BOARD_NODE_DIR:$PATH";`;
  try {
    const child = spawn('/bin/zsh', ['-c', `${prelude} exec "$0" "$@"`, script, ...args], {
      stdio: ['ignore', out, out],
      detached: true,
      // KEEL_MASTER_DIR: the scripts use the project's master dir instead of
      // resolving the data dir again under launchd's environment. Set only for
      // these two commands, not in the daemon's own env.
      env: { ...process.env, KEEL_BOARD_NODE_DIR: dirname(process.execPath), KEEL_MASTER_DIR: masterDirPath },
    });
    child.on('error', (e: Error) => {
      log(`master: ${cmd.join(' ')} failed to spawn:`, e.message);
      done({ result: 'failed', detail: `failed to spawn: ${e.message}` });
    });
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      log(`master: ${cmd.join(' ')} exited ${signal ?? code} (output in ${logPath})`);
      done(launchOutcome(code, signal));
    });
    child.unref();
    log(`master: launched ${cmd.join(' ')} (pid ${child.pid ?? '?'}, output in ${logPath})`);
  } catch (e) {
    log(`master: ${cmd.join(' ')} failed to spawn:`, (e as Error)?.message);
    done({ result: 'failed', detail: `failed to spawn: ${(e as Error)?.message}` });
  } finally {
    closeSync(out); // the child holds its own copy of the descriptor
  }
}

// ── the master's status (published to devices/{self}.masters[projectId]) ───
// A port of the board's read (web/lib/masterFiles.ts masterStatus): the master
// device's daemon publishes it so the boards of other devices can show it
// (they can't read this device's files). Keep the two in step.

/** No heartbeat for this long while the process lives → 'stale' (the mod beats every 30 s). */
export const STATUS_STALE_MS = 2 * 60_000;

export type MasterState = 'none' | 'starting' | 'down' | 'stale' | 'busy' | 'live';

/** The board's MasterStatus (web/lib/types.ts), plus what devices/{id}.masters needs. */
export interface MasterStatusView {
  state: MasterState;
  session: MasterSession | null;
  heartbeat: Heartbeat | null;
  alive: boolean;
  heartbeatAgeMs: number | null;
  bridgeSessionId: string | null;
  pending: string[];
  /** Briefing's switch and slots, and whether it applies to this project (on, and its profile names a source). */
  briefing: { enabled: boolean; schedule: string[]; applies: boolean };
  /** The master is stopped on purpose (meta/settings.masters[id].stopped). */
  stopped: boolean;
  /** The heartbeat's time (null without one): a remote board computes the age itself. */
  heartbeatAt: string | null;
  /** The master's live pid, or null. */
  pid: number | null;
  /** When the daemon read this. */
  publishedAt: string;
}

/** The status from what was read (pure): the board's rules, the daemon's liveness. */
export function masterStatusOf(input: {
  now: number;
  session: MasterSession | null;
  heartbeat: Heartbeat | null;
  pid: number | null;
  bridgeSessionId: string | null;
  pending: string[];
  briefing: { enabled: boolean; schedule: string[]; applies: boolean };
  stopped: boolean;
}): MasterStatusView {
  const { now, session, pending, briefing, stopped } = input;
  const publishedAt = new Date(now).toISOString();
  if (!session) {
    return {
      state: 'none',
      session: null,
      heartbeat: input.heartbeat,
      alive: false,
      heartbeatAgeMs: null,
      bridgeSessionId: null,
      pending,
      briefing,
      stopped,
      heartbeatAt: input.heartbeat?.at ?? null,
      pid: null,
      publishedAt,
    };
  }
  const alive = input.pid !== null;
  // A heartbeat counts only when it is this session's.
  const beat = input.heartbeat && input.heartbeat.sessionId === session.sessionId ? input.heartbeat : null;
  const beatAt = beat?.at ? Date.parse(beat.at) : NaN;
  const heartbeatAgeMs = Number.isFinite(beatAt) ? Math.max(0, now - beatAt) : null;
  const fresh = heartbeatAgeMs != null && heartbeatAgeMs < STATUS_STALE_MS;
  const startedAt = Date.parse(session.startedAt ?? '');
  const starting = !alive && !session.pid && Number.isFinite(startedAt) && now - startedAt < START_GRACE_MS;
  const state: MasterState = !alive ? (starting ? 'starting' : 'down') : !fresh ? 'stale' : beat?.busy ? 'busy' : 'live';
  return {
    state,
    session,
    heartbeat: beat,
    alive,
    heartbeatAgeMs,
    bridgeSessionId: alive ? input.bridgeSessionId : null,
    pending,
    briefing,
    stopped,
    heartbeatAt: beat?.at ?? null,
    pid: input.pid,
    publishedAt,
  };
}

/** What changes when the status does (the age and the read time move on every read). */
export function masterStatusSig(v: MasterStatusView): string {
  const { heartbeatAgeMs: _age, publishedAt: _at, ...rest } = v;
  void _age;
  void _at;
  return JSON.stringify(rest);
}

const claudeSessionsDir = (): string => join(homedir(), '.claude', 'sessions');

/** The master's live pid: session.json's when it runs `claude`; else the interactive
 * Claude process carrying its session id (~/.claude/sessions/<pid>.json). */
function livePid(session: MasterSession, isClaude: (pid: number) => boolean): number | null {
  if (session.pid) return isClaude(session.pid) ? session.pid : null;
  let names: string[];
  try {
    names = readdirSync(claudeSessionsDir()).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return null;
  }
  for (const n of names) {
    const f = readJson(join(claudeSessionsDir(), n));
    if (isObject(f) && f.kind === 'interactive' && f.sessionId === session.sessionId && typeof f.pid === 'number' && isClaude(f.pid))
      return f.pid;
  }
  return null;
}

/** Remote Control's session id, from Claude Code's own ~/.claude/sessions/<pid>.json. */
function bridgeSessionIdOf(session: MasterSession, pid: number | null): string | null {
  if (!pid) return null;
  const f = readJson(join(claudeSessionsDir(), `${pid}.json`));
  if (!isObject(f) || typeof f.bridgeSessionId !== 'string' || !f.bridgeSessionId) return null;
  // The pid may have been reused by another Claude process.
  if (typeof f.sessionId === 'string' && f.sessionId && f.sessionId !== session.sessionId) return null;
  return f.bridgeSessionId;
}

/** Read the master's status from its files (what the board's /api/briefing/master shows on this device). */
export function readMasterStatus(
  dir: string,
  opts: {
    now?: number;
    briefing: { enabled: boolean; schedule: string[]; applies: boolean };
    stopped?: boolean;
    isClaude?: (pid: number) => boolean;
  },
): MasterStatusView {
  const now = opts.now ?? Date.now();
  const session = readSession(dir);
  const heartbeat = readHeartbeat(dir);
  const pending = pendingRequests(dir)
    .map((r) => r.name)
    .sort();
  const pid = session ? livePid(session, opts.isClaude ?? pidIsClaude) : null;
  return masterStatusOf({
    now,
    session,
    heartbeat,
    pid,
    bridgeSessionId: session ? bridgeSessionIdOf(session, pid) : null,
    pending,
    briefing: opts.briefing,
    stopped: opts.stopped === true,
  });
}

// ── requests from other devices (masterRequests) ───────────────────────────

/** A request older than this is dropped unread: the device that asked has long moved on. */
export const REMOTE_REQUEST_TTL_MS = 15 * 60_000;

/** The board's prompts (plugins/keel-master/hooks/master.ts defaultPrompt; web/lib/masterFiles.ts PROMPTS). */
export const BOARD_PROMPTS: Record<'button' | 'restart', string> = {
  button: '/keel-master:briefing button',
  restart: '/keel-master:restart requested from the board',
};

/** Leave start-request.json (the board's "Start master") for the master job, as the local board does. */
export function writeStartRequest(dir: string, input: { by: string; from?: string | null; now?: Date }): void {
  writeAtomic(join(dir, 'start-request.json'), {
    v: 1,
    at: (input.now ?? new Date()).toISOString(),
    by: input.by,
    ...(input.from ? { from: input.from } : {}),
  });
}
