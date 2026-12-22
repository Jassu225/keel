// lib/pluginFolders.ts — SERVER-only: the plugins switched on in a project, where each one's
// folder is, the `.md` files a prompt reference (`<plugin>:<path>`) can name, and each plugin's
// `events.worktree-setup`. For Settings → "Profile and this Mac" (pickers and read-only lists).
//
// The discovery is the web twin of src/lib/plugin-jobs.ts (enabledPluginKeys, findPluginFolder:
// the daemon's job runner uses the same rules; web can't import src/), so the page and the daemon
// agree on which plugins are on and where they are. `keel` counts as on in every project, as in
// keel's own pluginsOn (scripts/lib/plugin-refs.ts). `keel project` stays the judge of a
// reference when an edit is made: this only offers choices and shows files, read-only.
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { chooseInstalled, KEEL_MARKETPLACE, liveRoot, realFs, rootContext, type RootFs } from './ksroot';
import { isObject, isPromptPath, parseRef } from './profileModel';
import { configDir, devPluginRoot, keelCopyRoot } from './keel-home.mjs';

export interface Locations {
  home: string;
  /** Claude Code's config folder. */
  claudeDir: string;
  /** The Keel config folder (plugins.json: clones). */
  configDir: string;
}

export function defaultLocations(env: NodeJS.ProcessEnv = process.env, home = homedir()): Locations {
  return {
    home,
    claudeDir: env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
    configDir: configDir(env, home),
  };
}

function readJson(fs: RootFs, path: string): unknown {
  const t = fs.read(path);
  if (t == null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

const LISTED_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$/;
const expandHome = (v: string, home: string): string => v.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home);

/** The project's shared plugin list as this Mac applied it (`keelPluginsApplied`), as `<name>@<marketplace>` keys, or null until then (twin of plugin-jobs.ts listedPluginKeys). */
export function listedPluginKeys(root: string, loc: Locations, fs: RootFs = realFs): string[] | null {
  const reg = readJson(fs, join(loc.configDir, 'projects.json'));
  const projects = isObject(reg) && isObject(reg.projects) ? reg.projects : null;
  if (!projects) return null;
  const real = (p: string): string => fs.realpath?.(p) ?? p;
  const want = real(root);
  for (const e of Object.values(projects)) {
    if (!isObject(e)) continue;
    const roots = Array.isArray(e.roots) ? e.roots : [];
    if (!roots.some((r) => typeof r === 'string' && real(expandHome(r, loc.home)) === want)) continue;
    const list = e.keelPluginsApplied;
    if (!Array.isArray(list)) return null;
    return [...new Set(list.filter((x): x is string => typeof x === 'string' && LISTED_RE.test(x)).map((x) => (x.includes('@') ? x : `${x}@keel`)))].sort();
  }
  return null;
}

/** `<name>@<marketplace>` keys switched on in the project: its shared list as this Mac applied it, else any settings file of the project that sets one to `true`, sorted (twin of plugin-jobs.ts enabledPluginKeys). */
export function enabledPluginKeys(root: string, loc: Locations, fs: RootFs = realFs): string[] {
  const listed = listedPluginKeys(root, loc, fs);
  if (listed) return listed;
  const on = new Set<string>();
  for (const f of [join(root, '.claude', 'settings.local.json'), join(root, '.claude', 'settings.json'), join(loc.claudeDir, 'settings.json')]) {
    const ep = readJson(fs, f);
    const enabled = isObject(ep) && isObject(ep.enabledPlugins) ? ep.enabledPlugins : null;
    if (!enabled) continue;
    for (const [k, v] of Object.entries(enabled)) if (v === true && /^[^@\s]+@[^@\s]+$/.test(k)) on.add(k);
  }
  return [...on].sort();
}

/** The folder of `<plugin>@<marketplace>` as Claude Code loads it for the project; for `<name>@keel` the dev marker's clone first and, for any, Keel's own copy of that marketplace's plugin after a directory marketplace (twin of plugin-jobs.ts findPluginFolder). */
export function findPluginFolder(key: string, projectRoot: string, loc: Locations, fs: RootFs = realFs): string | null {
  const at = key.indexOf('@');
  const name = key.slice(0, at);
  const market = key.slice(at + 1);
  const declares = (dir: string): boolean => {
    const j = readJson(fs, join(dir, '.claude-plugin', 'plugin.json'));
    return isObject(j) && j.name === name;
  };

  if (market === KEEL_MARKETPLACE) {
    const dev = devPluginRoot(name, { KEEL_CONFIG_DIR: loc.configDir }, loc.home, fs);
    if (dev) return dev;
  }
  const markets = readJson(fs, join(loc.claudeDir, 'plugins', 'known_marketplaces.json'));
  const m = isObject(markets) && isObject(markets[market]) ? markets[market] : null;
  const src = m && isObject(m.source) ? m.source : null;
  if (m && src?.source === 'directory') {
    const location = (typeof m.installLocation === 'string' && m.installLocation) || (typeof src.path === 'string' ? src.path : '');
    if (location) {
      const listing = readJson(fs, join(location, '.claude-plugin', 'marketplace.json'));
      const entry = (isObject(listing) && Array.isArray(listing.plugins) ? listing.plugins : []).find((p) => isObject(p) && p.name === name);
      const candidates = [isObject(entry) && typeof entry.source === 'string' ? resolve(location, entry.source) : null, join(location, 'plugins', name)];
      for (const dir of candidates) if (dir && fs.isDir(dir) && declares(dir)) return dir;
    }
  }
  const copy = keelCopyRoot(name, loc.home, fs, market);
  if (copy) return copy;
  const installed = readJson(fs, join(loc.claudeDir, 'plugins', 'installed_plugins.json'));
  const listed = isObject(installed) && isObject(installed.plugins) ? installed.plugins[key] : undefined;
  const entries = (Array.isArray(listed) ? listed : listed ? [listed] : []).filter(
    (e): e is { scope?: string; projectPath?: string; installPath: string; version?: string } => isObject(e) && typeof e.installPath === 'string',
  );
  if (entries.length) {
    const chosen = chooseInstalled(entries, projectRoot, null, fs);
    if (chosen?.installPath) return chosen.installPath;
  }
  const reg = readJson(fs, join(loc.configDir, 'plugins.json'));
  const rec = isObject(reg) && isObject(reg[name]) ? reg[name] : null;
  return rec && rec.mode === 'local' && typeof rec.root === 'string' && fs.isDir(rec.root) ? rec.root : null;
}

export interface SwitchedOnPlugin {
  /** The plugin's name, as a reference writes it (`<name>:<path>`). */
  name: string;
  /** Its folder on this Mac; null when it is switched on but not found. */
  folder: string | null;
}

/** The plugins switched on in the project at `root` (name order, `keel` always), each with its folder. */
export function switchedOnPlugins(root: string, loc: Locations = defaultLocations(), fs: RootFs = realFs): SwitchedOnPlugin[] {
  const byName = new Map<string, string | null>();
  for (const key of enabledPluginKeys(root, loc, fs)) {
    const name = key.slice(0, key.indexOf('@'));
    if (!byName.has(name) || byName.get(name) === null) byName.set(name, findPluginFolder(key, root, loc, fs));
  }
  if (!byName.has('keel')) byName.set('keel', null);
  return [...byName.entries()]
    .map(([name, folder]) => ({ name, folder: folder ?? (name === 'keel' ? keelFolder(root) : null) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** keel's own folder when no settings file names it (it counts as on wherever keel's hooks run). */
function keelFolder(root: string): string | null {
  try {
    return liveRoot('keel', { ...rootContext(), cwd: root });
  } catch {
    return null;
  }
}

// ── the .md files of a plugin ───────────────────────────────────────────────

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const MAX_DEPTH = 6;
const MAX_FILES = 400;
/** A file the page opens: bigger than this is cut. */
export const MAX_FILE_BYTES = 256 * 1024;

/** Every `.md` file under a plugin's folder as a relative path, sorted: no hidden or build folders, no symlinks. */
export function listMarkdownFiles(folder: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string, depth: number): void => {
    if (out.length >= MAX_FILES || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) walk(join(dir, e.name), r, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.md')) out.push(r);
    }
  };
  walk(folder, '', 0);
  return out;
}

export interface PluginFiles {
  plugin: string;
  files: string[];
}

/** The picker's choices: each switched-on plugin that was found, with its `.md` files. */
export function promptChoices(root: string, loc?: Locations, fs?: RootFs): PluginFiles[] {
  return switchedOnPlugins(root, loc, fs)
    .filter((p): p is { name: string; folder: string } => !!p.folder && existsSync(p.folder))
    .map((p) => ({ plugin: p.name, files: listMarkdownFiles(p.folder) }))
    .filter((p) => p.files.length > 0);
}

export type FileResult = { ok: true; text: string; truncated: boolean } | { ok: false; status: number; error: string };

/**
 * The text of a prompt reference's file, for the read-only view: the plugin must be switched on in the
 * project and found, the path relative with no `..` and ending in `.md`, and the file's real path inside the
 * plugin's real folder (the same rules a profile reference is held to).
 */
export function readPromptFile(ref: unknown, root: string, loc?: Locations, fs?: RootFs): FileResult {
  const parsed = parseRef(ref);
  if (!parsed) return { ok: false, status: 400, error: 'a reference looks like <plugin>:<path>' };
  if (!isPromptPath(parsed.rest)) return { ok: false, status: 400, error: 'the path must be relative, end in .md and have no ".."' };
  const plugin = switchedOnPlugins(root, loc, fs).find((p) => p.name === parsed.plugin);
  if (!plugin) return { ok: false, status: 404, error: `plugin ${parsed.plugin} is not switched on in this project` };
  if (!plugin.folder) return { ok: false, status: 404, error: `plugin ${parsed.plugin} was not found on this Mac` };
  let realFolder: string;
  let target: string;
  try {
    realFolder = realpathSync(plugin.folder);
    target = realpathSync(join(realFolder, parsed.rest));
  } catch {
    return { ok: false, status: 404, error: `${parsed.rest} does not exist in plugin ${parsed.plugin}` };
  }
  if (!target.startsWith(realFolder + sep)) return { ok: false, status: 400, error: `${parsed.rest} leads out of plugin ${parsed.plugin}` };
  try {
    if (!statSync(target).isFile()) return { ok: false, status: 404, error: `${parsed.rest} is not a file` };
    // At most one byte past the cap is read: a huge file is cut, never loaded.
    const fd = openSync(target, 'r');
    try {
      const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
      const n = readSync(fd, buf, 0, buf.length, 0);
      return { ok: true, text: buf.subarray(0, Math.min(n, MAX_FILE_BYTES)).toString('utf8'), truncated: n > MAX_FILE_BYTES };
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return { ok: false, status: 500, error: (e as Error).message };
  }
}

// ── events.worktree-setup ───────────────────────────────────────────────────

export interface WorktreeSetupEvent {
  plugin: string;
  before?: string;
  after?: string;
}

/** Each switched-on plugin's `events.worktree-setup` (scripts run before / after a worktree is made), name order. */
export function worktreeSetupEvents(root: string, loc?: Locations, fs?: RootFs): WorktreeSetupEvent[] {
  const out: WorktreeSetupEvent[] = [];
  for (const p of switchedOnPlugins(root, loc, fs)) {
    if (!p.folder) continue;
    const manifest = readJson(fs ?? realFs, join(p.folder, 'keel-plugin.json'));
    const events = isObject(manifest) && isObject(manifest.events) ? manifest.events : null;
    const e = events && isObject(events['worktree-setup']) ? events['worktree-setup'] : null;
    if (!e) continue;
    const before = typeof e.before === 'string' ? e.before : undefined;
    const after = typeof e.after === 'string' ? e.after : undefined;
    if (before === undefined && after === undefined) continue;
    out.push({ plugin: p.name, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
  }
  return out;
}
