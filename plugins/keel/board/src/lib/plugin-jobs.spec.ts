// Plugin jobs, the pure part (lib/plugin-jobs.ts). Fake plugins in throwaway folders; nothing here names a real project.
import { strict as assert } from 'node:assert';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import {
  LockSet,
  decide,
  discoverProject,
  claudePluginKeys,
  enabledPluginKeys,
  listedPluginKeys,
  fillPlaceholders,
  findPluginFolder,
  giveBack,
  isIgnored,
  jobEnv,
  lockKey,
  mergedConfig,
  newPeerSignals,
  newRuntime,
  noteChange,
  noteRecords,
  parseDuration,
  parseJobOutput,
  parseJobs,
  parseRegistryLayers,
  pluginVersionFor,
  problemKey,
  refusedKey,
  unmetRequires,
  signalKey,
  stderrTail,
  take,
  MAX_RECORDS_PER_RUN,
  RECORD_QUIET_MS,
  type JobSpec,
  type Locations,
} from './plugin-jobs.js';
import { fixtureCases, layOut } from './keel-root-fixture.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'pjobs-'));
  made.push(d);
  return d;
};
const write = (path: string, text: string, exec = false): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (exec) chmodSync(path, 0o755);
};
const json = (path: string, v: unknown): void => write(path, JSON.stringify(v));

/** A Claude config folder with a directory marketplace `mk` holding the given plugins, each with its keel-plugin.json. */
function world(plugins: Record<string, { jobs?: unknown; scripts?: string[]; data?: unknown }>, market = 'mk') {
  const root = tmp();
  const home = join(root, 'home');
  const claudeDir = join(home, '.claude');
  const configDir = join(home, '.config', 'keel');
  const mkDir = join(root, `market-${market}`);
  json(join(claudeDir, 'plugins', 'known_marketplaces.json'), { [market]: { source: { source: 'directory', path: mkDir }, installLocation: mkDir } });
  json(join(mkDir, '.claude-plugin', 'marketplace.json'), { name: market, plugins: Object.keys(plugins).map((n) => ({ name: n, source: `./plugins/${n}` })) });
  for (const [name, p] of Object.entries(plugins)) {
    const dir = join(mkDir, 'plugins', name);
    json(join(dir, '.claude-plugin', 'plugin.json'), { name, version: '1.0.0' });
    if (p.jobs !== undefined) json(join(dir, 'keel-plugin.json'), { jobs: p.jobs, ...(p.data !== undefined ? { data: p.data } : {}) });
    for (const s of p.scripts ?? []) write(join(dir, s), '#!/bin/sh\nexit 0\n', true);
  }
  const project = join(root, 'proj');
  mkdirSync(project, { recursive: true });
  const loc: Locations = { home, claudeDir, configDir };
  return { root, home, claudeDir, mkDir, project, loc };
}

/** The project's shared plugin list as this Mac applied it (world's config folder). */
const on = (project: string, keys: string[]): void =>
  json(join(dirname(project), 'home', '.config', 'keel', 'projects.json'), { v: 1, projects: { p: { id: 'p', name: 'p', roots: [project], keelPluginsApplied: keys } } });

const JOB = { name: 'push', enabled: true, run: 'scripts/push.sh', on: { start: true } };

test('parseDuration: "90s", "5m", "2h", "500ms"; a bare number or nonsense is not one', () => {
  assert.equal(parseDuration('90s'), 90_000);
  assert.equal(parseDuration('5m'), 300_000);
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('500ms'), 500);
  for (const bad of [30, '30', '5 min', '0s', '', null, undefined, '-5s']) assert.equal(parseDuration(bad), null, String(bad));
});

test('parseJobs: a well-formed job, every field read', () => {
  const w = world({ p1: { scripts: ['scripts/push.sh'] } });
  const folder = join(w.mkDir, 'plugins', 'p1');
  const r = parseJobs('p1', folder, [
    { name: 'push', enabled: true, run: 'scripts/push.sh', lock: 'memory', timeout: '2m', retry: '30s', on: { start: true, wake: true, every: '30m', watch: { paths: ['{a.b}'], ignore: ['.git/'], quiet: '2m' }, peer: 'pull' } },
  ]);
  assert.deepEqual(r.problems, []);
  const j = r.specs[0];
  assert.equal(j.id, 'p1/push');
  assert.equal(j.enabled, true);
  assert.equal(j.every, 1_800_000);
  assert.deepEqual(j.watch, { paths: ['{a.b}'], ignore: ['.git/'], quietMs: 120_000 });
  assert.equal(j.peer, 'p1/pull', 'a peer without a slash is a job of the same plugin');
  assert.equal(j.lock, 'p1:memory', 'a lock belongs to its plugin');
  assert.equal(j.timeoutMs, 120_000);
  assert.equal(j.retryMs, 30_000);
  assert.equal(j.runPath, join(folder, 'scripts/push.sh'));
});

test('parseJobs: defaults (disabled, 5 min timeout, no retry) and a peer naming another plugin', () => {
  const w = world({ p1: {} });
  const folder = join(w.mkDir, 'plugins', 'p1');
  const r = parseJobs('p1', folder, [{ name: 'a', run: 'x.sh', on: { peer: 'other/job' } }]);
  assert.deepEqual(r.problems, []);
  assert.equal(r.specs[0].enabled, false);
  assert.equal(r.specs[0].timeoutMs, 300_000);
  assert.equal(r.specs[0].retryMs, null);
  assert.equal(r.specs[0].peer, 'other/job');
});

test('parseJobs: a duplicate name is refused (the first stays)', () => {
  const w = world({ p1: { scripts: ['scripts/push.sh'] } });
  const r = parseJobs('p1', join(w.mkDir, 'plugins', 'p1'), [JOB, { ...JOB, run: 'scripts/other.sh' }]);
  assert.equal(r.specs.length, 1);
  assert.equal(r.specs[0].runPath.endsWith('scripts/push.sh'), true);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0].message, /declared twice/);
  assert.equal(r.problems[0].name, 'push');
});

test('parseJobs: what is refused', () => {
  const w = world({ p1: { scripts: ['scripts/push.sh'] } });
  const folder = join(w.mkDir, 'plugins', 'p1');
  const cases: Array<[unknown, RegExp]> = [
    [{ ...JOB, on: { every: '20s' } }, /multiple of 15 s/],
    [{ ...JOB, on: { every: 30 } }, /duration/],
    [{ ...JOB, on: { sometimes: true } }, /unknown trigger/],
    [{ ...JOB, on: { watch: { paths: [] } } }, /at least one path/],
    [{ ...JOB, on: { watch: { paths: ['x'], quiet: 5 } } }, /quiet/],
    [{ ...JOB, run: '../outside.sh' }, /inside the plugin/],
    [{ ...JOB, run: '/bin/sh' }, /inside the plugin/],
    [{ ...JOB, run: 'scripts/missing.sh' }, /does not exist/],
    [{ ...JOB, timeout: 'soon' }, /timeout/],
    [{ ...JOB, retry: '1' }, /retry/],
    [{ ...JOB, lock: 'two words' }, /lock/],
    [{ ...JOB, extra: 1 }, /unknown field/],
    [{ ...JOB, name: 'a/b' }, /letters, digits/],
    [{ run: 'x' }, /no `name`/],
    ['nope', /not an object/],
    [{ ...JOB, on: { peer: 'a/b/c' } }, /not a job id/],
    [{ ...JOB, on: { peer: 'push' } }, /names the job itself/],
    [{ ...JOB, on: { peer: 'p1/push' } }, /names the job itself/],
  ];
  for (const [job, why] of cases) {
    const r = parseJobs('p1', folder, [job]);
    assert.equal(r.specs.length, 0, JSON.stringify(job));
    assert.match(r.problems[0].message, why, JSON.stringify(job));
  }
  assert.match(parseJobs('p1', folder, { not: 'array' }).problems[0].message, /not an array/);
});

test('parseJobs: a script that is not executable, or that is a link out of the plugin, is refused; a disabled job’s script is not looked at', () => {
  const w = world({ p1: {} });
  const folder = join(w.mkDir, 'plugins', 'p1');
  write(join(folder, 'scripts', 'plain.sh'), 'x');
  assert.match(parseJobs('p1', folder, [{ ...JOB, run: 'scripts/plain.sh' }]).problems[0].message, /not executable/);
  const outside = join(w.root, 'elsewhere.sh');
  write(outside, 'x', true);
  symlinkSync(outside, join(folder, 'scripts', 'link.sh'));
  assert.match(parseJobs('p1', folder, [{ ...JOB, run: 'scripts/link.sh' }]).problems[0].message, /outside the plugin/);
  assert.deepEqual(parseJobs('p1', folder, [{ ...JOB, enabled: false, run: 'scripts/none.sh' }]).problems, []);
});

test('claudePluginKeys: true in any of the three settings files; false does not count; sorted', () => {
  const w = world({});
  json(join(w.project, '.claude', 'settings.local.json'), { enabledPlugins: { 'b@m': true, 'off@m': false } });
  json(join(w.project, '.claude', 'settings.json'), { enabledPlugins: { 'a@m': true, 'off@m': false } });
  json(join(w.claudeDir, 'settings.json'), { enabledPlugins: { 'c@m': true, 'not a key': true } });
  assert.deepEqual(claudePluginKeys(w.project, w.loc), ['a@m', 'b@m', 'c@m']);
  assert.deepEqual(enabledPluginKeys(w.project, w.loc), [], 'no list: only keel is on in the project');
});

test('enabledPluginKeys: the shared list as this Mac applied it (keelPluginsApplied), nothing else; claudePluginKeys says what Claude Code loads', () => {
  const w = world({});
  json(join(w.project, '.claude', 'settings.local.json'), { enabledPlugins: { 'claude-only@m': true } });
  const entry = (more: Record<string, unknown>) => json(join(w.loc.configDir, 'projects.json'), { v: 1, projects: { p: { id: 'p', name: 'p', roots: [w.project], ...more } } });
  entry({ settings: { agent: 'codex', keelPlugins: ['keel-linear@keel'] } });
  assert.equal(listedPluginKeys(w.project, w.loc), null, 'shared, not applied here');
  assert.deepEqual(enabledPluginKeys(w.project, w.loc), []);
  entry({ keelPluginsApplied: ['keel-linear@keel', 'bare', 'ks-karmasuite@karmasuite', '../x@y', 7, 'bare'] });
  assert.deepEqual(enabledPluginKeys(w.project, w.loc), ['bare@keel', 'keel-linear@keel', 'ks-karmasuite@karmasuite']);
  assert.deepEqual(claudePluginKeys(w.project, w.loc), ['claude-only@m']);
  entry({ keelPluginsApplied: [] });
  assert.deepEqual(enabledPluginKeys(w.project, w.loc), [], 'an applied empty list: nothing on');
});

test('findPluginFolder: a directory marketplace in place; else the installed entry for the project', () => {
  const w = world({ p1: {} });
  assert.equal(findPluginFolder('p1@mk', w.project, w.loc), join(w.mkDir, 'plugins', 'p1'));
  assert.equal(findPluginFolder('p1@elsewhere', w.project, w.loc), null);
  const cache = join(w.root, 'cache', 'p2', '1.0.0');
  mkdirSync(cache, { recursive: true });
  json(join(w.claudeDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'p2@other': [{ scope: 'local', projectPath: w.project, installPath: cache, version: '1.0.0' }] } });
  assert.equal(findPluginFolder('p2@other', w.project, w.loc), cache);
  assert.equal(findPluginFolder('p2@other', join(w.root, 'not-the-project'), w.loc), cache, 'with no entry for the project, the newest install');
});

test('mergedConfig: profile, then settings, then overrides by dotted key (plugin names keep their dashes)', () => {
  const cfg = mergedConfig({
    keelProfile: { knowledge: { path: '~/kb' }, worktree: { dir: '../wt', copy: ['a'] } },
    settings: { plugins: { 'my-plugin': { memory: { dir: '~/mem' } } }, board: true },
    overrides: { 'knowledge.path': '/other/kb', 'plugins.my-plugin.memory.dir': '$HOME/mem2', 'plugins.my-plugin.extra': 'x' },
  });
  assert.deepEqual(cfg, {
    knowledge: { path: '/other/kb' },
    worktree: { dir: '../wt', copy: ['a'] },
    plugins: { 'my-plugin': { memory: { dir: '$HOME/mem2' }, extra: 'x' } },
    board: true,
  });
  assert.deepEqual(mergedConfig(undefined), {});
});

test('fillPlaceholders: string and number values fill; anything else is missing, all missing keys named', () => {
  const cfg = { plugins: { 'my-plugin': { memory: { dir: '~/mem' } } }, n: 5, obj: { a: 1 }, empty: '' };
  assert.deepEqual(fillPlaceholders('{plugins.my-plugin.memory.dir}/x', cfg), { ok: true, value: '~/mem/x' });
  assert.deepEqual(fillPlaceholders('{n}', cfg), { ok: true, value: '5' });
  assert.deepEqual(fillPlaceholders('plain', cfg), { ok: true, value: 'plain' });
  assert.deepEqual(fillPlaceholders('{nope.x}/{obj}/{empty}', cfg), { ok: false, missing: ['nope.x', 'obj', 'empty'] });
});

test('parseRegistryLayers: the per-project fields of projects.json; broken JSON is null', () => {
  const m = parseRegistryLayers(JSON.stringify({ v: 1, projects: { a: { id: 'a', settings: { x: 1 }, overrides: { y: 'z' }, keelProfile: { q: 1 } }, b: { id: 'b' } } }))!;
  assert.deepEqual(m.get('a'), { keelProfile: { q: 1 }, settings: { x: 1 }, overrides: { y: 'z' } });
  assert.deepEqual(m.get('b'), { keelProfile: undefined, settings: undefined, overrides: undefined });
  assert.equal(parseRegistryLayers('{nope'), null);
  assert.equal(parseRegistryLayers(null), null);
});

test('discoverProject: jobs of the plugins switched on; one that is not switched on contributes none', () => {
  const w = world({ p1: { jobs: [JOB], scripts: ['scripts/push.sh'] }, p2: { jobs: [{ ...JOB, name: 'x' }], scripts: ['scripts/push.sh'] } });
  on(w.project, ['p1@mk']);
  const d = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc);
  assert.deepEqual(d.problems, []);
  assert.deepEqual(d.jobs.map((j) => [j.id, j.enabled, j.problem]), [['p1/push', true, null]]);
});

test('discoverProject: the same plugin name from two marketplaces: the first key wins, the second is refused with a reason', () => {
  const w = world({ p1: { jobs: [JOB], scripts: ['scripts/push.sh'] } });
  // a second marketplace `zz` with its own p1
  const zz = join(w.root, 'market-zz');
  json(join(w.claudeDir, 'plugins', 'known_marketplaces.json'), {
    mk: { source: { source: 'directory', path: join(w.root, 'market-mk') }, installLocation: join(w.root, 'market-mk') },
    zz: { source: { source: 'directory', path: zz }, installLocation: zz },
  });
  json(join(zz, '.claude-plugin', 'marketplace.json'), { name: 'zz', plugins: [{ name: 'p1', source: './plugins/p1' }] });
  json(join(zz, 'plugins', 'p1', '.claude-plugin', 'plugin.json'), { name: 'p1' });
  json(join(zz, 'plugins', 'p1', 'keel-plugin.json'), { jobs: [{ name: 'push', enabled: true, run: 'scripts/push.sh' }, { name: 'extra', run: 'scripts/push.sh' }] });
  on(w.project, ['p1@zz', 'p1@mk']);
  const d = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc);
  const good = d.jobs.filter((j) => !j.problem);
  assert.deepEqual(good.map((j) => j.id), ['p1/push']);
  assert.equal(good[0].spec!.pluginRoot, join(w.mkDir, 'plugins', 'p1'), 'p1@mk sorts before p1@zz');
  const refused = d.jobs.filter((j) => j.problemKind === 'refused');
  assert.deepEqual(refused.map((j) => j.id).sort(), ['p1/extra', 'p1/push']);
  assert.equal(d.problems.length, 2);
  assert.ok(d.problems.every((p) => p.key.startsWith('job:p1/') && p.key.endsWith(':proj-1:refused') && /p1@mk/.test(p.message)));
});

test('discoverProject: a duplicate name inside a plugin is reported under its refused key', () => {
  const w = world({ p1: { jobs: [JOB, JOB], scripts: ['scripts/push.sh'] } });
  on(w.project, ['p1@mk']);
  const d = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc);
  assert.deepEqual(d.problems.map((p) => p.key), [refusedKey('p1/push', 'proj-1')]);
  assert.notEqual(refusedKey('p1/push', 'proj-1'), problemKey('p1/push', 'proj-1'), 'the failed-runs key stays free');
  assert.equal(d.jobs.filter((j) => !j.problem).length, 1);
});

test('discoverProject: watch placeholders filled from settings and overrides; ~, $HOME and ${HOME} expand; relative paths start at the root', () => {
  const w = world({
    p1: {
      scripts: ['scripts/push.sh'],
      jobs: [{ ...JOB, on: { watch: { paths: ['{plugins.p1.dir}', '$HOME/two', '${HOME}/three', 'rel/four', '~/{plugins.p1.sub}'] } } }],
    },
  });
  on(w.project, ['p1@mk']);
  const d = discoverProject(
    { id: 'proj-1', name: 'proj', root: w.project, layers: { settings: { plugins: { p1: { dir: '~/one', sub: 'five' } } }, overrides: { 'plugins.p1.dir': '~/one-override' } } },
    w.loc,
  );
  assert.deepEqual(d.problems, []);
  assert.deepEqual(d.jobs[0].watchPaths, [
    join(w.home, 'one-override'),
    join(w.home, 'two'),
    join(w.home, 'three'),
    join(w.project, 'rel/four'),
    join(w.home, 'five'),
  ]);
});

test('discoverProject: a placeholder that cannot be filled: not armed, and the error says which key', () => {
  const w = world({ p1: { scripts: ['scripts/push.sh'], jobs: [{ ...JOB, on: { watch: { paths: ['{plugins.p1.dir}'] } } }] } });
  on(w.project, ['p1@mk']);
  const d = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc);
  assert.equal(d.jobs[0].problemKind, 'not-armed');
  assert.deepEqual(d.jobs[0].watchPaths, []);
  assert.equal(d.problems.length, 1);
  assert.match(d.problems[0].message, /\{plugins\.p1\.dir\}/);
});

test('discoverProject: a disabled job with an unfilled placeholder is not an error (it never arms)', () => {
  const w = world({ p1: { jobs: [{ ...JOB, enabled: false, on: { watch: { paths: ['{nope}'] } } }] } });
  on(w.project, ['p1@mk']);
  const d = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc);
  assert.deepEqual(d.problems, []);
  assert.equal(d.jobs[0].enabled, false);
  assert.equal(d.jobs[0].problem, null);
});

test('unmetRequires: >=x.y.z per plugin; older, missing or unreadable holds back; none is fine', () => {
  const v = (m: Record<string, string>) => (n: string) => m[n] ?? null;
  assert.equal(unmetRequires(undefined, v({})), null);
  assert.equal(unmetRequires({ 'keel-board': '>=0.25.0' }, v({ 'keel-board': '0.25.0' })), null);
  assert.equal(unmetRequires({ 'keel-board': '>= 0.25.0', keel: '>=2.12.0' }, v({ 'keel-board': '0.26.1', keel: '2.13.0' })), null);
  assert.match(unmetRequires({ 'keel-board': '>=0.25.0' }, v({ 'keel-board': '0.24.9' }))!, /requires keel-board >=0\.25\.0, and this Mac runs 0\.24\.9/);
  assert.match(unmetRequires({ keel: '>=2.0.0' }, v({}))!, /not found on this Mac/);
  for (const bad of [{ keel: '^2.0.0' }, { keel: 2 }, { keel: '>=2.0' }]) assert.match(unmetRequires(bad, v({ keel: '9.9.9' }))!, /only ">=x\.y\.z"/);
  assert.match(unmetRequires(['keel'], v({}))!, /not an object/);
});

test('discoverProject: unmet `requires` holds every enabled job back (not armed, on the Errors page); met, they arm', () => {
  const w = world({ p1: { jobs: [JOB, { ...JOB, name: 'off', enabled: false }], scripts: ['scripts/push.sh'] } });
  json(join(w.mkDir, 'plugins', 'p1', 'keel-plugin.json'), { requires: { 'keel-board': '>=0.25.0' }, jobs: [JOB, { ...JOB, name: 'off', enabled: false }] });
  on(w.project, ['p1@mk']);
  const old = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc, undefined, (n) => (n === 'keel-board' ? '0.24.0' : null));
  const push = old.jobs.find((j) => j.name === 'push')!;
  assert.equal(push.problemKind, 'not-armed');
  assert.match(push.problem!, /held back: it requires keel-board >=0\.25\.0, and this Mac runs 0\.24\.0/);
  assert.deepEqual(old.problems.map((p) => [p.key, p.title]), [[refusedKey('p1/push', 'proj-1'), 'Job p1/push (proj) held back']]);
  assert.equal(old.jobs.find((j) => j.name === 'off')!.problem, null, 'a disabled job is just off');
  const now = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc, undefined, () => '0.25.0');
  assert.deepEqual(now.problems, []);
  assert.equal(now.jobs.find((j) => j.name === 'push')!.problem, null);
});

test('pluginVersionFor: the copy the project loads, under the key it is switched on with, else <name>@keel', () => {
  const w = world({ p1: {} });
  on(w.project, ['p1@mk']);
  assert.equal(pluginVersionFor('p1', w.project, w.loc), '1.0.0');
  assert.equal(pluginVersionFor('nope', w.project, w.loc), null);
});

// ── triggers ────────────────────────────────────────────────────────────────

const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  id: 'p/j', plugin: 'p', name: 'j', enabled: true, runPath: '/x', pluginRoot: '/', every: null, watch: null, peer: null, start: false, wake: false, manual: false, record: null, lock: null, timeoutMs: 1000, retryMs: null, ...over,
});

test('decide: nothing pending, nothing to do', () => {
  assert.equal(decide(spec(), newRuntime(), 1000), null);
});

test('decide: start, wake and manual, in the order manual, wake, start', () => {
  const s = spec({ start: true, wake: true });
  const rt = newRuntime();
  rt.wanted.start = true;
  assert.equal(decide(s, rt, 0)!.trigger, 'start');
  rt.wanted.wake = true;
  assert.equal(decide(s, rt, 0)!.trigger, 'wake');
  rt.wanted.manual = true;
  assert.equal(decide(s, rt, 0)!.trigger, 'manual');
});

test('decide: watch waits for the quiet window, which each change restarts; changedPaths are handed over sorted', () => {
  const s = spec({ watch: { paths: ['/w'], ignore: [], quietMs: 120_000 } });
  const rt = newRuntime();
  noteChange(rt, 'b.md', 1000);
  noteChange(rt, 'a.md', 50_000);
  assert.equal(decide(s, rt, 60_000), null);
  assert.equal(decide(s, rt, 169_999), null, 'the second change restarted the window');
  const d = decide(s, rt, 170_000)!;
  assert.equal(d.trigger, 'watch');
  assert.deepEqual(d.changedPaths, ['a.md', 'b.md']);
});

test('decide: every counts from the last run (none yet: due at once); a run answers everything pending', () => {
  const s = spec({ every: 30 * 60_000, start: true, watch: { paths: ['/w'], ignore: [], quietMs: 1000 } });
  const rt = newRuntime();
  assert.equal(decide(s, rt, 0)!.trigger, 'every');
  rt.wanted.start = true;
  noteChange(rt, 'a', 0);
  const d = decide(s, rt, 5000)!;
  assert.equal(d.trigger, 'start');
  assert.deepEqual(d.changedPaths, ['a'], 'the watch’s paths ride along');
  take(rt, 5000);
  assert.equal(decide(s, rt, 6000), null);
  assert.equal(decide(s, rt, 5000 + 30 * 60_000 - 1), null);
  assert.equal(decide(s, rt, 5000 + 30 * 60_000)!.trigger, 'every');
  assert.equal(decide(s, newRuntime(100), 100 + 30 * 60_000)!.trigger, 'every', 'last run from a saved state');
});

test('decide: peer hands over the newest value', () => {
  const s = spec({ peer: 'p/other' });
  const rt = newRuntime();
  rt.wanted.peer = { 'd1|p/other/x': 'v1', 'd2|p/other/x': 'v2' };
  const d = decide(s, rt, 0)!;
  assert.equal(d.trigger, 'peer');
  assert.equal(d.peerSignal, 'v2');
});

test('decide: a peer-triggered run waits 60 s after the last one (the signal stays pending); take() with the decision starts that gap', () => {
  const s = spec({ peer: 'p/other' });
  const rt = newRuntime();
  rt.wanted.peer = { 'd1|p/other/x': 'v1' };
  const d1 = decide(s, rt, 1000)!;
  assert.equal(d1.trigger, 'peer');
  take(rt, 1000, d1);
  assert.equal(rt.lastPeerAt, 1000);
  rt.wanted.peer = { 'd1|p/other/x': 'v2' };
  assert.equal(decide(s, rt, 30_000), null);
  assert.equal(decide(s, rt, 60_999), null);
  assert.equal(decide(s, rt, 61_000)!.peerSignal, 'v2');
  // a run that answered no peer does not start the gap
  const rt2 = newRuntime();
  rt2.wanted.start = true;
  take(rt2, 5, decide(spec({ start: true }), rt2, 5)!);
  assert.equal(rt2.lastPeerAt, null);
});

test('retry: a failed run waits for its time, asks for the same again, a manual run does not wait; a manual run is not retried', () => {
  const s = spec({ start: true, watch: { paths: ['/w'], ignore: [], quietMs: 1000 }, retryMs: 120_000 });
  const rt = newRuntime();
  rt.wanted.start = true;
  noteChange(rt, 'a', 0);
  const d = decide(s, rt, 5000)!;
  take(rt, 5000);
  assert.equal(decide(s, rt, 6000), null);
  giveBack(rt, d, 5000 + 120_000);
  assert.equal(decide(s, rt, 100_000), null, 'waiting');
  const again = decide(s, rt, 125_000)!;
  assert.equal(again.trigger, 'start');
  assert.deepEqual(again.changedPaths, ['a']);
  take(rt, 125_000);
  // a failed watch run comes back as a watch run
  const w = decide(s, (() => { const r = newRuntime(); noteChange(r, 'z', 0); return r; })(), 2000)!;
  assert.equal(w.trigger, 'watch');
  const rt2 = newRuntime();
  giveBack(rt2, w, 10_000);
  assert.equal(decide(s, rt2, 9_999), null);
  assert.equal(decide(s, rt2, 10_000)!.trigger, 'watch');
  // manual
  rt2.wanted.manual = true;
  assert.equal(decide(s, rt2, 1)!.trigger, 'manual', 'a press does not wait for the retry time');
  const rt3 = newRuntime();
  rt3.wanted.manual = true;
  const m = decide(s, rt3, 0)!;
  take(rt3, 0);
  giveBack(rt3, m, 1000);
  assert.equal(rt3.wanted.manual, false);
});

test('isIgnored: a name matches any segment (`*` allowed); a path with a slash starts at the watched folder', () => {
  const ig = ['.git/', '.DS_Store', '*.tmp', 'sub/skip'];
  assert.equal(isIgnored('.git/index', ig), true);
  assert.equal(isIgnored('a/.git/HEAD', ig), true);
  assert.equal(isIgnored('.git', ig), true);
  assert.equal(isIgnored('x/.DS_Store', ig), true);
  assert.equal(isIgnored('notes.tmp', ig), true);
  assert.equal(isIgnored('a/notes.tmp.md', ig), false);
  assert.equal(isIgnored('sub/skip/a', ig), true);
  assert.equal(isIgnored('other/sub/skip', ig), false);
  assert.equal(isIgnored('ks/MEMORY.md', ig), false);
  assert.equal(isIgnored('.gitignore', ig), false);
});

// ── locks ───────────────────────────────────────────────────────────────────

test('locks: held until released; scoped per plugin; no lock never blocks', () => {
  const l = new LockSet();
  assert.equal(lockKey('a', 'memory'), 'a:memory');
  assert.equal(l.acquire(lockKey('a', 'memory')), true);
  assert.equal(l.acquire(lockKey('a', 'memory')), false, 'the same lock of the same plugin');
  assert.equal(l.isHeld(lockKey('a', 'memory')), true);
  assert.equal(l.acquire(lockKey('b', 'memory')), true, 'another plugin’s lock of that name is another lock');
  assert.equal(l.acquire(null), true);
  assert.equal(l.acquire(null), true);
  l.release(lockKey('a', 'memory'));
  assert.equal(l.acquire(lockKey('a', 'memory')), true);
});

// ── peer signals ────────────────────────────────────────────────────────────

test('newPeerSignals: a value another device published that was not seen; own, forgotten and unchanged ones are not news', () => {
  const devices = [
    { deviceId: 'me', jobSignals: { 'p/push/proj-1': 'mine' } },
    { deviceId: 'd1', jobSignals: { 'p/push/proj-1': 'abc', 'p/push/other-1': 'zzz' } },
    { deviceId: 'd2', jobSignals: { 'p/push/proj-1': 'def' } },
    { deviceId: 'd3', forgotten: true, jobSignals: { 'p/push/proj-1': 'ghi' } },
    { deviceId: 'd4' },
    { deviceId: 'd5', jobSignals: { 'p/push/proj-1': '' } },
  ];
  assert.deepEqual(newPeerSignals('p/push', 'proj-1', devices, 'me', {}), { 'd1|p/push/proj-1': 'abc', 'd2|p/push/proj-1': 'def' });
  assert.deepEqual(newPeerSignals('p/push', 'proj-1', devices, 'me', { 'd1|p/push/proj-1': 'abc' }), { 'd2|p/push/proj-1': 'def' });
  assert.deepEqual(newPeerSignals('p/pull', 'proj-1', devices, 'me', {}), {});
  assert.equal(signalKey('p/push', 'proj-1'), 'p/push/proj-1');
});

// ── the script's side ───────────────────────────────────────────────────────

test('parseJobOutput: the last line, when it is a JSON object', () => {
  assert.deepEqual(parseJobOutput('hello\n{"summary":"pushed 3 files","signal":"abc123"}\n'), { summary: 'pushed 3 files', signal: 'abc123' });
  assert.deepEqual(parseJobOutput('{"signal":42}'), { signal: '42' });
  assert.deepEqual(parseJobOutput('{"summary":"a"}\nnot json at the end'), {});
  assert.deepEqual(parseJobOutput('{"summary":"a"}\n\n  \n'), { summary: 'a' });
  assert.deepEqual(parseJobOutput('[1]'), {});
  assert.deepEqual(parseJobOutput('{broken'), {});
  assert.deepEqual(parseJobOutput(''), {});
  assert.deepEqual(parseJobOutput('{"summary":"","signal":""}'), {});
  assert.equal(parseJobOutput(`{"summary":"${'x'.repeat(1000)}"}`).summary!.length, 300);
});

test('stderrTail: the last lines, for the problem text', () => {
  assert.equal(stderrTail('a\nb\nc\nd\n'), 'b | c | d');
  assert.equal(stderrTail('x'.repeat(1000)).length, 400);
});

test('jobEnv: the daemon’s environment without the store’s keys; TMPDIR and the plugin root pass', () => {
  const env = jobEnv(
    { PATH: '/bin', TMPDIR: '/var/t/', HOME: '/h', FIRESTORE_CREDENTIALS: 'k', FIREBASE_PRIVATE_KEY: 'k', GOOGLE_APPLICATION_CREDENTIALS: '/k.json', POCKETBASE_URL: 'u', DB_PROVIDER: 'firestore', GCP_PROJECT: 'p', KEEL_X: '1' },
    '/plugin',
  );
  assert.deepEqual(Object.keys(env).sort(), ['GIT_TERMINAL_PROMPT', 'HOME', 'KEEL_PLUGIN_ROOT', 'KEEL_X', 'PATH', 'TMPDIR']);
  assert.equal(env.TMPDIR, '/var/t/');
  assert.equal(env.KEEL_PLUGIN_ROOT, '/plugin');
});

// ── the `record` trigger ────────────────────────────────────────────────────

const REC = (uid: string, createdAt: string) => ({ uid, plugin: 'p', collection: 'notes', projectId: 'proj-1', device: 'me', data: {}, createdAt, updatedAt: createdAt, createdBy: 'x' });

test('parseJobs: on.record must name one of the plugin’s own data.collections', () => {
  const w = world({ p1: { scripts: ['scripts/push.sh'] } });
  const folder = join(w.mkDir, 'plugins', 'p1');
  const job = (record: unknown) => ({ ...JOB, on: { record } });
  const ok = parseJobs('p1', folder, [job('notes')], undefined, ['notes', 'tasks']);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.specs[0].record, 'notes');
  assert.equal(parseJobs('p1', folder, [JOB]).specs[0].record, null);
  const undeclared = parseJobs('p1', folder, [job('other')], undefined, ['notes']);
  assert.equal(undeclared.specs.length, 0);
  assert.match(undeclared.problems[0].message, /"other" is not one of this plugin's own `data.collections`.*declares: notes/);
  assert.match(parseJobs('p1', folder, [job('notes')]).problems[0].message, /declares none/, 'no data block at all');
  assert.match(parseJobs('p1', folder, [job(3)], undefined, ['notes']).problems[0].message, /must name a collection/);
});

test('discoverProject: record jobs are armed from the plugin’s data.collections; an undeclared collection is a refused job with its reason on the problems list', () => {
  const w = world({
    p1: { jobs: [{ ...JOB, name: 'good', on: { record: 'notes' } }, { ...JOB, name: 'bad', on: { record: 'nope' } }], scripts: ['scripts/push.sh'], data: { collections: ['notes'] } },
  });
  on(w.project, ['p1@mk']);
  const d = discoverProject({ id: 'proj-1', name: 'proj', root: w.project }, w.loc);
  const good = d.jobs.find((j) => j.name === 'good')!;
  assert.equal(good.spec?.record, 'notes');
  assert.equal(good.problem, null);
  const bad = d.jobs.find((j) => j.name === 'bad')!;
  assert.equal(bad.problemKind, 'refused');
  assert.equal(bad.spec, null);
  assert.ok(d.problems.some((p) => p.key === refusedKey('p1/bad', 'proj-1') && /not one of this plugin's own/.test(p.message)));
});

test('decide: pending records run after the quiet window, with every pending record oldest first; other triggers leave them pending', () => {
  const s = spec({ record: 'notes' });
  const rt = newRuntime();
  assert.equal(noteRecords(rt, [REC('b', '2026-12-18T10:00:02.000Z'), REC('a', '2026-12-18T10:00:01.000Z')], 1000), 2);
  assert.equal(noteRecords(rt, [REC('a', '2026-12-18T10:00:01.000Z')], 1500), 0, 'a repeat is not new and does not move the window');
  assert.equal(decide(s, rt, 1000 + RECORD_QUIET_MS - 1), null, 'still gathering');
  const d = decide(s, rt, 1000 + RECORD_QUIET_MS)!;
  assert.equal(d.trigger, 'record');
  assert.deepEqual(d.records.map((r) => r.uid), ['a', 'b']);
  take(rt, 5000, d);
  assert.equal(rt.wanted.records.size, 0);
  assert.equal(rt.recordsSince, null);
  // another trigger inside the quiet window is not handed records (they stay for the record run)
  const rt2 = newRuntime();
  noteRecords(rt2, [REC('c', '2026-12-18T10:00:03.000Z')], 0);
  rt2.wanted.manual = true;
  const dm = decide(s, rt2, 1)!;
  assert.equal(dm.trigger, 'manual');
  assert.deepEqual(dm.records, []);
  take(rt2, 1, dm);
  assert.deepEqual([...rt2.wanted.records.keys()], ['c'], 'still pending after the manual run');
  assert.equal(rt2.recordsSince, 0, 'and its window is not restarted');
  const dr = decide(s, rt2, RECORD_QUIET_MS)!;
  assert.equal(dr.trigger, 'record');
  assert.deepEqual(dr.records.map((r) => r.uid), ['c']);
  // a failed run with a retry gives them back
  giveBack(rt, d, 9000);
  assert.deepEqual([...rt.wanted.records.keys()].sort(), ['a', 'b']);
  assert.equal(decide(s, rt, 8999), null);
  assert.deepEqual(decide(s, rt, 9000)!.records.map((r) => r.uid), ['a', 'b']);
  // a job without the trigger never has records to hand
  const noRec = newRuntime();
  noRec.wanted.manual = true;
  assert.deepEqual(decide(spec(), noRec, 0)!.records, []);
});

test('decide: a backlog goes out MAX_RECORDS_PER_RUN at a time', () => {
  const s = spec({ record: 'notes' });
  const rt = newRuntime();
  const all = Array.from({ length: MAX_RECORDS_PER_RUN + 5 }, (_, i) => REC(`r${String(i).padStart(3, '0')}`, `2026-12-18T10:00:${String(i % 60).padStart(2, '0')}.${String(Math.floor(i / 60)).padStart(3, '0')}Z`));
  noteRecords(rt, all, 0);
  const d1 = decide(s, rt, 10_000)!;
  assert.equal(d1.records.length, MAX_RECORDS_PER_RUN);
  take(rt, 10_000, d1);
  assert.equal(rt.wanted.records.size, 5);
  const d2 = decide(s, rt, 10_001)!;
  assert.equal(d2.trigger, 'record', 'the rest is already past its quiet window');
  assert.equal(d2.records.length, 5);
  assert.equal(new Set([...d1.records, ...d2.records].map((r) => r.uid)).size, MAX_RECORDS_PER_RUN + 5);
});

// The shared fixture (plugins/keel/scripts/lib/fixtures/keel-root.json): key <plugin>@<marketplace>, projectRoot = cwd.
// KEEL_ROOT_<NAME> is the shell's and liveRoot's; Claude Code's own view (findPluginFolder) has no such override.
for (const c of fixtureCases.filter((x) => !x.env)) {
  test(`findPluginFolder fixture: ${c.name}`, () => {
    const l = layOut(c);
    try {
      const loc: Locations = { home: l.home, claudeDir: join(l.home, '.claude'), configDir: join(l.home, '.keel', 'config') };
      assert.equal(findPluginFolder(`${c.plugin}@${c.marketplace ?? 'keel'}`, l.cwd, loc), l.want);
    } finally {
      l.cleanup();
    }
  });
}

test("findPluginFolder: another marketplace's plugin from Keel's own copy, only when the copy is that marketplace's", () => {
  const w = world({ p1: {} });
  const code = join(w.loc.home, '.keel', 'plugins', 'own', 'code');
  json(join(code, '1.0.0', '.claude-plugin', 'plugin.json'), { name: 'own', version: '1.0.0' });
  json(join(code, '.meta', '1.0.0.json'), { version: '1.0.0', marketplace: 'ks' });
  symlinkSync('1.0.0', join(code, 'current'));
  assert.equal(findPluginFolder('own@ks', w.project, w.loc), realpathSync(join(code, '1.0.0')));
  assert.equal(findPluginFolder('own@two', w.project, w.loc), null);
  assert.equal(findPluginFolder('own@keel', w.project, w.loc), null);
});
