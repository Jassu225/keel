/**
 * keel setup sync: bring this Mac's apps in line with each project's shared plugin list
 * (docs/app-neutral-setup-plan.md, "Step 2: `keel setup sync`"). Run by `keel setup sync`, which holds
 * update.lock; never on its own.
 *
 *   plugin-sync.ts [--project <id|folder>] [--if-changed] [--auto] [--dry-run] [--json]
 *
 * --dry-run: what each phase would do now, from this Mac's state, with nothing done or written (phase 2 is
 * planned as if phase 1 had gone through, so a switch of a plugin not installed yet still shows).
 *
 * Per project with a list (settings.keelPlugins): Claude Code's marketplaces, then the installs each app
 * lacks (phase 1; any failure stops the project, nothing switched), then the switches (phase 2: Claude
 * Code's `enabledPlugins` in the checkout's .claude/settings.local.json and in a worktree's own one that
 * names a tracked plugin; the [plugins] tables of each worktree's Keel .codex/config.toml), then
 * `keelPluginsApplied` in the entry. Nothing is uninstalled; `keelPluginsApplied` is never removed.
 *
 * --if-changed: only projects whose list differs from the one applied here. --auto (and --if-changed):
 * a list that failed waits its turn (plugin-sync.json in keel's data folder: 15 min doubling to 6 h).
 * --json: one JSON object on stdout, {state, projects: [{id, name, state, did, problems, notes, turnedOff, notice}]};
 * the lines for a person go to stderr. Exit 0 when nothing failed, 1 when a project failed or conflicts, 2 usage.
 */
import { spawnSync, type SpawnSyncReturns } from 'child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { appBin } from './lib/apps.mjs';
import { codeDir, keelCopyRoot, marketplacesDir, pluginDir } from './lib/keel-home.mjs';
import { KEEL_MARKET } from './lib/plugin-list-edit.js';
import { livePluginRoot } from './lib/plugin-refs.js';
import {
  type Action,
  type Attempt,
  type ClaudeState,
  type CodexState,
  type MacInput,
  type Manifest,
  type ProjectInput,
  badEntries,
  installActions,
  listIssues,
  listStamp,
  marketplaceActions,
  mayTry,
  nextAttempt,
  sameList,
  switchActions,
} from './lib/plugin-sync-plan.js';
import { expandStored, readRegistry, updateProject, type ProjectEntry } from './lib/project.js';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || homedir();
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const ATTEMPTS = path.join(pluginDir('keel', 'data', HOME), 'plugin-sync.json');
const TIMEOUT = 180_000;

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const opt = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};
const JSON_OUT = flag('--json');
const DRY = flag('--dry-run');
const say = (line: string) => (JSON_OUT ? process.stderr : process.stdout).write(`${line}\n`);

const json = (p: string): unknown => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const tail = (r: SpawnSyncReturns<string>) =>
  (r.error ? String(r.error.message) : `${r.stderr || ''}\n${r.stdout || ''}`).trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);

const CLAUDE = appBin('claude');
// Neither a git prompt nor an SSH passphrase may stop a run nobody watches.
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' };
const run = (cmd: string, argv: string[], cwd?: string) => spawnSync(cmd, argv, { encoding: 'utf8', timeout: TIMEOUT, cwd, env: ENV });

// ── what this Mac has ──

interface Install {
  scope?: string;
  projectPath?: string;
}
function claudeState(): ClaudeState | null {
  if (!CLAUDE) return null;
  const known = json(path.join(CLAUDE_DIR, 'plugins', 'known_marketplaces.json'));
  const installs = (json(path.join(CLAUDE_DIR, 'plugins', 'installed_plugins.json')) as { plugins?: unknown } | null)?.plugins;
  const records = isObj(installs) ? installs : {};
  const serves = (e: unknown, root: string) => {
    if (!isObj(e)) return false;
    const r = e as Install;
    if (r.scope === 'user' || r.scope === 'managed') return true;
    return typeof r.projectPath === 'string' && real(r.projectPath) === real(root);
  };
  return {
    markets: new Set(isObj(known) ? Object.keys(known) : []),
    installedFor: (key, root) => ([] as unknown[]).concat(records[key] ?? []).some((e) => serves(e, root)),
    installedKeys: (root) => Object.keys(records).filter((k) => ([] as unknown[]).concat(records[k] ?? []).some((e) => serves(e, root))),
    enabled: (file) => {
      const ep = (json(file) as { enabledPlugins?: unknown } | null)?.enabledPlugins;
      return isObj(ep) ? ep : null;
    },
  };
}

/** The folder of marketplace `market` in Claude Code's copy, or null. */
function marketDir(market: string): string | null {
  const known = json(path.join(CLAUDE_DIR, 'plugins', 'known_marketplaces.json'));
  const m = isObj(known) && isObj(known[market]) ? known[market] : null;
  const loc = m && typeof m.installLocation === 'string' ? m.installLocation : null;
  return loc && existsSync(loc) ? loc : null;
}
/** The keel marketplace's folder: Claude Code's copy, else the repository the keel plugin is in; null when keel runs from Keel's own copy (keelCopyPlugins). */
function keelMarketDir(): string | null {
  const claude = CLAUDE ? marketDir(KEEL_MARKET) : null;
  if (claude) return claude;
  const keel = livePluginRoot('keel');
  if (!keel || runsFromCopy(keel)) return null;
  return path.dirname(path.dirname(keel));
}
/** Whether a keel root is Keel's own copy (~/.keel/plugins/keel/code/<version>). */
function runsFromCopy(keel: string): boolean {
  const code = real(codeDir('keel', HOME));
  return real(keel).startsWith(`${code}/`);
}
/**
 * With no marketplace folder (keel runs from Keel's own copy, no Claude Code clone): the plugins the
 * bare clone's HEAD lists, each at its copy (keel-copies; `keel setup sync` makes the missing ones
 * first). A listed plugin without a copy maps to a folder that isn't there: its manifest reads as none.
 */
function keelCopyPlugins(): Map<string, string> {
  const out = new Map<string, string>();
  const r = spawnSync('git', ['show', 'HEAD:.claude-plugin/marketplace.json'], { cwd: path.join(marketplacesDir(HOME), `${KEEL_MARKET}.git`), encoding: 'utf8', timeout: 30_000 });
  let plugins: unknown = null;
  try {
    plugins = (JSON.parse(r.stdout) as { plugins?: unknown }).plugins;
  } catch {
    return out;
  }
  for (const p of Array.isArray(plugins) ? plugins : []) {
    if (!isObj(p) || typeof p.name !== 'string') continue;
    out.set(p.name, keelCopyRoot(p.name, HOME) ?? path.join(codeDir(p.name, HOME), 'current'));
  }
  return out;
}
/** The keel marketplace's plugins: name → folder. */
function keelPluginFolders(): Map<string, string> {
  const dir = keelMarketDir();
  if (dir) return marketPlugins(dir);
  const keel = livePluginRoot('keel');
  return keel && runsFromCopy(keel) ? keelCopyPlugins() : new Map();
}
/** The plugins a marketplace folder lists: name → folder (only those it holds itself). */
function marketPlugins(dir: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!dir) return out;
  const plugins = (json(path.join(dir, '.claude-plugin', 'marketplace.json')) as { plugins?: unknown } | null)?.plugins;
  for (const p of Array.isArray(plugins) ? plugins : []) {
    if (!isObj(p) || typeof p.name !== 'string' || typeof p.source !== 'string') continue;
    const rel = p.source.replace(/^\.\//, '');
    if (rel.split('/').includes('..') || path.isAbsolute(rel)) continue;
    out.set(p.name, path.join(dir, rel));
  }
  return out;
}

function codexState(dirs: string[]): CodexState | null {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'codex-setup.mjs'), 'sync-state', ...dirs], { encoding: 'utf8', timeout: 60_000, env: ENV });
  let s: { setUp?: boolean; has?: string[] | null; manifests?: string[]; worktrees?: Record<string, Record<string, boolean>> };
  try {
    s = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  if (!s.setUp || !Array.isArray(s.has)) return null;
  const manifests = new Set(s.manifests ?? []);
  return {
    has: new Set(s.has),
    hasManifest: (n) => manifests.has(n),
    worktrees: Object.entries(s.worktrees ?? {}).map(([dir, enabled]) => ({ dir, enabled })),
  };
}

function worktreesOf(root: string): string[] {
  const r = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) return [];
  return r.stdout
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length))
    .filter((d) => real(d) !== real(root) && existsSync(d));
}

/** A plugin of another marketplace: its folder in Claude Code's copy of that marketplace, else (no Claude Code) Keel's own copy. */
function otherPluginDir(name: string, market: string): string | null {
  return CLAUDE ? (marketPlugins(marketDir(market)).get(name) ?? null) : keelCopyRoot(name, HOME, undefined, market);
}
/** Without Claude Code: why a listed plugin of another marketplace has no copy here (keel-copies wrote it), or null when it has one. */
function noCopyNote(key: string): string | null {
  const market = key.replace(/^[^@]*@/, '');
  if (CLAUDE || market === KEEL_MARKET || otherPluginDir(key.replace(/@.*$/, ''), market)) return null;
  const held = (json(path.join(pluginDir('keel', 'data', HOME), 'marketplaces.json')) as { held?: Record<string, unknown> } | null)?.held?.[key];
  return `${key}: Keel has no copy of it, so its rules, worktree setup and jobs are missing here${typeof held === 'string' ? `: ${held}` : ''}`;
}

/** The keel-plugin.json `masterPlugins` of plugin `name` of `market` here (master-only plugins it allows): never switched off. */
function masterPluginsOf(name: string, market: string): string[] {
  const dir = market === KEEL_MARKET ? keelPluginFolders().get(name) : otherPluginDir(name, market);
  const m = dir ? (json(path.join(dir, 'keel-plugin.json')) as { masterPlugins?: unknown } | null)?.masterPlugins : null;
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === 'string') : [];
}

function macInput(dirs: string[]): MacInput {
  const claude = claudeState();
  const keelPlugins = keelPluginFolders();
  return {
    claude,
    codex: codexState(dirs),
    keelPlugins: new Set(keelPlugins.keys()),
    manifest: (name, market): Manifest | null => {
      const dir = market === KEEL_MARKET ? keelPlugins.get(name) : otherPluginDir(name, market);
      const m = dir ? json(path.join(dir, '.claude-plugin', 'plugin.json')) : null;
      return isObj(m) ? (m as Manifest) : null;
    },
  };
}

// ── doing it ──

const refreshed = new Set<string>();
function claudeRefresh(market: string): void {
  if (refreshed.has(market) || !CLAUDE) return;
  refreshed.add(market);
  run(CLAUDE, ['plugin', 'marketplace', 'update', market]);
}

/**
 * Write `enabledPlugins` values into a settings file (null: take the key out): read again just before the rename,
 * nothing else touched, only when a value differs; the file keeps its mode.
 */
function writeSwitches(file: string, set: Record<string, boolean | null>): void {
  const apply = (base: Record<string, unknown>) => {
    const ep = isObj(base.enabledPlugins) ? { ...base.enabledPlugins } : {};
    let changed = false;
    for (const [k, v] of Object.entries(set)) {
      if (v === null ? !(k in ep) : ep[k] === v) continue;
      if (v === null) delete ep[k];
      else ep[k] = v;
      changed = true;
    }
    return changed ? `${JSON.stringify({ ...base, enabledPlugins: ep }, null, 2)}\n` : null;
  };
  const now = existsSync(file) ? json(file) : {};
  if (!isObj(now)) throw new Error(`${file} is not a JSON object: left alone`);
  let text = apply(now);
  if (text === null) return;
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.keel-sync.${process.pid}`;
  try {
    // Claude Code or another Keel command may have written it meanwhile: start over from that.
    const again = existsSync(file) ? json(file) : {};
    if (JSON.stringify(again) !== JSON.stringify(now)) {
      if (!isObj(again)) throw new Error(`${file} changed to something that is not a JSON object: left alone`);
      text = apply(again);
      if (text === null) return;
    }
    writeFileSync(tmp, text, { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o644 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Runs one action; returns what was done (a line) or throws why not. */
function act(a: Action): string {
  if (a.app === 'claude' && a.kind === 'marketplace') {
    let r = run(CLAUDE!, ['plugin', 'marketplace', 'add', a.source.arg]);
    let used = a.source.arg;
    if (r.status !== 0 && a.source.https) {
      r = run(CLAUDE!, ['plugin', 'marketplace', 'add', a.source.https]);
      used = a.source.https;
    }
    if (r.status !== 0) throw new Error(`claude plugin marketplace add ${used}: ${tail(r)}`);
    const known = json(path.join(CLAUDE_DIR, 'plugins', 'known_marketplaces.json'));
    if (!isObj(known) || !isObj(known[a.market])) throw new Error(`claude plugin marketplace add ${used} did not register a marketplace named ${a.market}`);
    return `Claude Code: marketplace ${a.market} added (${used})`;
  }
  if (a.app === 'claude' && a.kind === 'install') {
    const market = a.key.replace(/^[^@]*@/, '');
    let r = run(CLAUDE!, ['plugin', 'install', a.key, '--scope', 'local'], a.root);
    if (r.status !== 0) {
      claudeRefresh(market); // a plugin listed since this Mac's copy was fetched
      r = run(CLAUDE!, ['plugin', 'install', a.key, '--scope', 'local'], a.root);
    }
    if (r.status !== 0) throw new Error(`claude plugin install ${a.key} (in ${tilde(a.root)}): ${tail(r)}`);
    return `Claude Code: ${a.key} installed for ${tilde(a.root)}`;
  }
  if (a.app === 'codex' && a.kind === 'install') {
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'codex-setup.mjs'), 'sync-add', a.name], { encoding: 'utf8', timeout: TIMEOUT, env: ENV });
    if (r.status !== 0) throw new Error(`Codex: installing ${a.name}: ${tail(r)}`);
    return `Codex: ${a.name} installed (off for the user)`;
  }
  if (a.app === 'claude' && a.kind === 'switch') {
    writeSwitches(a.file, a.set);
    return `Claude Code: ${tilde(a.file)}: ${describe(a.set)}`;
  }
  if (a.app === 'codex' && a.kind === 'switch') {
    const sets = Object.entries(a.set).map(([k, v]) => `${k}=${v}`);
    const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'codex-setup.mjs'), 'sync-switch', a.dir, ...sets], { encoding: 'utf8', timeout: 60_000, env: ENV });
    if (r.status !== 0) throw new Error(`Codex: ${tilde(a.dir)}: ${tail(r)}`);
    return `Codex: ${tilde(path.join(a.dir, '.codex/config.toml'))}: ${describe(a.set)}`;
  }
  throw new Error('unknown action');
}
function dryLine(a: Action): string {
  if (a.kind === 'marketplace') return `Claude Code: add marketplace ${a.market} (${a.source.arg})`;
  if (a.kind === 'install') return a.app === 'claude' ? `Claude Code: install ${a.key} for ${tilde(a.root)}` : `Codex: install ${a.name}`;
  return a.app === 'claude' ? `Claude Code: ${tilde(a.file)}: ${describe(a.set)}` : `Codex: ${tilde(a.dir)}: ${describe(a.set)}`;
}
const describe = (set: Record<string, boolean>) =>
  Object.entries(set)
    .map(([k, v]) => `${k} ${v ? 'on' : 'off'}`)
    .join(', ');
const tilde = (p: string) => (p.startsWith(`${HOME}/`) ? `~${p.slice(HOME.length)}` : p);

// ── a project ──

interface Outcome {
  id: string;
  name: string;
  state: 'applied' | 'unchanged' | 'skipped' | 'failed' | 'conflict' | 'waiting';
  did: string[];
  problems: string[];
  notes: string[];
  turnedOff: string[];
  /** A failure or conflict not told about yet for this list (the daemon raises one notice). */
  notice: boolean;
}

function projectInput(e: ProjectEntry): ProjectInput {
  const st = isObj(e.settings) ? e.settings : {};
  const roots = (e.roots ?? []).map((r) => expandStored(r, HOME)).filter((r) => existsSync(r)).map(real);
  const master = (e as { keelProfile?: { master?: { plugins?: unknown } } }).keelProfile?.master?.plugins;
  return {
    id: e.id,
    roots,
    worktrees: roots.flatMap(worktreesOf),
    list: (st.keelPlugins as unknown[]).filter((x): x is string => typeof x === 'string'),
    markets: isObj(st.keelMarketplaces) ? st.keelMarketplaces : {},
    keep: Array.isArray(master) ? master.filter((x): x is string => typeof x === 'string') : [],
  };
}

function syncProject(e: ProjectEntry): Omit<Outcome, 'notice' | 'id' | 'name'> {
  const p = projectInput(e);
  const did: string[] = [];
  const notes: string[] = [];
  const out = (state: Outcome['state'], problems: string[] = [], turnedOff: string[] = []) => ({ state, did, problems, notes, turnedOff });
  // A project none of whose checkouts is here has nothing to apply (another Mac's project).
  if (!p.roots.length) return out('skipped');
  const bad = badEntries(p);
  if (bad.length) return out('conflict', bad);
  const dirs = [...p.roots, ...p.worktrees];
  const step = (actions: Action[]) => {
    for (const a of actions) {
      did.push(DRY ? `would: ${dryLine(a)}` : act(a));
      say(`  ${did[did.length - 1]}`);
    }
  };
  // What the checkouts' files switch now: `claude plugin install` switches a plugin on itself, so a phase 1 that fails puts these back.
  const rootFiles = p.roots.map((r) => path.join(r, '.claude', 'settings.local.json'));
  const before = new Map(rootFiles.map((f) => [f, { ...((json(f) as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins ?? {}) }]));
  const putBack = () => {
    for (const [f, was] of before) {
      const now = (json(f) as { enabledPlugins?: Record<string, unknown> } | null)?.enabledPlugins ?? {};
      const set: Record<string, boolean | null> = {};
      for (const k of new Set([...Object.keys(now), ...Object.keys(was)])) {
        if (now[k] === was[k]) continue;
        set[k] = typeof was[k] === 'boolean' ? (was[k] as boolean) : null;
      }
      if (Object.keys(set).length) {
        try {
          writeSwitches(f, set);
          say(`  put back what the installs switched in ${tilde(f)}: ${Object.keys(set).join(', ')}`);
        } catch (err) {
          say(`  could not put back ${tilde(f)}: ${(err as Error).message}`);
        }
      }
    }
  };
  let installing = false;
  try {
    // Phase 0: marketplaces (the plugins can't be read before).
    let mac = macInput(dirs);
    const markets = marketplaceActions(p, mac);
    if (markets.problems.length) return out('failed', markets.problems);
    step(markets.actions);
    if (markets.actions.length && !DRY) mac = macInput(dirs);
    // A plugin or manifest this Mac's copy of its marketplace lacks: the list may be newer than the copy. Refreshed once.
    let issues = listIssues(p, mac);
    if (issues.length && issues.every((i) => i.missing) && mac.claude && !DRY) {
      for (const m of new Set(issues.map((i) => i.key.replace(/^[^@]*@/, '')))) claudeRefresh(m);
      mac = macInput(dirs);
      issues = listIssues(p, mac);
    }
    if (issues.length) return out(issues.every((i) => i.missing) ? 'failed' : 'conflict', issues.map((i) => i.text));
    p.keep = [...new Set([...p.keep, ...p.list.flatMap((k) => masterPluginsOf(k.replace(/@.*$/, ''), k.replace(/^[^@]*@/, '')))])];
    // Phase 1: installs.
    const first = installActions(p, mac);
    notes.push(...first.notes.filter((n) => !p.list.some((k) => n.startsWith(`${k}:`) && noCopyNote(k))), ...p.list.map(noCopyNote).filter((n): n is string => !!n));
    installing = true;
    step(first.actions);
    if (first.actions.length && DRY && mac.claude) {
      const c = mac.claude;
      const planned = new Set(first.actions.map((a) => (a.kind === 'install' && 'key' in a ? `${a.key} ${a.root}` : '')));
      mac = { ...mac, claude: { ...c, installedFor: (k, r) => c.installedFor(k, r) || planned.has(`${k} ${r}`), installedKeys: (r) => [...c.installedKeys(r), ...first.actions.flatMap((a) => (a.kind === 'install' && 'key' in a && a.root === r ? [a.key] : []))] } };
    } else if (first.actions.length) {
      mac = macInput(dirs);
      const left = installActions(p, mac).actions;
      if (left.length) {
        putBack();
        return out('failed', left.map((a) => `still missing after install: ${JSON.stringify(a)}`));
      }
    }
    installing = false;
    // Phase 2: switches.
    const sw = switchActions(p, mac);
    step(sw.actions);
    if (DRY) return out(did.length ? 'applied' : 'unchanged', [], sw.turnsOff);
    updateProject(e.id, (entry) => {
      (entry as { keelPluginsApplied?: string[] }).keelPluginsApplied = [...p.list].sort();
    });
    return out(did.length ? 'applied' : 'unchanged', [], sw.turnsOff);
  } catch (err) {
    if (installing && !DRY) putBack();
    return out('failed', [(err as Error).message]);
  }
}

function readAttempts(): Record<string, Attempt> {
  const a = json(ATTEMPTS);
  return isObj(a) ? (a as Record<string, Attempt>) : {};
}
function writeAttempts(a: Record<string, Attempt>): void {
  mkdirSync(path.dirname(ATTEMPTS), { recursive: true });
  const tmp = `${ATTEMPTS}.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(a, null, 2)}\n`);
  renameSync(tmp, ATTEMPTS);
}

function main(): number {
  const ifChanged = flag('--if-changed');
  const patient = ifChanged || flag('--auto');
  const only = opt('--project');
  for (const a of args) {
    if (!['--json', '--if-changed', '--auto', '--dry-run', '--project'].includes(a) && a !== only) {
      process.stderr.write(`keel setup sync: unknown option ${a} (usage: keel setup sync [--project <id|folder>] [--if-changed] [--auto] [--dry-run] [--json])\n`);
      return 2;
    }
  }
  const reg = readRegistry();
  let entries = Object.values(reg.projects).filter((e) => isObj(e.settings) && Array.isArray(e.settings.keelPlugins));
  if (only) {
    const want = existsSync(only) ? real(path.resolve(only)) : null;
    entries = entries.filter((e) => e.id === only || (want && (e.roots ?? []).some((r) => {
      const root = real(expandStored(r, HOME));
      return want === root || want.startsWith(`${root}/`);
    })));
  }
  const attempts = readAttempts();
  const now = Date.now();
  const out: Outcome[] = [];
  for (const e of entries) {
    const st = e.settings as Record<string, unknown>;
    const list = (st.keelPlugins as unknown[]).filter((x): x is string => typeof x === 'string');
    const applied = (e as { keelPluginsApplied?: unknown }).keelPluginsApplied;
    if (ifChanged && sameList(list, applied)) continue;
    const stamp = listStamp(list, isObj(st.keelMarketplaces) ? st.keelMarketplaces : {});
    const prev = attempts[e.id];
    if (patient && !DRY && !mayTry(prev, stamp, now)) {
      out.push({ id: e.id, name: e.name, state: 'waiting', did: [], problems: prev?.problems ?? [], notes: [], turnedOff: [], notice: false });
      continue;
    }
    say(`${e.name}: ${list.length ? list.join(', ') : 'only keel'}`);
    const r = syncProject(e);
    if (DRY) {
      for (const p of r.problems) say(`  ${r.state === 'conflict' ? 'conflict' : 'would fail'}: ${p}`);
      for (const n of r.notes) say(`  note: ${n}`);
      if (r.turnedOff.length) say(`  would switch off here: ${r.turnedOff.join(', ')}`);
      if (!r.did.length && !r.problems.length) say('  nothing to change');
      out.push({ id: e.id, name: e.name, ...r, notice: false });
      continue;
    }
    if (r.state === 'skipped') continue;
    const ok = r.state === 'applied' || r.state === 'unchanged';
    const next = { ...nextAttempt(prev, stamp, ok, now, r.problems), list: [...list].sort() };
    const notice = !ok && next.noticed !== stamp;
    if (notice) next.noticed = stamp;
    attempts[e.id] = next;
    for (const p of r.problems) say(`  ${r.state === 'conflict' ? 'conflict' : 'failed'}: ${p}`);
    for (const n of r.notes) say(`  note: ${n}`);
    if (r.turnedOff.length) say(`  switched off here: ${r.turnedOff.join(', ')}`);
    if (ok) say(`  ${r.state === 'applied' ? 'applied' : 'nothing to change'}${r.did.length ? '' : ''}`);
    out.push({ id: e.id, name: e.name, ...r, notice });
  }
  if (!DRY && out.some((o) => o.state !== 'waiting')) try {
    writeAttempts(attempts);
  } catch (err) {
    say(`keel setup sync: the attempts file was not written: ${(err as Error).message}`);
  }
  const bad = out.some((o) => o.state === 'failed' || o.state === 'conflict');
  if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: bad ? 'failed' : 'ok', projects: out })}\n`);
  else if (!out.length) say(only ? 'Nothing to do for that project.' : 'No project has a shared plugin list to apply.');
  return bad ? 1 : 0;
}

try {
  process.exit(main());
} catch (err) {
  process.stderr.write(`keel setup sync: ${(err as Error).message}\n`);
  if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: 'failed', reason: (err as Error).message, projects: [] })}\n`);
  process.exit(1);
}
