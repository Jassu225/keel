// lib/daemonFiles.ts — the files this device's daemon keeps current from its
// store listeners, read by the board's polled routes so no poll reads Firestore
// (src/lib/live-mirror.ts):
//   backup-status.json  each unit's backup status, the newest backup runs, the last sweep (src/lib/backup-status.ts)
//   errors.json         this device's keel-board problems (src/lib/errors-log.ts)
//   devices.json        every device, with the master statuses it published (one per project) (src/lib/device-list.ts)
//   daemon-status.json  the daemon's listeners, sleep pause and sleep helper (src/lib/daemon-status.ts)
// The shapes are the daemon's; only the fields the board reads are typed here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boardDataDir } from './boardConfig';

function readJson<T>(name: string): T | null {
  try {
    return JSON.parse(readFileSync(join(boardDataDir(), name), 'utf8')) as T;
  } catch {
    return null;
  }
}

/** The daemon rewrites backup-status.json every minute: older than this, it isn't running. */
const BACKUP_STATUS_FRESH_MS = 5 * 60_000;

export interface BackupStatusFile {
  updatedAt: string;
  ok: boolean;
  error?: string | null;
  disabled?: boolean;
  units: unknown[];
  lastSweepAt: string | null;
  runs: unknown[];
  listedAt: string | null;
}

/** backup-status.json when the daemon keeps it (Firestore) and it is fresh; else null (use the CLI). */
export function readBackupStatusFile(now = Date.now()): BackupStatusFile | null {
  const j = readJson<BackupStatusFile>('backup-status.json');
  if (!j || typeof j.updatedAt !== 'string' || !Array.isArray(j.units) || !Array.isArray(j.runs)) return null;
  const at = Date.parse(j.updatedAt);
  return Number.isFinite(at) && now - at < BACKUP_STATUS_FRESH_MS ? j : null;
}

export interface ErrorEntry {
  key: string;
  title: string;
  message: string;
  firstAt: string;
  lastAt: string;
  count: number;
  resolvedAt: string | null;
  retryAt?: string | null;
}

/** errors.json's entries (open and recently resolved), newest first. */
export function readErrorsFile(): ErrorEntry[] {
  const j = readJson<{ entries?: unknown }>('errors.json');
  if (!j || !Array.isArray(j.entries)) return [];
  return (j.entries as ErrorEntry[])
    .filter((e) => !!e && typeof e.key === 'string' && typeof e.firstAt === 'string')
    .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
}

/** Plugin board pages that could not be built into the board (plugin-page-errors.json, written by `keel board open`: scripts/plugin-pages.mjs), in the same shape. Resolved ones are kept 7 days. */
export function readPluginPageErrors(now = Date.now()): ErrorEntry[] {
  const j = readJson<{ entries?: unknown }>('plugin-page-errors.json');
  if (!j || !Array.isArray(j.entries)) return [];
  return (j.entries as ErrorEntry[]).filter(
    (e) =>
      !!e &&
      typeof e.key === 'string' &&
      typeof e.firstAt === 'string' &&
      typeof e.message === 'string' &&
      (!e.resolvedAt || now - Date.parse(e.resolvedAt) < 7 * 86_400_000),
  );
}

export interface CachedDevice {
  deviceId: string;
  name: string;
  lastSeenAt: string | null;
  /** Retired single-master status (0.14 devices). */
  masterStatus?: Record<string, unknown> | null;
  /** Each project's master status this device published (devices/<id>.masters), as the daemon's devices.json carries it
   * (`masters`; `mastersStatus` is read too, in case the daemon names it as it names `masterStatus`). */
  masters?: Record<string, unknown> | null;
  mastersStatus?: Record<string, unknown> | null;
}

/** One device from devices.json (written on every change of the devices listener), or null. */
export function cachedDevice(deviceId: string): CachedDevice | null {
  const j = readJson<{ devices?: CachedDevice[] }>('devices.json');
  return (Array.isArray(j?.devices) ? j!.devices : []).find((d) => d?.deviceId === deviceId) ?? null;
}

/** One session this device published (devices.json `sessions`, `agentSessions`). `app`: absent, Claude Code. */
export interface CachedSession {
  pid: number;
  name: string | null;
  status: string | null;
  folder: string | null;
  unitId: string | null;
  sessionId: string | null;
  app?: string;
}

/** This device's own sessions, of every app, as its daemon last published them. */
export function selfSessions(): CachedSession[] {
  const j = readJson<{ devices?: { self?: boolean; sessions?: CachedSession[]; agentSessions?: CachedSession[] }[] }>('devices.json');
  const self = (Array.isArray(j?.devices) ? j!.devices : []).find((d) => d?.self);
  return [self?.sessions, self?.agentSessions].flatMap((l) => (Array.isArray(l) ? l : [])).filter((s) => !!s && Number.isInteger(s.pid));
}

export interface DaemonListener {
  name: string;
  label: string;
  state: 'off' | 'connecting' | 'live' | 'failed';
  error: string | null;
  failures: number;
  dataAt: number | null;
  retryAt: number | null;
}

/** One plugin job in one project (src/lib/plugin-jobs-runner.ts JobStatus). */
export interface DaemonJob {
  id: string;
  plugin: string;
  name: string;
  projectId: string;
  projectName: string;
  enabled: boolean;
  state: 'idle' | 'running' | 'waiting' | 'refused' | 'not-armed' | 'off';
  triggers: string[];
  lastRun: string | null;
  lastOk: string | null;
  lastSummary: string | null;
  lastError: string | null;
  failures: number;
  note: string | null;
}

/** daemon-status.json (src/lib/daemon-status.ts). */
export interface DaemonStatus {
  updatedAt: string;
  pid: number;
  startedAt: string;
  version: string;
  dev: boolean;
  /** `firestore` from a daemon before keel 2.59.0. */
  store: 'cloud' | 'local' | 'firestore';
  paused: boolean;
  pausedSince: string | null;
  power: { state: 'building' | 'running' | 'restarting' | 'off'; pid: number | null; note: string | null } | null;
  listeners: DaemonListener[];
  /** The plugin jobs of the followed projects; absent from a daemon older than the job runner. */
  jobs?: DaemonJob[];
}

/** The daemon rewrites daemon-status.json every 15 s: older than this, it isn't running. */
export const DAEMON_STATUS_FRESH_MS = 60_000;

/** daemon-status.json, or null (an older daemon writes none). */
export function readDaemonStatusFile(): DaemonStatus | null {
  const j = readJson<DaemonStatus>('daemon-status.json');
  return j && typeof j.updatedAt === 'string' && Array.isArray(j.listeners) ? j : null;
}
