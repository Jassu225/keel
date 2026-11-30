// lib/tryMode.ts — "try mode" as the board server sees it: KS_TRY=1, set only by
// bin/ks-flow-try (src/lib/trymode.ts is the daemon's copy; web can't import
// src/). A separate test setup: its own data folder, launchd label, board port
// (4318) and PocketBase (8091, store PocketBase only). Nothing here may fall
// back to the live ones.
import { homedir } from 'node:os';
import { join } from 'node:path';

type Env = Record<string, string | undefined>;

export const LIVE_LABEL = 'com.ksflow.ingester';
export const TRY_LABEL = 'com.ksflow.ingester.try';
export const TRY_BOARD_PORT = 4318;
export const TRY_PB_PORT = 8091;

export function isTry(env: Env = process.env): boolean {
  return env.KS_TRY === '1';
}

function port(v: string | undefined, dflt: number): number {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : dflt;
}

/** The try board port (KS_TRY_BOARD_PORT overrides, for tests); null outside try mode. */
export function tryBoardPort(env: Env = process.env): number | null {
  return isTry(env) ? port(env.KS_TRY_BOARD_PORT, TRY_BOARD_PORT) : null;
}

/** The try PocketBase port; null outside try mode. */
export function tryPocketbasePort(env: Env = process.env): number | null {
  return isTry(env) ? port(env.KS_TRY_PB_PORT, TRY_PB_PORT) : null;
}

export function launchdLabel(env: Env = process.env): string {
  return isTry(env) ? TRY_LABEL : LIVE_LABEL;
}

/**
 * The data folder when neither KS_FLOW_DATA nor CLAUDE_PLUGIN_DATA is set (the
 * launcher `ks-flow open` always sets both): the try folder in try mode, else
 * the per-Mac one. src/lib/datadir.mjs is the source of truth.
 */
export function defaultDataDir(env: Env = process.env, home: string = homedir()): string {
  return join(home, '.claude', 'plugins', 'data', 'ks-flow', isTry(env) ? 'try' : 'mac');
}

/**
 * Does a daemon or PocketBase process (its command line holds its data folder)
 * belong to this setup? In try mode: only the try folder's; otherwise: not a
 * try one, so each board lists and can stop only its own.
 */
export function belongsHere(command: string, dataDir: string, env: Env = process.env): boolean {
  if (isTry(env)) return command.includes(dataDir);
  return !command.includes('/ks-flow/try/');
}
