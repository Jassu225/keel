// lib/trymode.ts — "try mode": KS_TRY=1, set only by bin/ks-flow-try. A second,
// separate ks-flow for trying a branch on one project without touching the live
// one: its own data folder (datadir.mjs), launchd label, board and PocketBase
// ports, and a PocketBase store only. Everything that reaches outside those
// (shared memory, the master session, self-update, release announcements, the
// cloud backup sweep) is off in the daemon; this file is the one place that
// says which, so a new side effect is gated here and nowhere else.
import { tryDataDir, tryMode as tryModeOn } from './datadir.mjs';

export { tryDataDir };

/** launchd label of the live daemon, and of the try one. */
export const LIVE_LABEL = 'com.ksflow.ingester';
export const TRY_LABEL = 'com.ksflow.ingester.try';
/** Ports: the live defaults and the try ones (KS_TRY_BOARD_PORT / KS_TRY_PB_PORT override, for tests). */
export const LIVE_BOARD_PORT = 4317;
export const LIVE_PB_PORT = 8090;
export const TRY_BOARD_PORT = 4318;
export const TRY_PB_PORT = 8091;

/** Whether this process runs in try mode (KS_TRY=1). */
export function tryMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return tryModeOn(env);
}

function port(v: string | undefined, dflt: number): number {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : dflt;
}

/**
 * The board port in try mode: 4318, never the plugin option (which Claude may
 * fill with the live 4317). Null outside try mode.
 */
export function tryBoardPort(env: NodeJS.ProcessEnv = process.env): number | null {
  return tryMode(env) ? port(env.KS_TRY_BOARD_PORT, TRY_BOARD_PORT) : null;
}

/** The PocketBase port in try mode: 8091. Null outside try mode. */
export function tryPocketbasePort(env: NodeJS.ProcessEnv = process.env): number | null {
  return tryMode(env) ? port(env.KS_TRY_PB_PORT, TRY_PB_PORT) : null;
}

/** The launchd label for this mode. */
export function launchdLabel(env: NodeJS.ProcessEnv = process.env): string {
  return tryMode(env) ? TRY_LABEL : LIVE_LABEL;
}

/**
 * Why try mode cannot run on this store, or null. Only PocketBase (a local
 * folder of its own): a Firestore database is shared with the live setup.
 */
export function tryStoreRefusal(provider: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!tryMode(env) || provider === 'pocketbase') return null;
  return (
    `try mode needs the PocketBase store, not ${provider}: a Firestore database is shared with your normal ks-flow, ` +
    'and a test board must not write into it. Unset db_provider / DB_PROVIDER for the try setup.'
  );
}

/** The daemon's side effects, each on or off. In try mode only the local ones stay on. */
export interface DaemonGates {
  /** Shared Claude memory sync (KS_MEMORY_DIR). */
  memory: boolean;
  /** The master session: supervision, start, restart, scheduled and board requests. */
  master: boolean;
  /** Self-update (`ks-flow update`), the release check and release announcements. */
  update: boolean;
  /** The daily cloud transcript sweep (also needs gcsArchive.enabled in the try data folder). */
  backup: boolean;
}

export function daemonGates(env: NodeJS.ProcessEnv = process.env): DaemonGates {
  const on = !tryMode(env);
  return { memory: on, master: on, update: on, backup: on };
}

/**
 * May the daily cloud sweep run? Outside try mode: always (the board settings
 * decide). In try mode: only when the try data folder's own settings turn the
 * archive on and name a bucket (the shared KS config's GCS_BUCKET does not count).
 */
export function tryBackupAllowed(settings: { enabled: boolean; bucket: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  return daemonGates(env).backup || (settings.enabled && settings.bucket.trim() !== '');
}

/** The one log line at start naming what try mode turned off (null outside try mode). */
export function tryModeLogLine(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!tryMode(env)) return null;
  const g = daemonGates(env);
  const off = [
    !g.memory && 'shared memory sync',
    !g.master && 'master session (supervision, start, restart, requests)',
    !g.update && 'self-update, release check and release announce',
    !g.backup && 'daily cloud backup sweep (only with gcsArchive.enabled in this data folder)',
  ].filter(Boolean);
  return (
    `TRY MODE (KS_TRY=1): label ${TRY_LABEL}, board port ${tryBoardPort(env)}, PocketBase port ${tryPocketbasePort(env)}, ` +
    `PocketBase store only; off: ${off.join(', ')}`
  );
}
