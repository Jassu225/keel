// lib/build-info.ts — what this keel-board build is: its release (keel-board's
// plugin.json version, not the daemon's package.json), where its plugin folder
// is, how it was installed, and whether it is a dev build.
//
// The daemon runs from a copy (<dataDir>/daemon, built by scripts/bootstrap.sh),
// so bootstrap leaves <dataDir>/daemon/build.json {version, pluginRoot} beside
// dist/. Without it (an older bootstrap), the plugin folder comes from the Keel
// registry and the version from its plugin.json.
//
// Install mode, decided by the folder's real path before any git call (a $HOME inside a dotfiles
// work tree would otherwise make a copy a clone):
//   keel         the folder is one of Keel's own copies, ~/.keel/plugins/<plugin>/code/<version>
//                (docs/app-neutral-setup-plan.md, Step 3); updated only by `keel update`
//   marketplace  the folder is under ~/.claude/plugins/cache/ (an installed copy)
//   clone        the folder is in a git work tree (a clone, e.g. a directory marketplace)
//   unknown      neither: it can't be updated by `keel board update`
// A clone not on `main`, or with uncommitted changes to tracked files, is a dev
// build: it never raises meta/settings' version and never auto-updates.
// So is any build while dev mode is on (bin/keel-board-dev on: <dataDir>/dev-mode.json,
// beside <dataDir>/daemon): there the clone is often on a clean `main` (just
// committed, or just pulled), and the daemon must still never update itself,
// check for or announce a release, or raise the store's version.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { isKeelCopy } from './keel-home.mjs';

export const BUILD_FILE = 'build.json';
/** bin/keel-board-dev's marker, in the data folder: { root, since }. */
export const DEV_MODE_FILE = 'dev-mode.json';
export const DEV_MODE_REASON = 'dev mode (keel-board-dev)';

export interface DevMode {
  /** The clone the daemon and board run from. */
  root: string;
  since?: string;
}

/** Dev mode's marker in `dataDir`, or null when dev mode is off, the file is unreadable, or its clone has no
 * bin/keel-board (moved or deleted: bin/keel-board and bootstrap.sh ignore such a marker too). */
export function readDevMode(dataDir: string): DevMode | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, DEV_MODE_FILE), 'utf8')) as { root?: unknown; since?: unknown };
    if (typeof j.root !== 'string' || !j.root || !existsSync(join(j.root, 'bin', 'keel-board'))) return null;
    return { root: j.root, ...(typeof j.since === 'string' ? { since: j.since } : {}) };
  } catch {
    return null;
  }
}

/** Runs git in a folder and returns its stdout (trimmed); throws when git fails. */
export type Git = (args: string[], cwd: string) => string;

export const realGit: Git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim();

export type InstallMode = 'keel' | 'marketplace' | 'clone' | 'unknown';

export interface CloneState {
  /** The work tree's top folder. */
  top: string;
  /** The checked-out branch (null when detached). */
  branch: string | null;
  /** Uncommitted changes to tracked files. */
  dirty: boolean;
}

/** The git state of the folder, or null when it is not in a work tree. */
export function cloneState(root: string, git: Git): CloneState | null {
  let top: string;
  try {
    top = git(['rev-parse', '--show-toplevel'], root);
  } catch {
    return null;
  }
  if (!top) return null;
  let branch: string | null = null;
  try {
    branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], top) || null;
  } catch {
    branch = null;
  }
  let dirty = true;
  try {
    dirty = git(['status', '--porcelain', '--untracked-files=no'], top) !== '';
  } catch {
    dirty = true; // can't tell: not clean
  }
  return { top, branch, dirty };
}

/** Why a clone is a dev build (null: a release, on main with a clean tree). */
export function devReason(c: CloneState): string | null {
  if (c.branch !== 'main') return c.branch ? `on branch ${c.branch}, not main` : 'not on a branch (detached HEAD)';
  if (c.dirty) return 'uncommitted changes';
  return null;
}

/** The folder under Claude Code's plugin cache, by its path or its real path (bootstrap.sh takes its
 * folder with `pwd -P`, and ~/.claude or its plugins folder may be a link). */
export function isMarketplaceCopy(root: string, home = homedir()): boolean {
  return cacheRelative(root, home) !== null;
}

/** The root's path below ~/.claude/plugins/cache (by path, else by real path), or null. */
export function cacheRelative(root: string, home = homedir()): string | null {
  const cache = join(home, '.claude', 'plugins', 'cache');
  if (root.startsWith(cache + sep)) return root.slice(cache.length + 1);
  const real = (p: string): string | null => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  const rc = real(cache);
  const rr = real(root);
  return rc && rr && rr.startsWith(rc + sep) ? rr.slice(rc.length + 1) : null;
}

export function installMode(root: string | null, clone: CloneState | null, home = homedir()): InstallMode {
  if (root && isKeelCopy(root, home)) return 'keel';
  if (root && isMarketplaceCopy(root, home)) return 'marketplace';
  if (clone) return 'clone';
  return 'unknown';
}

/** The board's release, Keel's version, from its folder's `.claude-plugin/plugin.json`. */
export function pluginVersion(root: string): string | null {
  try {
    const v = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version;
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

export interface BuildFile {
  version?: string;
  pluginRoot?: string;
  builtAt?: string;
  /** board/'s content, its manifest aside (bootstrap.sh kb_board_hash); absent from an older bootstrap. */
  boardHash?: string;
}

/**
 * The build a running daemon takes without a restart: build.json names another
 * version or folder of the board/ it was started from (`startedFrom`). Null:
 * nothing new (`seen`), or other code, which only a restart brings.
 */
export function movedBuild(file: BuildFile | null, startedFrom: string | null, seen: BuildFile | null): BuildFile | null {
  if (!file || !startedFrom || file.boardHash !== startedFrom) return null;
  return file.version === seen?.version && file.pluginRoot === seen?.pluginRoot ? null : file;
}

export function readBuildFile(daemonDir: string): BuildFile | null {
  try {
    return JSON.parse(readFileSync(join(daemonDir, BUILD_FILE), 'utf8')) as BuildFile;
  } catch {
    return null;
  }
}

export interface BuildInfo {
  version: string;
  pluginRoot: string | null;
  mode: InstallMode;
  dev: boolean;
  devReason: string | null;
}

/**
 * This build. `daemonDir` holds build.json (the daemon's copy, beside dist/);
 * `findRoot` is the fallback for the plugin folder; `fallbackVersion` the last
 * resort (the daemon's package.json).
 */
export function detectBuild(opts: {
  daemonDir: string;
  findRoot: () => string | null;
  fallbackVersion: string;
  git?: Git;
  home?: string;
  /** The data folder holding dev mode's marker; default: the folder above `daemonDir`. */
  dataDir?: string;
}): BuildInfo {
  const file = readBuildFile(opts.daemonDir);
  let root = file?.pluginRoot && existsSync(file.pluginRoot) ? file.pluginRoot : null;
  if (!root) root = opts.findRoot();
  const version = file?.version || (root ? pluginVersion(root) : null) || opts.fallbackVersion;
  const clone = root && !isKeelCopy(root, opts.home ?? homedir()) && !isMarketplaceCopy(root, opts.home) ? cloneState(root, opts.git ?? realGit) : null;
  const mode = installMode(root, clone, opts.home);
  const devMode = readDevMode(opts.dataDir ?? dirname(opts.daemonDir));
  const why = devMode ? DEV_MODE_REASON : clone ? devReason(clone) : null;
  return { version, pluginRoot: root, mode, dev: !!why, devReason: why };
}
