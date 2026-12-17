// lib/pick-datadir.ts — the data dir a hand-run tool (the one-off device
// backfill, the retag) acts on, chosen the way bin/keel-board chooses it, so it
// works from any directory:
//   1. --data-dir (the caller passes it)
//   2. $KEEL_BOARD_DATA
//   3. KEEL_TRY=1 (try mode): ~/.claude/plugins/data/keel-board/try
//   4. the per-Mac folder (lib/keel-home.mjs)
// One data folder per Mac (docs/ks-flow-multi-project-spec.md D5): nothing is
// derived from the current directory's project any more.
import { macDataDir, tryDataDir, tryMode } from './datadir.mjs';
import { isNormalBoardData } from './keel-home.mjs';

export interface PickedDataDir {
  dir: string;
  why: string;
  /** Kept for the callers: always false now (one folder per Mac). */
  ambiguous: boolean;
}

export function pickDataDir(opts: {
  flag?: string;
  env?: NodeJS.ProcessEnv;
  /** Overrides for tests. */
  home?: string;
}): PickedDataDir {
  const env = opts.env ?? process.env;
  if (opts.flag) return { dir: opts.flag, why: '--data-dir', ambiguous: false };
  if (env.KEEL_BOARD_DATA && (tryMode(env) || !isNormalBoardData(env.KEEL_BOARD_DATA, opts.home))) return { dir: env.KEEL_BOARD_DATA, why: 'KEEL_BOARD_DATA', ambiguous: false };
  if (tryMode(env)) return { dir: opts.home ? tryDataDir(opts.home) : tryDataDir(), why: 'try mode (KEEL_TRY=1)', ambiguous: false };
  return { dir: opts.home ? macDataDir(opts.home) : macDataDir(), why: 'this Mac’s data folder', ambiguous: false };
}
