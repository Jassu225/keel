// lib/datadir.mjs — the SINGLE source of truth for ks-flow's data directory,
// shared across every entity (bash entry points and launchers via the CLI
// below; the daemon and the CLIs via `import`; the board's /api/project).
//
// Plain dependency-free ESM so `node` runs it directly with NO build step —
// bootstrap.sh can call it before the daemon is ever compiled.
//
// One data folder per Mac (docs/ks-flow-multi-project-spec.md D5): one daemon
// follows every project this Mac has added (`ks-project add`), so nothing is
// derived from a project any more. bootstrap.sh renames the old per-repo
// folder (~/.claude/plugins/data/ks-flow/<encoded common dir>) to it once.
//
// Resolution precedence:
//   1. $KS_FLOW_DATA           — explicit override (tests, the CLIs' children)
//   2. KS_TRY=1: ~/.claude/plugins/data/ks-flow/try (try mode, set only by
//      bin/ks-flow-try: a separate test setup that never touches the live one)
//   3. ~/.claude/plugins/data/ks-flow/mac
// $CLAUDE_PLUGIN_DATA is not read: in a Claude session it is Claude's own data
// folder for the installed plugin, and the launchd plist sets KS_FLOW's folder
// in it, which is this one.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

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
  return join(homedir(), '.claude', 'plugins', 'data', 'ks-flow', encodeCommonDir(commonDir));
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

/** The per-Mac data folder: ~/.claude/plugins/data/ks-flow/mac. */
export function macDataDir(home = homedir()) {
  return join(home, '.claude', 'plugins', 'data', 'ks-flow', 'mac');
}

/**
 * Try mode: KS_TRY=1, set only by bin/ks-flow-try. A separate data folder,
 * launchd label, ports and PocketBase store; the live ks-flow is never touched.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function tryMode(env = process.env) {
  return env.KS_TRY === '1';
}

/** The try-mode data folder: ~/.claude/plugins/data/ks-flow/try. */
export function tryDataDir(home = homedir()) {
  return join(home, '.claude', 'plugins', 'data', 'ks-flow', 'try');
}

/**
 * Resolve ks-flow's data directory: $KS_FLOW_DATA, else (try mode) the try
 * folder, else the per-Mac folder.
 * `opts` (a cwd or common dir inside a project) is accepted for old callers
 * and no longer changes the answer.
 * @param {{ cwd?: string, commonDir?: string }} [_opts]
 * @returns {string}
 */
export function resolveDataDir(_opts = {}) {
  if (process.env.KS_FLOW_DATA) return process.env.KS_FLOW_DATA;
  return tryMode() ? tryDataDir() : macDataDir();
}

// --- CLI: `node datadir.mjs [--cwd <path> | --project <path>]` -------------
// Prints the data dir. Both flags are still accepted (old callers: the ks
// plugin's peer-name.sh, claude-ks-master, claude-ks-restart, the board's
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
