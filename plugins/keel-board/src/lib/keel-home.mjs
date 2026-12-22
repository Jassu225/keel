// keel-home.mjs — where Keel keeps its files on this Mac: ~/.keel (docs/keel-home-plan.md).
//
//   ~/.keel/config/                    used by all: keel.env, projects.json, plugins.json, device.json
//   ~/.keel/time/                      used by all: the time logs
//   ~/.keel/plugins/<plugin>/config/   one plugin's settings
//   ~/.keel/plugins/<plugin>/data/     one plugin's data
//   ~/.keel/plugins/<plugin>/code/     Keel's own copies of the plugin: <version>/, current → <version>,
//                                      .meta/<version>.json (keel-copies.mjs; docs/app-neutral-setup-plan.md)
//   ~/.keel/plugins/<plugin>/deps/     its CLI dependencies, one folder per package-lock hash
//   ~/.keel/marketplaces/<mk>.git      Keel's own bare clone of a marketplace
//   ~/.keel/config/dev.json            the dev marker: { root: <a Keel clone> } (init-dev, keel setup dev)
//
// The one place that knows these paths, for TypeScript and node; keel-home.sh is
// the same for shell scripts. The same file, byte for byte, is in
//   plugins/keel/scripts/lib/  plugins/keel-board/src/lib/  plugins/keel-board/web/lib/
// (plugins never import each other's files): change all copies together
// (keel-home.spec.ts compares them, and the shell's answers with these).
//
// Before ~/.keel the folders were ~/.config/keel, ~/.claude/keel-time and
// ~/.claude/plugins/data/keel-board/mac. Each answer is the new folder when it
// exists, else the old one when that exists, else the new one: so the same code
// is right before, during and after the move (keel-home-move.mjs), and nothing
// but the move (or a Mac that never had Keel) creates a new folder.
//
// KEEL_CONFIG_DIR, KEEL_TIME_DIR and KEEL_BOARD_DATA override a folder, whole:
// everything that belonged in it is looked up right inside it.
//
// Plain dependency-free ESM: `node` runs it with no build step.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/** @typedef {Record<string, string | undefined>} Env */

/** @param {string} p */
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
/** @param {string} p */
const trim = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
/** @param {string} p */
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
/** @param {Env} env */
const homeOf = (env) => env.HOME || homedir();
/** The new folder when it is there, else the old one when that is, else the new one.
 * @param {string} now @param {string} before */
const pick = (now, before) => (isDir(now) || !isDir(before) ? now : before);

/** ~/.keel @param {string} [home] */
export function keelHome(home = homedir()) {
  return join(home, '.keel');
}

/** The folders from before ~/.keel. @param {string} [home] */
export function oldFolders(home = homedir()) {
  return {
    config: join(home, '.config', 'keel'),
    time: join(home, '.claude', 'keel-time'),
    board: join(home, '.claude', 'plugins', 'data', 'keel-board', 'mac'),
  };
}

/** The settings every Keel plugin reads. @param {Env} [env] @param {string} [home] */
export function configDir(env = process.env, home = homeOf(env)) {
  return env.KEEL_CONFIG_DIR || pick(join(keelHome(home), 'config'), oldFolders(home).config);
}

/** The time logs. @param {Env} [env] @param {string} [home] */
export function timeDir(env = process.env, home = homeOf(env)) {
  return env.KEEL_TIME_DIR || pick(join(keelHome(home), 'time'), oldFolders(home).time);
}

/** A plugin's own folder. keel-board's data: boardDataDir.
 * @param {string} plugin @param {'config' | 'data'} kind @param {string} [home] */
export function pluginDir(plugin, kind, home = homedir()) {
  return join(keelHome(home), 'plugins', plugin, kind);
}

/** Keel's own copies of a plugin: <version>/ folders and the `current` pointer.
 * @param {string} plugin @param {string} [home] */
export function codeDir(plugin, home = homedir()) {
  return join(keelHome(home), 'plugins', plugin, 'code');
}

/** A plugin's CLI dependencies, one <hash>/node_modules per package-lock.json.
 * @param {string} plugin @param {string} [home] */
export function depsDir(plugin, home = homedir()) {
  return join(keelHome(home), 'plugins', plugin, 'deps');
}

/** Keel's own clones of the marketplaces. @param {string} [home] */
export function marketplacesDir(home = homedir()) {
  return join(keelHome(home), 'marketplaces');
}

/** The dev marker's file. @param {Env} [env] @param {string} [home] */
export function devMarkerFile(env = process.env, home = homeOf(env)) {
  return join(configDir(env, home), 'dev.json');
}

/**
 * File access for the lookups below; tests pass an in-memory one.
 * @typedef {{ read(path: string): string | null, isDir(path: string): boolean, realpath?(path: string): string | null }} HomeFs
 */
/** @type {HomeFs} */
const realHomeFs = {
  read(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  isDir,
  realpath: real,
};

/** @param {HomeFs} fs @param {string} dir @param {string} name */
const declares = (fs, dir, name) => {
  try {
    return JSON.parse(fs.read(join(dir, '.claude-plugin', 'plugin.json')) ?? 'null')?.name === name;
  } catch {
    return false;
  }
};

/** The dev marker's clone, when the marker names a folder that is there; else null.
 * @param {Env} [env] @param {string} [home] @param {HomeFs} [fs] */
export function devRoot(env = process.env, home = homeOf(env), fs = realHomeFs) {
  try {
    const root = JSON.parse(fs.read(devMarkerFile(env, home)) ?? 'null')?.root;
    return typeof root === 'string' && root && fs.isDir(root) ? trim(root) : null;
  } catch {
    return null;
  }
}

/** Step 2 of `keel root`: <dev clone>/plugins/<name>, when the marker is set and that folder declares <name>.
 * @param {string} name @param {Env} [env] @param {string} [home] @param {HomeFs} [fs] */
export function devPluginRoot(name, env = process.env, home = homeOf(env), fs = realHomeFs) {
  const root = devRoot(env, home, fs);
  if (!root) return null;
  const dir = join(root, 'plugins', name);
  return fs.isDir(dir) && declares(fs, dir, name) ? dir : null;
}

/** The marketplace a copy (`code/<version>`, its real folder) is from: its `.meta/<version>.json`, `keel` when that names none.
 * @param {string} dir @param {HomeFs} [fs] @returns {string} */
export function copyMarketplace(dir, fs = realHomeFs) {
  try {
    const mk = JSON.parse(fs.read(join(dirname(dir), '.meta', `${basename(dir)}.json`)) ?? 'null')?.marketplace;
    return typeof mk === 'string' && mk ? mk : 'keel';
  } catch {
    return 'keel';
  }
}

/** Step 4 of `keel root`: Keel's copy, `code/current` resolved to its real <version> folder (a running
 * process never sees the pointer move under it), when it declares <name> and, with `market`, is that
 * marketplace's (a plugin's folder is per name: one marketplace has it); else null.
 * @param {string} name @param {string} [home] @param {HomeFs} [fs] @param {string | null} [market] */
export function keelCopyRoot(name, home = homedir(), fs = realHomeFs, market = null) {
  const cur = join(codeDir(name, home), 'current');
  const dir = fs.realpath ? fs.realpath(cur) : null;
  if (!dir || !fs.isDir(dir) || !declares(fs, dir, name)) return null;
  return market === null || copyMarketplace(dir, fs) === market ? dir : null;
}

/** Whether a folder is (in) one of Keel's copies: ~/.keel/plugins/<plugin>/code/<version>, by its
 * path or its real path (~/.keel may be a link). Decided without git.
 * @param {string} dir @param {string} [home] */
export function isKeelCopy(dir, home = homedir()) {
  const under = (/** @type {string} */ base, /** @type {string} */ d) => {
    const rest = d.startsWith(`${base}/`) ? d.slice(base.length + 1).split('/') : null;
    return !!rest && rest.length >= 3 && rest[1] === 'code' && !!rest[2] && !rest[2].startsWith('.');
  };
  const plugins = join(keelHome(home), 'plugins');
  const d = trim(dir);
  if (under(plugins, d)) return true;
  const rd = real(d);
  const rp = real(plugins);
  return !!rd && !!rp && under(rp, rd);
}

/** The plugin a config namespace (<namespace>.env) belongs to; null: used by all.
 * @param {string} ns */
export function namespacePlugin(ns) {
  if (ns === 'gcs') return 'keel-board';
  return ns === 'linear' || ns === 'slack' || ns === 'grain' ? `keel-${ns}` : null;
}

/**
 * A namespace's settings file. A plugin's own is in its config folder once the
 * shared folder has moved and the file isn't still in there; before that, and
 * with KEEL_CONFIG_DIR, every <namespace>.env is in the one config folder.
 * @param {string} ns @param {Env} [env] @param {string} [home]
 */
export function configFile(ns, env = process.env, home = homeOf(env)) {
  const shared = configDir(env, home);
  const flat = join(shared, `${ns}.env`);
  const plugin = namespacePlugin(ns);
  if (!plugin || env.KEEL_CONFIG_DIR || shared !== join(keelHome(home), 'config')) return flat;
  const own = join(pluginDir(plugin, 'config', home), `${ns}.env`);
  return existsSync(own) || !existsSync(flat) ? own : flat;
}

/**
 * Whether a KEEL_BOARD_DATA value only names this Mac's normal folder (the old
 * path, which keel-board exported to its own children, or the folder itself by
 * another name): no override, then.
 * @param {string} dir @param {string} [home]
 */
export function isNormalBoardData(dir, home = homedir()) {
  const d = trim(dir);
  const now = pluginDir('keel-board', 'data', home);
  if (d === now || d === oldFolders(home).board) return true;
  const r = real(d);
  return r !== null && (r === real(now) || r === real(oldFolders(home).board));
}

/** This Mac's normal keel-board data folder. @param {string} [home] */
export function normalBoardData(home = homedir()) {
  return pick(pluginDir('keel-board', 'data', home), oldFolders(home).board);
}

/** The try-mode data folder (deprecated; it stays where it was). @param {string} [home] */
export function tryBoardData(home = homedir()) {
  return join(home, '.claude', 'plugins', 'data', 'keel-board', 'try');
}

/** keel-board's data folder: KEEL_BOARD_DATA, else (KEEL_TRY=1) the try one, else the normal one.
 * @param {Env} [env] @param {string} [home] */
export function boardDataDir(env = process.env, home = homeOf(env)) {
  const set = env.KEEL_BOARD_DATA;
  if (set && (env.KEEL_TRY === '1' || !isNormalBoardData(set, home))) return set;
  return env.KEEL_TRY === '1' ? tryBoardData(home) : normalBoardData(home);
}

/**
 * The parts of keel-board's folder that live outside data/ in the new layout:
 * its own settings, this Mac's identity (keel reads it too) and the masters'
 * folders. In any other folder (the old one, a try or test one) they are in it.
 * @param {string} dataDir @param {Env} [env]
 */
export function boardFiles(dataDir, env = process.env) {
  const dir = trim(dataDir);
  const own = dirname(dir);
  const plugins = dirname(own);
  const split =
    basename(dir) === 'data' && basename(own) === 'keel-board' && basename(plugins) === 'plugins' && basename(dirname(plugins)) === '.keel';
  if (!split) {
    return { env: join(dir, '.env'), settings: join(dir, 'board-settings.json'), device: join(dir, 'device.json'), master: join(dir, 'master') };
  }
  return {
    env: join(own, 'config', '.env'),
    settings: join(own, 'config', 'board-settings.json'),
    device: join(configDir(env, dirname(dirname(plugins))), 'device.json'),
    master: join(plugins, 'keel-master', 'data'),
  };
}
