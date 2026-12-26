// lib/datadir.mjs — the SINGLE source of truth for keel-board's data directory,
// shared across every entity (bash entry points and launchers via the CLI
// below; the daemon and the CLIs via `import`; the board's /api/project).
//
// Plain dependency-free ESM so `node` runs it directly with NO build step —
// bootstrap.sh can call it before the daemon is ever compiled.
//
// One data folder per Mac (docs/ks-flow-multi-project-spec.md D5): one daemon
// follows every project this Mac has added (`keel project add`), so nothing is
// derived from a project any more. bootstrap.sh renames the old per-repo
// folder (~/.claude/plugins/data/keel-board/<encoded common dir>) to it once.
//
// Where that folder is, is keel-home.mjs's to say (~/.keel, docs/keel-home-plan.md):
//   1. $KEEL_BOARD_DATA           — explicit override (tests, the CLIs' children); a
//      value that only names the normal folder by its old path is no override
//   2. KEEL_TRY=1: ~/.claude/plugins/data/keel-board/try (try mode, set only by
//      stash/bin/keel-board-try: a separate test setup that never touches the live one)
//   3. ~/.keel/plugins/keel/data/board, or, until it has moved there,
//      ~/.keel/plugins/keel-board/data or ~/.claude/plugins/data/keel-board/mac
// $CLAUDE_PLUGIN_DATA is not read: in a Claude session it is Claude's own data
// folder for the installed plugin, and the launchd plist sets KEEL_BOARD's folder
// in it, which is this one.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { boardDataDir, normalBoardData, tryBoardData } from './keel-home.mjs';

/**
 * Encode an absolute path the SAME way Claude Code encodes session cwds into
 * ~/.claude/projects dir names: every "/" and "." becomes "-". Lossy but
 * deterministic — see src/lib/paths.ts encodeProjectDir.
 * @param {string} commonDir
 * @returns {string}
 */
export function encodeCommonDir(commonDir) {
  return commonDir.replace(/[/.]/g, '-');
}

/**
 * The per-project data dir for a given (already absolute, realpath'd) common-dir.
 * @param {string} commonDir
 * @returns {string}
 */
export function dataDirForCommonDir(commonDir) {
  return join(homedir(), '.claude', 'plugins', 'data', 'keel-board', encodeCommonDir(commonDir));
}

/**
 * Resolve the realpath'd git-common-dir for a working directory (or any path
 * inside the repo). Returns null when it is not a git repo. Mirrors the bash
 * logic that previously lived in _common.sh / bootstrap.sh.
 * @param {string} cwd
 * @returns {string|null}
 */
export function gitCommonDir(cwd) {
  let raw;
  try {
    raw = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
  // realpath the parent then re-join the basename, matching the bash `cd
  // dirname && pwd -P` dance (the .git dir itself always exists here).
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

/** The per-Mac data folder. */
export function macDataDir(home = homedir()) {
  return normalBoardData(home);
}

/**
 * Try mode: KEEL_TRY=1, set only by stash/bin/keel-board-try. A separate data folder,
 * launchd label, ports and PocketBase store; the live keel-board is never touched.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function tryMode(env = process.env) {
  return env.KEEL_TRY === '1';
}

/** The try-mode data folder: ~/.claude/plugins/data/keel-board/try. */
export function tryDataDir(home = homedir()) {
  return tryBoardData(home);
}

/**
 * Resolve keel-board's data directory: $KEEL_BOARD_DATA, else (try mode) the try
 * folder, else the per-Mac folder.
 * `opts` (a cwd or common dir inside a project) is accepted for old callers
 * and no longer changes the answer.
 * @param {{ cwd?: string, commonDir?: string }} [_opts]
 * @returns {string}
 */
export function resolveDataDir(_opts = {}) {
  return boardDataDir();
}

// --- CLI: `node datadir.mjs [--cwd <path> | --project <path>]` -------------
// Prints the data dir. Both flags are still accepted (old callers: the keel
// plugin's peer-name.sh, keel master start, keel session restart, the board's
// /api/project) and print the same per-Mac folder.
const isMain = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname);
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
})();

if (isMain) {
  process.stdout.write(resolveDataDir());
}
