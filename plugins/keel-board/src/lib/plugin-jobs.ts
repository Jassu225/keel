/**
 * Plugin jobs (docs/project-layers.md "Daemon jobs", docs/project-layers-contract.md
 * sections 1, 5, 6): the pure part. A plugin declares `jobs` in its optional
 * `keel-plugin.json`; this daemon runs the ones that are `enabled` for each
 * project it follows where the plugin is switched on. This file holds what needs
 * no process and no clock of its own, so it is tested without either:
 *
 * - discovery: the plugins switched on in a project, each plugin's folder, its
 *   declared jobs, validated (a refused job is reported, never run);
 * - the project's merged config and the `{dotted.key}` placeholders filled from it;
 * - the trigger decision (`decide`) over a job's runtime state, locks scoped per
 *   plugin, the script's output, and the `peer` signals other devices published.
 *
 * `plugin-jobs-runner.ts` is the part with watchers, children and the store.
 * A job runs only when its `enabled` in keel-plugin.json is true (no per-Mac or
 * per-project switch).
 */
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { childEnv } from './child-env.js';
import { expandHome } from './ksconfig.js';
import { chooseInstalled, fromRegistry, KEEL_MARKETPLACE, realFs, type RootFs } from './ksroot.js';
import { compareSemver } from './versioning.js';
import { configDir, devPluginRoot, keelCopyRoot } from './keel-home.mjs';
import type { PluginRecordDoc } from './db/types.js';
import { RECORD_NAME_RE } from './plugin-records.js';

/** The daemon's clock: `every` is a multiple of it. */
export const TICK_MS = 15_000;
export const DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_QUIET_MS = 30_000;
/** A job's Nth failure in a row reaches the Errors page. */
export const FAILURES_BEFORE_ERROR = 3;
export const MAX_CHANGED_PATHS = 200;
/** Records that arrive within this of each other (counted from the first) go to one run. */
export const RECORD_QUIET_MS = 1_500;
/** The most records one run is handed; the rest stay pending for the next run. */
export const MAX_RECORDS_PER_RUN = 100;

// ── files ───────────────────────────────────────────────────────────────────

/** What discovery reads. Tests pass an in-memory one. */
export interface JobFs extends RootFs {
  isFile(path: string): boolean;
  isExecutable(path: string): boolean;
}

export const realJobFs: JobFs = {
  ...realFs,
  isFile(p) {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
  isExecutable(p) {
    try {
      accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function readJson(fs: RootFs, path: string): unknown {
  const t = fs.read(path);
  if (t == null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

// ── durations ───────────────────────────────────────────────────────────────

/** `"90s"`, `"5m"`, `"2h"`, `"500ms"` → ms; anything else (a bare number too) → null. */
export function parseDuration(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d+)(ms|s|m|h)$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const ms = n * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return ms > 0 ? ms : null;
}

// ── declarations ────────────────────────────────────────────────────────────

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface JobSpec {
  /** `<plugin>/<name>`. */
  id: string;
  plugin: string;
  name: string;
  enabled: boolean;
  /** Absolute, resolved inside the plugin's folder. */
  runPath: string;
  pluginRoot: string;
  every: number | null;
  watch: { paths: string[]; ignore: string[]; quietMs: number } | null;
  /** Full id of the job whose signal on another device triggers this one. */
  peer: string | null;
  start: boolean;
  wake: boolean;
  manual: boolean;
  /** One of the plugin's own `data.collections`: a record of it for this Mac arrived. */
  record: string | null;
  /** `<plugin>:<lock>`. */
  lock: string | null;
  timeoutMs: number;
  retryMs: number | null;
}

export interface DeclProblem {
  /** The job's name, or `(jobs)` / `(job #N)` when it has none. */
  name: string;
  message: string;
}

/** `<plugin>:<lock>`: a lock belongs to its plugin, so two plugins' `memory` never meet. */
export const lockKey = (plugin: string, lock: string): string => `${plugin}:${lock}`;

const ON_KEYS = new Set(['every', 'watch', 'peer', 'start', 'wake', 'manual', 'record']);
const JOB_KEYS = new Set(['name', 'enabled', 'run', 'on', 'lock', 'timeout', 'retry']);

/**
 * Validate a plugin's `jobs`. Returns every job that is well formed and a
 * problem for each that is not. Duplicate names: the first stays, later ones are
 * refused. `run` must name an existing file inside the plugin's folder (checked
 * for a job that is enabled; a disabled job's script may be a placeholder).
 * `collections`: the plugin's own `data.collections`, the only ones `on.record` may name.
 */
export function parseJobs(
  plugin: string,
  pluginRoot: string,
  jobs: unknown,
  fs: JobFs = realJobFs,
  collections: readonly string[] = [],
): { specs: JobSpec[]; problems: DeclProblem[]; names: string[] } {
  const specs: JobSpec[] = [];
  const problems: DeclProblem[] = [];
  const names: string[] = [];
  if (jobs === undefined) return { specs, problems, names };
  if (!Array.isArray(jobs)) return { specs, problems: [{ name: '(jobs)', message: '`jobs` in keel-plugin.json is not an array' }], names };
  const seen = new Set<string>();
  const realRoot = fs.realpath?.(pluginRoot) ?? pluginRoot;
  jobs.forEach((raw, i) => {
    const o = asRecord(raw);
    const rawName = o && typeof o.name === 'string' ? o.name : '';
    const label = rawName || `(job #${i + 1})`;
    const bad = (message: string): void => void problems.push({ name: label, message });
    if (!o) return bad('not an object');
    if (!rawName) return bad('has no `name`');
    if (!NAME_RE.test(rawName)) return bad(`name "${rawName}" may hold only letters, digits, . _ - (and starts with one)`);
    if (seen.has(rawName)) return bad(`name "${rawName}" is declared twice in ${plugin}: the first one stays, this one is refused`);
    seen.add(rawName);
    names.push(rawName);
    const unknown = Object.keys(o).filter((k) => !JOB_KEYS.has(k));
    if (unknown.length) return bad(`unknown field(s): ${unknown.join(', ')}`);
    if (o.enabled !== undefined && typeof o.enabled !== 'boolean') return bad('`enabled` is not true or false');
    if (typeof o.run !== 'string' || !o.run) return bad('`run` is missing');
    if (isAbsolute(o.run) || o.run.split(/[/\\]/).includes('..') || o.run.startsWith('~')) return bad('`run` must be a path inside the plugin (relative, no `..`)');
    const on = o.on === undefined ? {} : asRecord(o.on);
    if (!on) return bad('`on` is not an object');
    const badOn = Object.keys(on).filter((k) => !ON_KEYS.has(k));
    if (badOn.length) return bad(`unknown trigger(s) in \`on\`: ${badOn.join(', ')}`);

    let every: number | null = null;
    if (on.every !== undefined) {
      every = parseDuration(on.every);
      if (every === null) return bad('`on.every` must be a duration such as "30m" or "90s"');
      if (every < TICK_MS || every % TICK_MS !== 0) return bad('`on.every` must be a multiple of 15 s (the daemon\'s clock)');
    }
    let watch: JobSpec['watch'] = null;
    if (on.watch !== undefined) {
      const w = asRecord(on.watch);
      if (!w) return bad('`on.watch` is not an object');
      const extra = Object.keys(w).filter((k) => !['paths', 'ignore', 'quiet'].includes(k));
      if (extra.length) return bad(`unknown field(s) in on.watch: ${extra.join(', ')}`);
      const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string' && x) ? (v as string[]) : null);
      const paths = strings(w.paths);
      if (!paths || !paths.length) return bad('`on.watch.paths` must list at least one path');
      const ignore = w.ignore === undefined ? [] : strings(w.ignore);
      if (!ignore) return bad('`on.watch.ignore` must be a list of strings');
      const quietMs = w.quiet === undefined ? DEFAULT_QUIET_MS : parseDuration(w.quiet);
      if (quietMs === null) return bad('`on.watch.quiet` must be a duration such as "2m"');
      watch = { paths, ignore, quietMs };
    }
    let peer: string | null = null;
    if (on.peer !== undefined) {
      if (typeof on.peer !== 'string' || !on.peer) return bad('`on.peer` must name a job');
      const p = on.peer.includes('/') ? on.peer : `${plugin}/${on.peer}`;
      const [pp, pn, ...rest] = p.split('/');
      if (rest.length || !pp || !pn || !NAME_RE.test(pp) || !NAME_RE.test(pn)) return bad(`\`on.peer\` "${on.peer}" is not a job id (<plugin>/<job> or a job of this plugin)`);
      if (p === `${plugin}/${rawName}`) return bad('`on.peer` names the job itself: a job cannot be started by its own signal (it would run again every time it ran)');
      peer = p;
    }
    for (const k of ['start', 'wake', 'manual'] as const) {
      if (on[k] !== undefined && typeof on[k] !== 'boolean') return bad(`\`on.${k}\` is not true or false`);
    }
    let record: string | null = null;
    if (on.record !== undefined) {
      if (typeof on.record !== 'string' || !on.record) return bad('`on.record` must name a collection (a string)');
      // Records of a collection the plugin does not declare can't exist (`keel-board data` refuses them), so the job would never fire.
      if (!collections.includes(on.record)) {
        return bad(`\`on.record\` "${on.record}" is not one of this plugin's own \`data.collections\` in keel-plugin.json${collections.length ? ` (it declares: ${collections.join(', ')})` : ' (it declares none)'}`);
      }
      record = on.record;
    }
    let lock: string | null = null;
    if (o.lock !== undefined) {
      if (typeof o.lock !== 'string' || !o.lock || /[\s]/.test(o.lock)) return bad('`lock` must be a word');
      lock = lockKey(plugin, o.lock);
    }
    const timeoutMs = o.timeout === undefined ? DEFAULT_TIMEOUT_MS : parseDuration(o.timeout);
    if (timeoutMs === null) return bad('`timeout` must be a duration such as "2m"');
    const retryMs = o.retry === undefined ? null : parseDuration(o.retry);
    if (o.retry !== undefined && retryMs === null) return bad('`retry` must be a duration such as "2m"');

    const enabled = o.enabled === true;
    const runPath = resolve(pluginRoot, o.run);
    if (enabled) {
      const real = fs.realpath?.(runPath) ?? null;
      if (!fs.isFile(runPath) || !real) return bad(`\`run\` ${o.run} does not exist in the plugin`);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) return bad(`\`run\` ${o.run} resolves outside the plugin's folder`);
      if (!fs.isExecutable(runPath)) return bad(`\`run\` ${o.run} is not executable (chmod +x)`);
    }
    specs.push({
      id: `${plugin}/${rawName}`,
      plugin,
      name: rawName,
      enabled,
      runPath,
      pluginRoot,
      every,
      watch,
      peer,
      start: on.start === true,
      wake: on.wake === true,
      manual: on.manual === true,
      record,
      lock,
      timeoutMs,
      retryMs,
    });
  });
  return { specs, problems, names };
}

// ── switched-on plugins and their folders ───────────────────────────────────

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

/**
 * `<name>@<marketplace>` keys Claude Code switches on in a project: any of its settings files
 * sets one to `true` (`<root>/.claude/settings.local.json`, `<root>/.claude/settings.json`,
 * `~/.claude/settings.json`). Sorted. What a Claude Code session there loads (lib/session-plugins.ts);
 * what the project has on is enabledPluginKeys.
 */
export function claudePluginKeys(root: string, loc: Locations, fs: RootFs = realFs): string[] {
  const on = new Set<string>();
  for (const f of [join(root, '.claude', 'settings.local.json'), join(root, '.claude', 'settings.json'), join(loc.claudeDir, 'settings.json')]) {
    const ep = asRecord(asRecord(readJson(fs, f))?.enabledPlugins);
    if (!ep) continue;
    for (const [k, v] of Object.entries(ep)) if (v === true && /^[^@\s]+@[^@\s]+$/.test(k)) on.add(k);
  }
  return [...on].sort();
}

const LISTED_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$/;

/**
 * The project's shared plugin list as this Mac applied it (its projects.json entry's
 * `keelPluginsApplied`, this Mac's own, written once every app here matches the shared
 * `settings.keelPlugins`; docs/app-neutral-setup-plan.md, section 2) for the main checkout `root`,
 * as `<name>@<marketplace>` keys (a bare name is the keel marketplace's); null until then.
 */
export function listedPluginKeys(root: string, loc: Locations, fs: RootFs = realFs): string[] | null {
  const projects = asRecord(asRecord(readJson(fs, join(loc.configDir, 'projects.json')))?.projects);
  if (!projects) return null;
  const real = (p: string): string => fs.realpath?.(p) ?? p;
  const want = real(root);
  for (const e of Object.values(projects)) {
    const entry = asRecord(e);
    const roots = Array.isArray(entry?.roots) ? entry.roots : [];
    if (!roots.some((r) => typeof r === 'string' && real(expandHome(r, loc.home)) === want)) continue;
    const list = entry?.keelPluginsApplied;
    if (!Array.isArray(list)) return null;
    return [...new Set(list.filter((x): x is string => typeof x === 'string' && LISTED_RE.test(x)).map((x) => (x.includes('@') ? x : `${x}@keel`)))].sort();
  }
  return null;
}

/**
 * `<name>@<marketplace>` keys switched on in a project: its shared list as this Mac applied it
 * (keel's lib/plugin-refs.ts pluginsOn and lib/project.sh ksp_plugins_on read the same), else
 * Claude Code's switches (claudePluginKeys). Sorted, so "first in key order" is stable.
 */
export function enabledPluginKeys(root: string, loc: Locations, fs: RootFs = realFs): string[] {
  return listedPluginKeys(root, loc, fs) ?? claudePluginKeys(root, loc, fs);
}

/**
 * The folder of `<plugin>@<marketplace>` as Claude Code loads it for a project. For `<name>@keel`:
 * the dev marker's clone (<root>/plugins/<name>); a directory marketplace, read in place; Keel's
 * own copy (~/.keel/plugins/<name>/code/current, its real version folder); else the installed
 * entry for that project (lib/ksroot.ts chooseInstalled); else a clone in Keel's plugins.json.
 * Another marketplace's plugin: the same without the dev marker, and a copy only when it is that
 * marketplace's (made on a Mac without Claude Code).
 * (keel-home.mjs devPluginRoot and keelCopyRoot: docs/app-neutral-setup-plan.md, Step 3.)
 */
export function findPluginFolder(key: string, projectRoot: string, loc: Locations, fs: RootFs = realFs): string | null {
  const at = key.indexOf('@');
  const name = key.slice(0, at);
  const market = key.slice(at + 1);
  const declares = (dir: string): boolean => asRecord(readJson(fs, join(dir, '.claude-plugin', 'plugin.json')))?.name === name;

  if (market === KEEL_MARKETPLACE) {
    const dev = devPluginRoot(name, { KEEL_CONFIG_DIR: loc.configDir }, loc.home, fs);
    if (dev) return dev;
  }
  const markets = asRecord(readJson(fs, join(loc.claudeDir, 'plugins', 'known_marketplaces.json')));
  const m = asRecord(markets?.[market]);
  const src = asRecord(m?.source);
  if (src?.source === 'directory') {
    const location = (typeof m?.installLocation === 'string' && m.installLocation) || (typeof src.path === 'string' ? src.path : '');
    if (location) {
      const listing = asRecord(readJson(fs, join(location, '.claude-plugin', 'marketplace.json')));
      const entry = (Array.isArray(listing?.plugins) ? listing!.plugins : []).map(asRecord).find((p) => p?.name === name);
      const candidates = [typeof entry?.source === 'string' ? resolve(location, entry.source) : null, join(location, 'plugins', name)];
      for (const dir of candidates) if (dir && fs.isDir(dir) && declares(dir)) return dir;
    }
  }
  const copy = keelCopyRoot(name, loc.home, fs, market);
  if (copy) return copy;
  const installed = asRecord(readJson(fs, join(loc.claudeDir, 'plugins', 'installed_plugins.json')));
  const listed = asRecord(installed?.plugins)?.[key];
  const entries = (Array.isArray(listed) ? listed : listed ? [listed] : []).filter(
    (e): e is { scope?: string; projectPath?: string; installPath: string; version?: string } => !!asRecord(e) && typeof (e as { installPath?: unknown }).installPath === 'string',
  );
  if (entries.length) {
    const chosen = chooseInstalled(entries, projectRoot, null, fs);
    if (chosen?.installPath) return chosen.installPath;
  }
  return fromRegistry(name, join(loc.configDir, 'plugins.json'));
}

/** The version of plugin `name` as a project at `projectRoot` loads it (the key it is switched on under, else `<name>@keel`); null when not found. */
export function pluginVersionFor(name: string, projectRoot: string, loc: Locations, fs: RootFs = realFs): string | null {
  const key = enabledPluginKeys(projectRoot, loc, fs).find((k) => k.slice(0, k.indexOf('@')) === name) ?? `${name}@keel`;
  const folder = findPluginFolder(key, projectRoot, loc, fs);
  const v = folder ? asRecord(readJson(fs, join(folder, '.claude-plugin', 'plugin.json')))?.version : null;
  return typeof v === 'string' && v ? v : null;
}

// ── requires ────────────────────────────────────────────────────────────────

/**
 * What a keel-plugin.json `requires` (`{ "<plugin>": ">=x.y.z" }`) holds back on
 * this Mac, or null when nothing does. `keel setup update` reads the same field
 * before installing a release (it holds the release back); this is the guard for
 * a copy installed some other way: its jobs wait until the plugins it names are
 * new enough. Anything else than an object of `>=x.y.z` holds it back too.
 */
export function unmetRequires(requires: unknown, versionOf: (plugin: string) => string | null): string | null {
  if (requires === undefined || requires === null) return null;
  const r = asRecord(requires);
  if (!r) return '`requires` in keel-plugin.json is not an object';
  for (const [name, spec] of Object.entries(r)) {
    const text = typeof spec === 'string' ? spec.trim() : '';
    const m = /^>=\s*(\d+\.\d+\.\d+)$/.exec(text);
    if (!m) return `it requires ${name} ${JSON.stringify(spec)}, and only ">=x.y.z" is understood`;
    const have = versionOf(name);
    if (!have) return `it requires ${name} ${text}, which is not found on this Mac`;
    if (compareSemver(have, m[1]) < 0) return `it requires ${name} ${text}, and this Mac runs ${have}`;
  }
  return null;
}

// ── the project's merged config and placeholders ────────────────────────────

/** What the registry entry carries of the layers (docs: `keelProfile`, `settings`, `overrides`). */
export interface EntryLayers {
  keelProfile?: unknown;
  settings?: unknown;
  overrides?: unknown;
}

/** The per-project fields of each entry in projects.json (`{v, projects: {id: entry}}`). Null: not readable. */
export function parseRegistryLayers(text: string | null): Map<string, EntryLayers> | null {
  if (text == null) return null;
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const projects = asRecord(asRecord(j)?.projects);
  if (!projects) return null;
  const out = new Map<string, EntryLayers>();
  for (const [id, e] of Object.entries(projects)) {
    const o = asRecord(e);
    if (o) out.set(id, { keelProfile: o.keelProfile, settings: o.settings, overrides: o.overrides });
  }
  return out;
}

function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const a = asRecord(out[k]);
    const b = asRecord(v);
    out[k] = a && b ? deepMerge(a, b) : v;
  }
  return out;
}

function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const keys = dotted.split('.').filter(Boolean);
  if (!keys.length) return;
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    const next = asRecord(cur[k]);
    cur[k] = next ? { ...next } : {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]] = value;
}

/**
 * The merged project config a job sees: the profile (`keelProfile`), then the
 * settings, then this Mac's `overrides` (dotted keys, e.g. `knowledge.path`,
 * `plugins.<plugin>.<key>`), each on top of the one before.
 */
export function mergedConfig(layers: EntryLayers | undefined): Record<string, unknown> {
  let cfg: Record<string, unknown> = {};
  const profile = asRecord(layers?.keelProfile);
  if (profile) cfg = deepMerge(cfg, profile);
  const settings = asRecord(layers?.settings);
  if (settings) cfg = deepMerge(cfg, settings);
  const overrides = asRecord(layers?.overrides);
  if (overrides) for (const [k, v] of Object.entries(overrides)) setPath(cfg, k, v);
  return cfg;
}

/** The value at a dotted key, or undefined. A plugin name holds `-`, so a segment is anything between dots. */
export function configValue(cfg: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = cfg;
  for (const k of dotted.split('.')) {
    const o = asRecord(cur);
    if (!o || !(k in o)) return undefined;
    cur = o[k];
  }
  return cur;
}

/** `{dotted.key}` placeholders filled from the config; a string or number fills, anything else is missing. */
export function fillPlaceholders(tpl: string, cfg: Record<string, unknown>): { ok: true; value: string } | { ok: false; missing: string[] } {
  const missing: string[] = [];
  // `${HOME}` is a home folder, not a placeholder (a `{` after `$`).
  const value = tpl.replace(/(?<!\$)\{([A-Za-z0-9_.-]+)\}/g, (whole, key: string) => {
    const v = configValue(cfg, key);
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
    missing.push(key);
    return whole;
  });
  return missing.length ? { ok: false, missing } : { ok: true, value };
}

// ── per-project jobs ────────────────────────────────────────────────────────

/** One job in one project. */
export interface ProjectJob {
  /** `<plugin>/<name>`. */
  id: string;
  plugin: string;
  name: string;
  projectId: string;
  enabled: boolean;
  /** Null when the declaration was refused. */
  spec: JobSpec | null;
  /** The watch paths filled and absolute (`~`, `$HOME` and `${HOME}` expanded, relative ones from the project's root). */
  watchPaths: string[];
  problem: string | null;
  /** `refused`: the declaration is wrong (shown always); `not-armed`: it can't be set up now (shown while enabled). */
  problemKind: 'refused' | 'not-armed' | null;
}

export interface JobProblem {
  /** Errors-page key: `job:<plugin>/<name>:<project>:refused` (the plain `job:<id>:<project>` is the job's failed runs). */
  key: string;
  title: string;
  message: string;
}

export interface Discovery {
  jobs: ProjectJob[];
  problems: JobProblem[];
}

export const problemKey = (id: string, projectId: string): string => `job:${id}:${projectId}`;
export const refusedKey = (id: string, projectId: string): string => `${problemKey(id, projectId)}:refused`;

export interface ProjectInput {
  id: string;
  name: string;
  /** The first existing root, absolute. */
  root: string;
  layers?: EntryLayers;
}

/**
 * Jobs of every plugin switched on in the project. `versionOf` gives a plugin's
 * version for `requires` (default: the copy the project loads, pluginVersionFor).
 */
export function discoverProject(
  project: ProjectInput,
  loc: Locations,
  fs: JobFs = realJobFs,
  versionOf: (plugin: string, projectRoot: string) => string | null = (n, r) => pluginVersionFor(n, r, loc, fs),
): Discovery {
  const jobs: ProjectJob[] = [];
  const problems: JobProblem[] = [];
  const cfg = mergedConfig(project.layers);
  const owner = new Map<string, string>(); // plugin name → the key that won
  const refuse = (plugin: string, name: string, message: string, spec: JobSpec | null, enabled: boolean): void => {
    const id = `${plugin}/${name}`;
    jobs.push({ id, plugin, name, projectId: project.id, enabled, spec, watchPaths: [], problem: message, problemKind: 'refused' });
    problems.push({ key: refusedKey(id, project.id), title: `Job ${id} (${project.name}) refused`, message });
  };
  for (const key of enabledPluginKeys(project.root, loc, fs)) {
    const plugin = key.slice(0, key.indexOf('@'));
    if (!NAME_RE.test(plugin)) continue;
    const folder = findPluginFolder(key, project.root, loc, fs);
    if (!folder) continue;
    const decl = asRecord(readJson(fs, join(folder, 'keel-plugin.json')));
    if (!decl || decl.jobs === undefined) continue;
    if (owner.has(plugin)) {
      // The same plugin name from a second marketplace: the first (key order) won.
      const declared = Array.isArray(decl.jobs) ? decl.jobs.map(asRecord).filter((j) => typeof j?.name === 'string') : [];
      for (const j of declared) refuse(plugin, j!.name as string, `${key} is switched on too, and ${owner.get(plugin)} (first in key order) already provides plugin "${plugin}": its jobs are refused`, null, j!.enabled === true);
      if (!declared.length) refuse(plugin, '(jobs)', `${key} is switched on too, and ${owner.get(plugin)} (first in key order) already provides plugin "${plugin}"`, null, false);
      continue;
    }
    owner.set(plugin, key);
    const data = asRecord(decl.data);
    const collections = Array.isArray(data?.collections) ? data!.collections.filter((c): c is string => typeof c === 'string' && RECORD_NAME_RE.test(c)) : [];
    const parsed = parseJobs(plugin, folder, decl.jobs, fs, collections);
    for (const p of parsed.problems) {
      const id = `${plugin}/${p.name}`;
      jobs.push({ id, plugin, name: p.name, projectId: project.id, enabled: false, spec: null, watchPaths: [], problem: p.message, problemKind: 'refused' });
      problems.push({ key: refusedKey(id, project.id), title: `Job ${id} (${project.name}) refused`, message: p.message });
    }
    // The plugins this one needs are too old here: its jobs wait (not armed) until they are updated.
    const held = parsed.specs.length ? unmetRequires(decl.requires, (n) => versionOf(n, project.root)) : null;
    for (const spec of parsed.specs) {
      const job: ProjectJob = { id: spec.id, plugin, name: spec.name, projectId: project.id, enabled: spec.enabled, spec, watchPaths: [], problem: null, problemKind: null };
      jobs.push(job);
      if (held && spec.enabled) {
        job.problem = `held back: ${held} (keel setup update)`;
        job.problemKind = 'not-armed';
        problems.push({ key: refusedKey(spec.id, project.id), title: `Job ${spec.id} (${project.name}) held back`, message: job.problem });
        continue;
      }
      if (!spec.enabled || !spec.watch) continue;
      const paths: string[] = [];
      for (const tpl of spec.watch.paths) {
        const filled = fillPlaceholders(tpl, cfg);
        if (!filled.ok) {
          job.problem = `not armed: ${filled.missing.map((m) => `{${m}}`).join(', ')} in watch path "${tpl}" is not set in this project's config (settings or overrides)`;
          job.problemKind = 'not-armed';
          break;
        }
        const p = expandHome(filled.value, loc.home);
        paths.push(isAbsolute(p) ? p : resolve(project.root, p));
      }
      if (job.problemKind) {
        problems.push({ key: refusedKey(spec.id, project.id), title: `Job ${spec.id} (${project.name}) not armed`, message: job.problem! });
      } else {
        job.watchPaths = paths;
      }
    }
  }
  return { jobs, problems };
}

// ── what a watch ignores ────────────────────────────────────────────────────

/** `*` in a segment pattern. */
function segmentRe(pattern: string): RegExp {
  return new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
}

/**
 * Is `rel` (relative to the watched folder) ignored? An entry matches any path
 * segment by name, `*` allowed (`.git/`, `.DS_Store`, `*.tmp`; a trailing `/`
 * only says it is a folder: the folder and everything under it match). An entry
 * with a `/` inside is a path from the watched folder.
 */
export function isIgnored(rel: string, ignore: readonly string[]): boolean {
  const segs = rel.split(/[/\\]/).filter(Boolean);
  if (!segs.length) return false;
  return ignore.some((raw) => {
    const pat = raw.replace(/\/+$/, '');
    if (!pat) return false;
    if (pat.includes('/')) return rel === pat || rel.startsWith(`${pat}/`); // a path from the watched folder
    const re = segmentRe(pat);
    return segs.some((s) => re.test(s));
  });
}

/** A watch event's file as a path relative to the watched path (a watched file reports its own name). */
export function relativeChange(watched: string, file: string): string {
  return isAbsolute(file) ? relative(watched, file) : file;
}

// ── triggers ────────────────────────────────────────────────────────────────

export type Trigger = 'every' | 'watch' | 'peer' | 'start' | 'wake' | 'manual' | 'record';

export interface JobRuntime {
  /** The first change not yet run on; each further one restarts the quiet window. */
  dirtySince: number | null;
  changed: Set<string>;
  wanted: {
    start: boolean;
    wake: boolean;
    manual: boolean;
    /** seenKey → the value to hand over */
    peer: Record<string, string>;
    /** uid → a record for this job not yet handed to a run (in memory only: what was handed is saved at the run's start). */
    records: Map<string, PluginRecordDoc>;
  };
  /** When the first pending record arrived (ms); the next ones join it, so the run waits RECORD_QUIET_MS from this. */
  recordsSince: number | null;
  /** No run (but a manual one) before this: a failed run's retry, or after a failure. */
  retryAt: number;
  /** When the last run started (ms): `every` counts from it. */
  lastRunAt: number | null;
  /** When a run that answered another device's signal started (ms): the next peer-triggered run waits MIN_PEER_GAP_MS after it. */
  lastPeerAt: number | null;
}

/** The least time between two peer-triggered runs of one job: a signal that arrives sooner waits (it stays pending). */
export const MIN_PEER_GAP_MS = 60_000;

export function newRuntime(lastRunAt: number | null = null): JobRuntime {
  return { dirtySince: null, changed: new Set(), wanted: { start: false, wake: false, manual: false, peer: {}, records: new Map() }, recordsSince: null, retryAt: 0, lastRunAt, lastPeerAt: null };
}

export interface Decision {
  trigger: Trigger;
  changedPaths: string[];
  peerSignal: string | null;
  /** The pending records this run is handed (oldest first, at most MAX_RECORDS_PER_RUN): only a `record` run is handed any; for another trigger they stay pending for the `record` run that follows. */
  records: PluginRecordDoc[];
  /** What was asked for, to give back when the run fails and is retried. */
  taken: { start: boolean; wake: boolean; manual: boolean; dirty: boolean; peer: Record<string, string>; changed: string[]; records: PluginRecordDoc[] };
}

/**
 * Should this job run now, and why? Pure: it reads and changes nothing. Priority
 * when several are pending: manual, wake, start, peer, record, watch, every; one run
 * answers all of them (`take` clears them). A failed run waits for its retry
 * time (a manual run does not).
 */
export function decide(spec: JobSpec, rt: JobRuntime, now: number): Decision | null {
  const w = rt.wanted;
  const peers = Object.entries(w.peer);
  const quiet = spec.watch ? rt.dirtySince !== null && now - rt.dirtySince >= spec.watch.quietMs : false;
  const everyDue = spec.every !== null && now - (rt.lastRunAt ?? -Infinity) >= spec.every;
  const pending = spec.record ? [...w.records.values()] : [];
  const recordsDue = pending.length > 0 && now - (rt.recordsSince ?? now) >= RECORD_QUIET_MS;
  let trigger: Trigger | null = null;
  if (w.manual) trigger = 'manual';
  else if (now < rt.retryAt) return null;
  else if (w.wake) trigger = 'wake';
  else if (w.start) trigger = 'start';
  else if (peers.length && now - (rt.lastPeerAt ?? -Infinity) >= MIN_PEER_GAP_MS) trigger = 'peer';
  else if (recordsDue) trigger = 'record';
  else if (quiet) trigger = 'watch';
  else if (everyDue) trigger = 'every';
  if (!trigger) return null;
  const changed = [...rt.changed].sort();
  // Only a `record` run is handed records (a script reads `records` for that trigger; a manual or start run inside
  // the quiet window must not use them up). Oldest first.
  const records = trigger !== 'record' ? [] : pending.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.uid.localeCompare(b.uid)).slice(0, MAX_RECORDS_PER_RUN);
  return {
    trigger,
    changedPaths: changed.slice(0, MAX_CHANGED_PATHS),
    peerSignal: peers.length ? peers[peers.length - 1][1] : null,
    records,
    taken: { start: w.start, wake: w.wake, manual: w.manual, dirty: rt.dirtySince !== null, peer: { ...w.peer }, changed, records },
  };
}

/** The run starts: everything pending is answered by it. */
export function take(rt: JobRuntime, now: number, d?: Pick<Decision, 'taken'>): void {
  if (d && Object.keys(d.taken.peer).length) rt.lastPeerAt = now;
  // Only the records this run is handed leave the pending set (a long backlog goes out in several runs).
  const handed = new Set(d?.taken.records.map((r) => r.uid));
  const left = new Map([...rt.wanted.records].filter(([uid]) => d && !handed.has(uid)));
  rt.wanted = { start: false, wake: false, manual: false, peer: {}, records: left };
  if (!left.size) rt.recordsSince = null;
  rt.dirtySince = null;
  rt.changed = new Set();
  rt.lastRunAt = now;
}

/** The run failed and the job has a `retry`: what it was asked for is asked again, from `retryAt`. A manual run is not retried. */
export function giveBack(rt: JobRuntime, d: Decision, retryAt: number): void {
  const t = d.taken;
  rt.wanted.start ||= t.start;
  rt.wanted.wake ||= t.wake;
  for (const [k, v] of Object.entries(t.peer)) rt.wanted.peer[k] ??= v;
  for (const r of t.records) rt.wanted.records.set(r.uid, r);
  if (t.records.length) rt.recordsSince ??= 0; // due at retryAt, like the rest
  for (const c of t.changed) rt.changed.add(c);
  if (t.dirty && rt.dirtySince === null) rt.dirtySince = retryAt - 1_000_000_000; // quiet long since: due at retryAt
  // `every` needs nothing: it counts from the run, and the failed one counts.
  rt.retryAt = retryAt;
}

/** Records for this job arrived: pending until a run takes them. A repeated one only refreshes its data. Returns how many are new. */
export function noteRecords(rt: JobRuntime, records: readonly PluginRecordDoc[], now: number): number {
  let added = 0;
  for (const r of records) {
    if (!rt.wanted.records.has(r.uid)) added++;
    rt.wanted.records.set(r.uid, r);
  }
  if (added) rt.recordsSince ??= now;
  return added;
}

/** A change under a watched path (already past `isIgnored`). */
export function noteChange(rt: JobRuntime, rel: string, now: number): void {
  rt.dirtySince = now;
  if (rel) rt.changed.add(rel);
}

// ── locks ───────────────────────────────────────────────────────────────────

/** Jobs sharing a lock never run together; a job without one only never runs twice at once (the runner checks that). */
export class LockSet {
  private readonly held = new Set<string>();
  isHeld(lock: string | null): boolean {
    return lock !== null && this.held.has(lock);
  }
  acquire(lock: string | null): boolean {
    if (lock === null) return true;
    if (this.held.has(lock)) return false;
    this.held.add(lock);
    return true;
  }
  release(lock: string | null): void {
    if (lock !== null) this.held.delete(lock);
  }
}

// ── peer signals ────────────────────────────────────────────────────────────

/** `<plugin>/<job>/<project>`: the field of `devices/<id>.jobSignals` a job's signal is kept in. */
export const signalKey = (jobId: string, projectId: string): string => `${jobId}/${projectId}`;

export interface PeerDevice {
  deviceId: string;
  forgotten?: boolean;
  jobSignals?: Record<string, unknown> | null;
}

/**
 * The signals of `peerJob` (for `projectId`) that other devices published and
 * this job has not seen: `seenKey → value`. `seen` is what was seen before.
 */
export function newPeerSignals(
  peerJob: string,
  projectId: string,
  devices: readonly PeerDevice[],
  self: string,
  seen: Readonly<Record<string, string>>,
): Record<string, string> {
  const key = signalKey(peerJob, projectId);
  const out: Record<string, string> = {};
  for (const d of devices) {
    if (d.deviceId === self || d.forgotten) continue;
    const v = d.jobSignals?.[key];
    if (typeof v !== 'string' || !v) continue;
    const sk = `${d.deviceId}|${key}`;
    if (seen[sk] !== v) out[sk] = v;
  }
  return out;
}

// ── the script's answer ─────────────────────────────────────────────────────

export interface JobOutput {
  summary?: string;
  signal?: string;
}

/** The last non-empty line of stdout as `{summary?, signal?}`; anything else (no line, not JSON, not an object) is nothing. */
export function parseJobOutput(stdout: string): JobOutput {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last || !last.startsWith('{')) return {};
  let j: unknown;
  try {
    j = JSON.parse(last);
  } catch {
    return {};
  }
  const o = asRecord(j);
  if (!o) return {};
  const out: JobOutput = {};
  if (typeof o.summary === 'string' && o.summary) out.summary = o.summary.slice(0, 300);
  if ((typeof o.signal === 'string' && o.signal) || typeof o.signal === 'number') out.signal = String(o.signal).slice(0, 200);
  return out;
}

/** The end of stderr, for the problem text. */
export function stderrTail(stderr: string, lines = 3, max = 400): string {
  const t = stderr.split('\n').map((l) => l.trim()).filter(Boolean).slice(-lines).join(' | ');
  return t.length > max ? t.slice(-max) : t;
}

// ── what the script gets on stdin ───────────────────────────────────────────

export interface StdinInput {
  job: string;
  plugin: string;
  pluginRoot: string;
  trigger: Trigger;
  changedPaths: string[];
  peerSignal: string | null;
  project: { id: string; name: string; root: string; config: Record<string, unknown> };
  device: { id: string; label: string; isMaster: boolean };
  stateDir: string;
  lastOk: string | null;
  failures: number;
  /** The `record` trigger's records for this run, as `keel-board data get` prints them; `[]` for every other trigger. */
  records: PluginRecordDoc[];
}

/** The JSON object (`job` is the name, as in the design doc's example). */
export function stdinObject(job: ProjectJob, i: Omit<StdinInput, 'job' | 'plugin' | 'pluginRoot'>): StdinInput {
  return { job: job.name, plugin: job.plugin, pluginRoot: job.spec!.pluginRoot, ...i };
}

/** Env names that carry the store's keys: a job never gets them from the daemon. */
const SECRET_ENV = /^(FIRESTORE_|FIREBASE_|GOOGLE_APPLICATION_CREDENTIALS$|GCP_|POCKETBASE_|PB_|DB_PROVIDER$)/;

/** The daemon's environment without the store's keys and without what the daemon loaded for itself (lib/child-env.ts), with `KEEL_PLUGIN_ROOT` and TMPDIR. */
export function jobEnv(base: NodeJS.ProcessEnv, pluginRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(childEnv(base))) if (!SECRET_ENV.test(k)) env[k] = v;
  env.KEEL_PLUGIN_ROOT = pluginRoot;
  env.GIT_TERMINAL_PROMPT = '0';
  if (base.TMPDIR) env.TMPDIR = base.TMPDIR;
  return env;
}
