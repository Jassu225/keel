// lib/daemon-status.ts — <dataDir>/daemon-status.json: what this device's daemon
// is doing right now, for the board's Processes page (web/app/processes). The
// daemon rewrites it on every tick (15 s, paused or not) and at once when a
// listener stops or recovers and when the Mac sleeps or wakes; the board treats
// a file older than a minute, or one whose pid is gone, as stale.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LiveStatus } from './live-mirror.js';
import type { JobStatus } from './plugin-jobs-runner.js';
import type { PowerWatchStatus } from './power.js';

export const DAEMON_STATUS_FILE = 'daemon-status.json';

export interface DaemonStatusFile {
  updatedAt: string;
  pid: number;
  startedAt: string;
  version: string;
  /** board/'s content this daemon was started from (<daemon>/build.json boardHash); absent from an older daemon or bootstrap. */
  boardHash?: string;
  dev: boolean;
  /** `cloud` (Firestore) or `local`; `firestore` / `pocketbase` from a daemon before keel 2.59.0. */
  store: 'cloud' | 'local';
  /** Listeners stopped for the Mac's sleep (lib/power.ts). */
  paused: boolean;
  pausedSince: string | null;
  /** The sleep helper; null when it is not built. */
  power: PowerWatchStatus | null;
  /** One per collection the daemon follows (lib/live-mirror.ts). */
  listeners: LiveStatus[];
  /** The plugin jobs of the followed projects (lib/plugin-jobs-runner.ts); absent from an older daemon. */
  jobs?: JobStatus[];
  /** This daemon applies the projects' shared plugin lists (keel setup sync); absent from an older daemon. */
  pluginSync?: boolean;
}

export function writeDaemonStatus(dataDir: string, status: DaemonStatusFile): void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, DAEMON_STATUS_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(status) + '\n');
  renameSync(tmp, path);
}

export function readDaemonStatus(dataDir: string): DaemonStatusFile | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, DAEMON_STATUS_FILE), 'utf8')) as DaemonStatusFile;
    return typeof j.updatedAt === 'string' && Array.isArray(j.listeners) ? j : null;
  } catch {
    return null;
  }
}
