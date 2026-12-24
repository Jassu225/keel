/**
 * Plugins and programs that aren't Keel's, kept the same in every app and on every Mac (`keel setup external`):
 *
 * - plugins from a git repository, a project's shared `settings.externalPlugins`:
 *     { "<plugin>@<marketplace>": { "from": { "source": "github", "repo": "owner/repo" }, "updates"?: false } }
 *   Apart from `settings.keelPlugins`, whose every reader takes an entry for a plugin that builds on keel.
 * - programs with their own installer, declared by keel or a plugin that builds on it, in its keel-plugin.json:
 *     "external": { "<id>": { "title": "…", "script": "<path in the plugin>", "does": "<what its install does>" } }
 *   The shared list never holds a command: whoever can write to the store must not run one on every Mac.
 *
 * external-plugins.ts does the work; here is what is wanted, what is remembered, and the rows of the Plugins table.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { appBin } from './apps.mjs';
import { configDir, pluginDir } from './keel-home.mjs';
import { cloneUrl } from './market-source.mjs';
import { KEEL_MARKET, KEY_RE } from './plugin-list-edit.js';
import { listedPlugins, pluginFolder, readPluginManifest } from './plugin-refs.js';
import type { CodexStatus, PluginCell } from './plugin-status.js';
import type { Attempt } from './plugin-sync-plan.js';
import { expandStored, type ProjectEntry } from './project.js';

const HOME = process.env.HOME || homedir();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const json = (p: string): unknown => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
function save(file: string, v: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(v, null, 2)}\n`);
  renameSync(tmp, file);
}

// ── what is wanted ──

export interface ExternalPlugin {
  key: string;
  from: Record<string, unknown>;
  updates: boolean;
}
/** A project's own list; an entry that isn't `<plugin>@<marketplace>` with a git address is left out. */
export function externalPlugins(settings: unknown): ExternalPlugin[] {
  const list = isObj(settings) && isObj(settings.externalPlugins) ? settings.externalPlugins : {};
  return Object.entries(list)
    .flatMap(([key, v]) => (KEY_RE.test(key) && !key.endsWith(`@${KEEL_MARKET}`) && isObj(v) && isObj(v.from) && cloneUrl(v.from) ? [{ key, from: v.from, updates: v.updates !== false }] : []))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

const listOf = (settings: unknown): string[] => (isObj(settings) && Array.isArray(settings.keelPlugins) ? settings.keelPlugins.filter((k): k is string => typeof k === 'string') : []);

export interface HereProject {
  id: string;
  roots: string[];
  plugins: ExternalPlugin[];
  /** Keel's own shared list (`settings.keelPlugins`): `keel setup sync` alone switches these. */
  keel: string[];
}
/** The projects with a checkout on this Mac. */
export const projectsHere = (entries: ProjectEntry[]): HereProject[] =>
  entries
    .map((e) => ({ id: e.id, roots: (e.roots ?? []).map((r) => expandStored(r, HOME)).filter((r) => existsSync(r)).map(real), plugins: externalPlugins(e.settings), keel: listOf(e.settings) }))
    .filter((p) => p.roots.length);

export interface Tool {
  id: string;
  title: string;
  script: string;
  /** What a yes to its install covers, for the question. */
  does?: string;
  /** The projects it is for: every one for keel's own, else those with its plugin on. */
  projects: HereProject[];
}
/** The programs keel and the plugins switched on in these projects declare; the first to name an id has it. */
export function toolsOf(projects: HereProject[]): Tool[] {
  const out = new Map<string, Tool>();
  const add = (folder: string | null, project: HereProject) => {
    const declared = folder ? readPluginManifest(folder)?.external : null;
    if (!folder || !isObj(declared)) return;
    for (const [id, v] of Object.entries(declared)) {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !isObj(v) || typeof v.script !== 'string') continue;
      const script = path.resolve(folder, v.script);
      if (!script.startsWith(`${folder}/`) || !existsSync(script)) continue;
      const tool = out.get(id) ?? { id, title: typeof v.title === 'string' ? v.title : id, script, ...(typeof v.does === 'string' ? { does: v.does } : {}), projects: [] };
      if (tool.script !== script) continue;
      if (!tool.projects.includes(project)) tool.projects.push(project);
      out.set(id, tool);
    }
  };
  // The keel this runs from, not the one `keel root` names: the script and the code that calls it are one version.
  const keel = real(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
  for (const p of projects) {
    add(keel, p);
    for (const key of listedPlugins(p.roots[0]) ?? []) add(pluginFolder(key.replace(/@.*$/, ''), p.roots[0]), p);
  }
  return [...out.values()];
}

// ── a program's script ──

export interface ToolState {
  /** null: not installed. */
  version: string | null;
  /** ok; off: switched off in a project here; missing: its `install` has something to do. */
  claude?: string;
  codex?: string;
  /** What is missing, in the script's words. */
  lacks?: { claude?: string; codex?: string };
}
/** Something of it isn't on this Mac: only its installer puts that there, so only after the person's yes. */
export const needsInstall = (st: ToolState): boolean => !st.version || st.claude === 'missing' || st.codex === 'missing';
export type ToolVerb = 'install' | 'update' | 'enable' | 'status';
/** Runs it in the home folder, with the apps here findable by name. */
export function runTool(tool: Tool, verb: ToolVerb, timeout: number, show = false) {
  const apps = (['claude', 'codex'] as const).filter((a) => appBin(a));
  const dirs = apps.map((a) => path.dirname(appBin(a)!)).filter((d) => d !== '.');
  return spawnSync(tool.script, [verb], {
    encoding: 'utf8',
    timeout,
    cwd: HOME,
    stdio: show ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PATH: [...dirs, process.env.PATH ?? '', path.join(HOME, '.local/bin')].join(':'), KEEL_APPS: apps.join(' '), KEEL_PROJECTS: tool.projects.flatMap((p) => p.roots).join('\n') },
  });
}
export function toolState(tool: Tool): ToolState | null {
  const r = runTool(tool, 'status', 30_000);
  if (r.status !== 0) return null;
  const said = Object.fromEntries(r.stdout.split('\n').flatMap((l) => (/^\w+=/.test(l) ? [[l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]] : [])));
  const st: ToolState = { version: said.version || null };
  for (const app of ['claude', 'codex'] as const) {
    const [state, ...why] = (said[app] ?? '').split(' ');
    if (!state) continue;
    st[app] = state;
    if (why.length) (st.lacks ??= {})[app] = why.join(' ');
  }
  return st;
}

// ── what this Mac remembers ──

/** keel's data folder, external.json. codex-setup.mjs reads `applied` and `plugins` too. */
export interface ExternalState {
  tools: Record<string, { checkedAt?: number; attempt?: Attempt; enable?: Attempt; update?: Attempt }>;
  plugins: Record<string, { checkedAt?: number; attempt?: Attempt; codex?: string | null; /** The repository's tree of it that Codex was last brought to. */ codexRev?: string; codexHeld?: string; needs?: string[]; /** Why Keel leaves it alone here. */ refused?: string }>;
  /** What Keel switched on, by project id: Claude Code's keys by checkout, Codex's ids. */
  applied: Record<string, { roots?: Record<string, string[]>; codex: string[] }>;
}
export const stateFile = (home = HOME) => path.join(pluginDir('keel', 'data', home), 'external.json');
export function readState(): ExternalState {
  const s = json(stateFile());
  const part = <T>(k: string) => (isObj(s) && isObj(s[k]) ? s[k] : {}) as Record<string, T>;
  return { tools: part('tools'), plugins: part('plugins'), applied: part('applied') };
}
export const writeState = (s: ExternalState) => save(stateFile(), s);

/** The person's word on a program, this Mac's own: ~/.keel/config/apps.json `external.<id>`. */
export interface ToolChoice {
  /** When they said yes to its installer, its set-up and its updates. */
  yes?: string;
  /** Their own word on updates, apart from that. */
  updates?: boolean;
}
export const mayUpdate = (c: ToolChoice): boolean => c.updates ?? !!c.yes;
/** Nobody was asked yet, and there is something to ask. */
export const needsYes = (c: ToolChoice, st: ToolState): boolean => !c.yes && (needsInstall(st) || c.updates === undefined);
const appsFile = () => path.join(configDir(process.env, HOME), 'apps.json');
export function toolChoice(id: string): ToolChoice {
  const all = json(appsFile());
  const c = isObj(all) && isObj(all.external) ? all.external[id] : null;
  return isObj(c) ? (c as ToolChoice) : {};
}
export function setToolChoice(id: string, change: ToolChoice): void {
  const all = existsSync(appsFile()) ? json(appsFile()) : {};
  if (!isObj(all)) throw new Error(`${appsFile()} is not a JSON object: left alone`);
  const external = isObj(all.external) ? all.external : {};
  save(appsFile(), { ...all, external: { ...external, [id]: { ...toolChoice(id), ...change } } });
}

// ── the rows of the Plugins table ──

export interface ExternalRow {
  /** A program's id, or a plugin's key. */
  key: string;
  title?: string;
  /** Keel (or a plugin that builds on it) asks for it: nobody takes it off. */
  required?: true;
  updates?: false;
  claude?: PluginCell;
  codex?: PluginCell;
}

const failedWhy = (a: Attempt | undefined) => (a && !a.ok ? (a.problems?.[0] ?? 'the last try failed') : null);
const RUN = 'keel setup external';

/** What an app is missing, as the script says it. */
export const lacks = (st: ToolState, app: 'claude' | 'codex') => st.lacks?.[app] ?? `not set up in ${app === 'claude' ? 'Claude Code' : 'Codex'}`;

export function toolRow(tool: Tool, st: ToolState | null, choice: ToolChoice, last: ExternalState['tools'][string] | undefined, codex: CodexStatus | null, apps: { claude: boolean; codex: boolean }): ExternalRow {
  const stale = failedWhy(last?.update);
  const cell = (app: 'claude' | 'codex'): PluginCell => {
    const why = failedWhy(st?.version && st[app] === 'off' ? last?.enable : last?.attempt);
    if (!st) return { state: 'failed', why: 'it could not be looked at', fix: RUN };
    if (!st.version) {
      if (!choice.yes) return { state: 'ask', why: `Keel needs ${tool.title}. Its own installer puts it on this Mac once you agree`, fix: `${RUN} install ${tool.id}` };
      return why ? { state: 'failed', why, fix: RUN } : { state: 'pending', why: 'it is installed at the next sync' };
    }
    const version = st.version;
    if (st[app] === 'missing' && !choice.yes) return { state: 'ask', version, why: `${lacks(st, app)}: Keel does it once you agree`, fix: `${RUN} install ${tool.id}` };
    if (st[app] !== 'ok') {
      const what = st[app] === 'off' ? 'switched off in a project here' : lacks(st, app);
      return why ? { state: 'failed', version, why, fix: st[app] === 'missing' ? `${RUN} install ${tool.id}` : RUN } : { state: 'pending', version, why: `${what}: Keel does it at the next sync` };
    }
    const open = app === 'codex' ? (codex?.userHooks ?? []).filter((h) => !h.approved && new RegExp(`(^|[/"' ])${tool.id}(["' ]|$)`).test(h.command)).length : 0;
    if (open) return { state: 'hooks', version, why: `Codex skips ${tool.title}'s hook until you approve it`, fix: "in Codex, type /hooks and approve it: Keel can't do that for you" };
    if (needsYes(choice, st)) return { state: 'ask', version, why: `on, but Keel doesn't update it until you agree (or say no: ${RUN} updates ${tool.id} off)`, fix: `${RUN} install ${tool.id}` };
    // Installed and on: a failed update is worth a word, not a repair.
    return { state: 'ok', version, ...(stale ? { why: `the last update did not go through: ${stale}` } : {}) };
  };
  return { key: tool.id, title: tool.title, required: true, ...(choice.updates === false ? { updates: false as const } : {}), ...(apps.claude ? { claude: cell('claude') } : {}), ...(apps.codex ? { codex: cell('codex') } : {}) };
}

export function pluginRow(p: ExternalPlugin, projectId: string, state: ExternalState, claude: { version: string | null; on: boolean }[] | null, codex: CodexStatus | null): ExternalRow {
  const mine = state.plugins[p.key];
  const why = failedWhy(mine?.attempt);
  const absent = (version?: string): PluginCell =>
    why ? { state: 'failed', ...(version ? { version } : {}), why, fix: RUN } : { state: 'pending', ...(version ? { version } : {}), why: 'the shared list has it, and it is not applied here yet' };
  const row: ExternalRow = { key: p.key, ...(p.updates ? {} : { updates: false as const }) };
  if (mine?.refused) {
    const no: PluginCell = { state: 'failed', why: mine.refused, fix: `keel project plugins remove ${p.key}` };
    return { ...row, ...(claude ? { claude: no } : {}), ...(codex ? { codex: no } : {}) };
  }
  if (claude) {
    const bad = claude.find((c) => c.version === null || !c.on);
    const version = claude[0]?.version ?? undefined;
    row.claude = bad ? absent(bad.version ?? undefined) : { state: 'ok', ...(version ? { version } : {}), ...(why ? { why: `the last update did not go through: ${why}` } : {}) };
  }
  if (codex) {
    const id = mine?.codex;
    const has = id ? codex.plugins[id] : undefined;
    const bad = id ? codex.hooks[projectId]?.[id] : undefined;
    row.codex =
      id === null ? { state: 'none', why: 'it has no Codex form: Codex loads nothing of it' }
      : !has?.version ? absent()
      : bad && !bad.unknown ? { state: bad.approve ? 'hooks' : 'broken', version: has.version, why: bad.why, ...(bad.fix ? { fix: bad.fix } : {}) }
      : mine?.codexHeld ? { state: 'waiting', version: has.version, why: mine.codexHeld }
      : { state: 'ok', version: has.version, ...(bad ? { why: bad.why } : why ? { why: `the last update did not go through: ${why}` } : {}) };
  }
  return row;
}
