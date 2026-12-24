/**
 * keel setup external: the plugins and programs that aren't Keel's, in every app here (lib/external.ts).
 *
 *   external-plugins.ts [--auto]               bring this Mac in line (`keel setup sync` runs it after itself)
 *   external-plugins.ts install <program>      its installer, after the person's yes (keel-setup asked)
 *   external-plugins.ts updates <program> on|off   whether Keel updates it on this Mac
 *   external-plugins.ts pending                the programs whose installer waits for a yes: id, title (TSV)
 *   external-plugins.ts --doctor               `keel doctor`'s checks, as TSV
 *
 * Run under update.lock. One that fails is said, remembered for the Plugins table and tried again later (15 min
 * doubling to 6 h with --auto); it never holds up another one, Keel's own list or a session. Updates every 6 h.
 * Nothing is ever uninstalled: one taken off a project's list is switched off there.
 */
import { spawnSync } from 'child_process';
import { homedir } from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { claudeApp, json, writeSwitches } from './lib/apps/claude.js';
import { codexApp } from './lib/apps/codex.js';
import { appsPresent } from './lib/apps.mjs';
import { readRepo } from './lib/external-repo.js';
import { type HereProject, type Tool, needsInstall, projectsHere, readState, runTool, setToolChoice, toolChoice, toolState, toolsOf, writeState } from './lib/external.js';
import { cloneUrl, marketplaceArg, repoKey } from './lib/market-source.mjs';
import { KEEL_MARKET, dependsOnKeel } from './lib/plugin-list-edit.js';
import { type Attempt, mayTry, nextAttempt } from './lib/plugin-sync-plan.js';
import { readRegistry } from './lib/project.js';
import { tail } from './lib/apps/text.js';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || homedir();
const UPDATE_MS = 6 * 60 * 60_000;
const TIMEOUT = 180_000;
/** A program's installer may download a few hundred MB. */
const TOOL_TIMEOUT = 8 * 60_000;
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' };

const say = (line: string) => process.stdout.write(`${line}\n`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const marketOf = (key: string) => key.replace(/^[^@]*@/, '');
const claude = claudeApp(HOME, ENV, TIMEOUT);
const codex = codexApp(SCRIPTS, ENV, TIMEOUT);
const state = readState();

/** Runs `work` unless its last failure's wait isn't over, and remembers how it went. `what`: a change of it starts over. */
function attempt(slot: { attempt?: Attempt; update?: Attempt }, what: string, auto: boolean, title: string, work: () => string[], as: 'attempt' | 'update' = 'attempt'): boolean {
  const now = Date.now();
  const last = slot[as];
  if (auto && !mayTry(last, what, now)) return false;
  // Written first: a run that is killed (keel-board's daemon gives one 15 min) waits its turn like a failed one.
  slot[as] = nextAttempt(last, what, false, now, ['the last try was stopped, or still runs']);
  writeState(state);
  let problems: string[];
  try {
    problems = work();
  } catch (err) {
    problems = [(err as Error).message];
  }
  slot[as] = nextAttempt(last, what, !problems.length, now, problems);
  writeState(state);
  for (const p of problems) say(`  ${title}: ${p}`);
  return !problems.length;
}

// ── programs with their own installer ──

function applyTool(tool: Tool, auto: boolean): void {
  const slot = (state.tools[tool.id] ??= {});
  const choice = toolChoice(tool.id);
  const st = toolState(tool);
  if (!st) {
    attempt(slot, 'status', auto, tool.title, () => ['its status could not be read']);
    return;
  }
  const run = (verb: 'install' | 'enable' | 'update') => () => {
    const r = runTool(tool, verb, TOOL_TIMEOUT);
    return r.status === 0 ? [] : [`${verb}: ${tail(r) || `exit ${r.status}`}`];
  };
  const needs = needsInstall(st);
  if (needs && !choice.yes) say(`  ${tool.title}: ${st.version ? 'not set up in every app here' : 'not installed'}. Its installer waits for your yes: keel setup external install ${tool.id}`);
  if (needs && choice.yes) {
    // The program is here and its installer keeps leaving an app out: no more downloads until someone asks again.
    const stuck = auto && !!st.version && slot.attempt?.stamp === 'install' && !slot.attempt.ok && slot.attempt.failures >= 3;
    if (!stuck && attempt(slot, 'install', auto, tool.title, run('install'))) {
      slot.checkedAt = Date.now();
      say(`  ${tool.title}: ${toolState(tool)?.version ?? '?'} installed`);
    }
  } else if (st.claude === 'off' || st.codex === 'off') {
    if (attempt(slot, 'enable', auto, tool.title, run('enable'))) say(`  ${tool.title}: on in every project here`);
  } else delete slot.attempt; // put right, by hand or by an earlier run
  if (!st.version) return;
  // Its own slot: a failed update must not keep it from being switched on, nor the other way round.
  if (choice.updates !== false && Date.now() - (slot.checkedAt ?? 0) > UPDATE_MS) {
    if (attempt(slot, 'update', auto, tool.title, run('update'), 'update')) {
      slot.checkedAt = Date.now();
      const now = toolState(tool)?.version;
      if (now !== st.version) say(`  ${tool.title}: ${st.version} → ${now ?? '?'}`);
    }
  }
}

// ── plugins from a repository ──

/** A plugin and what Claude Code switches on with it (its dependencies), from this Mac's copy of its marketplace. */
function withNeeds(key: string): string[] {
  const seen = new Set<string>();
  const queue = [key];
  for (let k = queue.shift(); k !== undefined; k = queue.shift()) {
    if (seen.has(k)) continue;
    seen.add(k);
    const dir = claude.marketDir(marketOf(k));
    const list = dir ? (json(path.join(dir, '.claude-plugin', 'marketplace.json')) as { plugins?: unknown } | null)?.plugins : null;
    const entry = (Array.isArray(list) ? list : []).find((p) => isObj(p) && p.name === k.replace(/@.*$/, '')) as Record<string, unknown> | undefined;
    const manifest = dir && typeof entry?.source === 'string' ? json(path.join(dir, entry.source, '.claude-plugin', 'plugin.json')) : null;
    for (const from of [entry, manifest]) {
      const deps = isObj(from) && Array.isArray(from.dependencies) ? from.dependencies : [];
      for (const d of deps) if (typeof d === 'string') queue.push(d.includes('@') ? d : `${d}@${marketOf(k)}`);
    }
  }
  return [...seen];
}

/** Claude Code's marketplace for a plugin; throws when that name is another repository's here. A folder of the person's own under it stays. */
function claudeMarket(key: string, from: Record<string, unknown>): void {
  const market = marketOf(key);
  const known = claude.knownSource(market);
  if (!known) return void claude.marketplace!({ app: 'claude', kind: 'marketplace', market, source: marketplaceArg(from)! });
  const url = cloneUrl(known);
  if (url && repoKey(url) !== repoKey(cloneUrl(from)!)) throw new Error(`Claude Code's marketplace ${market} is ${url} on this Mac, not ${cloneUrl(from)}`);
}

/** Whether Claude Code's installed copy builds on keel, which its repository's list may not show (its files can be in another one). */
function onKeel(key: string): boolean {
  const all = claude.records()?.[key];
  return (Array.isArray(all) ? all : []).some((e) => isObj(e) && typeof e.installPath === 'string' && dependsOnKeel(json(path.join(e.installPath, '.claude-plugin', 'plugin.json'))));
}

const localFile = (root: string) => path.join(root, '.claude', 'settings.local.json');

function applyPlugins(projects: HereProject[], auto: boolean): void {
  /** What each checkout had on before this run: an install switches on what a plugin needs too. */
  const before = new Map(projects.flatMap((p) => p.roots.map((r) => [r, claude.loaded([])?.enabled(localFile(r)) ?? {}] as const)));
  const roots = projects.flatMap((p) => p.roots);
  const hasClaude = claude.present();
  const dirs = roots.flatMap((r) => [r, ...worktreesOf(r)]);
  const inCodex = codex.present() ? codex.loaded(dirs) : null;
  const wanted = new Map<string, { from: Record<string, unknown>; updates: boolean; projects: HereProject[] }>();
  for (const p of projects) {
    for (const x of p.plugins) {
      const w = wanted.get(x.key) ?? { from: x.from, updates: true, projects: [] };
      wanted.set(x.key, { ...w, updates: w.updates && x.updates, projects: [...w.projects, p] });
    }
  }
  for (const key of Object.keys(state.plugins)) if (!wanted.has(key)) delete state.plugins[key];
  /** What can be switched on, by project. */
  const ready = new Map<string, { claude: Set<string>; codex: Set<string> }>(projects.map((p) => [p.id, { claude: new Set(), codex: new Set() }]));

  for (const [key, w] of wanted) {
    const slot = (state.plugins[key] ??= {});
    const due = w.updates && Date.now() - (slot.checkedAt ?? 0) > UPDATE_MS;
    const mine = w.projects.flatMap((p) => p.roots);
    const lacks = () => mine.filter((r) => !claude.loaded([])!.installedFor(key, r));
    const work = () => {
      const problems: string[] = [];
      const part = (f: () => void) => {
        try {
          f();
        } catch (err) {
          problems.push((err as Error).message);
        }
      };
      if (hasClaude) {
        part(() => {
          const user = !!claude.loaded([])!.userScope;
          claudeMarket(key, w.from);
          const lacking = lacks();
          for (const root of user ? lacking.slice(0, 1) : lacking) say(`  ${claude.install({ app: 'claude', kind: 'install', key, root, ...(user ? { scope: 'user', mayOn: withNeeds(key) } : {}) })}`);
          if (onKeel(key)) throw new Error(`it builds on Keel, so it belongs on Keel's own list: keel project plugins remove ${key}, then add it with --from`);
          if (due && !lacking.length) {
            claude.refresh(marketOf(key));
            for (const line of claude.update(key, mine)) say(`  ${line}`);
          }
        });
      }
      if (inCodex) {
        part(() => {
          let rev = slot.codexRev;
          if (slot.codex === undefined || due) {
            const repo = readRepo(w.from, key.replace(/@.*$/, ''));
            if ('problem' in repo) throw new Error(`${cloneUrl(w.from)}: ${repo.problem}`);
            slot.codex = repo.plugin?.key === key ? repo.plugin.codex : null;
            rev = repo.plugin?.rev;
          }
          if (!slot.codex) return;
          // Codex replaces its whole copy at an update, under the sessions that use it: only when there is something new.
          const r = codex.external(slot.codex, w.from, due && (!rev || rev !== slot.codexRev));
          if (r.held) slot.codexHeld = r.held;
          else {
            delete slot.codexHeld;
            slot.codexRev = rev;
          }
          if (r.did) say(`  Codex: ${slot.codex} ${r.did}`);
        });
      }
      return problems;
    };
    const missing = (hasClaude && lacks().length > 0) || (!!inCodex && (slot.codex === undefined || (!!slot.codex && !codexHas(slot.codex))));
    if (missing || due || (slot.attempt && !slot.attempt.ok)) {
      if (attempt(slot, `${cloneUrl(w.from)}`, auto, key, work) && due) slot.checkedAt = Date.now();
    }
    if (hasClaude && onKeel(key)) continue; // Keel's own list decides on it
    for (const p of w.projects) {
      const on = ready.get(p.id)!;
      if (hasClaude && p.roots.every((r) => claude.loaded([])!.installedFor(key, r))) {
        slot.needs = withNeeds(key).filter((k) => k !== key);
        for (const k of [key, ...slot.needs]) if (!keels(p, k)) on.claude.add(k);
      }
      if (inCodex && slot.codex && codexHas(slot.codex)) on.codex.add(slot.codex);
    }
  }

  for (const p of projects) {
    const on = ready.get(p.id)!;
    const was = state.applied[p.id] ?? { claude: [], codex: [] };
    const listed = new Set(p.plugins.flatMap((x) => [x.key, ...(state.plugins[x.key]?.needs ?? [])]));
    const listedCodex = new Set(p.plugins.map((x) => state.plugins[x.key]?.codex).filter(Boolean));
    // Off: what Keel switched on for one no longer listed. One that only failed just now stays as it is, with what it needs.
    const gone = was.claude.filter((k) => !on.claude.has(k) && !listed.has(k) && !keels(p, k));
    // What one needs that was on already is the person's: never switched off with it.
    const ours = (k: string) => was.claude.includes(k) || p.plugins.some((x) => x.key === k) || p.roots.some((r) => before.get(r)?.[k] !== true);
    const goneCodex = was.codex.filter((k) => !on.codex.has(k) && !listedCodex.has(k));
    if (hasClaude) {
      for (const root of p.roots) {
        const file = localFile(root);
        const now = claude.loaded([])!.enabled(file) ?? {};
        const set: Record<string, boolean | null> = {};
        for (const k of on.claude) if (now[k] !== true) set[k] = true;
        // The key goes, not `false`: one the person has on for the whole user stays on.
        for (const k of gone) if (now[k] === true) set[k] = null;
        if (!Object.keys(set).length) continue;
        writeSwitches(file, set);
        say(`  Claude Code: ${p.id}: ${Object.entries(set).map(([k, v]) => `${k} ${v ? 'on' : 'off'}`).join(', ')}`);
      }
    }
    if (inCodex) {
      const mineDirs = new Set(p.roots.flatMap((r) => [r, ...worktreesOf(r)]));
      for (const wt of inCodex.worktrees.filter((x) => mineDirs.has(x.dir))) {
        const set: Record<string, boolean> = {};
        for (const k of on.codex) if (wt.enabled[k] !== true) set[k] = true;
        for (const k of goneCodex) if (wt.enabled[k] === true) set[k] = false;
        if (Object.keys(set).length) say(`  ${codex.switch({ app: 'codex', kind: 'switch', dir: wt.dir, set })}`);
      }
    }
    const next = {
      claude: hasClaude ? [...new Set([...was.claude.filter((k) => !gone.includes(k) && !keels(p, k)), ...[...on.claude].filter(ours)])].sort() : was.claude,
      codex: inCodex ? [...new Set([...was.codex.filter((k) => !goneCodex.includes(k)), ...on.codex])].sort() : was.codex,
    };
    if (next.claude.length || next.codex.length) state.applied[p.id] = next;
    else delete state.applied[p.id];
  }
}
/** Keel's own list switches it, on and off. */
const keels = (p: HereProject, key: string) => marketOf(key) === KEEL_MARKET || p.keel.includes(key);
/** Asked of Codex once per plugin and run: `external` is cheap once it is there. */
const codexThere = new Map<string, boolean>();
function codexHas(id: string): boolean {
  if (!codexThere.get(id)) codexThere.set(id, codex.hasPlugin(id));
  return codexThere.get(id)!;
}
const trees = new Map<string, string[]>();
function worktreesOf(root: string): string[] {
  if (!trees.has(root)) {
    const r = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 30_000 });
    trees.set(root, r.status === 0 ? r.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).filter((d) => d !== root) : []);
  }
  return trees.get(root)!;
}

function doctorLines(tools: Tool[]): string[] {
  const line = (id: string, level: string, ok: boolean, text: string, fix = '') => [id, level, ok ? 1 : 0, text.replace(/[\t\n]+/g, ' '), fix].join('\t');
  const out = tools.map((t) => {
    const st = toolState(t);
    const failed = [state.tools[t.id]?.attempt, state.tools[t.id]?.update].find((a) => a && !a.ok);
    const why = failed?.problems?.[0];
    if (!st?.version) return line(`external:${t.id}`, 'warn', false, `${t.title} is not installed, and Keel needs it${why ? ` (last try: ${why})` : ''}`, `keel setup external install ${t.id}`);
    const off = (['claude', 'codex'] as const).filter((a) => st[a] && st[a] !== 'ok');
    if (off.length || why) return line(`external:${t.id}`, 'warn', false, `${t.title} ${st.version}${off.length ? ` is not on everywhere in ${off.map((a) => (a === 'claude' ? 'Claude Code' : 'Codex')).join(' and ')}` : ''}${why ? ` (last try: ${why})` : ''}`, `keel setup external${needsInstall(st) ? ` install ${t.id}` : ''}`);
    return line(`external:${t.id}`, 'info', true, `${t.title} ${st.version}, on in every app and Keel project here`);
  });
  for (const [key, s] of Object.entries(state.plugins)) if (s.attempt && !s.attempt.ok) out.push(line(`external:${key}`, 'warn', false, `${key}: ${s.attempt.problems?.[0] ?? 'the last try failed'}`, 'keel setup external'));
  return out;
}

function main(args: string[]): number {
  if (process.env.KEEL_TRY === '1') return 0; // a try shares the person's own apps
  const projects = projectsHere(Object.values(readRegistry().projects));
  const tools = appsPresent().length ? toolsOf(projects) : [];
  const [verb, id, value] = args;
  if (verb === '--doctor') {
    for (const l of doctorLines(tools)) say(l);
    return 0;
  }
  if (verb === 'pending') {
    for (const t of tools) {
      const st = toolChoice(t.id).yes ? null : toolState(t);
      if (st && needsInstall(st)) say(`${t.id}\t${t.title}`);
    }
    return 0;
  }
  if (verb === 'install' || verb === 'updates') {
    const tool = tools.find((t) => t.id === id);
    if (!tool) {
      process.stderr.write(`keel setup external: no program ${id ?? ''} (${tools.map((t) => t.id).join(', ') || 'none declared here'})\n`);
      return 2;
    }
    if (verb === 'updates') {
      if (value !== 'on' && value !== 'off') return 2;
      setToolChoice(tool.id, { updates: value === 'on' });
      say(`${tool.title}: Keel ${value === 'on' ? 'updates it' : 'does not update it any more'} on this Mac.`);
      return 0;
    }
    setToolChoice(tool.id, { yes: new Date().toISOString() });
    applyTool(tool, false);
    writeState(state);
    return state.tools[tool.id]?.attempt?.ok === false ? 1 : 0;
  }
  if (args.some((a) => a !== '--auto')) return 2;
  if (!projects.length) return 0;
  const auto = args.includes('--auto');
  for (const t of tools) applyTool(t, auto);
  try {
    applyPlugins(projects, auto);
  } finally {
    writeState(state);
  }
  return [...tools.map((t) => state.tools[t.id]), ...Object.values(state.plugins)].some((s) => s?.attempt?.ok === false) ? 1 : 0;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (err) {
  process.stderr.write(`keel setup external: ${(err as Error).message}\n`);
  process.exit(1);
}
