/**
 * keel setup sync: bring this Mac's apps in line with each project's shared plugin list
 * (docs/app-neutral-setup-plan.md, "Step 2: `keel setup sync`" and "Step 7"). Run by `keel setup sync`
 * (and `claude-installs`, `apply --dev`), which holds update.lock; never on its own. What each app is asked
 * for is in lib/apps/ (claude.ts, codex.ts).
 *
 *   plugin-sync.ts [--project <id|folder>] [--if-changed] [--auto] [--dry-run] [--json]
 *   plugin-sync.ts --claude-installs [--dry-run] [--json]   the person's yes to installs for the whole user
 *                  (`keel setup claude-installs`; --dry-run exits 0 with work to do, 4 with none, 1 refused)
 *   plugin-sync.ts --status [--json]                        what each app here has of each project's plugins
 *                  (lib/plugin-status.ts; reads only, Codex is asked for its hooks)
 *   plugin-sync.ts --finish-note                            put back what a stopped install switched on
 *   plugin-sync.ts --doctor                                 `keel doctor`'s checks of the above, as TSV
 *   plugin-sync.ts --dev-install <checkout> <key>…          `apply --dev` on a Mac that has moved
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
 * Once the Mac has moved (apps.json), first: keel and every listed plugin of every project here gets one
 * install for the whole user, switched off there (only what the install itself switched on).
 *
 * --if-changed: only projects whose list differs from the one applied here. --auto (and --if-changed):
 * a list that failed waits its turn (plugin-sync.json in keel's data folder: 15 min doubling to 6 h).
 * --json: one JSON object on stdout, {state, projects: [{id, name, state, did, problems, notes, turnedOff, notice}]};
 * the lines for a person go to stderr. Exit 0 when nothing failed, 1 when a project failed or conflicts, 2 usage.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { claudeApp, json, writeSwitches } from './lib/apps/claude.js';
import { codexApp } from './lib/apps/codex.js';
import { describe, tilde } from './lib/apps/text.js';
import { codeDir, keelCopyRoot, marketplacesDir, pluginDir } from './lib/keel-home.mjs';
import { KEEL_MARKET, dependsOnKeel } from './lib/plugin-list-edit.js';
import { livePluginRoot } from './lib/plugin-refs.js';
import { pluginRow, projectsHere, readState, toolChoice, toolRow, toolState, toolsOf } from './lib/external.js';
import { type CodexStatus, type PluginStatus, pluginStatus, statusLines } from './lib/plugin-status.js';
import {
  type Action,
  type Attempt,
  type MacInput,
  type Manifest,
  type ProjectInput,
  badEntries,
  installActions,
  listIssues,
  listStamp,
  marketplaceActions,
  mayTry,
  mayTurnOn,
  nextAttempt,
  sameList,
  switchActions,
  userKeys,
} from './lib/plugin-sync-plan.js';
import { setupDone } from './lib/setup-done.js';
import { expandStored, readRegistry, updateProject, type ProjectEntry } from './lib/project.js';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || homedir();
const ATTEMPTS = path.join(pluginDir('keel', 'data', HOME), 'plugin-sync.json');
/** The move's own record in the attempts file (no project has such an id). */
const MOVE = 'claude:installs';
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

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

// Neither a git prompt nor an SSH passphrase may stop a run nobody watches.
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' };
const claude = claudeApp(HOME, ENV, TIMEOUT);
const codex = codexApp(SCRIPTS, ENV, TIMEOUT);
/** A dry run only: the installs for the user it would have made before the projects; null when it is not about a moved Mac. */
let planned: Set<string> | null = null;

// ── what this Mac has ──

/** The keel marketplace's folder: Claude Code's copy, else the repository the keel plugin is in; null when keel runs from Keel's own copy (keelCopyPlugins). */
function keelMarketDir(): string | null {
  const dir = claude.present() ? claude.marketDir(KEEL_MARKET) : null;
  if (dir) return dir;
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
  return claude.present() ? (marketPlugins(claude.marketDir(market)).get(name) ?? null) : keelCopyRoot(name, HOME, undefined, market);
}
/** Without Claude Code: why a listed plugin of another marketplace has no copy here (keel-copies wrote it), or null when it has one. */
function noCopyNote(key: string): string | null {
  const market = key.replace(/^[^@]*@/, '');
  if (claude.present() || market === KEEL_MARKET || otherPluginDir(key.replace(/@.*$/, ''), market)) return null;
  const held = (json(path.join(pluginDir('keel', 'data', HOME), 'marketplaces.json')) as { held?: Record<string, unknown> } | null)?.held?.[key];
  return `${key}: Keel has no copy of it, so its rules, worktree setup and jobs are missing here${typeof held === 'string' ? `: ${held}` : ''}`;
}

/** The keel-plugin.json `masterPlugins` of plugin `name` of `market` here (master-only plugins it allows): never switched off. */
function masterPluginsOf(name: string, market: string): string[] {
  const dir = market === KEEL_MARKET ? keelPluginFolders().get(name) : otherPluginDir(name, market);
  const m = dir ? (json(path.join(dir, 'keel-plugin.json')) as { masterPlugins?: unknown } | null)?.masterPlugins : null;
  return Array.isArray(m) ? m.filter((x): x is string => typeof x === 'string') : [];
}

/** The apps plugin `key` says it is for (keel-plugin.json `apps`); null: it names none. */
function appsOf(key: string): string[] | null {
  const [name, market] = [key.replace(/@.*$/, ''), key.replace(/^[^@]*@/, '')];
  const dir = market === KEEL_MARKET ? keelPluginFolders().get(name) : otherPluginDir(name, market);
  const a = dir ? (json(path.join(dir, 'keel-plugin.json')) as { apps?: unknown } | null)?.apps : null;
  return Array.isArray(a) && a.length ? a.filter((x): x is string => typeof x === 'string') : null;
}

/** `codexDirs` null: Claude Code only (the move). */
function macInput(codexDirs: string[] | null): MacInput {
  let state = claude.loaded(codexDirs ?? []);
  if (state && planned) {
    const has = state.installedFor;
    state = { ...state, userScope: true, installedFor: (k, r) => planned!.has(k) || has(k, r) };
  }
  const keelPlugins = keelPluginFolders();
  return {
    claude: state,
    codex: codexDirs ? codex.loaded(codexDirs) : null,
    keelPlugins: new Set(keelPlugins.keys()),
    apps: appsOf,
    manifest: (name, market): Manifest | null => {
      const dir = market === KEEL_MARKET ? keelPlugins.get(name) : otherPluginDir(name, market);
      const m = dir ? json(path.join(dir, '.claude-plugin', 'plugin.json')) : null;
      return isObj(m) ? (m as Manifest) : null;
    },
  };
}

// ── doing it ──

/** Runs one action; returns what was done (a line) or throws why not. */
function act(a: Action): string {
  if (a.app === 'codex') return a.kind === 'install' ? codex.install(a) : codex.switch(a);
  if (a.kind === 'marketplace') return claude.marketplace!(a);
  return a.kind === 'install' ? claude.install(a) : claude.switch(a);
}
function dryLine(a: Action): string {
  if (a.kind === 'marketplace') return `Claude Code: add marketplace ${a.market} (${a.source.arg})`;
  if (a.kind === 'install') return a.app === 'claude' ? `Claude Code: install ${a.key} for ${a.scope === 'user' ? 'the user' : tilde(a.root)}` : `Codex: install ${a.key}`;
  return a.app === 'claude' ? `Claude Code: ${tilde(a.file)}: ${describe(a.set)}` : `Codex: ${tilde(a.dir)}: ${describe(a.set)}`;
}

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
      for (const m of new Set(issues.map((i) => i.key.replace(/^[^@]*@/, '')))) claude.refresh(m);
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
      const installs = first.actions.flatMap((a) => (a.app === 'claude' && a.kind === 'install' ? [a] : []));
      const forRoot = (r: string) => installs.filter((a) => a.scope === 'user' || a.root === r).map((a) => a.key);
      mac = { ...mac, claude: { ...c, installedFor: (k, r) => c.installedFor(k, r) || forRoot(r).includes(k), installedKeys: (r) => [...c.installedKeys(r), ...(c.userScope ? [] : forRoot(r))] } };
    } else if (first.actions.length && !DRY) {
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
    // The list as it is shared, a part-of-keel entry included: every reader compares the two (--if-changed, the daemon,
    // the SessionStart hook), so leaving it out here would sync again on every look.
    updateProject(e.id, (entry) => {
      (entry as { keelPluginsApplied?: string[] }).keelPluginsApplied = [...p.list].sort();
    });
    return out(did.length ? 'applied' : 'unchanged', [], sw.turnsOff);
  } catch (err) {
    if (installing && !DRY) putBack();
    return out('failed', [(err as Error).message]);
  }
}

// ── installs for the whole user ("Step 7") ──

interface Move {
  installs: 'moving' | 'user';
  did: string[];
  problems: string[];
  notes: string[];
}

/** What the move is about: keel and the lists of the projects with a checkout here. */
function movePlan(entries: ProjectEntry[]) {
  const projects = entries.map(projectInput).filter((p) => p.roots.length);
  for (const p of projects) p.keep = [...new Set([...p.keep, ...p.list.flatMap((k) => masterPluginsOf(k.replace(/@.*$/, ''), k.replace(/^[^@]*@/, '')))])];
  const mac = macInput(null);
  const keep = projects.flatMap((p) => p.keep);
  const wanted = userKeys(projects, mac);
  return { projects, mac, keep, wanted, needed: wanted.keys.filter((k) => !claude.userRecord(k)) };
}

/** Why `keel setup claude-installs` changes nothing on this Mac, or null. */
function refusal(): string | null {
  if (!claude.present()) return 'Claude Code is not installed on this Mac';
  if (!ownCopy()) return "Keel doesn't run from its own copy on this Mac yet (an older updater would go on installing per checkout): keel update, then keel setup copies ensure";
  try {
    claude.userEnabled();
  } catch (err) {
    return (err as Error).message;
  }
  return claude.records() === null ? "Claude Code's installed_plugins.json can't be read" : null;
}
function ownCopy(): boolean {
  const keel = livePluginRoot('keel');
  return !!keel && runsFromCopy(keel);
}

/** Whether Claude Code has no record of a plugin Keel tracks (a first install, or Claude Code added later): no yes to ask for. */
function nothingInstalled(entries: ProjectEntry[]): boolean {
  if (process.env.KEEL_TRY === '1' || !entries.length || refusal()) return false;
  const listed = new Set(entries.flatMap((e) => projectInput(e).list));
  return !Object.entries(claude.records() ?? {}).some(([k, v]) => (k.endsWith(`@${KEEL_MARKET}`) || listed.has(k)) && ([] as unknown[]).concat(v ?? []).length > 0);
}

/** The move's first two steps: a copy of the files it changes, then the marker. */
function beginMove(): void {
  claude.userEnabled();
  const to = claude.backup();
  claude.setMarker('moving');
  say(`Claude Code: installs for the whole user from now (the files as they were: ${tilde(to)})`);
}

/** What the move would do, from this Mac's state. */
function moveLines(plan: ReturnType<typeof movePlan>): string[] {
  const lines = plan.needed.map((k) => `would: Claude Code: install ${k} for the user`);
  const may = [...new Set(plan.needed.flatMap((k) => mayTurnOn(k, plan.mac, plan.keep)))].sort();
  const on = claude.userEnabled();
  const off = may.filter((k) => on[k] !== true);
  const stay = may.filter((k) => on[k] === true);
  if (off.length) lines.push(`would: ~/.claude/settings.json: off for the user once installed: ${off.join(', ')}`);
  if (stay.length) lines.push(`stays on for the user (you switched it on there): ${stay.join(', ')}`);
  return lines;
}

/** Install for the user what has no such install yet, then say where this Mac is. `patient`: a failed set waits its turn. */
function moveInstalls(entries: ProjectEntry[], attempts: Record<string, Attempt>, patient: boolean): Move {
  const plan = movePlan(entries);
  const { wanted, needed, keep, projects } = plan;
  let mac = plan.mac;
  const did: string[] = [];
  const problems = new Map<string, string>();
  const stamp = listStamp(wanted.keys, {});
  const prev = attempts[MOVE];
  const now = Date.now();
  if (needed.length && patient && !mayTry(prev, stamp, now)) return { installs: 'moving', did, problems: prev?.problems ?? [], notes: wanted.notes };
  const done = (line: string) => {
    did.push(line);
    say(`  ${line}`);
  };
  const marketProblems = new Map<string, string>();
  if (needed.length) {
    const wantedMarkets = new Set(needed.map((k) => k.replace(/^[^@]*@/, '')));
    for (const p of projects) {
      const r = marketplaceActions(p, mac);
      for (const a of r.actions) {
        if (a.kind !== 'marketplace' || !wantedMarkets.has(a.market) || mac.claude?.markets.has(a.market)) continue;
        try {
          done(act(a));
          mac = macInput(null);
        } catch (err) {
          marketProblems.set(a.market, (err as Error).message);
        }
      }
    }
  }
  // Twice: an install can mark as a dependency a plugin an earlier one was asked for (`auto`).
  for (let pass = 0; pass < 2; pass++) {
    for (const key of needed) {
      if (problems.has(key) || claude.userRecord(key)) continue;
      const name = key.replace(/@.*$/, '');
      const market = key.replace(/^[^@]*@/, '');
      const here = () => !!mac.manifest(name, market) && (market !== KEEL_MARKET || mac.keelPlugins.has(name));
      if (!here()) {
        claude.refresh(market);
        mac = macInput(null);
      }
      if (!here()) {
        problems.set(key, marketProblems.get(market) ?? `${key}: its manifest isn't on this Mac, so what it needs can't be checked`);
        continue;
      }
      try {
        done(claude.install({ app: 'claude', kind: 'install', key, root: HOME, scope: 'user', mayOn: mayTurnOn(key, mac, keep) }));
      } catch (err) {
        problems.set(key, (err as Error).message);
      }
    }
  }
  const left = wanted.keys.filter((k) => !claude.userRecord(k));
  const why = left.map((k) => problems.get(k) ?? `${k}: still has no install for the user`);
  const installs = left.length ? 'moving' : 'user';
  if (claude.marker().installs !== installs) claude.setMarker(installs);
  if (needed.length) attempts[MOVE] = nextAttempt(prev, stamp, !left.length, now, why);
  else delete attempts[MOVE];
  return { installs, did, problems: why, notes: wanted.notes };
}

/** `apply --dev` on a Mac that has moved: install for the user, then on in that checkout. */
function devInstall(root: string, keys: string[]): number {
  const mac = macInput(null);
  for (const key of keys) {
    const mayOn = mayTurnOn(key, mac);
    say(claude.install({ app: 'claude', kind: 'install', key, root, scope: 'user', mayOn }));
    say(claude.switch({ app: 'claude', kind: 'switch', file: path.join(root, '.claude', 'settings.local.json'), set: Object.fromEntries(mayOn.map((k) => [k, true])) }));
  }
  return 0;
}

/** `keel doctor`'s checks about installs for the whole user, one TSV line each: id, level, ok, message, fix. */
function doctorLines(): string[] {
  const out: string[] = [];
  const check = (id: string, level: 'warn' | 'info', ok: boolean, message: string, fix = '') => out.push([id, level, ok ? 1 : 0, message.replace(/[\t\n]+/g, ' '), fix].join('\t'));
  if (!claude.present()) return out;
  const marker = claude.marker();
  if (marker.switchOff?.length) check('claude:installs:note', 'warn', false, `an interrupted install may have left these on for the whole user: ${marker.switchOff.join(', ')}`, 'keel setup sync');
  if (!marker.installs) {
    if (!refusal()) check('claude:installs', 'info', false, 'Claude Code installs Keel\'s plugins per checkout here; installed once for the whole user, a new project needs switches only', 'keel setup claude-installs');
    return out;
  }
  if (marker.installs === 'moving') {
    const why = readAttempts()[MOVE]?.problems?.[0];
    check('claude:installs', 'warn', false, `the move to installs for the whole user is not finished${why ? ` (last try: ${why})` : ''}`, 'keel setup claude-installs');
  } else check('claude:installs', 'info', true, 'Claude Code: Keel\'s plugins are installed once for the whole user and switched on per project');

  const listed = Object.values(readRegistry().projects).filter((e) => isObj(e.settings) && Array.isArray(e.settings.keelPlugins));
  // Every list, a checkout here or not: "no list names it".
  const projects = listed.map(projectInput);
  const mac = macInput(null);
  const keep = projects.flatMap((p) => p.keep);
  const never = new Set(['keel-master', ...keep, ...listed.flatMap((e) => projectInput(e).list.flatMap((k) => masterPluginsOf(k.replace(/@.*$/, ''), k.replace(/^[^@]*@/, ''))))]);
  const named = new Set(userKeys(projects, mac).keys.flatMap((k) => mayTurnOn(k, mac, keep)));
  const records = claude.records() ?? {};
  const entries = (key: string) => ([] as unknown[]).concat(records[key] ?? []).filter(isObj);
  const tracked = (key: string) =>
    !never.has(key.replace(/@.*$/, '')) &&
    (key.endsWith(`@${KEEL_MARKET}`) || entries(key).some((e) => typeof e.installPath === 'string' && dependsOnKeel(json(path.join(e.installPath, '.claude-plugin', 'plugin.json')))) || named.has(key));
  let on: Record<string, unknown> = {};
  try {
    on = claude.userEnabled();
  } catch (err) {
    check('claude:settings', 'warn', false, (err as Error).message, 'fix that file');
    return out;
  }
  const byPerson = Object.keys(on).filter((k) => on[k] === true && tracked(k) && !marker.switchOff?.includes(k)).sort();
  if (byPerson.length) check('claude:user-on', 'info', true, `on for the whole user by your own switch, so on in every folder (Keel leaves them on): ${byPerson.join(', ')}`);
  for (const key of Object.keys(records).sort()) {
    if (named.has(key) || on[key] === true || !tracked(key) || !entries(key).some((e) => e.scope === 'user')) continue;
    check(`claude:unlisted:${key}`, 'info', false, `${key} is installed for the whole user and no project's list names it`, `claude plugin uninstall ${key} --scope user --keep-data`);
  }
  return out;
}

function finishNote(): boolean {
  if (!claude.present()) return true;
  try {
    const keys = claude.finishNote();
    if (keys.length) say(`Claude Code: ~/.claude/settings.json: put back what an interrupted install switched on: ${keys.join(', ')} off`);
    return true;
  } catch (err) {
    say(`keel setup sync: what an interrupted install switched on was not put back: ${(err as Error).message}`);
    return false;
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

function status(): number {
  const attempts = readAttempts();
  const hasClaude = claude.present();
  const projects = Object.values(readRegistry().projects)
    .map((e) => ({ e, roots: (e.roots ?? []).map((r) => expandStored(r, HOME)).filter((r) => existsSync(r)).map(real) }))
    .filter(({ roots }) => roots.length)
    .map(({ e, roots }) => {
      const list = isObj(e.settings) && Array.isArray(e.settings.keelPlugins) ? e.settings.keelPlugins.filter((x): x is string => typeof x === 'string') : null;
      const tried = attempts[e.id];
      return {
        id: e.id,
        name: e.name,
        list,
        applied: (e as { keelPluginsApplied?: unknown }).keelPluginsApplied,
        ...(tried && !tried.ok ? { failed: tried } : {}),
        claude: hasClaude ? roots.map((r) => (key: string) => claude.status(key, r)) : [],
      };
    });
  const inCodex = codex.present() ? codex.status() : 'absent';
  const s = pluginStatus(projects, { claude: hasClaude, codex: inCodex, apps: appsOf });
  if (process.env.KEEL_TRY !== '1') addExternal(s, hasClaude, inCodex === 'absent' || !inCodex?.setUp ? null : inCodex);
  s.setup = setupDone();
  if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: 'ok', ...s })}\n`);
  else for (const line of statusLines(s)) say(line);
  return 0;
}

/** The rows of what isn't Keel's (lib/external.ts). */
function addExternal(s: PluginStatus, hasClaude: boolean, inCodex: CodexStatus | null): void {
  const here = projectsHere(Object.values(readRegistry().projects));
  const state = readState();
  const apps = { claude: hasClaude, codex: !!inCodex };
  const tools = toolsOf(here).map((t) => ({ t, row: toolRow(t, toolState(t), toolChoice(t.id), state.tools[t.id], inCodex, apps) }));
  for (const p of s.projects) {
    const mine = here.find((x) => x.id === p.id);
    if (!mine) continue;
    p.external = [
      ...tools.filter(({ t }) => t.projects.includes(mine)).map(({ row }) => row),
      ...mine.plugins.map((x) => pluginRow(x, p.id, state, hasClaude ? mine.roots.map((r) => claude.status(x.key, r)) : null, inCodex)),
    ];
  }
}

function main(): number {
  if (args.includes('--status')) {
    if (args.every((a) => a === '--status' || a === '--json')) return status();
    process.stderr.write('usage: keel setup sync --status [--json]\n');
    return 2;
  }
  if (args[0] === '--finish-note') return finishNote() ? 0 : 1;
  if (args[0] === '--doctor') {
    for (const line of doctorLines()) process.stdout.write(`${line}\n`);
    return 0;
  }
  if (args[0] === '--dev-install') return args.length > 2 ? devInstall(real(args[1]), args.slice(2)) : 2;
  const move = flag('--claude-installs');
  const ifChanged = flag('--if-changed');
  const patient = ifChanged || flag('--auto');
  const only = opt('--project');
  for (const a of args) {
    if (!['--json', '--if-changed', '--auto', '--dry-run', '--project', '--claude-installs'].includes(a) && a !== only) {
      process.stderr.write(`keel setup sync: unknown option ${a} (usage: keel setup sync [--project <id|folder>] [--if-changed] [--auto] [--dry-run] [--json])\n`);
      return 2;
    }
  }
  // Before anything else: a note from a stopped run.
  if (!DRY) finishNote();
  const reg = readRegistry();
  const listed = Object.values(reg.projects).filter((e) => isObj(e.settings) && Array.isArray(e.settings.keelPlugins));
  const attempts = readAttempts();
  const here = listed.filter((e) => projectInput(e).roots.length);
  let moved: Move | null = null;
  if (move) {
    const why = refusal();
    if (why) {
      say(`keel setup claude-installs: ${why}. Nothing was changed.`);
      if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: 'refused', reason: why, projects: [] })}\n`);
      return 1;
    }
  }
  if (DRY && claude.present() && (move || claude.marker().installs)) {
    const plan = movePlan(here);
    if (move && claude.marker().installs === 'user' && !plan.needed.length) {
      say('Claude Code already has every plugin installed for the whole user: nothing to do.');
      if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: 'ok', claude: { installs: 'user', did: [], problems: [], notes: plan.wanted.notes }, projects: [] })}\n`);
      return 4;
    }
    const lines = moveLines(plan);
    say('Claude Code: keel and each listed plugin installed once for the whole user, switched off there; each project switches its own on');
    for (const l of lines) say(`  ${l}`);
    for (const n of plan.wanted.notes) say(`  note: ${n}`);
    moved = { installs: claude.marker().installs ?? 'moving', did: lines, problems: [], notes: plan.wanted.notes };
    planned = new Set(plan.needed);
  } else if (!DRY && claude.present()) {
    if (move) {
      if (claude.marker().installs !== 'user' || movePlan(here).needed.length) beginMove();
    } else if (!claude.marker().installs && nothingInstalled(here)) beginMove();
    if (claude.marker().installs) {
      try {
        moved = moveInstalls(here, attempts, patient && !move);
      } catch (err) {
        moved = { installs: 'moving', did: [], problems: [(err as Error).message], notes: [] };
      }
      for (const p of moved.problems) say(`  Claude Code: not installed for the user: ${p}`);
      for (const n of moved.notes) say(`  note: ${n}`);
      if (moved.installs === 'moving') say('  the move to installs for the whole user is not finished: the next keel setup sync tries again');
    }
  }
  let entries = listed;
  if (only) {
    const want = existsSync(only) ? real(path.resolve(only)) : null;
    entries = entries.filter((e) => e.id === only || (want && (e.roots ?? []).some((r) => {
      const root = real(expandStored(r, HOME));
      return want === root || want.startsWith(`${root}/`);
    })));
  }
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
  // Installing is the list's; an update isn't, and one that waited for an open session has no other moment.
  if (!DRY && !ifChanged && codex.present() && out.some((o) => o.state === 'applied' || o.state === 'unchanged') && entries.some((e) => projectInput(e).list.some((k) => !k.endsWith(`@${KEEL_MARKET}`)))) {
    for (const line of codex.level()) say(`  ${line}`);
  }
  if (!DRY && (moved || out.some((o) => o.state !== 'waiting'))) try {
    writeAttempts(attempts);
  } catch (err) {
    say(`keel setup sync: the attempts file was not written: ${(err as Error).message}`);
  }
  // A move still going fails only the command that asked for it: a project's own install failing fails its project.
  const bad = out.some((o) => o.state === 'failed' || o.state === 'conflict') || (move && !DRY && moved?.installs === 'moving');
  if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: bad && !(move && DRY) ? 'failed' : 'ok', ...(moved ? { claude: moved } : {}), projects: out })}\n`);
  else if (!out.length && !moved?.did.length) say(only ? 'Nothing to do for that project.' : 'No project has a shared plugin list to apply.');
  // A dry run of the move: 1 means refused (above), never a project's conflict.
  return bad && !(move && DRY) ? 1 : 0;
}

try {
  process.exit(main());
} catch (err) {
  process.stderr.write(`keel setup sync: ${(err as Error).message}\n`);
  if (JSON_OUT) process.stdout.write(`${JSON.stringify({ state: 'failed', reason: (err as Error).message, projects: [] })}\n`);
  process.exit(1);
}
