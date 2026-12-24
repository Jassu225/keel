/**
 * keel setup external: the plugins and programs that aren't Keel's, in every app here (lib/external.ts).
 *
 *   external-plugins.ts [--auto]               bring this Mac in line (`keel setup sync` runs it after itself)
 *   external-plugins.ts update                 the same, with every update now instead of once a day
 *   external-plugins.ts question <program>     what a yes to it covers
 *   external-plugins.ts yes <program>          remembers that yes (keel-setup asked; needs no lock)
 *   external-plugins.ts install <program>      does what the yes covers
 *   external-plugins.ts updates <program> on|off   whether Keel updates it on this Mac
 *   external-plugins.ts pending                the programs that wait for a yes: id, title (TSV)
 *   external-plugins.ts --doctor               `keel doctor`'s checks, as TSV
 *
 * Run under update.lock. One that fails is said, remembered for the Plugins table and tried again later (15 min
 * doubling to 6 h with --auto); it never holds up another one, Keel's own list or a session. Updates once a day.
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
import { type HereProject, type Tool, lacks, mayUpdate, needsInstall, needsYes, projectsHere, readState, runTool, setToolChoice, toolChoice, toolState, toolsOf, writeState } from './lib/external.js';
import { cloneUrl, marketplaceArg, repoKey } from './lib/market-source.mjs';
import { KEEL_MARKET, dependsOnKeel } from './lib/plugin-list-edit.js';
import { type Attempt, mayTry, nextAttempt } from './lib/plugin-sync-plan.js';
import { readRegistry } from './lib/project.js';
import { tail } from './lib/apps/text.js';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME || homedir();
const DAY_MS = 24 * 60 * 60_000;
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
/** `update`: the person asks for it now. */
let updateNow = false;
const updateDue = (slot: { checkedAt?: number }) => updateNow || Date.now() - (slot.checkedAt ?? 0) > DAY_MS;

/** Runs `work` unless its last failure's wait isn't over, and remembers how it went. `what`: a change of it starts over. */
function attempt(slot: { attempt?: Attempt; enable?: Attempt; update?: Attempt }, what: string, auto: boolean, title: string, work: () => string[], as: 'attempt' | 'enable' | 'update' = 'attempt'): boolean {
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
  let st = toolState(tool);
  if (!st) {
    attempt(slot, 'status', auto, tool.title, () => ['its status could not be read']);
    return;
  }
  const run = (verb: 'install' | 'enable' | 'update') => () => {
    const r = runTool(tool, verb, TOOL_TIMEOUT);
    return r.status === 0 ? [] : [`${verb}: ${tail(r) || `exit ${r.status}`}`];
  };
  // First, whatever else is missing: an app that has it gets it on in every project.
  if (st.version && (st.claude === 'off' || st.codex === 'off')) {
    if (attempt(slot, 'enable', auto, tool.title, run('enable'), 'enable')) say(`  ${tool.title}: on in every project here`);
    st = toolState(tool) ?? st;
  } else delete slot.enable;
  const now = st;
  const needs = needsInstall(st);
  if (needsYes(choice, st)) {
    const what = !st.version ? 'not installed' : needs ? [...new Set((['claude', 'codex'] as const).filter((a) => now[a] === 'missing').map((a) => lacks(now, a)))].join(', ') : 'Keel does not update it';
    say(`  ${tool.title}: ${what}. It waits for your yes: keel setup external install ${tool.id}`);
  }
  if (!needs) delete slot.attempt; // put right, by hand or by an earlier run
  else if (choice.yes) {
    // The program is here and its installer keeps leaving something out: once a day is enough.
    const stuck = auto && !!st.version && !!slot.attempt && !slot.attempt.ok && slot.attempt.failures >= 3 && Date.now() - slot.attempt.at < DAY_MS;
    if (!stuck && attempt(slot, 'install', auto, tool.title, run('install'))) {
      if (!st.version) slot.checkedAt = Date.now();
      say(`  ${tool.title}: ${toolState(tool)?.version ?? '?'} installed and set up`);
    }
  }
  if (!st.version) return;
  // Its own slot: a failed update must not keep it from being switched on, nor the other way round.
  if (mayUpdate(choice) && updateDue(slot)) {
    if (attempt(slot, 'update', auto, tool.title, run('update'), 'update')) {
      slot.checkedAt = Date.now();
      const newest = toolState(tool)?.version;
      if (newest !== st.version) say(`  ${tool.title}: ${st.version} → ${newest ?? '?'}`);
    }
  }
}

// ── plugins from a repository ──

/** What this Mac's copy of its marketplace says of a plugin: its entry in the list, and its manifest when its files are there. */
function manifests(key: string): unknown[] {
  const dir = claude.marketDir(marketOf(key));
  const list = dir ? (json(path.join(dir, '.claude-plugin', 'marketplace.json')) as { plugins?: unknown } | null)?.plugins : null;
  const entry = (Array.isArray(list) ? list : []).find((p) => isObj(p) && p.name === key.replace(/@.*$/, '')) as Record<string, unknown> | undefined;
  return [entry, dir && typeof entry?.source === 'string' ? json(path.join(dir, entry.source, '.claude-plugin', 'plugin.json')) : null];
}

/** A plugin and what Claude Code switches on with it (its dependencies), from this Mac's copy of its marketplace. */
function withNeeds(key: string): string[] {
  const seen = new Set<string>();
  const queue = [key];
  for (let k = queue.shift(); k !== undefined; k = queue.shift()) {
    if (seen.has(k)) continue;
    seen.add(k);
    for (const from of manifests(k)) {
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

/** Whether it builds on keel: as its marketplace has it, else (its files can be in another repository) as it is installed. */
function onKeel(key: string): boolean {
  if (manifests(key).some(dependsOnKeel)) return true;
  const all = claude.records()?.[key];
  return (Array.isArray(all) ? all : []).some((e) => isObj(e) && typeof e.installPath === 'string' && dependsOnKeel(json(path.join(e.installPath, '.claude-plugin', 'plugin.json'))));
}

function refuse(slot: { refused?: string }, key: string): Error {
  slot.refused = `it builds on Keel, so it belongs on Keel's own list: keel project plugins remove ${key}, then add it again`;
  return new Error(slot.refused);
}

const localFile = (root: string) => path.join(root, '.claude', 'settings.local.json');

function applyPlugins(projects: HereProject[], auto: boolean): void {
  const onIn = (root: string) => claude.loaded([])?.enabled(localFile(root)) ?? {};
  /** What Keel switched on in a checkout, and so switches off again. */
  const ownedIn = (p: HereProject, root: string): string[] => state.applied[p.id]?.roots?.[root] ?? [];
  const own = (p: HereProject, root: string, keys: string[]) => {
    const a = (state.applied[p.id] ??= { codex: [] });
    (a.roots ??= {})[root] = [...new Set([...ownedIn(p, root), ...keys])].sort();
  };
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
  const ready = new Map<string, { claude: Map<string, Set<string>>; codex: Set<string> }>(projects.map((p) => [p.id, { claude: new Map(p.roots.map((r) => [r, new Set<string>()])), codex: new Set() }]));

  for (const [key, w] of wanted) {
    const slot = (state.plugins[key] ??= {});
    const due = w.updates && updateDue(slot);
    const mine = w.projects.flatMap((p) => p.roots);
    const lacks = () => mine.filter((r) => !claude.loaded([])!.installedFor(key, r));
    const work = () => {
      const problems: string[] = [];
      delete slot.refused;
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
          if (onKeel(key)) throw refuse(slot, key);
          const lacking = lacks();
          // An install switches on the plugin and what it needs. Noted before it: a run that stops half way, or fails
          // in another checkout, still knows what to switch off. What was on already is the person's.
          slot.needs = withNeeds(key).filter((k) => k !== key);
          for (const p of w.projects) for (const r of p.roots.filter((x) => lacking.includes(x))) own(p, r, [key, ...slot.needs].filter((k) => !keels(p, k) && onIn(r)[k] !== true));
          writeState(state);
          for (const root of user ? lacking.slice(0, 1) : lacking) say(`  ${claude.install({ app: 'claude', kind: 'install', key, root, ...(user ? { scope: 'user', mayOn: withNeeds(key) } : {}) })}`);
          if (onKeel(key)) throw refuse(slot, key);
          if (due && !lacking.length) {
            claude.refresh(marketOf(key));
            for (const line of claude.update(key, mine)) say(`  ${line}`);
          }
        });
      }
      if (inCodex && !slot.refused) {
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
    if (slot.refused) continue; // Keel's own list decides on it
    for (const p of w.projects) {
      const on = ready.get(p.id)!;
      const has = hasClaude ? p.roots.filter((r) => claude.loaded([])!.installedFor(key, r)) : [];
      if (has.length) slot.needs = withNeeds(key).filter((k) => k !== key);
      for (const r of has) for (const k of [key, ...(slot.needs ?? [])]) if (!keels(p, k)) on.claude.get(r)!.add(k);
      if (inCodex && slot.codex && codexHas(slot.codex)) on.codex.add(slot.codex);
    }
  }

  for (const p of projects) {
    const on = ready.get(p.id)!;
    const wasCodex = state.applied[p.id]?.codex ?? [];
    const listed = new Set(p.plugins.filter((x) => !state.plugins[x.key]?.refused).flatMap((x) => [x.key, ...(state.plugins[x.key]?.needs ?? [])]));
    const listedCodex = new Set(p.plugins.map((x) => state.plugins[x.key]?.codex).filter(Boolean));
    // Off: what Keel switched on for one no longer listed. One that only failed just now stays as it is, with what it needs.
    const goneCodex = wasCodex.filter((k) => !on.codex.has(k) && !listedCodex.has(k));
    if (hasClaude) {
      for (const root of p.roots) {
        const file = localFile(root);
        const now = onIn(root);
        const here = on.claude.get(root)!;
        const was = ownedIn(p, root);
        const gone = was.filter((k) => !here.has(k) && !listed.has(k) && !keels(p, k));
        const set: Record<string, boolean | null> = {};
        for (const k of here) if (now[k] !== true) set[k] = true;
        // What one needs that was on already is the person's: never switched off with it.
        const mine = [...here].filter((k) => now[k] !== true || p.plugins.some((x) => x.key === k));
        const kept = [...new Set([...was.filter((k) => !gone.includes(k) && !keels(p, k)), ...mine])].sort();
        const a = (state.applied[p.id] ??= { codex: [] });
        if (kept.length) (a.roots ??= {})[root] = kept;
        else delete a.roots?.[root];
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
    const roots = state.applied[p.id]?.roots;
    const inCodexNow = inCodex ? [...new Set([...wasCodex.filter((k) => !goneCodex.includes(k)), ...on.codex])].sort() : wasCodex;
    if (inCodexNow.length || Object.keys(roots ?? {}).length) state.applied[p.id] = { ...(roots ? { roots } : {}), codex: inCodexNow };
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
    const slot = state.tools[t.id];
    const failed = [slot?.attempt, slot?.enable, slot?.update].find((a) => a && !a.ok);
    const why = failed?.problems?.[0];
    if (!st?.version) return line(`external:${t.id}`, 'warn', false, `${t.title} is not installed, and Keel needs it${why ? ` (last try: ${why})` : ''}`, `keel setup external install ${t.id}`);
    const off = (['claude', 'codex'] as const).filter((a) => st[a] && st[a] !== 'ok');
    if (off.length || why) return line(`external:${t.id}`, 'warn', false, `${t.title} ${st.version}${off.length ? `: ${off.map((a) => `${a === 'claude' ? 'Claude Code' : 'Codex'}: ${st[a] === 'off' ? 'off in a project here' : lacks(st, a)}`).join('; ')}` : ''}${why ? ` (last try: ${why})` : ''}`, `keel setup external${needsInstall(st) ? ` install ${t.id}` : ''}`);
    if (needsYes(toolChoice(t.id), st)) return line(`external:${t.id}`, 'warn', false, `${t.title} ${st.version} is on, but Keel does not update it until you agree`, `keel setup external install ${t.id}  (or: keel setup external updates ${t.id} off)`);
    return line(`external:${t.id}`, 'info', true, `${t.title} ${st.version}, on in every app and Keel project here`);
  });
  for (const [key, s] of Object.entries(state.plugins)) if (s.attempt && !s.attempt.ok) out.push(line(`external:${key}`, 'warn', false, `${key}: ${s.attempt.problems?.[0] ?? 'the last try failed'}`, 'keel setup external'));
  return out;
}

/** How it stands now, for a person who ran it: a run with nothing to change must not end without a word. */
function sayResult(tools: Tool[]): void {
  for (const l of doctorLines(tools)) {
    const [, , ok, text, fix] = l.split('\t');
    say(ok === '1' ? `✓ ${text}` : `✗ ${text}${fix ? `\n  → ${fix}` : ''}`);
  }
  const fine = Object.entries(state.plugins).filter(([, s]) => s.attempt?.ok).map(([key]) => key);
  if (fine.length) say(`✓ ${fine.join(', ')}: nothing left to do`);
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
      const st = toolState(t);
      if (st && needsYes(toolChoice(t.id), st)) say(`${t.id}\t${t.title}`);
    }
    return 0;
  }
  if (verb === 'install' || verb === 'updates' || verb === 'yes' || verb === 'question') {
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
    if (verb === 'question') {
      say(`${tool.title}: ${tool.does ?? 'run its own installer (from its makers’ site), keep it on in every app here'}, and keep it updated?`);
      return 0;
    }
    if (!toolChoice(tool.id).yes) setToolChoice(tool.id, { yes: new Date().toISOString() });
    if (verb === 'yes') return 0;
    say(`${tool.title}: checking what is missing, and for an update. This can take a few minutes.`);
    applyTool(tool, false);
    writeState(state);
    sayResult([tool]);
    const last = state.tools[tool.id];
    return last?.attempt?.ok === false || last?.enable?.ok === false ? 1 : 0;
  }
  if (verb === 'update' && args.length === 1) updateNow = true;
  else if (args.some((a) => a !== '--auto')) return 2;
  if (!projects.length) return 0;
  const auto = args.includes('--auto');
  for (const t of tools) applyTool(t, auto);
  try {
    applyPlugins(projects, auto);
  } finally {
    writeState(state);
  }
  if (!auto) sayResult(tools);
  return [...tools.map((t) => state.tools[t.id]), ...Object.values(state.plugins)].some((s) => s?.attempt?.ok === false || (s && 'enable' in s && s.enable?.ok === false)) ? 1 : 0;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (err) {
  process.stderr.write(`keel setup external: ${(err as Error).message}\n`);
  process.exit(1);
}
