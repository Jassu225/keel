// lib/trymode.ts — "try mode": KEEL_TRY=1, set only by stash/bin/keel-board-try. A second,
// separate keel-board for trying a branch on one project without touching the live
// one: its own data folder (datadir.mjs), launchd label, board and PocketBase
// ports, and a PocketBase store only. Everything that reaches outside those
// (shared memory, the master session, self-update, release announcements, the
// cloud backup sweep) is off in the daemon; this file is the one place that
// says which, so a new side effect is gated here and nowhere else.
import { tryDataDir, tryMode as tryModeOn } from './datadir.mjs';

export { tryDataDir };

/** launchd label of the live daemon, and of the try one. */
export const LIVE_LABEL = 'com.keel.board';
export const TRY_LABEL = 'com.keel.board.try';
/** Ports: the live defaults and the try ones (KEEL_TRY_BOARD_PORT / KEEL_TRY_PB_PORT override them, for tests; never to a live port). */
export const LIVE_BOARD_PORT = 4317;
export const LIVE_PB_PORT = 8090;
export const TRY_BOARD_PORT = 4318;
export const TRY_PB_PORT = 8091;

/** Whether this process runs in try mode (KEEL_TRY=1). */
export function tryMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return tryModeOn(env);
}

function validPort(v: string | undefined): number | null {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

/**
 * The try ports from the environment, and what is wrong with them. A try port
 * is never the live one (4317 / 8090: `stop` and the board's kill route act on
 * what listens or runs there, so the try setup must not own them), never the
 * other try port, and a real port number; a value that fails any of that is
 * not used, the default is (4318 / 8091), and `problem` says why. Only
 * KEEL_TRY_BOARD_PORT / KEEL_TRY_PB_PORT are read: the plugin options are ignored
 * in try mode (Claude may fill them with the live ports).
 */
export function tryPorts(env: NodeJS.ProcessEnv = process.env): { board: number; pb: number; problem: string | null } {
  const problems: string[] = [];
  const one = (name: string, raw: string | undefined, dflt: number): number => {
    if (raw === undefined || raw === '') return dflt;
    const n = validPort(raw);
    if (n === null) {
      problems.push(`${name}=${raw} is not a port number`);
      return dflt;
    }
    if (n === LIVE_BOARD_PORT || n === LIVE_PB_PORT) {
      problems.push(`${name}=${raw} is the live keel-board's ${n === LIVE_BOARD_PORT ? 'board' : 'PocketBase'} port`);
      return dflt;
    }
    return n;
  };
  let board = one('KEEL_TRY_BOARD_PORT', env.KEEL_TRY_BOARD_PORT, TRY_BOARD_PORT);
  let pb = one('KEEL_TRY_PB_PORT', env.KEEL_TRY_PB_PORT, TRY_PB_PORT);
  if (board === pb) {
    problems.push(`the try board and PocketBase ports are both ${board}`);
    board = TRY_BOARD_PORT;
    pb = TRY_PB_PORT;
  }
  return { board, pb, problem: problems.length ? problems.join('; ') : null };
}

/** Why the try ports in the environment are refused (the defaults are used instead), or null. */
export function tryPortsRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!tryMode(env)) return null;
  const { problem } = tryPorts(env);
  return problem && `try mode refuses its ports: ${problem}. Defaults: board ${TRY_BOARD_PORT}, PocketBase ${TRY_PB_PORT}.`;
}

/**
 * The board port in try mode: 4318, never the plugin option (which Claude may
 * fill with the live 4317), never a live or shared port (tryPorts). Null outside try mode.
 */
export function tryBoardPort(env: NodeJS.ProcessEnv = process.env): number | null {
  return tryMode(env) ? tryPorts(env).board : null;
}

/** The PocketBase port in try mode: 8091 (tryPorts). Null outside try mode. */
export function tryPocketbasePort(env: NodeJS.ProcessEnv = process.env): number | null {
  return tryMode(env) ? tryPorts(env).pb : null;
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
    `try mode needs the PocketBase store, not ${provider}: a Firestore database is shared with your normal keel-board, ` +
    'and a test board must not write into it. Unset db_provider / DB_PROVIDER for the try setup.'
  );
}

/** The daemon's side effects, each on or off. In try mode only the local ones stay on. */
export interface DaemonGates {
  /** Shared Claude memory sync (KEEL_MEMORY_DIR). */
  memory: boolean;
  /** The master session: supervision, start, restart, scheduled and board requests. */
  master: boolean;
  /** Self-update (`keel-board update`), the release check and release announcements. */
  update: boolean;
  /** The daily cloud transcript sweep (also needs gcsArchive.enabled in the try data folder). */
  backup: boolean;
  /** Plugin jobs (keel-plugin.json `jobs`): they run scripts against the real checkouts. */
  jobs: boolean;
}

export function daemonGates(env: NodeJS.ProcessEnv = process.env): DaemonGates {
  const on = !tryMode(env);
  return { memory: on, master: on, update: on, backup: on, jobs: on };
}

/**
 * May the daily cloud sweep run? Outside try mode: always (the board settings
 * decide). In try mode: only when the try data folder's own settings turn the
 * archive on and name a bucket (the shared Keel config's GCS_BUCKET does not count).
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
    !g.jobs && 'plugin jobs',
  ].filter(Boolean);
  return (
    `TRY MODE (KEEL_TRY=1): label ${TRY_LABEL}, board port ${tryBoardPort(env)}, PocketBase port ${tryPocketbasePort(env)}, ` +
    `PocketBase store only; off: ${off.join(', ')}`
  );
}
