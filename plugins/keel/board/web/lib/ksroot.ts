// lib/ksroot.ts — SERVER-only: the board's own folder (keel's board/) for the board's
// API routes. KEEL_BOARD_PLUGIN_ROOT (exported by `keel board open`) unless that
// folder is gone (an installed plugin's version folder is replaced on update),
// then liveRoot('keel-board'): the board's twin of src/lib/ksroot.ts's liveRoot
// (web can't import src/; src/lib/ksroot.spec.ts checks the two agree). Keep
// both in step with the keel plugin's lib/keel-root.sh (ksr_live_root):
//   1. KEEL_ROOT_<NAME>  2. the dev marker's <root>/plugins/<name>
//   3. another marketplace's plugin only: a directory marketplace's plugins/<name>
//   4. Keel's own copy (~/.keel/plugins/<name>/code/current, its real version folder)
//   5. another marketplace's plugin only: the chosen installed_plugins.json entry (cwd's, the
//      KarmaSuite checkout's, user/managed, highest version; installPath must exist)
//   6. the sibling folder
// keel-board is board/ inside keel (docs/keel-board-merge-plan.md): steps 2 and 4 look there
// first, then where it was on its own; step 6 is keel's board/, and keel's sibling, from
// board/, is the folder above it.
// Steps 2 and 4 are keel-home.mjs's devPluginRoot and keelCopyRoot (docs/app-neutral-setup-plan.md, Steps 3 and 10).
import { readFileSync, realpathSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { expandHome } from './ksconfig';
import { configDir, devPluginRoot, keelCopyRoot } from './keel-home.mjs';

export const KEEL_MARKETPLACE = 'keel';

/** Keel's own plugins, by name: no other marketplace may have such a name (keel-copies.mjs), and they never come from Claude Code's records. */
export const isKeelPlugin = (name: string): boolean => /^keel($|-)/.test(name);

export interface RootFs {
  read(path: string): string | null;
  isDir(path: string): boolean;
  /** The path with symlinks resolved, or null when it doesn't exist (optional). */
  realpath?(path: string): string | null;
}

export const realFs: RootFs = {
  read(path) {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  isDir(path) {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  realpath(path) {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
};

export interface RootContext {
  home: string;
  configDir: string;
  cwd: string;
  projectPath?: string | null;
  claudeDir?: string;
  pluginsDir?: string | null;
  keelDir?: string | null;
  env?: Record<string, string | undefined>;
  fs?: RootFs;
}

interface InstalledEntry {
  scope?: string;
  projectPath?: string;
  installPath?: string;
  version?: string;
  lastUpdated?: string;
}

function readJson<T>(fs: RootFs, path: string): T | null {
  const text = fs.read(path);
  if (text == null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** A path for comparing: trailing / stripped and, where it exists, symlinks resolved
 *  (process.cwd() is the real path while bash's $PWD is as typed, e.g. /tmp vs /private/tmp). */
function norm(fs: RootFs, p: string): string {
  const t = trimSlash(p);
  return (fs.realpath ? fs.realpath(t) : null) ?? t;
}

function declaresName(fs: RootFs, dir: string, name: string): boolean {
  return readJson<{ name?: string }>(fs, join(dir, '.claude-plugin', 'plugin.json'))?.name === name;
}

export function projectPathFromEnvFile(text: string | null, home: string): string | null {
  if (!text) return null;
  let found: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?KEEL_PROJECT_ROOT_PATH\s*=\s*(.*?)\s*$/.exec(line);
    if (m) found = m[1].replace(/^["']|["']$/g, '');
  }
  if (!found) return null;
  return expandHome(found, home);
}

export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => [...v.split(/[.+-]/).map((x) => Number(x) || 0), 0, 0, 0].slice(0, 3);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

function newest(entries: InstalledEntry[]): InstalledEntry | undefined {
  return [...entries].sort((a, b) => compareVersions(String(b.version ?? '0'), String(a.version ?? '0')))[0];
}

export function chooseInstalled(
  entries: InstalledEntry[],
  cwd: string,
  projectPath: string | null,
  fs: RootFs = realFs,
): InstalledEntry | null {
  const live = entries.filter((e) => !!e.installPath && fs.isDir(e.installPath));
  if (live.length === 0) return null;
  const here = norm(fs, cwd);
  const scoped = live.filter((e) => (e.scope === 'local' || e.scope === 'project') && e.projectPath);
  const containing = scoped.filter((e) => {
    const p = norm(fs, e.projectPath!);
    return here === p || here.startsWith(p === '/' ? '/' : `${p}/`);
  });
  if (containing.length) {
    const longest = Math.max(...containing.map((e) => norm(fs, e.projectPath!).length));
    return newest(containing.filter((e) => norm(fs, e.projectPath!).length === longest)) ?? null;
  }
  if (projectPath) {
    const checkout = norm(fs, projectPath);
    const mine = live.filter((e) => !!e.projectPath && norm(fs, e.projectPath) === checkout);
    if (mine.length) return newest(mine) ?? null;
  }
  const wide = live.filter((e) => e.scope === 'user' || e.scope === 'managed');
  if (wide.length) return newest(wide) ?? null;
  return newest(live) ?? null;
}

export function liveRoot(name: string, ctx: RootContext): string | null {
  const fs = ctx.fs ?? realFs;
  const claudeDir = ctx.claudeDir || join(ctx.home, '.claude');

  const env = ctx.env?.[`KEEL_ROOT_${name.toUpperCase().replace(/-/g, '_')}`];
  if (env && fs.isDir(env)) return env;

  const dev = devPluginRoot(name, { ...ctx.env, KEEL_CONFIG_DIR: ctx.configDir }, ctx.home, fs);
  if (dev) return dev;

  const own = isKeelPlugin(name);
  if (!own) {
    const markets = readJson<Record<string, { source?: { source?: string; path?: string }; installLocation?: string } | null>>(
      fs,
      join(claudeDir, 'plugins', 'known_marketplaces.json'),
    );
    for (const market of Object.values(markets ?? {})) {
      if (market?.source?.source !== 'directory') continue;
      const location = market.installLocation || market.source.path;
      const dir = location ? join(location, 'plugins', name) : null;
      if (dir && fs.isDir(dir) && declaresName(fs, dir, name)) return dir;
    }
  }

  const copy = keelCopyRoot(name, ctx.home, fs);
  if (copy) return copy;

  if (!own) {
    const installed = readJson<{ plugins?: Record<string, InstalledEntry[] | InstalledEntry> }>(
      fs,
      join(claudeDir, 'plugins', 'installed_plugins.json'),
    );
    const entries = Object.entries(installed?.plugins ?? {})
      .filter(([key]) => key.startsWith(`${name}@`))
      .flatMap(([, v]) => v)
      .filter((e): e is InstalledEntry => !!e && typeof e === 'object' && typeof e.installPath === 'string');
    if (entries.length) {
      const projectPath =
        ctx.projectPath !== undefined
          ? ctx.projectPath
          : projectPathFromEnvFile(fs.read(join(ctx.configDir, 'keel.env')), ctx.home);
      const chosen = chooseInstalled(entries, ctx.cwd, projectPath || null, fs);
      if (chosen?.installPath) return chosen.installPath;
    }
  }

  const keel = ctx.keelDir || (ctx.pluginsDir ? join(ctx.pluginsDir, 'keel') : null);
  let dir: string | null = null;
  if (name === 'keel') dir = keel;
  else if (name === 'keel-board') dir = keel && join(keel, 'board');
  else if (ctx.pluginsDir) dir = join(ctx.pluginsDir, name);
  return dir && fs.isDir(dir) && declaresName(fs, dir, name) ? dir : null;
}

/** Keel's folder, the one above board/: a board run from a clone has cwd <keel>/board/web. */
function ownKeelDir(): string | null {
  let dir = process.cwd();
  for (let i = 0; i < 4; i++) {
    if (declaresName(realFs, dir, 'keel-board')) return dirname(dir);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

export function rootContext(): RootContext {
  const home = homedir();
  const keelDir = ownKeelDir();
  return {
    home,
    configDir: configDir(),
    cwd: process.cwd(),
    projectPath: process.env.KEEL_PROJECT_ROOT_PATH ? expandHome(process.env.KEEL_PROJECT_ROOT_PATH, home) : undefined,
    claudeDir: process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    pluginsDir: keelDir && dirname(keelDir),
    keelDir,
    env: process.env,
  };
}

export function flowPluginRoot(): string | null {
  const env = process.env.KEEL_BOARD_PLUGIN_ROOT;
  if (env && existsSync(env)) return env;
  return liveRoot('keel-board', rootContext());
}
