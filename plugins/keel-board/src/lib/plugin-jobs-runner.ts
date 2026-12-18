/**
 * Plugin jobs, the running part (lib/plugin-jobs.ts has the rules): discovery
 * per followed project, watchers, the triggers, children and the job's state.
 *
 * The daemon drives it from the pieces it already has:
 * - `tick(now)` from its one 15 s clock (never while the Mac sleeps);
 * - `reload()` when the followed projects change, and now and then (a plugin
 *   switched on or updated);
 * - `onDevices(list)` from the devices listener (the `peer` trigger);
 * - `onRecords(plugin, collection, records)` from the record listeners (the `record`
 *   trigger); the runner says which listeners it needs through `deps.feeds`;
 * - `onWake()` at a full wake, `runNow(job, project)` from the board's Run now.
 *
 * A job's own state (last run, failures, last summary, the peer signals it has
 * seen) is in <dataDir>/jobs-state.json; the script's folder is
 * <dataDir>/jobs/<plugin>/<job>/<projectId>.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, watch as fsWatch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import {
  type Decision,
  type Discovery,
  type JobFs,
  type JobProblem,
  type JobRuntime,
  type Locations,
  type PeerDevice,
  type ProjectInput,
  type ProjectJob,
  type StdinInput,
  type Trigger,
  FAILURES_BEFORE_ERROR,
  LockSet,
  decide,
  defaultLocations,
  discoverProject,
  giveBack,
  isIgnored,
  jobEnv,
  newPeerSignals,
  newRuntime,
  noteChange,
  noteRecords,
  parseJobOutput,
  parseRegistryLayers,
  pluginVersionFor,
  problemKey,
  realJobFs,
  relativeChange,
  RECORD_QUIET_MS,
  signalKey,
  stderrTail,
  stdinObject,
  take,
  mergedConfig,
} from './plugin-jobs.js';
import { registryFile } from './projects.js';
import type { PluginRecordDoc } from './db/types.js';
import { baselineState, freshRecords, markHanded, type HandedState, type RecordFeed } from './plugin-record-handover.js';

const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

export const JOBS_STATE_FILE = 'jobs-state.json';
/** Re-discover (a plugin switched on, updated, or a setting changed) this often even when nothing told us. */
export const REDISCOVER_MS = 60_000;

/** One job in one project, for the Processes page (daemon-status.json `jobs`). */
export interface JobStatus {
  id: string;
  plugin: string;
  name: string;
  projectId: string;
  projectName: string;
  /** `enabled` in the plugin's keel-plugin.json. */
  enabled: boolean;
  state: 'idle' | 'running' | 'waiting' | 'refused' | 'not-armed' | 'off';
  triggers: string[];
  lastRun: string | null;
  lastOk: string | null;
  lastSummary: string | null;
  lastError: string | null;
  failures: number;
  /** Why it is refused, not armed or waiting (on a lock, a missing folder to watch). */
  note: string | null;
}

interface PersistedJob {
  lastRun?: string | null;
  lastOk?: string | null;
  lastSummary?: string | null;
  lastError?: string | null;
  failures?: number;
  seen?: Record<string, string>;
  /** The last signal published (and one waiting to be, when the store was not writable). */
  signal?: string | null;
  signalPending?: string | null;
  /** The `record` trigger: which records of its collection were handed over (lib/plugin-record-handover.ts). Absent until the job's first snapshot. */
  records?: HandedState;
}

export interface ExecInput {
  file: string;
  cwd: string;
  stdin: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}
export interface ExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The process could not be started. */
  spawnError?: string;
}
export type Exec = (i: ExecInput) => Promise<ExecResult>;

const KEEP = 64 * 1024;

/** The script through the login shell (launchd's PATH has no node, git config or keel commands), in its own process group so a timeout kills what it started. */
export const loginExec: Exec = (i) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawn('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0"`, i.file], { cwd: i.cwd, env: i.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, spawnError: (e as Error).message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const keep = (s: string, b: Buffer): string => (s + b.toString('utf8')).slice(-KEEP);
    child.stdout.on('data', (b: Buffer) => (stdout = keep(stdout, b)));
    child.stderr.on('data', (b: Buffer) => (stderr = keep(stderr, b)));
    child.stdin.on('error', () => {}); // the script need not read it
    child.stdin.end(i.stdin);
    const killGroup = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const clearAll = (): void => {
      for (const t of [timer, killTimer, graceTimer]) if (t) clearTimeout(t);
      timer = killTimer = graceTimer = null;
    };
    const finish = (r: { code: number | null; signal: string | null; spawnError?: string }): void => {
      if (done) return;
      done = true;
      clearAll();
      killGroup('SIGKILL'); // anything the script left behind in its group
      resolve({ ...r, stdout, stderr, timedOut });
    };
    // The time limit is the script's own: it ends when the process exits, not when its output pipes close
    // (something it started that holds them open must not turn a finished run into a timeout).
    timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 5_000);
      killTimer.unref();
    }, i.timeoutMs);
    timer.unref();
    child.on('error', (e) => finish({ code: null, signal: null, spawnError: e.message }));
    child.on('exit', (code, signal) => {
      if (timer) clearTimeout(timer);
      timer = null;
      // `close` follows once the pipes end; when something holds them open it gets a moment, then the group is killed.
      graceTimer = setTimeout(() => finish({ code, signal }), 2_000);
      graceTimer.unref();
    });
    child.on('close', (code, signal) => finish({ code, signal }));
  });

export interface RunnerDeps {
  dataDir: string;
  log: (...a: unknown[]) => void;
  /** The projects this Mac follows (first existing root, absolute). */
  followed: () => { id: string; name: string; root: string }[];
  deviceId: string;
  device: (projectId: string) => { label: string; isMaster: boolean };
  /** May this daemon write devices/{self} now? */
  canPublish: () => boolean;
  /** Merge-write `devices/{self}.jobSignals[key] = value`. */
  publishSignal: (key: string, value: string) => Promise<void>;
  problem: (key: string, title: string, message: string) => void;
  problemSolved: (key: string) => void;
  /** The status changed (a run started or ended). */
  changed?: () => void;
  /** The (plugin, collection) pairs some armed `record` job needs a listener for: called after every discovery; the daemon keeps one listener per pair (RecordFeeds). */
  feeds?: (wanted: RecordFeed[]) => void;
  /** Run `fn` after `ms` (records are given a moment to gather; default: an unref'd timer). */
  schedule?: (fn: () => void, ms: number) => void;
  /** The Mac is (about to be) asleep: nothing is started from a timer. */
  paused?: () => boolean;
  now?: () => number;
  loc?: Locations;
  fs?: JobFs;
  exec?: Exec;
  watch?: typeof fsWatch;
  /** projects.json's text (and the last good copy), for the layers; null: none. */
  readRegistry?: () => string | null;
  /** A plugin's version for `requires` (keel-board: the code this daemon runs); undefined: the copy the project loads. */
  pluginVersion?: (plugin: string, projectRoot: string) => string | null | undefined;
  env?: NodeJS.ProcessEnv;
}

interface Instance {
  key: string;
  job: ProjectJob;
  sig: string;
  project: { id: string; name: string; root: string };
  rt: JobRuntime;
  running: boolean;
  /** Armed once (its start trigger was given for this daemon run). */
  armed: boolean;
  watchers: FSWatcher[];
  watchedAll: boolean;
  persisted: PersistedJob;
  blocked: string | null;
  /** The job left discovery while a run was in flight: kept (never run again, not listed) until that run ends, so it cannot start a second one beside it. */
  gone: boolean;
}

const instKey = (id: string, projectId: string): string => `${id}|${projectId}`;

export class PluginJobRunner {
  private readonly deps: RunnerDeps;
  private readonly instances = new Map<string, Instance>();
  private readonly locks = new LockSet();
  private persisted: Record<string, PersistedJob> = {};
  private devices: readonly PeerDevice[] = [];
  private lastDiscoverAt = 0;
  private wanted = false;
  private reported = new Map<string, string>(); // refusal problem key → message
  private dirtyState = false;
  private readonly now: () => number;
  /** The latest snapshot of each followed collection (`<plugin>/<collection>`): a job armed after it arrived is set up from it. */
  private readonly latestRecords = new Map<string, PluginRecordDoc[]>();

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.persisted = this.loadState();
  }

  // ── state file ────────────────────────────────────────────────────────────

  private statePath(): string {
    return join(this.deps.dataDir, JOBS_STATE_FILE);
  }

  private loadState(): Record<string, PersistedJob> {
    try {
      const j = JSON.parse(readFileSync(this.statePath(), 'utf8')) as { jobs?: Record<string, PersistedJob> };
      return j && typeof j.jobs === 'object' && j.jobs ? j.jobs : {};
    } catch {
      return {};
    }
  }

  private saveState(): void {
    this.dirtyState = false;
    try {
      mkdirSync(this.deps.dataDir, { recursive: true });
      const path = this.statePath();
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, jobs: this.persisted }, null, 2) + '\n');
      renameSync(tmp, path);
    } catch (e) {
      this.deps.log('jobs: jobs-state.json not written', (e as Error)?.message);
    }
  }

  // ── discovery ─────────────────────────────────────────────────────────────

  private registryText(): string | null {
    if (this.deps.readRegistry) return this.deps.readRegistry();
    const read = (p: string): string | null => {
      try {
        return readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    };
    const main = read(registryFile());
    if (main !== null && parseRegistryLayers(main)) return main;
    return read(join(this.deps.dataDir, 'projects.last-good.json')) ?? main;
  }

  /** Discover again: new and changed jobs are armed, ones that went away stop. */
  reload(): void {
    this.lastDiscoverAt = this.now();
    this.wanted = true;
    const loc = this.deps.loc ?? defaultLocations();
    const fs = this.deps.fs ?? realJobFs;
    const layers = parseRegistryLayers(this.registryText());
    const problems: JobProblem[] = [];
    const found = new Map<string, { job: ProjectJob; project: { id: string; name: string; root: string } }>();
    for (const p of this.deps.followed()) {
      const input: ProjectInput = { id: p.id, name: p.name, root: p.root, layers: layers?.get(p.id) };
      let d: Discovery;
      try {
        d = discoverProject(input, loc, fs, (n, r) => {
          const v = this.deps.pluginVersion?.(n, r);
          return v === undefined ? pluginVersionFor(n, r, loc, fs) : v;
        });
      } catch (e) {
        this.deps.log(`jobs: ${p.id} not discovered`, (e as Error)?.message);
        continue;
      }
      problems.push(...d.problems);
      for (const job of d.jobs) found.set(instKey(job.id, job.projectId), { job, project: p });
    }
    // Gone, or changed. A changed job keeps its instance (its `running` flag, run state and the once-per-start
    // `start` trigger): a rebuild must never let a second run begin beside one in flight. Its watchers are
    // closed and attached again from the new paths on the next tick. One that is gone stops; with a run in
    // flight it stays, unlisted, until that run ends.
    for (const [k, inst] of [...this.instances]) {
      const f = found.get(k);
      if (!f) {
        this.disarm(inst);
        this.deps.problemSolved(problemKey(inst.job.id, inst.job.projectId));
        if (inst.running) inst.gone = true;
        else this.instances.delete(k);
      } else if (this.signature(f.job, f.project.root) !== inst.sig) {
        this.disarm(inst);
        inst.sig = this.signature(f.job, f.project.root);
      }
    }
    for (const [k, f] of found) {
      let inst = this.instances.get(k);
      if (!inst) {
        const persisted = (this.persisted[k] ??= {});
        const lastRun = persisted.lastRun ? Date.parse(persisted.lastRun) : NaN;
        inst = {
          key: k,
          job: f.job,
          sig: this.signature(f.job, f.project.root),
          project: f.project,
          rt: newRuntime(Number.isFinite(lastRun) ? lastRun : null),
          running: false,
          armed: false,
          watchers: [],
          watchedAll: false,
          persisted,
          blocked: null,
          gone: false,
        };
        this.instances.set(k, inst);
      }
      inst.gone = false;
      inst.job = f.job;
      inst.project = f.project;
      if (this.runnable(inst) && !inst.armed) {
        inst.armed = true;
        if (inst.job.spec!.start) inst.rt.wanted.start = true;
        this.observePeers(inst);
      }
    }
    // A job that was switched off keeps no failure open: nothing runs, so nothing would ever resolve it.
    for (const inst of this.instances.values()) if (!this.runnable(inst)) this.deps.problemSolved(problemKey(inst.job.id, inst.job.projectId));
    this.syncFeeds();
    this.reportProblems(problems);
    this.deps.changed?.();
  }

  private signature(job: ProjectJob, root: string): string {
    return JSON.stringify([job.spec, job.watchPaths, job.problem, job.enabled, root]);
  }

  private runnable(i: Instance): boolean {
    return !i.gone && i.job.enabled && !!i.job.spec && !i.job.problem;
  }

  /** Errors-page entries for refusals and jobs that can't be armed; resolved when they go away. */
  private reportProblems(problems: JobProblem[]): void {
    const now = new Map(problems.map((p) => [p.key, p]));
    for (const p of problems) {
      if (this.reported.get(p.key) === p.message) continue;
      this.reported.set(p.key, p.message);
      this.deps.problem(p.key, p.title, p.message);
    }
    for (const key of [...this.reported.keys()]) {
      if (now.has(key)) continue;
      this.reported.delete(key);
      this.deps.problemSolved(key);
    }
  }

  /** Every `job:<plugin>/<name>:…` key this runner owns (so the daemon does not close them as dead). */
  jobIds(): string[] {
    return [...new Set([...this.instances.values()].map((i) => i.job.id))];
  }

  private disarm(inst: Instance): void {
    for (const w of inst.watchers) {
      try {
        w.close();
      } catch {
        // closed already
      }
    }
    inst.watchers = [];
    inst.watchedAll = false;
  }

  // ── watchers ──────────────────────────────────────────────────────────────

  private attachWatchers(inst: Instance): void {
    const spec = inst.job.spec!;
    if (!spec.watch || inst.watchedAll) return;
    const watch = this.deps.watch ?? fsWatch;
    inst.blocked = null;
    const missing: string[] = [];
    // Paths already watched stay; the rest are tried again on the next tick.
    inst.watchers.forEach((w) => w.close());
    inst.watchers = [];
    for (const path of inst.job.watchPaths) {
      if (!existsSync(path)) {
        missing.push(path);
        continue;
      }
      try {
        const w = watch(path, { recursive: true }, (_ev, file) => {
          if (file == null) return;
          const rel = relativeChange(path, String(file));
          if (isIgnored(rel, spec.watch!.ignore)) return;
          noteChange(inst.rt, rel, this.now());
        });
        w.on('error', (e) => {
          this.deps.log(`jobs: ${inst.job.id} watcher on ${path} stopped`, e.message);
          inst.watchedAll = false; // attached again by the next tick
        });
        inst.watchers.push(w);
      } catch (e) {
        missing.push(`${path} (${(e as Error).message})`);
      }
    }
    inst.watchedAll = missing.length === 0;
    if (missing.length) inst.blocked = `waiting for ${missing.join(', ')} to exist`;
  }

  // ── triggers from outside ─────────────────────────────────────────────────

  /** A full wake from sleep (lib/power.ts): every enabled job with a `wake` trigger. */
  onWake(): void {
    for (const inst of this.instances.values()) if (this.runnable(inst) && inst.job.spec!.wake) inst.rt.wanted.wake = true;
  }

  /** The devices listener's list: other devices' job signals. */
  onDevices(list: readonly PeerDevice[]): void {
    this.devices = list;
    for (const inst of this.instances.values()) if (this.runnable(inst)) this.observePeers(inst);
  }

  private observePeers(inst: Instance): void {
    const spec = inst.job.spec;
    if (!spec?.peer) return;
    const seen = (inst.persisted.seen ??= {});
    const fresh = newPeerSignals(spec.peer, inst.job.projectId, this.devices, this.deps.deviceId, seen);
    for (const [sk, v] of Object.entries(fresh)) {
      seen[sk] = v;
      inst.rt.wanted.peer[sk] = v;
      this.dirtyState = true;
    }
  }

  // ── records ───────────────────────────────────────────────────────────────

  private recordJobs(plugin: string, collection: string): Instance[] {
    return [...this.instances.values()].filter((i) => this.runnable(i) && i.job.plugin === plugin && i.job.spec!.record === collection);
  }

  /** The listeners the armed `record` jobs need; told to the daemon, and snapshots already held are applied to jobs armed since. */
  private syncFeeds(): void {
    const wanted = new Map<string, RecordFeed>();
    for (const i of this.instances.values()) {
      const c = this.runnable(i) ? i.job.spec!.record : null;
      if (c) wanted.set(`${i.job.plugin}/${c}`, { plugin: i.job.plugin, collection: c });
    }
    for (const k of [...this.latestRecords.keys()]) if (!wanted.has(k)) this.latestRecords.delete(k);
    this.deps.feeds?.([...wanted.values()]);
    // Idempotent: what was handed or is pending is skipped, so a job armed after a snapshot arrived (or whose
    // first snapshot came before it was runnable) gets its baseline / new records now, not at the next change.
    for (const [k, f] of wanted) {
      const held = this.latestRecords.get(k);
      if (held) for (const inst of this.recordJobs(f.plugin, f.collection)) this.feed(inst, held);
    }
  }

  /**
   * A snapshot of a followed collection: every record for this Mac, any project. Each armed job takes its
   * project's, and the ones it was not handed yet become pending. Snapshots repeat (a record updated, a
   * listener re-attached): handed and pending records are never added twice.
   */
  onRecords(plugin: string, collection: string, records: readonly PluginRecordDoc[]): void {
    const mine = records.filter((r) => r.plugin === plugin && r.collection === collection);
    this.latestRecords.set(`${plugin}/${collection}`, mine);
    for (const inst of this.recordJobs(plugin, collection)) this.feed(inst, mine);
  }

  private feed(inst: Instance, records: readonly PluginRecordDoc[]): void {
    const mine = records.filter((r) => r.projectId === inst.job.projectId);
    const state = inst.persisted.records;
    if (!state) {
      // The job's first snapshot: start from now. What the collection already holds was written before this job
      // was switched on (or for an older copy of it), and replaying it could repeat old side effects.
      inst.persisted.records = baselineState(mine, this.now());
      this.dirtyState = true;
      return;
    }
    const fresh = freshRecords(state, mine);
    if (!fresh.length) return;
    const added = noteRecords(inst.rt, fresh, this.now());
    // Records arrive in bursts: the run waits RECORD_QUIET_MS for the rest, and a timer (not the 15 s clock) starts it.
    if (added) this.wakeSoon();
  }

  /** A tick shortly, from a timer; not while the Mac sleeps (the daemon's clock picks the records up after the wake). */
  private wakeSoon(): void {
    const schedule = this.deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms).unref());
    schedule(() => {
      if (!this.deps.paused?.()) this.tick(this.now());
    }, RECORD_QUIET_MS + 100);
  }

  /** The board's Run now. */
  runNow(jobId: string, projectId: string): { ok: boolean; error?: string } {
    const inst = this.instances.get(instKey(jobId, projectId));
    if (!inst) return { ok: false, error: 'no such job in that project' };
    if (!inst.job.enabled) return { ok: false, error: 'the job is not enabled in its plugin' };
    if (!this.runnable(inst)) return { ok: false, error: inst.job.problem ?? 'the job cannot run' };
    if (inst.running) return { ok: false, error: 'it is running now' };
    inst.rt.wanted.manual = true;
    this.tick(this.now());
    return { ok: true };
  }

  // ── the clock ─────────────────────────────────────────────────────────────

  tick(now: number): void {
    if (!this.wanted || now - this.lastDiscoverAt >= REDISCOVER_MS) this.reload();
    for (const inst of this.instances.values()) {
      if (!this.runnable(inst)) continue;
      if (inst.job.spec!.watch) this.attachWatchers(inst);
      if (inst.persisted.signalPending && !inst.running) void this.publish(inst, inst.persisted.signalPending);
      if (inst.running) continue;
      const spec = inst.job.spec!;
      const d = decide(spec, inst.rt, now);
      if (!d) continue;
      if (!this.locks.acquire(spec.lock)) {
        inst.blocked = `waiting for lock ${spec.lock}`;
        continue; // stays pending; the next tick asks again
      }
      inst.blocked = null;
      void this.run(inst, d, now);
    }
    if (this.dirtyState) this.saveState();
  }

  private async publish(inst: Instance, value: string): Promise<void> {
    if (!this.deps.canPublish()) {
      inst.persisted.signalPending = value;
      this.dirtyState = true;
      return;
    }
    inst.persisted.signalPending = null;
    try {
      await this.deps.publishSignal(signalKey(inst.job.id, inst.job.projectId), value);
      inst.persisted.signal = value;
    } catch (e) {
      inst.persisted.signalPending = value; // tried again on a later tick
      this.deps.log(`jobs: ${inst.job.id} signal not published`, (e as Error)?.message);
    }
    this.dirtyState = true;
  }

  // ── a run ─────────────────────────────────────────────────────────────────

  private async run(inst: Instance, d: Decision, now: number): Promise<void> {
    const job = inst.job;
    const spec = job.spec!;
    inst.running = true;
    take(inst.rt, now, d);
    const iso = new Date(now).toISOString();
    inst.persisted.lastRun = iso;
    if (d.records.length) {
      // Handed over once per Mac, saved before the script starts: a run that fails or is cut off by a restart does
      // not get them again. (With a `retry`, the failed run's records are given back in memory, like its other triggers.)
      inst.persisted.records = markHanded(inst.persisted.records ?? { floor: '', seen: {} }, d.records);
      this.saveState();
    }
    this.deps.changed?.();
    const stateDir = join(this.deps.dataDir, 'jobs', job.plugin, job.name, job.projectId);
    let res: ExecResult;
    try {
      mkdirSync(stateDir, { recursive: true });
      const layers = parseRegistryLayers(this.registryText())?.get(job.projectId);
      const dev = this.deps.device(job.projectId);
      const input: StdinInput = stdinObject(job, {
        trigger: d.trigger as Trigger,
        changedPaths: d.changedPaths,
        peerSignal: d.peerSignal,
        project: { id: job.projectId, name: inst.project.name, root: inst.project.root, config: mergedConfig(layers) },
        device: { id: this.deps.deviceId, label: dev.label, isMaster: dev.isMaster },
        stateDir,
        lastOk: inst.persisted.lastOk ?? null,
        failures: inst.persisted.failures ?? 0,
        records: d.records,
      });
      res = await (this.deps.exec ?? loginExec)({
        file: spec.runPath,
        cwd: inst.project.root,
        stdin: JSON.stringify(input),
        env: jobEnv(this.deps.env ?? process.env, spec.pluginRoot),
        timeoutMs: spec.timeoutMs,
      });
    } catch (e) {
      res = { code: null, signal: null, stdout: '', stderr: (e as Error)?.message ?? String(e), timedOut: false, spawnError: (e as Error)?.message };
    }
    try {
      const ok = res.code === 0 && !res.spawnError && !res.timedOut;
      const key = problemKey(job.id, job.projectId);
      if (ok) {
        const out = parseJobOutput(res.stdout);
        inst.persisted.failures = 0;
        inst.persisted.lastOk = iso;
        inst.persisted.lastError = null;
        inst.persisted.lastSummary = out.summary ?? null;
        this.deps.problemSolved(key);
        if (out.signal && out.signal !== inst.persisted.signal) await this.publish(inst, out.signal);
        this.deps.log(`jobs: ${job.id} (${job.projectId}) ok via ${d.trigger}${out.summary ? `: ${out.summary}` : ''}`);
      } else {
        const why = res.spawnError
          ? `could not start: ${res.spawnError}`
          : res.timedOut
            ? `timed out after ${Math.round(spec.timeoutMs / 1000)} s and was stopped`
            : `exit ${res.code ?? res.signal}${stderrTail(res.stderr) ? `: ${stderrTail(res.stderr)}` : ''}`;
        const failures = (inst.persisted.failures ?? 0) + 1;
        inst.persisted.failures = failures;
        inst.persisted.lastError = why;
        this.deps.log(`jobs: ${job.id} (${job.projectId}) failed (${failures} in a row): ${why}`);
        if (failures >= FAILURES_BEFORE_ERROR) this.deps.problem(key, `Job ${job.id} (${inst.project.name})`, why);
        if (spec.retryMs !== null && d.trigger !== 'manual') giveBack(inst.rt, d, this.now() + spec.retryMs);
      }
    } finally {
      inst.running = false;
      if (inst.gone && this.instances.get(inst.key) === inst) this.instances.delete(inst.key);
      this.locks.release(spec.lock);
      this.saveState();
      this.deps.changed?.();
      // Records that waited (another trigger ran inside their quiet window, a backlog over the per-run cap, or a failed run's
      // retry): look again soon instead of at the next 15 s clock tick.
      if (!inst.gone && inst.rt.wanted.records.size) this.wakeSoon();
    }
  }

  // ── for the Processes page ────────────────────────────────────────────────

  status(): JobStatus[] {
    const out: JobStatus[] = [];
    for (const inst of this.instances.values()) {
      if (inst.gone) continue;
      const job = inst.job;
      const spec = job.spec;
      const triggers = spec
        ? [
            spec.every !== null && `every ${Math.round(spec.every / 1000)} s`,
            spec.watch && 'watch',
            spec.peer && `peer ${spec.peer}`,
            spec.start && 'start',
            spec.wake && 'wake',
            spec.record && `record ${spec.record}`,
            'manual',
          ].filter((t): t is string => !!t)
        : [];
      const state: JobStatus['state'] = inst.running
        ? 'running'
        : job.problemKind === 'refused'
          ? 'refused'
          : !job.enabled
            ? 'off'
            : job.problemKind === 'not-armed'
              ? 'not-armed'
              : inst.blocked?.startsWith('waiting for lock')
                ? 'waiting'
                : 'idle';
      out.push({
        id: job.id,
        plugin: job.plugin,
        name: job.name,
        projectId: job.projectId,
        projectName: inst.project.name,
        enabled: job.enabled,
        state,
        triggers,
        lastRun: inst.persisted.lastRun ?? null,
        lastOk: inst.persisted.lastOk ?? null,
        lastSummary: inst.persisted.lastSummary ?? null,
        lastError: inst.persisted.lastError ?? null,
        failures: inst.persisted.failures ?? 0,
        note: job.problem ?? inst.blocked,
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id) || a.projectName.localeCompare(b.projectName));
  }

  /** Stop every watcher (the daemon is going down). A run in progress is left to finish or time out. */
  stop(): void {
    for (const inst of this.instances.values()) this.disarm(inst);
    if (this.dirtyState) this.saveState();
  }
}
