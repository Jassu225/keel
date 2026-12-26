// The plugin job runner (lib/plugin-jobs-runner.ts) with a fake clock, fake children and a fake watcher.
import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { deadProblemKeys } from './errors-log.js';
import type { PluginRecordDoc } from './db/types.js';
import { RECORD_QUIET_MS } from './plugin-jobs.js';
import { PluginJobRunner, loginExec, type Exec, type ExecInput, type ExecResult, type RunnerDeps } from './plugin-jobs-runner.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pjr-'));
  made.push(d);
  return d;
};
const write = (path: string, text: string, exec = false): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (exec) chmodSync(path, 0o755);
};
const json = (path: string, v: unknown): void => write(path, JSON.stringify(v));

interface Fixture {
  root: string;
  dataDir: string;
  project: string;
  watched: string;
  deps: RunnerDeps;
  runs: ExecInput[];
  problems: Array<[string, string, string]>;
  solved: string[];
  published: Array<[string, string]>;
  clock: { t: number };
  results: ExecResult[];
  watchCallbacks: Array<(ev: string, file: string) => void>;
  canPublish: { v: boolean };
  /** While true, a run stays running until `releaseAll()`. */
  hold: boolean;
  pending: Array<() => void>;
}

const ok = (stdout = ''): ExecResult => ({ code: 0, signal: null, stdout, stderr: '', timedOut: false });
const fail = (stderr = 'boom', code = 1): ExecResult => ({ code, signal: null, stdout: '', stderr, timedOut: false });

/** The project's shared plugin list as this Mac applied it. */
const applied = (home: string, project: string, keys: string[]): void =>
  json(join(home, '.config', 'keel', 'projects.json'), { v: 1, projects: { 'proj-1': { id: 'proj-1', name: 'proj', roots: [project], keelPluginsApplied: keys } } });

/** One project with one plugin `fp` whose jobs are given; `exec` answers from `results` (then ok). */
function fixture(jobs: unknown[], more: Record<string, unknown[]> = {}): Fixture {
  const root = tmp();
  const home = join(root, 'home');
  const claudeDir = join(home, '.claude');
  const mk = join(root, 'market');
  const plugins = { fp: jobs, ...more };
  json(join(claudeDir, 'plugins', 'known_marketplaces.json'), { mk: { source: { source: 'directory', path: mk }, installLocation: mk } });
  json(join(mk, '.claude-plugin', 'marketplace.json'), { name: 'mk', plugins: Object.keys(plugins).map((n) => ({ name: n, source: `./plugins/${n}` })) });
  for (const [name, js] of Object.entries(plugins)) {
    const dir = join(mk, 'plugins', name);
    json(join(dir, '.claude-plugin', 'plugin.json'), { name });
    json(join(dir, 'keel-plugin.json'), { jobs: js, data: { collections: ['notes', 'tasks'] } });
    write(join(dir, 'scripts', 'run.sh'), '#!/bin/sh\n', true);
  }
  const project = join(root, 'proj');
  const watched = join(root, 'watched');
  mkdirSync(watched, { recursive: true });
  mkdirSync(project, { recursive: true });
  applied(home, project, Object.keys(plugins).map((n) => `${n}@mk`));
  const dataDir = join(root, 'data');
  const registry = JSON.stringify({ v: 1, projects: { 'proj-1': { id: 'proj-1', name: 'proj', roots: [project], settings: { plugins: { fp: { dir: watched } } } } } });
  const f: Fixture = {
    root, dataDir, project, watched, runs: [], problems: [], solved: [], published: [], clock: { t: 1_000_000 }, results: [], watchCallbacks: [], canPublish: { v: true }, hold: false, pending: [],
    deps: undefined as unknown as RunnerDeps,
  };
  const exec: Exec = async (i) => {
    f.runs.push(i);
    if (f.hold) await new Promise<void>((res) => f.pending.push(res));
    return f.results.shift() ?? ok();
  };
  f.deps = {
    dataDir,
    log: () => {},
    followed: () => [{ id: 'proj-1', name: 'proj', root: project }],
    deviceId: 'me',
    device: () => ({ label: 'A', isMaster: true }),
    canPublish: () => f.canPublish.v,
    publishSignal: async (k, v) => void f.published.push([k, v]),
    problem: (k, t, m) => void f.problems.push([k, t, m]),
    problemSolved: (k) => void f.solved.push(k),
    now: () => f.clock.t,
    loc: { home, claudeDir, configDir: join(home, '.config', 'keel') },
    exec,
    watch: ((_p: string, _o: unknown, cb: (ev: string, file: string) => void) => {
      f.watchCallbacks.push(cb);
      return { close() {}, on() {} } as never;
    }) as never,
    readRegistry: () => registry,
    env: { PATH: '/bin', TMPDIR: '/tmp/x/', FIRESTORE_CREDENTIALS: 'secret' },
  };
  return f;
}

const settle = (): Promise<void> => new Promise((res) => setTimeout(res, 20));
const JOB = (over: Record<string, unknown> = {}) => ({ name: 'push', enabled: true, run: 'scripts/run.sh', on: { start: true }, ...over });

test('start: a job with a start trigger runs once at the first tick; the script gets the design doc’s stdin', async () => {
  const f = fixture([JOB()]);
  f.results.push(ok('log\n{"summary":"pushed 3 files"}\n'));
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  const stdin = JSON.parse(f.runs[0].stdin);
  assert.equal(stdin.job, 'push');
  assert.equal(stdin.plugin, 'fp');
  assert.equal(stdin.pluginRoot, join(f.root, 'market', 'plugins', 'fp'));
  assert.equal(stdin.trigger, 'start');
  assert.deepEqual(stdin.changedPaths, []);
  assert.equal(stdin.peerSignal, null);
  assert.equal(stdin.project.id, 'proj-1');
  assert.equal(stdin.project.name, 'proj');
  assert.equal(stdin.project.root, f.project);
  assert.deepEqual(stdin.project.config, { plugins: { fp: { dir: f.watched } } });
  assert.deepEqual(stdin.device, { id: 'me', label: 'A', isMaster: true });
  assert.equal(stdin.stateDir, join(f.dataDir, 'jobs', 'fp', 'push', 'proj-1'));
  assert.equal(existsSync(stdin.stateDir), true, 'the state folder is created');
  assert.equal(stdin.lastOk, null);
  assert.equal(stdin.failures, 0);
  assert.equal(f.runs[0].file, join(f.root, 'market', 'plugins', 'fp', 'scripts', 'run.sh'));
  assert.equal(f.runs[0].cwd, f.project);
  assert.equal(f.runs[0].env.FIRESTORE_CREDENTIALS, undefined, 'no store keys');
  assert.equal(f.runs[0].env.TMPDIR, '/tmp/x/');
  assert.equal(f.runs[0].env.KEEL_PLUGIN_ROOT, stdin.pluginRoot);
  // a second tick: nothing more
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  const st = r.status()[0];
  assert.equal(st.state, 'idle');
  assert.equal(st.lastSummary, 'pushed 3 files');
  assert.equal(st.failures, 0);
  assert.equal(st.lastOk !== null, true);
});

test('a disabled job (enabled: false in its plugin) never runs, not even by Run now, but is listed', async () => {
  const f = fixture([JOB({ enabled: false })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 0);
  assert.deepEqual(r.runNow('fp/push', 'proj-1'), { ok: false, error: 'the job is not enabled in its plugin' });
  const st = r.status();
  assert.equal(st.length, 1);
  assert.equal(st[0].enabled, false);
  assert.equal(st[0].state, 'off');
});

test('Run now: a manual run of an enabled job; unknown jobs and a running one are refused', async () => {
  const f = fixture([JOB({ on: {} })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 0, 'no trigger declared: nothing runs by itself');
  assert.deepEqual(r.runNow('fp/nope', 'proj-1').ok, false);
  assert.deepEqual(r.runNow('fp/push', 'proj-2').ok, false);
  f.hold = true;
  assert.deepEqual(r.runNow('fp/push', 'proj-1'), { ok: true });
  await settle();
  assert.equal(f.runs.length, 1);
  assert.equal(JSON.parse(f.runs[0].stdin).trigger, 'manual');
  assert.deepEqual(r.runNow('fp/push', 'proj-1'), { ok: false, error: 'it is running now' });
  f.hold = false;
  f.pending.splice(0).forEach((fn) => fn());
  await settle();
  assert.equal(r.status()[0].state, 'idle');
});

test('failure: the third in a row reaches the Errors page under job:<plugin>/<name>:<project>; success clears it; the count rides on stdin', async () => {
  const f = fixture([JOB({ on: { every: '15s' } })]);
  f.results.push(fail('first'), fail('second'), fail('third: broke', 2), ok());
  const r = new PluginJobRunner(f.deps);
  const step = async (): Promise<void> => {
    r.tick(f.clock.t);
    await settle();
    f.clock.t += 15_000;
  };
  await step();
  await step();
  assert.deepEqual(f.problems, []);
  assert.equal(r.status()[0].failures, 2);
  await step();
  assert.equal(f.problems.length, 1);
  assert.equal(f.problems[0][0], 'job:fp/push:proj-1');
  assert.match(f.problems[0][2], /exit 2: third: broke/);
  assert.equal(JSON.parse(f.runs[2].stdin).failures, 2);
  await step();
  assert.ok(f.solved.includes('job:fp/push:proj-1'));
  assert.equal(r.status()[0].failures, 0);
  assert.equal(r.status()[0].lastError, null);
  assert.equal(JSON.parse(f.runs[3].stdin).lastOk, null, 'no success before it');
  await step();
  assert.equal(JSON.parse(f.runs[4].stdin).lastOk !== null, true);
});

test('retry: after a failure the job runs again that much later; without a retry it waits for its next trigger', async () => {
  const f = fixture([JOB({ retry: '30s' })]);
  f.results.push(fail(), ok());
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1, 'not yet');
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2);
  assert.equal(JSON.parse(f.runs[1].stdin).trigger, 'start');

  const g = fixture([JOB()]);
  g.results.push(fail());
  const r2 = new PluginJobRunner(g.deps);
  r2.tick(g.clock.t);
  await settle();
  g.clock.t += 600_000;
  r2.tick(g.clock.t);
  await settle();
  assert.equal(g.runs.length, 1);
});

test('a script that cannot start or times out is a failure with its reason', async () => {
  const f = fixture([JOB({ on: { every: '15s' }, timeout: '1m' })]);
  f.results.push({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true }, { code: null, signal: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' });
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.match(r.status()[0].lastError!, /timed out after 60 s/);
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.match(r.status()[0].lastError!, /could not start: ENOENT/);
});

test('locks: two jobs of one plugin with one lock never run together; the blocked one runs after, another plugin’s same-named lock does not block', async () => {
  const f = fixture(
    [JOB({ name: 'a', lock: 'memory' }), JOB({ name: 'b', lock: 'memory' })],
    { other: [JOB({ name: 'c', lock: 'memory' })] },
  );
  f.hold = true;
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  const started = f.runs.map((i) => JSON.parse(i.stdin).job).sort();
  assert.deepEqual(started, ['a', 'c'], 'a and c (another plugin) run; b waits for a’s lock');
  assert.equal(r.status().find((s) => s.name === 'b')!.state, 'waiting');
  f.hold = false;
  f.pending.splice(0).forEach((fn) => fn());
  await settle();
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.deepEqual(f.runs.map((i) => JSON.parse(i.stdin).job).sort(), ['a', 'b', 'c']);
});

test('watch: a change under a filled path, ignoring the ignore list, runs once the quiet window passes, with the changed paths', async () => {
  const f = fixture([JOB({ on: { watch: { paths: ['{plugins.fp.dir}'], ignore: ['.git/', '.DS_Store'], quiet: '30s' } } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.watchCallbacks.length, 1, 'armed on the filled path');
  assert.equal(f.runs.length, 0);
  f.watchCallbacks[0]('change', '.git/index');
  f.watchCallbacks[0]('change', 'x/.DS_Store');
  f.clock.t += 60_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 0, 'ignored files are no change');
  f.watchCallbacks[0]('change', 'ks/MEMORY.md');
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 0, 'quiet window not over');
  f.watchCallbacks[0]('rename', 'ks/new.md');
  f.clock.t += 30_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  const stdin = JSON.parse(f.runs[0].stdin);
  assert.equal(stdin.trigger, 'watch');
  assert.deepEqual(stdin.changedPaths, ['ks/MEMORY.md', 'ks/new.md']);
});

test('watch: a placeholder that is not set means the job is not armed, and an Errors entry says why', async () => {
  const f = fixture([JOB({ on: { watch: { paths: ['{plugins.fp.missing}'] } } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.watchCallbacks.length, 0);
  assert.equal(f.runs.length, 0);
  assert.equal(r.status()[0].state, 'not-armed');
  assert.equal(f.problems.length, 1);
  assert.match(f.problems[0][2], /\{plugins\.fp\.missing\}/);
  r.reload();
  assert.equal(f.problems.length, 1, 'the same problem is not recorded again on every discovery');
});

test('peer: another device’s new signal runs the job with it; the same value again does not; own signals are not news', async () => {
  const f = fixture([JOB({ name: 'pull', on: { peer: 'push' } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  r.onDevices([{ deviceId: 'me', jobSignals: { 'fp/push/proj-1': 'mine' } }, { deviceId: 'd1', jobSignals: { 'fp/push/proj-1': 'h1' } }]);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  assert.equal(JSON.parse(f.runs[0].stdin).trigger, 'peer');
  assert.equal(JSON.parse(f.runs[0].stdin).peerSignal, 'h1');
  r.onDevices([{ deviceId: 'd1', jobSignals: { 'fp/push/proj-1': 'h1' } }]);
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  r.onDevices([{ deviceId: 'd1', jobSignals: { 'fp/push/proj-1': 'h2' } }]);
  f.clock.t += 45_000; // 60 s since the first peer run
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2);
  // a restarted daemon has seen h2 already
  const r2 = new PluginJobRunner(f.deps);
  r2.tick(f.clock.t);
  r2.onDevices([{ deviceId: 'd1', jobSignals: { 'fp/push/proj-1': 'h2' } }]);
  r2.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2, 'seen signals are kept in jobs-state.json');
});

test('signal: the script’s signal is merge-written under <plugin>/<job>/<project>; the same one twice is written once; a closed store keeps it for later', async () => {
  const f = fixture([JOB({ on: { every: '15s' } })]);
  f.results.push(ok('{"signal":"abc"}'), ok('{"signal":"abc"}'), ok('{"signal":"def"}'));
  f.canPublish.v = false;
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.deepEqual(f.published, [], 'store writes closed: kept');
  f.canPublish.v = true;
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.deepEqual(f.published, [['fp/push/proj-1', 'abc']]);
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.published.length, 2);
  assert.deepEqual(f.published[1], ['fp/push/proj-1', 'def']);
});

test('wake: only jobs with a wake trigger; start is given once per daemon run, not at every discovery', async () => {
  const f = fixture([JOB({ name: 'w', on: { wake: true } }), JOB({ name: 's', on: { start: true } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.deepEqual(f.runs.map((i) => JSON.parse(i.stdin).job), ['s']);
  r.reload();
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1, 'a rediscovery is not a start');
  r.onWake();
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.deepEqual(f.runs.map((i) => JSON.parse(i.stdin).job), ['s', 'w']);
  assert.equal(JSON.parse(f.runs[1].stdin).trigger, 'wake');
});

test('every: a job counts from its last run, kept across a restart', async () => {
  const f = fixture([JOB({ on: { every: '30m' } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  const r2 = new PluginJobRunner(f.deps);
  f.clock.t += 60_000;
  r2.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1, 'a restart does not run it again');
  f.clock.t += 30 * 60_000;
  r2.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2);
  const saved = JSON.parse(readFileSync(join(f.dataDir, 'jobs-state.json'), 'utf8'));
  assert.equal(saved.jobs['fp/push|proj-1'].failures, 0);
});

test('plugins that left or jobs switched off close their open problems; the daemon’s dead-key sweep keeps live plugin jobs', async () => {
  const f = fixture([JOB()]);
  const r = new PluginJobRunner(f.deps);
  r.reload();
  assert.deepEqual(r.jobIds(), ['fp/push']);
  const open = ['job:fp/push:proj-1', 'job:fp/push:proj-1:refused', 'job:gone/x:proj-1', 'job:linear'];
  assert.deepEqual(deadProblemKeys(open, { jobs: ['linear', ...r.jobIds()], listeners: [] }), ['job:gone/x:proj-1']);
  // the plugin is switched off
  applied(join(f.root, 'home'), f.project, []);
  r.reload();
  assert.deepEqual(r.jobIds(), []);
  assert.ok(f.solved.includes('job:fp/push:proj-1'));
});

test('refusals are recorded once and resolved when fixed', async () => {
  const f = fixture([JOB(), JOB()]);
  const r = new PluginJobRunner(f.deps);
  r.reload();
  r.reload();
  assert.equal(f.problems.length, 1);
  assert.equal(f.problems[0][0], 'job:fp/push:proj-1:refused');
  json(join(f.root, 'market', 'plugins', 'fp', 'keel-plugin.json'), { jobs: [JOB()] });
  r.reload();
  assert.ok(f.solved.includes('job:fp/push:proj-1:refused'));
});

test('peer: runs of one job that answer other devices are at least 60 s apart; the signal waits and is not lost', async () => {
  const f = fixture([JOB({ name: 'pull', on: { peer: 'push' } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  r.onDevices([{ deviceId: 'd1', jobSignals: { 'fp/push/proj-1': 'h1' } }]);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  r.onDevices([{ deviceId: 'd1', jobSignals: { 'fp/push/proj-1': 'h2' } }]);
  for (const dt of [15_000, 15_000, 15_000]) {
    f.clock.t += dt;
    r.tick(f.clock.t);
    await settle();
  }
  assert.equal(f.runs.length, 1, '45 s after the first peer run: still waiting');
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2);
  assert.equal(JSON.parse(f.runs[1].stdin).peerSignal, 'h2');
});

test('a job whose peer is itself is refused, with the reason on the Errors page', async () => {
  const f = fixture([JOB({ name: 'loop', on: { peer: 'loop' } }), JOB({ name: 'loop2', on: { peer: 'fp/loop2' } })]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  r.onDevices([{ deviceId: 'd1', jobSignals: { 'fp/loop/proj-1': 'x', 'fp/loop2/proj-1': 'y' } }]);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 0);
  assert.equal(f.problems.length, 2);
  assert.match(f.problems[0][2], /names the job itself/);
});

test('a rebuild (its declaration changed) keeps a run in flight: no second run beside it, and `start` is not given again', async () => {
  const f = fixture([JOB({ on: { start: true, every: '15s' } })]);
  const r = new PluginJobRunner(f.deps);
  f.hold = true;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  assert.equal(r.status()[0].state, 'running');
  json(join(f.root, 'market', 'plugins', 'fp', 'keel-plugin.json'), { jobs: [JOB({ on: { start: true, every: '15s' }, timeout: '3m' })] });
  r.reload();
  for (let i = 0; i < 4; i++) {
    f.clock.t += 15_000;
    r.tick(f.clock.t);
    await settle();
  }
  assert.equal(f.runs.length, 1, 'still the one run');
  assert.equal(r.status()[0].state, 'running');
  f.hold = false;
  f.pending.splice(0).forEach((fn) => fn());
  await settle();
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2, 'the next one is the `every`, not a second start');
  assert.equal(JSON.parse(f.runs[1].stdin).trigger, 'every');
  assert.equal(f.runs[1].timeoutMs, 180_000, 'and it runs on the new declaration');
});

test('a job that leaves discovery during a run is not run again, not listed, and forgotten when the run ends', async () => {
  const f = fixture([JOB({ on: { every: '15s' } })]);
  const r = new PluginJobRunner(f.deps);
  f.hold = true;
  r.tick(f.clock.t);
  await settle();
  json(join(f.root, 'market', 'plugins', 'fp', 'keel-plugin.json'), { jobs: [] });
  r.reload();
  assert.equal(r.status().length, 0);
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  // it comes back while the run is still going: still one run
  json(join(f.root, 'market', 'plugins', 'fp', 'keel-plugin.json'), { jobs: [JOB({ on: { every: '15s' } })] });
  r.reload();
  f.clock.t += 15_000;
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  f.hold = false;
  f.pending.splice(0).forEach((fn) => fn());
  await settle();
  assert.equal(r.status()[0].state, 'idle');
});

test('loginExec (real): the time limit ends at the script’s exit, not when something it started lets go of the pipes; the kill timer is cleared', async () => {
  const dir = tmp();
  const script = join(dir, 'bg.sh');
  const pidFile = join(dir, 'bg.pid');
  write(script, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\necho '{"summary":"done"}'\nexit 0\n`, true);
  const t = Date.now();
  const res = await loginExec({ file: script, cwd: dir, stdin: '', env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, timeoutMs: 3000 });
  assert.equal(res.timedOut, false, 'it exited at once: not a timeout');
  assert.equal(res.code, 0);
  assert.match(res.stdout, /done/);
  assert.ok(Date.now() - t < 2900 + 4000, 'the held pipes did not hold the run until the limit');
  await new Promise((r) => setTimeout(r, 300));
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'what it left behind is stopped');
});

test('loginExec (real): stdin reaches the script, its last stdout line is returned, a timeout kills its process group', async () => {
  const dir = tmp();
  const script = join(dir, 's.sh');
  write(script, '#!/bin/sh\ncat > "$TMPDIR_OUT"\necho "progress"\necho \'{"summary":"hi"}\'\n', true);
  const out = join(dir, 'in.json');
  const res = await loginExec({ file: script, cwd: dir, stdin: '{"a":1}', env: { PATH: '/usr/bin:/bin', TMPDIR_OUT: out, HOME: process.env.HOME }, timeoutMs: 20_000 });
  assert.equal(res.code, 0);
  assert.equal(readFileSync(out, 'utf8'), '{"a":1}');
  assert.equal(res.stdout.trim().split('\n').pop(), '{"summary":"hi"}');

  const slow = join(dir, 'slow.sh');
  const pidFile = join(dir, 'child.pid');
  write(slow, `#!/bin/sh\nsleep 60 &\necho $! > "${pidFile}"\nwait\n`, true);
  const t = Date.now();
  const r2 = await loginExec({ file: slow, cwd: dir, stdin: '', env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, timeoutMs: 6000 });
  assert.equal(r2.timedOut, true);
  assert.ok(Date.now() - t < 20_000);
  assert.ok(existsSync(pidFile), "the script started before the timeout");
  await new Promise((res) => setTimeout(res, 300));
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'the script’s own child was stopped with it');
  const bad = await loginExec({ file: join(dir, 'missing.sh'), cwd: dir, stdin: '', env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, timeoutMs: 5000 });
  assert.notEqual(bad.code, 0);
});

// ── the `record` trigger ────────────────────────────────────────────────────

const rec = (uid: string, createdAt: string, over: Partial<PluginRecordDoc> = {}): PluginRecordDoc => ({
  uid, plugin: 'fp', collection: 'notes', projectId: 'proj-1', device: 'me', data: { text: uid }, createdAt, updatedAt: createdAt, createdBy: 'other', ...over,
});
const at = (n: number): string => new Date(Date.UTC(2026, 11, 18, 10, 0, n)).toISOString();
const RJOB = (over: Record<string, unknown> = {}) => JOB({ name: 'inbox', on: { record: 'notes' }, ...over });

/** A runner whose record plumbing is captured: the feeds asked for, and the timers it would set. */
function recordRunner(f: Fixture) {
  const feeds: Array<Array<{ plugin: string; collection: string }>> = [];
  const timers: Array<() => void> = [];
  f.clock.t = Date.UTC(2026, 11, 18, 10, 0, 0);
  const r = new PluginJobRunner({ ...f.deps, feeds: (w) => void feeds.push(w), schedule: (fn) => void timers.push(fn) });
  return { r, feeds, timers };
}
/** Time passes past the quiet window; the daemon's clock ticks. */
const settleRecords = async (f: Fixture, r: PluginJobRunner): Promise<void> => {
  f.clock.t += RECORD_QUIET_MS + 100;
  r.tick(f.clock.t);
  await settle();
};

test('record: the job asks for its collection’s listener; no start trigger, so nothing runs at the first tick; switching it off drops the listener', () => {
  const f = fixture([RJOB(), JOB({ name: 'other', enabled: false, on: { record: 'tasks' } })]);
  const { r, feeds } = recordRunner(f);
  r.tick(f.clock.t);
  assert.equal(f.runs.length, 0);
  assert.deepEqual(feeds.at(-1), [{ plugin: 'fp', collection: 'notes' }], 'only armed (enabled) jobs count');
  assert.deepEqual(r.status().find((s) => s.name === 'inbox')!.triggers, ['record notes', 'manual']);
});

test('record: a job with no armed record job asks for no listener, and a refused one (undeclared collection) shows why', () => {
  const f = fixture([RJOB({ on: { record: 'missing' } }), JOB({ name: 'plain' })]);
  const { r, feeds } = recordRunner(f);
  r.tick(f.clock.t);
  assert.deepEqual(feeds.at(-1), []);
  assert.ok(f.problems.some(([k, , m]) => k === 'job:fp/inbox:proj-1:refused' && /not one of this plugin's own/.test(m)));
  assert.equal(r.status().find((s) => s.name === 'inbox')!.state, 'refused');
});

test('record: the first snapshot is a baseline (old records are not replayed); a new record then runs the job once, with stdin `records` as data get prints it', async () => {
  const f = fixture([RJOB()]);
  const { r, timers } = recordRunner(f);
  r.tick(f.clock.t);
  const old = [rec('old2', at(-50)), rec('old1', at(-60))]; // newest first, as the listener gives them
  r.onRecords('fp', 'notes', old);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 0, 'what was there before the job was armed is not handed over');
  assert.equal(timers.length, 0);
  const fresh = rec('new1', at(30), { data: { text: 'hello', n: 1 } });
  r.onRecords('fp', 'notes', [fresh, ...old]);
  assert.equal(timers.length, 1, 'a timer is set to start the run after the quiet window');
  r.tick(f.clock.t); // before the quiet window: nothing
  await settle();
  assert.equal(f.runs.length, 0);
  f.clock.t = Date.UTC(2026, 11, 18, 10, 0, 40);
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  const stdin = JSON.parse(f.runs[0].stdin);
  assert.equal(stdin.trigger, 'record');
  assert.deepEqual(stdin.records, [fresh], 'the record as `keel board data get` prints it, nothing added');
  assert.equal(stdin.job, 'inbox');
});

test('record: a repeated or identical snapshot never runs the job again; a later new record does', async () => {
  const f = fixture([RJOB()]);
  const { r } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  const a = rec('a', at(5));
  r.onRecords('fp', 'notes', [a]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1);
  for (let i = 0; i < 3; i++) r.onRecords('fp', 'notes', [a]);
  r.onRecords('fp', 'notes', [{ ...a, data: { text: 'edited by the job' }, updatedAt: at(9) }]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1, 'the same snapshot again, or the job’s own update of a record it was given');
  const b = rec('b', at(20));
  r.onRecords('fp', 'notes', [b, a]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 2);
  assert.deepEqual(JSON.parse(f.runs[1].stdin).records.map((x: PluginRecordDoc) => x.uid), ['b']);
});

test('record: a record that arrives while the job runs waits for the next run; none is handed twice', async () => {
  const f = fixture([RJOB()]);
  const { r } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  r.onRecords('fp', 'notes', [rec('a', at(5))]);
  f.hold = true;
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1);
  r.onRecords('fp', 'notes', [rec('b', at(6)), rec('a', at(5))]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1, 'still running');
  f.hold = false;
  f.pending.splice(0).forEach((fn) => fn());
  await settle();
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2);
  assert.deepEqual(JSON.parse(f.runs[1].stdin).records.map((x: PluginRecordDoc) => x.uid), ['b']);
});

test('record: several records together are one run, oldest first', async () => {
  const f = fixture([RJOB()]);
  const { r, timers } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  r.onRecords('fp', 'notes', [rec('c', at(7)), rec('a', at(5))]);
  f.clock.t += 400;
  r.onRecords('fp', 'notes', [rec('c', at(7)), rec('b', at(6)), rec('a', at(5))]);
  assert.equal(timers.length, 2, 'a timer for each arrival; the later ones find nothing due');
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(JSON.parse(f.runs[0].stdin).records.map((x: PluginRecordDoc) => x.uid), ['a', 'b', 'c']);
});

test('record: only the job’s own project’s records, and only its own collection, are handed over', async () => {
  const f = fixture([RJOB()]);
  const { r } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  r.onRecords('fp', 'notes', [rec('other-proj', at(5), { projectId: 'proj-2' }), rec('mine', at(6))]);
  r.onRecords('fp', 'tasks', [rec('task', at(7), { collection: 'tasks' })]);
  r.onRecords('someone-else', 'notes', [rec('foreign', at(8), { plugin: 'someone-else' })]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(JSON.parse(f.runs[0].stdin).records.map((x: PluginRecordDoc) => x.uid), ['mine']);
});

test('record: what was handed over survives a daemon restart (no replay, new ones still arrive); the first arm of a second project baselines too', async () => {
  const f = fixture([RJOB()]);
  const one = recordRunner(f);
  one.r.tick(f.clock.t);
  one.r.onRecords('fp', 'notes', []);
  one.r.onRecords('fp', 'notes', [rec('a', at(5))]);
  await settleRecords(f, one.r);
  assert.equal(f.runs.length, 1);
  one.r.stop();
  // the daemon starts again on the same data folder; the listener's first snapshot holds everything
  const two = recordRunner(f);
  f.clock.t = Date.UTC(2026, 11, 18, 10, 5, 0);
  two.r.tick(f.clock.t);
  two.r.onRecords('fp', 'notes', [rec('a', at(5))]);
  await settleRecords(f, two.r);
  assert.equal(f.runs.length, 1, 'no replay');
  const state = JSON.parse(readFileSync(join(f.dataDir, 'jobs-state.json'), 'utf8')).jobs['fp/inbox|proj-1'].records;
  assert.deepEqual(Object.keys(state.seen), ['a']);
  two.r.onRecords('fp', 'notes', [rec('b', at(310)), rec('a', at(5))]);
  await settleRecords(f, two.r);
  assert.equal(f.runs.length, 2);
  assert.deepEqual(JSON.parse(f.runs[1].stdin).records.map((x: PluginRecordDoc) => x.uid), ['b']);
});

test('record: a record that was written offline and reaches the store late (older createdAt than one handed) is still handed over', async () => {
  const f = fixture([RJOB()]);
  const { r } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  r.onRecords('fp', 'notes', [rec('late-newest', at(50))]);
  await settleRecords(f, r);
  r.onRecords('fp', 'notes', [rec('late-newest', at(50)), rec('offline', at(10))]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 2);
  assert.deepEqual(JSON.parse(f.runs[1].stdin).records.map((x: PluginRecordDoc) => x.uid), ['offline']);
});

test('record: a failed run is not handed the same records again by the next snapshot; with a retry they are given back to that retry', async () => {
  const f = fixture([RJOB()]);
  const { r } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  f.results.push(fail());
  r.onRecords('fp', 'notes', [rec('a', at(5))]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1);
  r.onRecords('fp', 'notes', [rec('a', at(5))]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1, 'no retry configured: handed over once, even though it failed');

  const g = fixture([RJOB({ retry: '1m' })]);
  const two = recordRunner(g);
  two.r.tick(g.clock.t);
  two.r.onRecords('fp', 'notes', []);
  g.results.push(fail());
  two.r.onRecords('fp', 'notes', [rec('a', at(5))]);
  await settleRecords(g, two.r);
  assert.equal(g.runs.length, 1);
  g.clock.t += 60_000;
  two.r.tick(g.clock.t);
  await settle();
  assert.equal(g.runs.length, 2, 'the retry runs again');
  assert.deepEqual(JSON.parse(g.runs[1].stdin).records.map((x: PluginRecordDoc) => x.uid), ['a'], 'with the records it failed on');
});

test('record: a job armed after its listener snapshot arrived is baselined from it, not at the next change', async () => {
  const f = fixture([RJOB()]);
  const { r } = recordRunner(f);
  r.onRecords('fp', 'notes', [rec('old', at(-5))]); // nobody armed yet: held
  r.tick(f.clock.t); // discovery arms the job; the held snapshot baselines it
  r.onRecords('fp', 'notes', [rec('old', at(-5)), rec('new', at(5))]);
  await settleRecords(f, r);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(JSON.parse(f.runs[0].stdin).records.map((x: PluginRecordDoc) => x.uid), ['new']);
});

test('record: stdin `records` is empty for every other trigger', async () => {
  const f = fixture([JOB()]);
  const r = new PluginJobRunner(f.deps);
  r.tick(f.clock.t);
  await settle();
  assert.deepEqual(JSON.parse(f.runs[0].stdin).records, []);
});

test('record: a manual run (or start) inside the quiet window gets no records; they come in the record run that follows, started by a timer, not the 15 s clock', async () => {
  const f = fixture([RJOB()]);
  const { r, timers } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  r.onRecords('fp', 'notes', [rec('a', at(5))]);
  assert.deepEqual(r.runNow('fp/inbox', 'proj-1'), { ok: true }); // inside the quiet window
  await settle();
  assert.equal(f.runs.length, 1);
  const manual = JSON.parse(f.runs[0].stdin);
  assert.equal(manual.trigger, 'manual');
  assert.deepEqual(manual.records, [], 'records only for the record trigger');
  timers.length = 0;
  f.clock.t += RECORD_QUIET_MS + 100;
  // the run ended while the record waited: a timer was set to look again
  r.onRecords('fp', 'notes', [rec('a', at(5))]); // a repeat of the snapshot changes nothing
  assert.equal(timers.length, 0, 'nothing new, no timer');
  r.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 2);
  assert.equal(JSON.parse(f.runs[1].stdin).trigger, 'record');
  assert.deepEqual(JSON.parse(f.runs[1].stdin).records.map((x: PluginRecordDoc) => x.uid), ['a']);
});

test('record: a run that ends with records still waiting sets a timer to look again', async () => {
  const f = fixture([RJOB()]);
  const { r, timers } = recordRunner(f);
  r.tick(f.clock.t);
  r.onRecords('fp', 'notes', []);
  r.onRecords('fp', 'notes', [rec('a', at(5))]);
  f.hold = true;
  r.runNow('fp/inbox', 'proj-1');
  await settle();
  timers.length = 0;
  f.hold = false;
  f.pending.splice(0).forEach((fn) => fn());
  await settle();
  assert.equal(timers.length, 1, 'the manual run left record `a` pending: look again soon');
  f.clock.t += RECORD_QUIET_MS + 100;
  timers[0]();
  await settle();
  assert.equal(f.runs.length, 2);
  assert.equal(JSON.parse(f.runs[1].stdin).trigger, 'record');
});

test('record: the store’s listener through RecordFeeds into the runner (in-memory store): baseline, new record, repeated snapshots, another Mac’s record', async () => {
  const { createMemoryProvider } = await import('./db/providers/memory.js');
  const { LiveMirror } = await import('./live-mirror.js');
  const { RecordFeeds } = await import('./plugin-record-handover.js');
  const store = createMemoryProvider().devices();
  const mirror = new LiveMirror();
  const f = fixture([RJOB()]);
  f.clock.t = Date.UTC(2026, 11, 18, 10, 0, 0);
  const timers: Array<() => void> = [];
  let runner: PluginJobRunner | null = null;
  const feeds = new RecordFeeds({ mirror, store, deviceId: 'me', onRecords: (p, c, rs) => runner?.onRecords(p, c, rs) });
  await store.addPluginRecord!(rec('before', at(-30)));
  runner = new PluginJobRunner({ ...f.deps, feeds: (w) => feeds.sync(w), schedule: (fn) => void timers.push(fn) });
  runner.tick(f.clock.t); // discovery: the listener attaches, its first snapshot is the baseline
  await settle();
  assert.deepEqual(mirror.status().map((s) => s.name), ['pluginRecords:fp/notes']);
  assert.equal(f.runs.length, 0);
  await store.addPluginRecord!(rec('mine', at(10)));
  await store.addPluginRecord!(rec('theirs', at(11), { device: 'someone-else' }));
  await store.mergePluginRecord!('mine', { seen: true }, at(12)); // the fake re-fires on any write
  await settle();
  f.clock.t += RECORD_QUIET_MS + 100;
  runner.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1);
  assert.deepEqual(JSON.parse(f.runs[0].stdin).records.map((x: PluginRecordDoc) => x.uid), ['mine']);
  await store.mergePluginRecord!('mine', { done: true }, at(13));
  f.clock.t += RECORD_QUIET_MS + 100;
  runner.tick(f.clock.t);
  await settle();
  assert.equal(f.runs.length, 1, 'the job updating its own record is not news');
  mirror.stopAll();
});
