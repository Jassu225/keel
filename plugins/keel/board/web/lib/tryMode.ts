// lib/tryMode.ts — "try mode" as the board server sees it: KEEL_TRY=1, set only by
// stash/bin/keel-board-try (src/lib/trymode.ts is the daemon's copy; web can't import
// src/). A separate test setup: its own data folder, launchd label, board port
// (4318) and PocketBase (8091, store PocketBase only). Nothing here may fall
// back to the live ones.
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { boardHome, isNormalBoardData, normalBoardData, oldFolders, pluginDir, tryBoardData } from './keel-home.mjs';

type Env = Record<string, string | undefined>;

export const LIVE_LABEL = 'com.keel.board';
export const TRY_LABEL = 'com.keel.board.try';
export const TRY_BOARD_PORT = 4318;
export const TRY_PB_PORT = 8091;

export function isTry(env: Env = process.env): boolean {
  return env.KEEL_TRY === '1';
}

export const LIVE_BOARD_PORT = 4317;
export const LIVE_PB_PORT = 8090;

function validPort(v: string | undefined): number | null {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

/**
 * The try ports (src/lib/trymode.ts tryPorts is the daemon's copy): the
 * defaults 4318 / 8091, or KEEL_TRY_BOARD_PORT / KEEL_TRY_PB_PORT; a value that is
 * not a port number, is a live port (4317 or 8090, either way round) or equals the other try port
 * is not used.
 */
function tryPorts(env: Env): { board: number; pb: number } {
  const pick = (raw: string | undefined, dflt: number): number => {
    const n = validPort(raw);
    return n === null || n === LIVE_BOARD_PORT || n === LIVE_PB_PORT ? dflt : n;
  };
  const board = pick(env.KEEL_TRY_BOARD_PORT, TRY_BOARD_PORT);
  const pb = pick(env.KEEL_TRY_PB_PORT, TRY_PB_PORT);
  return board === pb ? { board: TRY_BOARD_PORT, pb: TRY_PB_PORT } : { board, pb };
}

/** The try board port; null outside try mode. */
export function tryBoardPort(env: Env = process.env): number | null {
  return isTry(env) ? tryPorts(env).board : null;
}

/** The try PocketBase port; null outside try mode. */
export function tryPocketbasePort(env: Env = process.env): number | null {
  return isTry(env) ? tryPorts(env).pb : null;
}

export function launchdLabel(env: Env = process.env): string {
  return isTry(env) ? TRY_LABEL : LIVE_LABEL;
}

/**
 * The data folder when neither KEEL_BOARD_DATA nor CLAUDE_PLUGIN_DATA is set (the
 * launcher `keel board open` always sets both): the try folder in try mode, else
 * the per-Mac one (lib/keel-home.mjs).
 */
export function defaultDataDir(env: Env = process.env, home: string = homedir()): string {
  return isTry(env) ? tryBoardData(home) : normalBoardData(home);
}

/**
 * The data folder this board reads: KEEL_BOARD_DATA, else CLAUDE_PLUGIN_DATA (the
 * launcher, bin/keel-board open, sets both), else the default. A value that
 * only names the normal folder by its old path gives the folder itself.
 */
export function boardDataDir(env: Env = process.env, home: string = homedir()): string {
  const set = env.KEEL_BOARD_DATA || env.CLAUDE_PLUGIN_DATA;
  return set && (isTry(env) || !isNormalBoardData(set, home)) ? set : defaultDataDir(env, home);
}

/**
 * Does a daemon or PocketBase process (its command line holds its data folder)
 * belong to this setup? In try mode: only the try folder's; otherwise: not a
 * try one, so each board lists and can stop only its own.
 */
export function belongsHere(command: string, dataDir: string, env: Env = process.env): boolean {
  if (isTry(env)) return command.includes(dataDir);
  return !command.includes('/keel-board/try/');
}

const ere = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The `pkill -f` / `pgrep -f` pattern (an ERE) for THIS setup's PocketBase, in
 * either mode: the daemon starts it as `pocketbase serve --http=127.0.0.1:<port>
 * --dir=<data folder>/pocketbase/pb_data`, so the port AND the data folder both
 * have to match. The live board's pattern therefore never matches the try
 * PocketBase (other port, other folder) and the try board's never the live one.
 * A daemon started before the normal folder moved (keel-home-move.mjs) named an
 * old path of it: those match too.
 */
export function pocketbaseMatch(port: number, dataDir: string, home: string = homedir()): string {
  const dir = dataDir.replace(/\/+$/, '');
  const old = isNormalBoardData(dir, home)
    ? [boardHome('data', home), pluginDir('keel-board', 'data', home), oldFolders(home).board].filter((p) => p !== dir && lexists(p))
    : [];
  const dirs = old.length ? `(${[dir, ...old].map(ere).join('|')})` : ere(dir);
  return `pocketbase serve --http=127\\.0\\.0\\.1:${port} --dir=${dirs}/pocketbase/`;
}

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}
