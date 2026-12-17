// lib/masterFiles.ts — SERVER-only: a project's master session files under
// <dataDir>/master/<projectId>/ (docs/briefing.md, "The master"). One master
// per project; the board finds it only through these, and asks it for a run or
// a restart by dropping a request file the master's mod picks up.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { boardDataDir } from './boardConfig';
import { projectBlock } from './projectSettings';
import { cachedDevice } from './daemonFiles';
import { deviceId, deviceIdentity } from './device';
import { effectiveMasterProject, isProjectId, masterSettingOf } from './projects';
import { addMasterRequestDoc, getDeviceDoc, getSettingsDoc, serverConfig } from './serverdb';
import { readTrackedProjects } from './trackedFile';
import { expandHome } from './ksconfig';
import type {
  DeviceDoc,
  DeviceMasterStatus,
  MasterDeviceInfo,
  MasterHeartbeatFile,
  MasterRequestDoc,
  MasterSessionFile,
  MasterStatus,
  SettingsDoc,
} from './types';
import { boardFiles } from './keel-home.mjs';

/** No heartbeat for this long while the process lives → 'stale' (it beats every 30 s). */
const STALE_MS = 2 * 60_000;

export type BoardTrigger = 'button' | 'restart';

/** Same defaults as the master mod (plugins/keel-master/hooks/master.ts defaultPrompt). */
const PROMPTS: Record<BoardTrigger, string> = {
  button: '/keel-master:briefing button',
  restart: '/keel-master:restart requested from the board',
};

/** A project's own folder: <dataDir>/master/<projectId>. The id is checked (a project id never holds a `/` or `..`). */
export function masterDirOf(projectId: string, dataDir: string = boardDataDir()): string {
  if (!isProjectId(projectId)) throw new Error(`not a project id: ${String(projectId)}`);
  return join(boardFiles(dataDir).master, projectId);
}
const requestsDir = (projectId: string): string => join(masterDirOf(projectId), 'requests');

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** A session.json this young with no pid and no process yet is a master still
 * starting (src/lib/master.ts START_GRACE_MS). */
const START_GRACE_MS = 3 * 60_000;

const claudeSessionsDir = (): string => join(homedir(), '.claude', 'sessions');

/** Whether `pid` is a running Claude process: `ps` shows a command containing
 * "claude" — the daemon's test (src/lib/master.ts pidIsClaude), so the board
 * and the daemon agree on whether the master lives (a reused pid fails it). */
function pidIsClaude(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    return cmd.includes('claude');
  } catch {
    return false; // ps exits 1 for no such process
  }
}

/** The master's live pid: session.json's when it runs `claude`; else (no pid
 * yet — the mod fills it once loaded) the interactive Claude process with its
 * session id in ~/.claude/sessions/<pid>.json, as the daemon's liveSessions
 * match does. Null when neither runs. */
function livePid(session: MasterSessionFile): number | null {
  if (session.pid) return pidIsClaude(session.pid) ? session.pid : null;
  let names: string[];
  try {
    names = readdirSync(claudeSessionsDir()).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return null;
  }
  for (const n of names) {
    const f = readJson<{ pid?: number; sessionId?: string; kind?: string }>(join(claudeSessionsDir(), n));
    if (f?.kind === 'interactive' && f.sessionId === session.sessionId && typeof f.pid === 'number' && pidIsClaude(f.pid))
      return f.pid;
  }
  return null;
}

/** Pending request files, oldest first (the mod ignores dot-files: our temp
 * names), each with its trigger read from the file — as the daemon does
 * (src/lib/master.ts pendingRequests; the web can't import src, so this is a
 * deliberate copy: keep the two in step). An unreadable file counts with its
 * name's trigger, so it still blocks a duplicate. */
function pendingRequests(projectId: string): { name: string; trigger: string | null }[] {
  let names: string[];
  try {
    names = readdirSync(requestsDir(projectId))
      .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    const raw = readJson<{ trigger?: unknown }>(join(requestsDir(projectId), name));
    const trigger =
      raw && typeof raw.trigger === 'string' ? raw.trigger : (/-([a-z-]+)\.json$/.exec(name)?.[1] ?? null);
    return { name, trigger };
  });
}

/** Remote Control's session id, from Claude Code's own ~/.claude/sessions/<pid>.json. */
function bridgeSessionId(session: MasterSessionFile, pid: number | null): string | null {
  if (!pid) return null;
  const f = readJson<{ sessionId?: string; bridgeSessionId?: string }>(join(claudeSessionsDir(), `${pid}.json`));
  if (!f || typeof f.bridgeSessionId !== 'string' || !f.bridgeSessionId) return null;
  // The pid may have been reused by another Claude process.
  if (f.sessionId && f.sessionId !== session.sessionId) return null;
  return f.bridgeSessionId;
}

const DEFAULT_SCHEDULE = ['00:00', '06:00', '12:00', '18:00'];

/** A project's `briefing` settings, the parts the page shows (src/lib/boardsettings.ts owns them; lib/projectSettings.ts). */
function briefingSchedule(projectId: string | null): MasterStatus['briefing'] {
  const s = readJson<Record<string, unknown>>(boardFiles(boardDataDir()).settings);
  const b = ((s ? projectBlock(s, projectId, 'briefing') : undefined) ?? {}) as { enabled?: unknown; schedule?: unknown };
  const schedule = Array.isArray(b.schedule)
    ? [...new Set(b.schedule.filter((x): x is string => typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x)))].sort()
    : DEFAULT_SCHEDULE;
  return { enabled: b.enabled === true, schedule };
}

/** One project's master, from this device's files for it. */
export function masterStatus(projectId: string, now = Date.now()): MasterStatus {
  const dir = masterDirOf(projectId);
  const session = readJson<MasterSessionFile>(join(dir, 'session.json'));
  const heartbeat = readJson<MasterHeartbeatFile>(join(dir, 'heartbeat.json'));
  const pending = pendingRequests(projectId).map((r) => r.name);
  const briefing = briefingSchedule(projectId);
  if (!session || typeof session.sessionId !== 'string') {
    return {
      state: 'none',
      session: null,
      heartbeat,
      alive: false,
      heartbeatAgeMs: null,
      bridgeSessionId: null,
      pending,
      briefing,
    };
  }
  // Liveness as the daemon judges it (src/daemon.ts masterSuperviseTick): the
  // process, not the heartbeat. A heartbeat counts only when it is this
  // session's — a previous master's last beat says nothing about this one.
  const pid = livePid(session);
  const alive = pid !== null;
  const beat = heartbeat && heartbeat.sessionId === session.sessionId ? heartbeat : null;
  const beatAt = beat?.at ? Date.parse(beat.at) : NaN;
  const heartbeatAgeMs = Number.isFinite(beatAt) ? Math.max(0, now - beatAt) : null;
  const fresh = heartbeatAgeMs != null && heartbeatAgeMs < STALE_MS;
  const startedAt = Date.parse(session.startedAt ?? '');
  const starting = !alive && !session.pid && Number.isFinite(startedAt) && now - startedAt < START_GRACE_MS;
  const state: MasterStatus['state'] = !alive
    ? starting
      ? 'starting'
      : 'down'
    : !fresh
      ? 'stale'
      : beat?.busy
        ? 'busy'
        : 'live';
  return {
    state,
    session,
    heartbeat: beat,
    alive,
    heartbeatAgeMs,
    bridgeSessionId: alive ? bridgeSessionId(session, pid) : null,
    pending,
    briefing,
  };
}

/**
 * "Start master": leave `<masterDir>/start-request.json` for the daemon, which
 * watches for it and launches keel master start --project <id> --detached
 * within a second (its 60 s tick is the fallback), briefing on or off
 * (src/daemon.ts masterSuperviseTick). The board doesn't launch it
 * itself: the daemon owns that, with its own checks. Refused when the master is
 * running or starting ({ dropped, why }).
 */
export function writeStartRequest(projectId: string, now = Date.now()): { dropped: boolean; why: string } {
  const st = masterStatus(projectId, now);
  if (st.alive) return { dropped: true, why: 'the master is already running' };
  if (st.state === 'starting') return { dropped: true, why: 'the master is still starting' };
  const dir = masterDirOf(projectId);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.start-request.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ v: 1, at: new Date(now).toISOString(), by: 'board' }, null, 2)}\n`);
  renameSync(tmp, join(dir, 'start-request.json'));
  return { dropped: false, why: 'the daemon starts it now' };
}

// ── the master of a project, wherever it runs ───────────────────────────────
// Each project's master runs on the device meta/settings.masters[projectId]
// names. On that device the board uses the files above. Elsewhere it reads the
// status its daemon publishes to devices/{id}.masters[projectId]
// (src/lib/master.ts readMasterStatus, the same read as masterStatus() above)
// and asks through a masterRequests doc (with the projectId), which the master
// device's daemon turns into these files. On PocketBase (one device) and
// before the device backfill, always the local files. A project with no master
// device has status "none" and no files are read.

/** The master device's heartbeat older than this: asleep or offline. */
export const DEVICE_OFFLINE_MS = 5 * 60_000;

export type { MasterDeviceInfo };

/** GET /api/briefing/master: the board's MasterStatus, plus where the master runs and whether it is stopped. */
export type MasterStatusResponse = MasterStatus & { device?: MasterDeviceInfo; stopped?: boolean };

export type MasterTarget =
  /** `none`: the project has no master device (nothing to read or ask). */
  | { local: true; masterDeviceId: string | null; none?: boolean; stopped: boolean }
  | { local: false; masterDeviceId: string; self: string; device: DeviceDoc | null; stopped: boolean };

/** The daemon's mirror of the shared settings (board-settings.json): `masters` and the retired masterDeviceId / masterProjectId. */
export interface MirroredSettings {
  masters?: SettingsDoc['masters'];
  masterDeviceId?: string | null;
  masterProjectId?: string | null;
}
function mirroredSettings(): MirroredSettings | null {
  return readJson<MirroredSettings>(boardFiles(boardDataDir()).settings);
}

/** The project the retired single master belonged to, for a store with no `masters` yet (this Mac's tracked.json and KEEL_PROJECT_ROOT_PATH). */
export function legacyMasterProject(masterProjectId?: string | null): string | null {
  const tracked = readTrackedProjects(boardDataDir());
  const root = process.env.KEEL_PROJECT_ROOT_PATH ? expandHome(process.env.KEEL_PROJECT_ROOT_PATH) : null;
  return effectiveMasterProject({
    masterProjectId,
    rootPath: root,
    tracked,
    followed: tracked.map((t) => ({ id: t.id, name: t.name })),
    projects: [],
  });
}

/** Where a project's master runs, from the shared settings alone: none, this device, or another (pure; `self` = this device's id). */
export function placeOf(
  settings: MirroredSettings | null | undefined,
  projectId: string,
  self: string,
  legacyProject: string | null = legacyMasterProject(settings?.masterProjectId),
): { place: 'none' | 'here' | 'elsewhere'; deviceId: string | null; stopped: boolean } {
  const set = masterSettingOf(settings as Pick<SettingsDoc, 'masters' | 'masterDeviceId' | 'masterProjectId'> | null, projectId, legacyProject);
  if (!set.deviceId) return { place: 'none', deviceId: null, stopped: set.stopped };
  return { place: set.deviceId === self ? 'here' : 'elsewhere', deviceId: set.deviceId, stopped: set.stopped };
}

/**
 * PocketBase (one device): the master is always this device's, but the shared
 * settings row still says whether a project has one and whether it is stopped
 * (no master / stopped are refused as on Firestore). A row that holds no master
 * setting at all (no `masters`, no old masterDeviceId: never set up) leaves
 * this device's files as they were.
 */
export function pocketbaseTarget(settings: MirroredSettings | null | undefined, projectId: string): MasterTarget {
  if (!settings || (!settings.masters && !settings.masterDeviceId)) return { local: true, masterDeviceId: null, stopped: false };
  const p = placeOf(settings, projectId, deviceId(boardDataDir()));
  if (p.place === 'none') return { local: true, masterDeviceId: null, none: true, stopped: p.stopped };
  return { local: true, masterDeviceId: p.deviceId, stopped: p.stopped };
}

/** Where the project's master runs, as this board sees it. */
export async function masterTarget(projectId: string): Promise<MasterTarget> {
  if (serverConfig().dbProvider !== 'firestore') return pocketbaseTarget(await getSettingsDoc(), projectId);
  const settings = await getSettingsDoc();
  // No meta/settings (before the device backfill): this device's files.
  if (settings === null) return { local: true, masterDeviceId: null, stopped: false };
  // Unreadable (offline, no snapshot): the daemon's mirror in board-settings.json.
  const p = placeOf(settings === undefined ? mirroredSettings() : settings, projectId, deviceId(boardDataDir()));
  if (p.place === 'none') return { local: true, masterDeviceId: null, none: true, stopped: p.stopped };
  if (p.place === 'here') return { local: true, masterDeviceId: p.deviceId, stopped: p.stopped };
  const device = await getDeviceDoc(p.deviceId!).catch(() => null);
  return { local: false, masterDeviceId: p.deviceId!, self: deviceId(boardDataDir()), device, stopped: p.stopped };
}

/**
 * Where the project's master runs, from this device's daemon's files only (no
 * store read): `masters` from its board-settings.json mirror, the master
 * device's published status from devices.json, which the daemon rewrites on
 * every change of its devices listener. For GET /api/briefing/master, which
 * every open tab polls. Actions (a press) use masterTarget(): one store read.
 */
export function masterTargetFromFiles(projectId: string): MasterTarget {
  const mirror = mirroredSettings();
  if (serverConfig().dbProvider !== 'firestore') return pocketbaseTarget(mirror, projectId);
  // Before the device backfill the mirror has no master at all: this device's files.
  if (!mirror || (!mirror.masters && !mirror.masterDeviceId)) return { local: true, masterDeviceId: null, stopped: false };
  const self = deviceId(boardDataDir());
  const p = placeOf(mirror, projectId, self);
  if (p.place === 'none') return { local: true, masterDeviceId: null, none: true, stopped: p.stopped };
  if (p.place === 'here') return { local: true, masterDeviceId: p.deviceId, stopped: p.stopped };
  const c = cachedDevice(p.deviceId!);
  const device = c
    ? ({ deviceId: c.deviceId, name: c.name, lastSeenAt: c.lastSeenAt, masters: c.masters ?? c.mastersStatus ?? undefined } as unknown as DeviceDoc)
    : null;
  return { local: false, masterDeviceId: p.deviceId!, self, device, stopped: p.stopped };
}

function deviceInfo(id: string, d: DeviceDoc | null, remote: boolean, now: number): MasterDeviceInfo {
  const seen = d?.lastSeenAt ? Date.parse(d.lastSeenAt) : NaN;
  return {
    deviceId: id,
    name: d?.name || d?.defaultName || id,
    remote,
    lastSeenAt: d?.lastSeenAt ?? null,
    offline: remote && (!Number.isFinite(seen) || now - seen > DEVICE_OFFLINE_MS),
  };
}

/** A project with no master: nothing to read. */
function noMaster(projectId: string, stopped = false): MasterStatusResponse {
  return {
    state: 'none',
    session: null,
    heartbeat: null,
    alive: false,
    heartbeatAgeMs: null,
    bridgeSessionId: null,
    pending: [],
    briefing: briefingSchedule(projectId),
    ...(stopped ? { stopped } : {}),
  };
}

/** The project's master status from what its device published (devices/{id}.masters[projectId]). */
export function remoteMasterStatus(
  target: Extract<MasterTarget, { local: false }>,
  projectId: string,
  now = Date.now(),
): MasterStatusResponse {
  const published = (target.device?.masters ?? null) as Record<string, DeviceMasterStatus> | null;
  const m = (published?.[projectId] ?? null) as (Partial<MasterStatus> & { heartbeatAt?: string | null }) | null;
  const beatAt = m?.heartbeatAt ? Date.parse(m.heartbeatAt) : NaN;
  const status: MasterStatus = {
    state: m?.state ?? 'none',
    session: m?.session ?? null,
    heartbeat: m?.heartbeat ?? null,
    alive: m?.alive === true,
    // Recomputed here: the published age is as old as the publish.
    heartbeatAgeMs: Number.isFinite(beatAt) ? Math.max(0, now - beatAt) : (m?.heartbeatAgeMs ?? null),
    bridgeSessionId: m?.bridgeSessionId ?? null,
    pending: Array.isArray(m?.pending) ? m!.pending : [],
    // The shared settings: this device's mirror of meta/settings.
    briefing: briefingSchedule(projectId),
  };
  return { ...status, ...(target.stopped ? { stopped: true } : {}), device: deviceInfo(target.masterDeviceId, target.device, true, now) };
}

/** GET /api/briefing/master's answer for one project, wherever its master runs. */
export async function masterStatusAnywhere(projectId: string, now = Date.now()): Promise<MasterStatusResponse> {
  const target = masterTargetFromFiles(projectId);
  if (target.local) {
    if (target.none) return noMaster(projectId, target.stopped);
    const st = masterStatus(projectId, now);
    return target.masterDeviceId
      ? {
          ...st,
          ...(target.stopped ? { stopped: true } : {}),
          // This device (its default name: no store read on every poll; the board has its chosen name).
          device: { deviceId: target.masterDeviceId, name: deviceIdentity(boardDataDir()).defaultName, remote: false, lastSeenAt: null, offline: false },
        }
      : st;
  }
  return remoteMasterStatus(target, projectId, now);
}

/** Ask the master device's daemon (masterRequests/{uid}); it writes the file this board would have. */
export async function writeRemoteRequest(
  target: Extract<MasterTarget, { local: false }>,
  projectId: string,
  trigger: 'start' | 'button' | 'restart',
): Promise<MasterRequestDoc> {
  const doc: MasterRequestDoc = { uid: randomUUID(), trigger, from: target.self, createdAt: new Date().toISOString(), projectId };
  await addMasterRequestDoc(doc);
  return doc;
}

/**
 * Drop a `button` or `restart` request for the project's master. One pending request per
 * trigger: when one is already waiting, nothing is written ({dropped: true}).
 * Written to a dot-file first and renamed, so the mod never reads half a file.
 */
export function writeRequest(projectId: string, trigger: BoardTrigger): { file: string | null; dropped: boolean } {
  const dir = requestsDir(projectId);
  if (pendingRequests(projectId).some((r) => r.trigger === trigger)) return { file: null, dropped: true };
  mkdirSync(dir, { recursive: true });
  const createdAt = new Date().toISOString();
  const name = `${createdAt}-${trigger}.json`;
  const body = { v: 1, id: randomUUID(), trigger, slot: null, createdAt, prompt: PROMPTS[trigger] };
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
  renameSync(tmp, join(dir, name));
  return { file: name, dropped: false };
}
