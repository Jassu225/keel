#!/usr/bin/env node
// plugin-pages.mjs — the board pages Keel plugins declare (docs/keel-plugins.md, "Board pages: `board`").
//
// A plugin's keel-plugin.json says
//   "board": { "pages": [{ "id": "messages", "title": "Messages", "entry": "board/messages.tsx" }] }
// and `keel-board open` builds those pages into the board. This script is that half of it
// that needs no npm packages (bin/keel-board runs it with plain node):
//
//   plugin-pages.mjs                 list: every plugin switched on in a project on this Mac that has pages (JSON)
//   plugin-pages.mjs hash            a short hash of what the board would be built with ("none": no pages)
//   plugin-pages.mjs sync <web> [--exclude <plugin/id,…>] [--none] [--out <file>]
//                                    copy each page's files (its entry and what it imports from its folder) to <web>/plugin-pages/<plugin>/<id>/ and write
//                                    <web>/plugin-pages/registry.ts (--none: the empty registry only)
//   plugin-pages.mjs culprits <build log> <summary.json>
//                                    the pages a failed build's output names (comma list); exit 3: no pages were in it
//   plugin-pages.mjs report <data dir> <summary.json> [--excluded <list|*>] [--log <file>]
//                                    what the Errors page shows (<data dir>/plugin-page-errors.json)
//
// Which plugins are on, and where they are, follows web/lib/pluginFolders.ts and
// src/lib/plugin-jobs.ts (enabledPluginKeys, findPluginFolder: for `<name>@keel` the dev marker's
// clone, a directory marketplace, Keel's own copy, then Claude Code's install), in plain JS; the project
// folders come from the projects.json in Keel's config folder (web/lib/keel-home.mjs).
// A plugin that is on in several projects with different folders is built once, from its
// highest version.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configDir, devPluginRoot, keelCopyRoot } from '../web/lib/keel-home.mjs';

export const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const PAGE_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENTRY_EXT_RE = /\.(tsx|ts|jsx|js)$/;
/** Only these may be imported from outside the page's own folder. */
const ALLOWED_IMPORTS = new Set(['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', '@keel-board/sdk']);
const SOURCE_EXT_RE = /\.(tsx|ts|jsx|js|mjs|cjs)$/;
const ERROR_KEEP_MS = 7 * 86_400_000;

// ── small helpers ───────────────────────────────────────────────────────────

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function real(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** `~/x`, `$HOME/x`, `${HOME}/x` as the home folder's (how projects.json stores a root). */
function expandHome(p, home) {
  if (p === '~' || p === '$HOME' || p === '${HOME}') return home;
  for (const lead of ['~/', '$HOME/', '${HOME}/']) if (p.startsWith(lead)) return join(home, p.slice(lead.length));
  return p;
}

function compareVersions(a, b) {
  const parts = (v) => [...String(v).split(/[.+-]/).map((x) => Number(x) || 0), 0, 0, 0].slice(0, 3);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

// ── which plugins are on, and where they are (twin of web/lib/pluginFolders.ts) ──

/** Every project on this Mac as { id, root, listed }: the first root that exists, `~` expanded; `listed`: its shared plugin
 * list as this Mac applied it (`keelPluginsApplied`) as `<name>@<marketplace>` keys, or null until then (twin of
 * web/lib/pluginFolders.ts listedPluginKeys). */
export function projectRoots(cfgDir, home) {
  const reg = readJson(join(cfgDir, 'projects.json'));
  const projects = isObject(reg) && isObject(reg.projects) ? reg.projects : {};
  const out = [];
  for (const [id, e] of Object.entries(projects)) {
    if (!isObject(e) || !Array.isArray(e.roots)) continue;
    const root = e.roots.filter((r) => typeof r === 'string').map((r) => expandHome(r, home)).find((r) => isDir(r));
    const list = e.keelPluginsApplied;
    const listed = Array.isArray(list)
      ? [...new Set(list.filter((x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$/.test(x)).map((x) => (x.includes('@') ? x : `${x}@keel`)))].sort()
      : null;
    if (root) out.push({ id, root, listed });
  }
  return out;
}

/** `<name>@<marketplace>` keys any settings file of the project sets to `true`, sorted. */
export function enabledPluginKeys(root, claudeDir) {
  const on = new Set();
  for (const f of [join(root, '.claude', 'settings.local.json'), join(root, '.claude', 'settings.json'), join(claudeDir, 'settings.json')]) {
    const j = readJson(f);
    const enabled = isObject(j) && isObject(j.enabledPlugins) ? j.enabledPlugins : null;
    if (!enabled) continue;
    for (const [k, v] of Object.entries(enabled)) if (v === true && /^[^@\s]+@[^@\s]+$/.test(k)) on.add(k);
  }
  return [...on].sort();
}

/** The installed entry Claude Code uses for a project (lib/ksroot.ts chooseInstalled). */
function chooseInstalled(entries, cwd) {
  const live = entries.filter((e) => e.installPath && isDir(e.installPath));
  if (!live.length) return null;
  const norm = (p) => real(p.length > 1 ? p.replace(/\/+$/, '') : p) ?? p;
  const newest = (list) => [...list].sort((a, b) => compareVersions(b.version ?? '0', a.version ?? '0'))[0] ?? null;
  const here = norm(cwd);
  const containing = live.filter((e) => {
    if (!(e.scope === 'local' || e.scope === 'project') || !e.projectPath) return false;
    const p = norm(e.projectPath);
    return here === p || here.startsWith(p === '/' ? '/' : `${p}/`);
  });
  if (containing.length) {
    const longest = Math.max(...containing.map((e) => norm(e.projectPath).length));
    return newest(containing.filter((e) => norm(e.projectPath).length === longest));
  }
  const wide = live.filter((e) => e.scope === 'user' || e.scope === 'managed');
  return newest(wide.length ? wide : live);
}

/** The folder of `<plugin>@<marketplace>` as Claude Code loads it for the project at `projectRoot`; for `<name>@keel` the dev marker's clone first and, for any, Keel's own copy of that marketplace's plugin after a directory marketplace. */
export function findPluginFolder(key, projectRoot, claudeDir, cfgDir, home = homedir()) {
  const at = key.indexOf('@');
  const name = key.slice(0, at);
  const market = key.slice(at + 1);
  const declares = (dir) => {
    const j = readJson(join(dir, '.claude-plugin', 'plugin.json'));
    return isObject(j) && j.name === name;
  };
  const fs = { read: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } }, isDir, realpath: real };
  if (market === 'keel') {
    const dev = devPluginRoot(name, { KEEL_CONFIG_DIR: cfgDir }, home, fs);
    if (dev) return dev;
  }
  const markets = readJson(join(claudeDir, 'plugins', 'known_marketplaces.json'));
  const m = isObject(markets) && isObject(markets[market]) ? markets[market] : null;
  const src = m && isObject(m.source) ? m.source : null;
  if (m && src?.source === 'directory') {
    const location = (typeof m.installLocation === 'string' && m.installLocation) || (typeof src.path === 'string' ? src.path : '');
    if (location) {
      const listing = readJson(join(location, '.claude-plugin', 'marketplace.json'));
      const entry = (isObject(listing) && Array.isArray(listing.plugins) ? listing.plugins : []).find((p) => isObject(p) && p.name === name);
      const candidates = [isObject(entry) && typeof entry.source === 'string' ? resolve(location, entry.source) : null, join(location, 'plugins', name)];
      for (const dir of candidates) if (dir && isDir(dir) && declares(dir)) return dir;
    }
  }
  const copy = keelCopyRoot(name, home, fs, market);
  if (copy) return copy;
  const installed = readJson(join(claudeDir, 'plugins', 'installed_plugins.json'));
  const listed = isObject(installed) && isObject(installed.plugins) ? installed.plugins[key] : undefined;
  const entries = (Array.isArray(listed) ? listed : listed ? [listed] : []).filter((e) => isObject(e) && typeof e.installPath === 'string');
  if (entries.length) {
    const chosen = chooseInstalled(entries, projectRoot);
    if (chosen?.installPath) return chosen.installPath;
  }
  const reg = readJson(join(cfgDir, 'plugins.json'));
  const rec = isObject(reg) && isObject(reg[name]) ? reg[name] : null;
  return rec && rec.mode === 'local' && typeof rec.root === 'string' && isDir(rec.root) ? rec.root : null;
}

// ── a plugin's pages ────────────────────────────────────────────────────────

/** A page title: a short line of text. */
function cleanTitle(t, fallback) {
  const s = typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim() : '';
  return s ? s.slice(0, 40) : fallback;
}

/**
 * The `board.pages` of a plugin's keel-plugin.json, checked: ids of lowercase letters, digits and hyphens
 * (each once), an entry that is a file inside the plugin, in a folder of its own (the page may import only files from that folder).
 * Returns { pages, problems }; a page that is wrong is left out with its reason.
 */
export function readPages(plugin, folder) {
  const pages = [];
  const problems = [];
  const manifest = readJson(join(folder, 'keel-plugin.json'));
  const board = isObject(manifest) && isObject(manifest.board) ? manifest.board : null;
  if (!board || board.pages === undefined) return { pages, problems };
  if (!PLUGIN_NAME_RE.test(plugin)) {
    problems.push({ plugin, message: `the plugin name "${plugin}" can't be used in a board address (letters, digits, . _ -)` });
    return { pages, problems };
  }
  if (!Array.isArray(board.pages)) {
    problems.push({ plugin, message: '`board.pages` in keel-plugin.json is not a list' });
    return { pages, problems };
  }
  const realFolder = real(folder);
  const seen = new Set();
  for (const p of board.pages) {
    const id = isObject(p) && typeof p.id === 'string' ? p.id : '';
    const bad = (message) => problems.push({ plugin, ...(PAGE_ID_RE.test(id) ? { page: id } : {}), message });
    if (!isObject(p)) {
      bad('a `board.pages` entry is not an object');
      continue;
    }
    if (!PAGE_ID_RE.test(id)) {
      bad(`page id "${id}" may hold only lowercase letters, digits and hyphens`);
      continue;
    }
    if (seen.has(id)) {
      bad(`page id "${id}" is declared twice: the first one stays`);
      continue;
    }
    seen.add(id);
    const entry = typeof p.entry === 'string' ? p.entry.replace(/^\.\//, '') : '';
    if (!entry || isAbsolute(entry) || entry.split(/[\\/]/).includes('..') || !ENTRY_EXT_RE.test(entry)) {
      bad(`page ${id}: \`entry\` must be a .tsx/.ts/.jsx/.js file inside the plugin (relative, no "..")`);
      continue;
    }
    if (dirname(entry) === '.') {
      bad(`page ${id}: \`entry\` ${entry} must be in a folder (board/${basename(entry)}): a page may import only files of its entry's folder`);
      continue;
    }
    const target = real(join(folder, entry));
    const targetDir = target && real(dirname(target));
    if (!target || !statSync(target).isFile()) {
      bad(`page ${id}: \`entry\` ${entry} does not exist in the plugin`);
      continue;
    }
    if (!realFolder || !target.startsWith(realFolder + sep) || !targetDir || targetDir === realFolder) {
      bad(`page ${id}: \`entry\` ${entry} resolves outside the plugin's folder (or is its root)`);
      continue;
    }
    pages.push({ id, title: cleanTitle(p.title, id), entry });
  }
  return { pages, problems };
}

/** The version of the plugin at `folder`. */
function versionOf(folder) {
  const j = readJson(join(folder, '.claude-plugin', 'plugin.json'));
  return isObject(j) && typeof j.version === 'string' ? j.version : '0.0.0';
}

/**
 * Every plugin switched on in some project on this Mac that declares board pages:
 * { plugins: [{ plugin, version, folder, projects, pages }], problems }.
 */
export function discover({ home, env } = {}) {
  const environment = env ?? process.env;
  const homeDir = home ?? environment.HOME ?? homedir();
  const cfgDir = configDir(environment, homeDir);
  const claudeDir = environment.CLAUDE_CONFIG_DIR || join(homeDir, '.claude');
  /** plugin name → { folder, version, projects } for the highest version found. */
  const found = new Map();
  for (const { id, root, listed } of projectRoots(cfgDir, homeDir)) {
    for (const key of listed ?? enabledPluginKeys(root, claudeDir)) {
      const name = key.slice(0, key.indexOf('@'));
      const folder = findPluginFolder(key, root, claudeDir, cfgDir, homeDir);
      if (!folder || !existsSync(join(folder, 'keel-plugin.json'))) continue;
      const version = versionOf(folder);
      const cur = found.get(name);
      if (!cur) found.set(name, { folder, version, projects: [id] });
      else {
        if (!cur.projects.includes(id)) cur.projects.push(id);
        if (compareVersions(version, cur.version) > 0) Object.assign(cur, { folder, version });
      }
    }
  }
  const plugins = [];
  const problems = [];
  for (const [plugin, f] of [...found.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const { pages, problems: p } = readPages(plugin, f.folder);
    problems.push(...p);
    if (pages.length) plugins.push({ plugin, version: f.version, folder: f.folder, projects: f.projects.sort(), pages });
  }
  return { plugins, problems };
}

// ── a page's files ──────────────────────────────────────────────────────────

const pageDir = (pl, page) => join(pl.folder, dirname(page.entry));

/** `import` / `export … from` / `import()` / `require()` specifiers in source text (comments cut out). */
export function importSpecifiers(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const out = [];
  const re = /(?:\bimport\s+(?:[^'"`();]*?\bfrom\s*)?|\bexport\s+[^'"`();]*?\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"`])([^'"`\n]+)\1/g;
  for (const m of code.matchAll(re)) out.push(m[2]);
  return out;
}

const TRY_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css'];

/** The file a relative specifier means (as a bundler finds it): itself, with an extension added, or a folder's index. */
function resolveRelative(from, spec) {
  const base = join(dirname(from), spec);
  const isFile = (p) => {
    try {
      return lstatSync(p).isFile() || lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  };
  const swapped = base.replace(/\.(m|c)?js$/, '');
  const candidates = [base, ...TRY_EXT.map((e) => base + e), ...(swapped !== base ? ['.ts', '.tsx'].map((e) => swapped + e) : []), ...TRY_EXT.map((e) => join(base, `index${e}`))];
  return candidates.find(isFile) ?? null;
}

/**
 * What one page is made of: its entry and, from it, every file of its own folder it imports (followed
 * through relative imports; other pages in the same folder are not part of it). A page may import react,
 * @keel-board/sdk and those files, nothing else; `problems` says what breaks that (the page is left out
 * then). A check with a clear message, not a sandbox: a plugin is trusted code, as its hooks are.
 * Returns { files: [paths relative to the entry's folder, sorted], problems: [text] }.
 */
export function pageGraph(dir, entryName) {
  const root = real(dir) ?? dir;
  const inside = (p) => p === root || p.startsWith(root + sep);
  const files = new Set();
  const problems = [];
  const visit = (abs) => {
    const rel = relative(root, abs).split(sep).join('/');
    if (files.has(rel)) return;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      problems.push(`${rel} is a symbolic link: a page's files must be real files in its folder`);
      return;
    }
    files.add(rel);
    if (!SOURCE_EXT_RE.test(rel)) return;
    for (const spec of importSpecifiers(readFileSync(abs, 'utf8'))) {
      if (ALLOWED_IMPORTS.has(spec)) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        problems.push(`${rel} imports "${spec}": a page may import only react, @keel-board/sdk and its own files`);
        continue;
      }
      const hit = resolveRelative(abs, spec);
      if (!hit) problems.push(`${rel} imports "${spec}", which is not a file`);
      else if (!inside(normalize(hit))) problems.push(`${rel} imports "${spec}", which is outside the page's folder`);
      else visit(normalize(hit));
    }
  };
  visit(join(root, entryName));
  return { files: [...files].sort(), problems };
}

/** A hash of what the board would be built with: pages, versions and every file each page is made of. */
export function hashPages(plugins) {
  const pages = plugins.flatMap((pl) => pl.pages.map((page) => ({ pl, page }))).sort((a, b) => `${a.pl.plugin}/${a.page.id}`.localeCompare(`${b.pl.plugin}/${b.page.id}`));
  if (!pages.length) return 'none';
  const h = createHash('sha256');
  for (const { pl, page } of pages) {
    h.update(`${pl.plugin}\0${pl.version}\0${page.id}\0${page.title}\0${page.entry}\0`);
    const dir = pageDir(pl, page);
    const g = pageGraph(dir, basename(page.entry));
    for (const rel of g.files) {
      h.update(`${rel}\0`);
      h.update(readFileSync(join(dir, rel)));
      h.update('\0');
    }
    for (const p of g.problems) h.update(`${p}\0`);
  }
  return h.digest('hex').slice(0, 24);
}

// ── the registry ────────────────────────────────────────────────────────────

/** web/plugin-pages/registry.ts for these pages ([]: the empty one that is committed). */
export function registrySource(pages) {
  const head =
    "// The board's plugin pages (docs/keel-plugins.md, \"Board pages\"). Generated: `keel-board open` writes\n" +
    '// this file with one entry per page of every switched-on plugin (scripts/plugin-pages.mjs). The copy in\n' +
    '// the repository is empty, so dev, tests and type checks run without plugins.\n' +
    "import type { PluginPageEntry } from '@/lib/pluginPages';\n\n" +
    'export const PLUGIN_PAGES: PluginPageEntry[] = [';
  if (!pages.length) return `${head}];\n`;
  const items = pages.map(
    (p) =>
      `  {\n    plugin: ${JSON.stringify(p.plugin)},\n    id: ${JSON.stringify(p.id)},\n    title: ${JSON.stringify(p.title)},\n` +
      `    load: () => import(${JSON.stringify(`./${p.plugin}/${p.id}/${basename(p.entry).replace(ENTRY_EXT_RE, '')}`)}) as unknown as ReturnType<PluginPageEntry['load']>,\n  },`,
  );
  return `${head}\n${items.join('\n')}\n];\n`;
}

/**
 * Copies every page's files to <web>/plugin-pages/<plugin>/<id>/ and writes the registry. `exclude`: ids
 * (`plugin/id`) left out; `none`: no pages at all. A page that breaks the import rule is left out too.
 * Returns the summary: { hash, included, problems }.
 */
export function sync(web, { exclude = [], none = false, discovered } = {}) {
  const found = discovered ?? discover();
  const hash = none ? 'none' : hashPages(found.plugins);
  const target = join(web, 'plugin-pages');
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const included = [];
  const problems = none ? [] : [...found.problems];
  if (!none) {
    const out = new Set(exclude);
    for (const pl of found.plugins) {
      for (const page of pl.pages) {
        if (out.has(`${pl.plugin}/${page.id}`)) continue;
        const src = pageDir(pl, page);
        const graph = pageGraph(src, basename(page.entry));
        if (graph.problems.length) {
          problems.push({ plugin: pl.plugin, page: page.id, message: graph.problems.slice(0, 5).join('\n') });
          continue;
        }
        const dest = join(target, pl.plugin, page.id);
        mkdirSync(dest, { recursive: true });
        for (const rel of graph.files) {
          mkdirSync(dirname(join(dest, rel)), { recursive: true });
          cpSync(join(src, rel), join(dest, rel));
        }
        included.push({ plugin: pl.plugin, id: page.id, title: page.title, entry: page.entry, version: pl.version });
      }
    }
  }
  writeFileSync(join(target, 'registry.ts'), registrySource(included));
  return { hash, included, problems };
}

// ── a failed build ──────────────────────────────────────────────────────────

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** The pages a build's output names (a path under plugin-pages/<plugin>/<id>/), among the `included` ones. */
export function culprits(log, included) {
  const ids = new Set(included.map((p) => `${p.plugin}/${p.id}`));
  const hit = new Set();
  for (const m of log.replace(ANSI, '').matchAll(/plugin-pages\/([^/\s'"():]+)\/([^/\s'"():]+)\//g)) {
    if (ids.has(`${m[1]}/${m[2]}`)) hit.add(`${m[1]}/${m[2]}`);
  }
  return [...hit].sort();
}

/** The first lines of a build's error output about a page (else about any error), cut short. */
export function excerpt(log, plugin, id) {
  const lines = log.replace(ANSI, '').split('\n');
  const mark = `plugin-pages/${plugin}/${id}/`;
  let at = lines.findIndex((l) => l.includes(mark));
  if (at < 0) at = lines.findIndex((l) => /\b(error|failed)\b/i.test(l));
  if (at < 0) at = 0;
  return lines
    .slice(at, at + 8)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .join('\n')
    .slice(0, 1500);
}

/**
 * Writes <dataDir>/plugin-page-errors.json: the entries the Errors page adds to the daemon's own
 * (the ErrorEntry shape of web/lib/daemonFiles.ts). An earlier entry that isn't a problem now is marked
 * resolved; resolved ones are dropped after 7 days.
 */
export function report(dataDir, summary, { excluded = '', log = '' } = {}, now = new Date()) {
  const at = now.toISOString();
  const file = join(dataDir, 'plugin-page-errors.json');
  const prev = readJson(file);
  const old = new Map((isObject(prev) && Array.isArray(prev.entries) ? prev.entries : []).filter((e) => isObject(e) && typeof e.key === 'string').map((e) => [e.key, e]));
  const wanted = [];
  for (const p of summary.problems ?? []) {
    wanted.push({
      key: `plugin-page:${p.plugin}${p.page ? `/${p.page}` : ''}`,
      title: `Plugin page ${p.plugin}${p.page ? `/${p.page}` : ''} not built into the board`,
      message: p.message,
    });
  }
  const all = excluded === '*';
  const named = new Set(all ? [] : excluded.split(',').filter(Boolean));
  for (const p of summary.included ?? []) {
    const id = `${p.plugin}/${p.id}`;
    if (!all && !named.has(id)) continue;
    wanted.push({
      key: `plugin-page:${id}`,
      title: `Plugin page ${id} left out of the board`,
      message: `${all ? 'The board build failed with plugin pages in it and could not tell which one broke it: every plugin page was left out.\n' : ''}${excerpt(log, p.plugin, p.id)}`,
    });
  }
  const entries = [];
  const keys = new Set();
  for (const w of wanted) {
    if (keys.has(w.key)) continue;
    keys.add(w.key);
    const o = old.get(w.key);
    const open = o && !o.resolvedAt;
    entries.push({ ...w, firstAt: open ? o.firstAt : at, lastAt: at, count: open ? (Number(o.count) || 1) + 1 : 1, resolvedAt: null });
  }
  for (const [key, o] of old) {
    if (keys.has(key)) continue;
    const resolvedAt = o.resolvedAt || at;
    if (now.getTime() - Date.parse(resolvedAt) > ERROR_KEEP_MS) continue;
    entries.push({ ...o, resolvedAt });
  }
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, JSON.stringify({ updatedAt: at, entries }, null, 2));
  return entries;
}

// ── command line ────────────────────────────────────────────────────────────

function arg(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function main(args) {
  const [cmd, ...rest] = args;
  if (!cmd || cmd === 'list') {
    process.stdout.write(`${JSON.stringify(discover(), null, 2)}\n`);
  } else if (cmd === 'hash') {
    process.stdout.write(`${hashPages(discover().plugins)}\n`);
  } else if (cmd === 'sync') {
    const web = rest[0];
    if (!web) throw new Error('sync needs the board folder');
    const summary = sync(web, { exclude: (arg(rest, '--exclude') ?? '').split(',').filter(Boolean), none: rest.includes('--none') });
    const out = arg(rest, '--out');
    if (out) writeFileSync(out, JSON.stringify(summary));
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } else if (cmd === 'culprits') {
    const summary = readJson(rest[1]);
    const included = isObject(summary) && Array.isArray(summary.included) ? summary.included : [];
    if (!included.length) process.exit(3);
    process.stdout.write(`${culprits(readFileSync(rest[0], 'utf8'), included).join(',')}\n`);
  } else if (cmd === 'report') {
    const summary = readJson(rest[1]);
    const log = arg(rest, '--log');
    report(rest[0], isObject(summary) ? summary : {}, { excluded: arg(rest, '--excluded') ?? '', log: log && existsSync(log) ? readFileSync(log, 'utf8') : '' });
  } else {
    throw new Error(`unknown command ${cmd}`);
  }
}

// Run only as a command (the tests import the functions).
if (process.argv[1] && import.meta.url === pathToFileURL(real(process.argv[1]) ?? process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`plugin-pages: ${e.message}\n`);
    process.exit(1);
  }
}
