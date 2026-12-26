// lib/update.ts — the board's part of an update (src/update.ts is the entry:
// `keel board update`, README "Versioning"). `keel update` owns the update; this
// rebuilds the board from the new code and restarts what has to.
//
//   1. New code: `keel update --no-restart --json [--auto]` (Keel installed or its
//      own copy; the board has no steps of its own for those, so keel setup missing
//      → refused). A clone: only on `main` with no uncommitted changes to tracked
//      files (a safety check, not a setting). Exit 3 (another update holds keel
//      setup's lock) → "busy": nothing more is done; the state says so (not a
//      failure). --no-fetch: no step 1 (`keel update` runs this after it fetched;
//      this never asks `keel update` to restart, so neither calls the other back).
//   2. Rebuild: the new board folder's scripts/bootstrap.sh (the daemon copy).
//   3. Restart, only where board/ changed: `launchctl kickstart -k` the daemon (else
//      it reads the new version from build.json), then the board if it runs.
// The daemon starts it detached (its own session), so the restart can't kill it.
// Every outcome is written to <dataDir>/update-state.json; the daemon reads it
// and sends the notice.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { cacheRelative, cloneState, isMarketplaceCopy, pluginVersion, readBuildFile, type Git } from './build-info.js';
import { readDaemonStatus } from './daemon-status.js';
import { copyVersionDir, isKeelCopy, keelCopyRoot } from './keel-home.mjs';
import { compareSemver, type UpdateState } from './versioning.js';

export interface Step {
  label: string;
  cmd: string;
  args: string[];
  cwd: string;
  /** Run through the login shell (the user's PATH: where `claude` is). */
  login?: boolean;
  /** `keel update`: exit 3 → busy, JSON on stdout. */
  ksSetup?: boolean;
}

export type UpdatePlan =
  | { ok: true; mode: 'clone'; repo: string; steps: Step[] }
  | { ok: true; mode: 'marketplace'; marketplace: string; steps: Step[] }
  | { ok: true; mode: 'keel'; steps: Step[] }
  | { ok: false; reason: string };

/** The keel setup step: fetch every Keel plugin, never restart keel-board (this run does). */
export function ksSetupStep(ksSetup: string, cwd: string, auto: boolean): Step {
  return {
    label: 'keel update',
    cmd: ksSetup,
    args: ['update', '--no-restart', '--json', ...(auto ? ['--auto'] : [])],
    cwd,
    login: true,
    ksSetup: true,
  };
}

/** `<marketplace>` of an installed copy at ~/.claude/plugins/cache/<marketplace>/<plugin>/<version>. */
export function marketplaceOf(root: string, home = homedir()): string | null {
  const rel = cacheRelative(root, home);
  const first = rel?.split(sep)[0];
  return first ? first : null;
}

/** What `keel board update` would do here, or why it can't. */
export function planUpdate(opts: {
  pluginRoot: string | null;
  projectPath: string | null;
  git: Git;
  home?: string;
  /** keel's scripts/keel-setup (null/absent: not found). */
  ksSetup?: string | null;
  /** Pass --auto to keel setup (the daemon started this run). */
  auto?: boolean;
  /** No fetch: rebuild and restart only (keel setup already fetched). */
  noFetch?: boolean;
}): UpdatePlan {
  const root = opts.pluginRoot;
  if (!root) return { ok: false, reason: "the board's folder is unknown" };
  const auto = !!opts.auto;
  // Keel's own copy (decided before any git call) and Claude Code's: only `keel update` updates them.
  const keelCopy = isKeelCopy(root, opts.home ?? homedir());
  if (keelCopy || isMarketplaceCopy(root, opts.home)) {
    const m = keelCopy ? null : marketplaceOf(root, opts.home);
    if (!keelCopy && !m) return { ok: false, reason: `can't tell the marketplace of ${root}` };
    let steps: Step[] = [];
    if (!opts.noFetch) {
      if (!opts.ksSetup) return { ok: false, reason: 'keel setup was not found: an installed Keel is updated only by keel update' };
      steps = [ksSetupStep(opts.ksSetup, opts.projectPath && existsSync(opts.projectPath) ? opts.projectPath : root, auto)];
    }
    return m ? { ok: true, mode: 'marketplace', marketplace: m, steps } : { ok: true, mode: 'keel', steps };
  }
  const c = cloneState(root, opts.git);
  if (!c) return { ok: false, reason: `${root} is neither an installed plugin nor a git clone` };
  // Nothing is pulled: the branch and the tree don't matter (only a fetch could lose work).
  if (opts.noFetch) return { ok: true, mode: 'clone', repo: c.top, steps: [] };
  if (c.branch !== 'main') {
    return { ok: false, reason: c.branch ? `the clone is on branch ${c.branch}, not main` : 'the clone is not on a branch (detached HEAD)' };
  }
  if (c.dirty) return { ok: false, reason: 'the clone has uncommitted changes' };
  const step: Step = opts.ksSetup
    ? ksSetupStep(opts.ksSetup, c.top, auto)
    : { label: 'git pull', cmd: 'git', args: ['pull', '--ff-only'], cwd: c.top };
  return { ok: true, mode: 'clone', repo: c.top, steps: [step] };
}

/** The newest installed copy of a plugin in the marketplace cache (by its plugin.json version). */
export function newestCachedRoot(marketplace: string, plugin = 'keel', home = homedir()): string | null {
  const dir = join(home, '.claude', 'plugins', 'cache', marketplace, plugin);
  let best: { root: string; v: string } | null = null;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const n of names) {
    const root = join(dir, n);
    const v = pluginVersion(root);
    if (v && (!best || compareSemver(v, best.v) > 0)) best = { root, v };
  }
  return best?.root ?? null;
}

/**
 * Was the running daemon started from the board/ that <daemon>/build.json now names (bootstrap.sh's
 * boardHash, in daemon-status.json)? Then only the version moved: no restart. Twin of kb_daemon_current
 * in bootstrap.sh. Unknown (an older daemon or bootstrap, none running) → false.
 */
export function daemonCurrent(daemonDir: string, dataDir: string, alive: (pid: number) => boolean): boolean {
  const built = readBuildFile(daemonDir)?.boardHash;
  const running = readDaemonStatus(dataDir);
  return !!built && running?.boardHash === built && alive(running.pid);
}

/**
 * The release a person went back from (`keel setup copies use`: .meta/hold.json), while Keel's copy is
 * still where they put it; else null. Twin of heldFrom in keel's keel-copies.mjs and kb_held in newer-build.sh.
 */
export function heldRelease(plugin = 'keel-board', home = homedir()): string | null {
  const copy = keelCopyRoot(plugin, home);
  if (!copy) return null;
  const version = copyVersionDir(copy);
  try {
    const h = JSON.parse(readFileSync(join(dirname(version), '.meta', 'hold.json'), 'utf8')) as { version?: unknown; left?: unknown } | null;
    return typeof h?.left === 'string' && h.version === basename(version) ? h.left : null;
  } catch {
    return null;
  }
}

export interface RunResult {
  code: number;
  /** stdout and stderr together (for the reason). */
  out: string;
  /** stdout alone (keel setup's JSON line); absent: use `out`. */
  stdout?: string;
}

/** What keel-board reads of `keel update --json`'s one stdout line. */
export interface KsSetupResult {
  state: 'updated' | 'current' | 'available' | 'refused' | 'failed' | 'busy' | string;
  mode?: string | null;
  /** `dependent`: a plugin that builds on Keel (keel setup update_dependents); `held`: held back by its `requires`. */
  plugins?: { plugin?: string; from?: string | null; to?: string | null; dependent?: boolean; held?: string | null }[];
  reason?: string | null;
  log?: string | null;
}

/** Only plugins that build on Keel moved in this run (at least one did), none of Keel's own. */
export function onlyDependentsMoved(r: KsSetupResult | null): boolean {
  const moved = (r?.plugins ?? []).filter((p) => p.plugin && p.from !== p.to);
  return moved.length > 0 && moved.every((p) => p.dependent === true);
}

/** The last stdout line that parses as keel setup's JSON object, or null. */
export function parseKsSetup(stdout: string): KsSetupResult | null {
  const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const j = JSON.parse(lines[i]) as unknown;
      if (j && typeof j === 'object' && typeof (j as KsSetupResult).state === 'string') return j as KsSetupResult;
    } catch {
      // not the JSON line
    }
  }
  return null;
}

/** "keel 1.0.6 → 1.1.0, keel-board 0.2.2 → 0.3.0", or "nothing new". */
export function changedPlugins(r: KsSetupResult): string {
  const moved = (r.plugins ?? []).filter((p) => p.plugin && p.from !== p.to);
  return moved.length ? moved.map((p) => `${p.plugin} ${p.from ?? '?'} → ${p.to ?? '?'}`).join(', ') : 'nothing new';
}

/** Every outcome is an update-state.json record ("busy" too: see runUpdate). */
export type UpdateOutcome = UpdateState;

export interface UpdateDeps {
  plan: UpdatePlan;
  fromVersion: string;
  by: 'auto' | 'manual';
  run: (s: Step) => RunResult;
  /** The plugin folder after step 1 (a clone: the same; installed: the new copy). */
  newRoot: (plan: Extract<UpdatePlan, { ok: true }>) => string | null;
  bootstrap: (root: string) => RunResult;
  /** After the rebuild: nothing under board/ differs from what the daemon runs (daemonCurrent). */
  unchanged?: () => boolean;
  restartDaemon: () => RunResult;
  /** Restart the board from the new folder when it runs (null: it doesn't); `keep`: only move it on, rebuilt where its sources differ. */
  restartBoard: (root: string, keep?: boolean) => RunResult | null;
  writeState: (s: UpdateState) => void;
  log: (m: string) => void;
  now?: () => number;
  pid?: number;
  /** What this update aims at (the daemon's running record carries it); kept in every record it writes. */
  target?: string | null;
}

const tail = (s: string, n = 300): string => {
  const t = s.trim().split('\n').slice(-3).join(' | ');
  return t.length > n ? `…${t.slice(-n)}` : t;
};

/** Run the update; resolves to its final state (also written through `writeState`). */
export function runUpdate(d: UpdateDeps): UpdateOutcome {
  const now = d.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const base: UpdateState = { state: 'running', startedAt: iso(), from: d.fromVersion, to: null, reason: null, pid: d.pid ?? process.pid, by: d.by, target: d.target ?? null };
  const finish = (s: Partial<UpdateState>): UpdateState => {
    const out: UpdateState = { ...base, ...s, endedAt: iso() };
    d.writeState(out);
    d.log(`update ${out.state}${out.to ? ` (${out.from} → ${out.to})` : ''}${out.reason ? `: ${out.reason}` : ''}`);
    return out;
  };
  const plan = d.plan;
  if (!plan.ok) return finish({ state: 'refused', reason: plan.reason });
  d.writeState(base);
  const where = plan.mode === 'clone' ? `the clone ${plan.repo}` : plan.mode === 'keel' ? "Keel's own copy" : `the ${plan.marketplace} marketplace`;
  d.log(`update: ${plan.steps.length ? where : `no fetch, rebuild from ${where}`} (running ${d.fromVersion})`);

  const failedStep = (s: Step, r: RunResult): Partial<UpdateState> => ({
    state: 'failed',
    reason: `${s.label} failed (exit ${r.code})${r.out.trim() ? `: ${tail(r.out)}` : ''}`,
  });
  let fetched: KsSetupResult | null = null;
  for (const s of plan.steps) {
    if (!s.ksSetup) {
      d.log(`update: ${s.label}: ${s.cmd} ${s.args.join(' ')}`);
      const r = d.run(s);
      if (r.code !== 0) return finish(failedStep(s, r));
      continue;
    }
    d.log(`update: ${s.label}: ${s.cmd} ${s.args.join(' ')}`);
    const r = d.run(s);
    const j = parseKsSetup(r.stdout ?? r.out);
    if (r.code === 3 || j?.state === 'busy') {
      const why = 'another update is running';
      d.log(`update: ${why}${j?.reason ? ` (${j.reason})` : ''}: nothing done`);
      // Recorded, so the "running" record above (a pid about to exit) doesn't
      // stay behind: the daemon reads "busy" as being updated, retries in ten
      // minutes, and never says "update by hand" meanwhile.
      return finish({ state: 'busy', reason: why });
    }
    if (r.code !== 0 || !j || j.state === 'refused' || j.state === 'failed') {
      if (j?.reason) {
        const log = j.log ? ` (log ${j.log})` : '';
        return finish({ state: j.state === 'refused' ? 'refused' : 'failed', reason: `keel update ${j.state}: ${j.reason}${log}` });
      }
      if (r.code !== 0) return finish(failedStep(s, r));
      return finish({ state: 'failed', reason: `${s.label} gave no result (exit 0)${r.out.trim() ? `: ${tail(r.out)}` : ''}` });
    }
    d.log(`update: keel update ${j.state}: ${changedPlugins(j)}${j.log ? ` (log ${j.log})` : ''}${j.reason ? `; not done: ${j.reason}` : ''}`);
    fetched = j;
  }
  const root = d.newRoot(plan);
  if (!root) return finish({ state: 'failed', reason: "the updated plugin folder wasn't found" });
  const to = pluginVersion(root);
  // Only a plugin that builds on Keel moved, and this keel-board's code is the
  // one running: nothing to rebuild. Its jobs are found again within a minute.
  if (onlyDependentsMoved(fetched) && to && to === d.fromVersion) {
    d.log('update: only plugins that build on Keel changed: no rebuild or restart');
    return finish({ state: 'ok', to });
  }
  d.log(`update: new code in ${root} (${to ?? 'version unknown'})`);

  const b = d.bootstrap(root);
  if (b.code !== 0) return finish({ state: 'failed', to, reason: `rebuild failed (exit ${b.code})${b.out.trim() ? `: ${tail(b.out)}` : ''}` });
  const keep = d.unchanged?.() ?? false;
  if (keep) d.log('update: nothing under board/ changed: the daemon takes the version without a restart');
  else {
    const r = d.restartDaemon();
    if (r.code !== 0) return finish({ state: 'failed', to, reason: `daemon restart failed (exit ${r.code})${r.out.trim() ? `: ${tail(r.out)}` : ''}` });
  }
  const board = d.restartBoard(root, keep);
  if (board && board.code !== 0) return finish({ state: 'failed', to, reason: `board restart failed (exit ${board.code})${board.out.trim() ? `: ${tail(board.out)}` : ''}` });
  return finish({ state: 'ok', to });
}
