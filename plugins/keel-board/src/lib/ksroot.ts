// lib/ksroot.ts — find a Keel plugin's folder from the daemon (launchd: no
// plugin env, bare PATH), in the same order as the keel plugin's lib/keel-root.sh
// (ksr_live_root). The folder is derived from Claude Code's own records each
// time, never from a remembered versioned cache folder (those go stale on update):
//   1. KEEL_ROOT_<NAME> (upper-cased, - → _)
//   2. the dev marker (<config folder>/dev.json { root }): <root>/plugins/<name>, its plugin.json
//      must name <name> (keel-home.mjs devPluginRoot)
//   3. a directory marketplace: known_marketplaces.json's keel entry with
//      source.source == "directory" → <installLocation>/plugins/<name> (its
//      plugin.json must name <name>); Claude Code reads it in place, so stale
//      cache entries in installed_plugins.json don't count
//   4. Keel's own copy: ~/.keel/plugins/<name>/code/current resolved to its real <version> folder
//      (a running process never sees the pointer move), its plugin.json must name <name>
//      (keel-home.mjs keelCopyRoot)
//   5. the chosen installed_plugins.json (v2) entry of <name>@keel, skipping
//      entries whose installPath is gone: the local/project entry whose
//      projectPath contains cwd (longest), then the KarmaSuite checkout's entry
//      (projectPath == KEEL_PROJECT_ROOT_PATH, env or ${KEEL_CONFIG_DIR}/keel.env),
//      then a user/managed entry, then the highest version
//   6. the registry <config folder>/plugins.json (lib/keel-home.mjs), entries with
//      mode "local" (a clone) only
//   7. the sibling folder next to this plugin (a clone: plugins/<name>; its
//      plugin.json must name <name>)
//   8. (ksPluginRoot only) `claude plugin list --json` through the login shell
// Steps 1–7 are liveRoot, a pure function of its context (and fs reader);
// web/lib/ksroot.ts carries a twin (ksroot.test.ts checks they agree).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from './child-env.js';
import { expandHome } from './ksconfig.js';
import { configDir, devPluginRoot, keelCopyRoot } from './keel-home.mjs';

export const KEEL_MARKETPLACE = 'keel';

/** File access liveRoot needs; tests pass an in-memory one. */
export interface RootFs {
  /** The file's text, or null when it can't be read. */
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
  /** The Keel config folder (registry, keel.env; lib/keel-home.mjs configDir). */
  configDir: string;
  cwd: string;
  /** The KarmaSuite checkout (KEEL_PROJECT_ROOT_PATH); undefined → read <configDir>/keel.env. */
  projectPath?: string | null;
  /** Claude Code's config folder: ${CLAUDE_CONFIG_DIR:-<home>/.claude}. */
  claudeDir?: string;
  /** The folder holding this plugin and its siblings (a clone's plugins/). */
  pluginsDir?: string | null;
  /** Where KEEL_ROOT_<NAME> is read; default none. */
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

/** KEEL_PROJECT_ROOT_PATH from a keel.env text (last assignment wins, quotes stripped, ~ expanded). */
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

/** Compare the first three numeric parts of two versions (1.0.10 > 1.0.9; a non-number counts as 0), as keel-root.sh does. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => [...v.split(/[.+-]/).map((x) => Number(x) || 0), 0, 0, 0].slice(0, 3);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** The newest of some entries: highest version; a tie keeps file order (as keel-root.sh's sort_by). */
function newest(entries: InstalledEntry[]): InstalledEntry | undefined {
  return [...entries].sort((a, b) => compareVersions(String(b.version ?? '0'), String(a.version ?? '0')))[0];
}

/** Pick the installed entry a session in `cwd` loads (see the header, step 3). */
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

/** A Keel plugin's current folder (steps 1–7 of the header), or null. Never spawns. */
export function liveRoot(name: string, ctx: RootContext): string | null {
  const fs = ctx.fs ?? realFs;
  const claudeDir = ctx.claudeDir || join(ctx.home, '.claude');

  // 1. KEEL_ROOT_<NAME>
  const env = ctx.env?.[`KEEL_ROOT_${name.toUpperCase().replace(/-/g, '_')}`];
  if (env && fs.isDir(env)) return env;

  // 2. the dev marker's clone (<root>/plugins/<name>)
  const dev = devPluginRoot(name, { ...ctx.env, KEEL_CONFIG_DIR: ctx.configDir }, ctx.home, fs);
  if (dev) return dev;

  // 3. a directory marketplace, read in place
  const markets = readJson<Record<string, { source?: { source?: string; path?: string }; installLocation?: string }>>(
    fs,
    join(claudeDir, 'plugins', 'known_marketplaces.json'),
  );
  const market = markets?.[KEEL_MARKETPLACE];
  if (market?.source?.source === 'directory') {
    const location = market.installLocation || market.source.path;
    if (location) {
      const dir = join(location, 'plugins', name);
      if (fs.isDir(dir) && declaresName(fs, dir, name)) return dir;
    }
  }

  // 4. Keel's own copy: ~/.keel/plugins/<name>/code/current, resolved to its version folder
  const copy = keelCopyRoot(name, ctx.home, fs);
  if (copy) return copy;

  // 5. the installed entry this cwd / the KarmaSuite checkout loads
  const installed = readJson<{ plugins?: Record<string, InstalledEntry[] | InstalledEntry> }>(
    fs,
    join(claudeDir, 'plugins', 'installed_plugins.json'),
  );
  const listed = installed?.plugins?.[`${name}@${KEEL_MARKETPLACE}`];
  const entries = (Array.isArray(listed) ? listed : listed ? [listed] : []).filter(
    (e): e is InstalledEntry => !!e && typeof e === 'object' && typeof e.installPath === 'string',
  );
  if (entries.length) {
    const projectPath =
      ctx.projectPath !== undefined
        ? ctx.projectPath
        : projectPathFromEnvFile(fs.read(join(ctx.configDir, 'keel.env')), ctx.home);
    const chosen = chooseInstalled(entries, ctx.cwd, projectPath || null, fs);
    if (chosen?.installPath) return chosen.installPath;
  }

  // 6. the registry, clones only
  const reg = readJson<Record<string, { root?: string; mode?: string }>>(fs, join(ctx.configDir, 'plugins.json'));
  const rec = reg?.[name];
  if (rec?.mode === 'local' && rec.root && fs.isDir(rec.root)) return rec.root;

  // 7. the sibling folder
  if (ctx.pluginsDir) {
    const dir = join(ctx.pluginsDir, name);
    if (fs.isDir(dir) && declaresName(fs, dir, name)) return dir;
  }
  return null;
}

/** The folder holding keel-board and its siblings: walk up from this file to keel-board's plugin.json. */
function ownPluginsDir(): string | null {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (declaresName(realFs, dir, 'keel-board')) return dirname(dir);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** liveRoot's context from this process (env, cwd, this file's plugin folder). */
export function rootContext(): RootContext {
  const home = homedir();
  return {
    home,
    configDir: configDir(),
    cwd: process.cwd(),
    projectPath: process.env.KEEL_PROJECT_ROOT_PATH ? expandHome(process.env.KEEL_PROJECT_ROOT_PATH, home) : undefined,
    claudeDir: process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    pluginsDir: ownPluginsDir(),
    env: process.env,
  };
}

export function registryPath(): string {
  return join(configDir(), 'plugins.json');
}

/** The registry's root for <name>, clones (mode "local") only. */
export function fromRegistry(name: string, file = registryPath()): string | null {
  try {
    const reg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { root?: string; mode?: string }>;
    const rec = reg[name];
    return rec?.mode === 'local' && rec.root && existsSync(rec.root) ? rec.root : null;
  } catch {
    return null;
  }
}

interface ListedPlugin {
  id?: string;
  readFromFolder?: string;
  installPath?: string;
  lastUpdated?: string;
}

/** The newest `<name>@<any marketplace>` in `claude plugin list --json` output. */
export function fromPluginList(name: string, json: string): string | null {
  try {
    const list = JSON.parse(json) as ListedPlugin[];
    const hits = list
      .filter((p) => (p.id ?? '').startsWith(`${name}@`))
      .sort((a, b) => (a.lastUpdated ?? '').localeCompare(b.lastUpdated ?? ''));
    const p = hits[hits.length - 1];
    const root = p?.readFromFolder || p?.installPath;
    return root && existsSync(root) ? root : null;
  } catch {
    return null;
  }
}

const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

export function ksPluginRoot(name: string): string | null {
  const live = liveRoot(name, rootContext());
  if (live) return live;
  try {
    const out = execFileSync('/bin/zsh', ['-c', `${LOGIN_PRELUDE} claude plugin list --json`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      env: childEnv(),
    });
    return fromPluginList(name, out);
  } catch {
    return null;
  }
}
