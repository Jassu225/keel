// Tests for lib/update.ts's delegation to keel's `keel-setup update`: the step's
// argv, "busy" on exit 3 (no failure state written), keel-setup's JSON verdicts,
// --no-fetch (no steps, straight to rebuild and restart), and no restart where
// board/ did not change. A stub keel-setup script checks the real stdout/argv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { movedBuild, type Git } from './build-info.js';
import { changedPlugins, daemonCurrent, parseKsSetup, planUpdate, runUpdate, type RunResult, type Step, type UpdateDeps, type UpdatePlan } from './update.js';
import type { UpdateState } from './versioning.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'keel-board-update-'));

function fakeGit(o: { top?: string | null; branch?: string | null; dirty?: boolean }): Git {
  return ((args: string[]) => {
    const cmd = args.join(' ');
    if (cmd === 'rev-parse --show-toplevel') {
      if (!o.top) throw new Error('not a git repository');
      return o.top;
    }
    if (cmd.startsWith('symbolic-ref')) {
      if (!o.branch) throw new Error('detached');
      return o.branch;
    }
    if (cmd.startsWith('status --porcelain')) return o.dirty ? ' M x' : '';
    throw new Error(`unexpected git ${cmd}`);
  }) as Git;
}

/** A home with an installed keel-board at cache/keel/keel-board/<v>. */
function installed(v = '0.2.2'): { home: string; root: string; proj: string } {
  const home = tmp();
  const root = join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', v);
  mkdirSync(root, { recursive: true });
  return { home, root, proj: tmp() };
}

/** A plugin folder whose plugin.json says `version`. */
function pluginDir(version: string): string {
  const root = tmp();
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
  return root;
}

const line = (s: Step): string => [s.cmd, ...s.args].join(' ');

function json(o: Record<string, unknown>): string {
  return JSON.stringify({ state: 'updated', mode: 'marketplace', plugins: [], reason: null, log: '/cfg/update.log', by: 'manual', restarted: false, ...o });
}

/** runUpdate with recording fakes; `ksSetup` answers the keel-setup step, other steps pass. */
function harness(plan: UpdatePlan, ksSetup: (s: Step) => RunResult, newRoot = pluginDir('0.3.0')) {
  const order: string[] = [];
  const states: UpdateState[] = [];
  const logs: string[] = [];
  const deps: UpdateDeps = {
    plan,
    fromVersion: '0.2.2',
    by: 'auto',
    run: (s) => (order.push(s.ksSetup ? 'keel-setup' : line(s)), s.ksSetup ? ksSetup(s) : { code: 0, out: '' }),
    newRoot: () => newRoot,
    bootstrap: () => (order.push('bootstrap'), { code: 0, out: '' }),
    restartDaemon: () => (order.push('daemon'), { code: 0, out: '' }),
    restartBoard: (_root, keep) => (order.push(keep ? 'board (kept)' : 'board'), { code: 0, out: '' }),
    writeState: (s) => states.push(s),
    log: (m) => logs.push(m),
  };
  return { deps, order, states, logs, out: () => runUpdate(deps) };
}

// ── the plan ────────────────────────────────────────────────────────────────

test('delegation: installed → one keel-setup step in the checkout, login shell', () => {
  const { home, root, proj } = installed();
  const plan = planUpdate({ pluginRoot: root, projectPath: proj, git: fakeGit({}), home, ksSetup: '/keel/scripts/keel-setup' });
  if (!plan.ok || plan.mode !== 'marketplace') throw new Error('expected a marketplace plan');
  assert.deepEqual(plan.steps.map(line), ['/keel/scripts/keel-setup update --no-restart --json']);
  assert.equal(plan.steps[0].cwd, proj);
  assert.equal(plan.steps[0].login, true);
  assert.equal(plan.steps[0].ksSetup, true);

  const auto = planUpdate({ pluginRoot: root, projectPath: proj, git: fakeGit({}), home, ksSetup: '/keel/scripts/keel-setup', auto: true });
  assert.deepEqual(auto.ok && auto.steps.map(line), ['/keel/scripts/keel-setup update --no-restart --json --auto']);
  // No project followed: from the folder itself (keel update resolves the installs).
  const bare = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({}), home, ksSetup: '/keel/scripts/keel-setup' });
  assert.equal(bare.ok && bare.steps[0].cwd, root);
});

test('delegation: a clean main clone → keel-setup in the clone (it pulls); without one, git pull', () => {
  const git = fakeGit({ top: '/repo', branch: 'main' });
  const plan = planUpdate({ pluginRoot: tmp(), projectPath: null, git, home: '/nohome', ksSetup: '/repo/plugins/keel/scripts/keel-setup' });
  if (!plan.ok || plan.mode !== 'clone') throw new Error('expected a clone plan');
  assert.deepEqual(plan.steps.map(line), ['/repo/plugins/keel/scripts/keel-setup update --no-restart --json']);
  assert.equal(plan.steps[0].cwd, '/repo');
  const bare = planUpdate({ pluginRoot: tmp(), projectPath: null, git, home: '/nohome', ksSetup: null });
  assert.deepEqual(bare.ok && bare.steps, [{ label: 'git pull', cmd: 'git', args: ['pull', '--ff-only'], cwd: '/repo' }]);
});

test('delegation: the refusals and their reasons', () => {
  const keel = '/keel/scripts/keel-setup';
  const p = (git: Git) => planUpdate({ pluginRoot: tmp(), projectPath: null, git, home: '/nohome', ksSetup: keel });
  assert.deepEqual(p(fakeGit({ top: '/repo', branch: 'feat/x' })), { ok: false, reason: 'the clone is on branch feat/x, not main' });
  assert.deepEqual(p(fakeGit({ top: '/repo', branch: null })), { ok: false, reason: 'the clone is not on a branch (detached HEAD)' });
  assert.deepEqual(p(fakeGit({ top: '/repo', branch: 'main', dirty: true })), { ok: false, reason: 'the clone has uncommitted changes' });
  assert.deepEqual(planUpdate({ pluginRoot: null, projectPath: null, git: fakeGit({}), ksSetup: keel }), { ok: false, reason: "the board's folder is unknown" });
  // An installed Keel has no steps of the board's own.
  const { home, root, proj } = installed();
  assert.deepEqual(planUpdate({ pluginRoot: root, projectPath: proj, git: fakeGit({}), home, ksSetup: null }), {
    ok: false,
    reason: 'keel setup was not found: an installed Keel is updated only by keel update',
  });
});

test('--no-fetch: no steps (a clone off main or dirty is fine: nothing is pulled); no plugin folder still refuses', () => {
  const dirty = planUpdate({ pluginRoot: tmp(), projectPath: null, git: fakeGit({ top: '/repo', branch: 'feat/x', dirty: true }), home: '/nohome', noFetch: true });
  assert.deepEqual(dirty, { ok: true, mode: 'clone', repo: '/repo', steps: [] });
  const { home, root } = installed();
  assert.deepEqual(planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({}), home, noFetch: true }), { ok: true, mode: 'marketplace', marketplace: 'keel', steps: [] });
  assert.equal(planUpdate({ pluginRoot: tmp(), projectPath: null, git: fakeGit({ top: null }), home: '/nohome', noFetch: true }).ok, false);
  assert.equal(planUpdate({ pluginRoot: null, projectPath: null, git: fakeGit({}), noFetch: true }).ok, false);
});

test("Keel's own copy (the board is its board/) → the keel setup step alone, decided before any git call", () => {
  const home = realpathSync(tmp());
  const root = join(home, '.keel', 'plugins', 'keel', 'code', '2.54.0', 'board');
  mkdirSync(root, { recursive: true });
  const proj = tmp();
  const git = (() => {
    throw new Error('git must not be called for a Keel copy');
  }) as unknown as Git;
  const plan = planUpdate({ pluginRoot: root, projectPath: proj, git, home, ksSetup: '/keel/scripts/keel-setup', auto: true });
  if (!plan.ok || plan.mode !== 'keel') throw new Error('expected a keel plan');
  assert.deepEqual(plan.steps.map(line), ['/keel/scripts/keel-setup update --no-restart --json --auto']);
  assert.equal(plan.steps[0].cwd, proj);
  assert.equal(plan.steps[0].ksSetup, true);
  // no project: the copy's own folder
  const bare = planUpdate({ pluginRoot: root, projectPath: null, git, home, ksSetup: '/keel/scripts/keel-setup' });
  assert.equal(bare.ok && bare.steps[0].cwd, root);
  assert.equal(planUpdate({ pluginRoot: root, projectPath: proj, git, home, ksSetup: null }).ok, false);
  // --no-fetch: nothing to fetch
  assert.deepEqual(planUpdate({ pluginRoot: root, projectPath: null, git, home, noFetch: true }), { ok: true, mode: 'keel', steps: [] });
});

// ── the run ─────────────────────────────────────────────────────────────────

function delegatingPlan(): UpdatePlan {
  const { home, root, proj } = installed();
  return planUpdate({ pluginRoot: root, projectPath: proj, git: fakeGit({}), home, ksSetup: '/keel/scripts/keel-setup', auto: true });
}

test('runUpdate: keel-setup updated → rebuild → daemon → board, ok', () => {
  const stdout = `${json({ plugins: [{ plugin: 'keel', from: '1.0.6', to: '1.1.0' }, { plugin: 'keel-board', from: '0.2.2', to: '0.3.0' }, { plugin: 'keel-master', from: '0.1.0', to: '0.1.0' }] })}\n`;
  const h = harness(delegatingPlan(), () => ({ code: 0, out: `updating keel\n${stdout}`, stdout }));
  const out = h.out();
  assert.deepEqual(h.order, ['keel-setup', 'bootstrap', 'daemon', 'board']);
  assert.equal(out.state, 'ok');
  assert.equal(out.state === 'ok' && out.to, '0.3.0');
  assert.ok(h.logs.some((l) => l.includes('keel 1.0.6 → 1.1.0, keel-board 0.2.2 → 0.3.0') && l.includes('/cfg/update.log')), h.logs.join('\n'));
});

test('runUpdate: keel-setup current → still rebuild and restart', () => {
  const stdout = json({ state: 'current', plugins: [{ plugin: 'keel-board', from: '0.2.2', to: '0.2.2' }] });
  const h = harness(delegatingPlan(), () => ({ code: 0, out: stdout, stdout }));
  assert.equal(h.out().state, 'ok');
  assert.deepEqual(h.order, ['keel-setup', 'bootstrap', 'daemon', 'board']);
  assert.ok(h.logs.some((l) => l.includes('keel update current: nothing new')));
});

test('runUpdate: only a plugin that builds on Keel moved, keel-board unchanged → ok, no rebuild or restart', () => {
  const stdout = json({
    plugins: [
      { plugin: 'keel-board', from: '0.2.2', to: '0.2.2' },
      { plugin: 'ks-karmasuite', from: '0.11.1', to: '0.11.2', dependent: true },
    ],
  });
  const h = harness(delegatingPlan(), () => ({ code: 0, out: stdout, stdout }), pluginDir('0.2.2'));
  const out = h.out();
  assert.equal(out.state, 'ok');
  assert.deepEqual(h.order, ['keel-setup']);
  assert.ok(h.logs.some((l) => l.includes('no rebuild or restart')));
  // A Keel plugin moved too, or the installed keel-board is not the one running: the usual rebuild.
  const both = json({ plugins: [{ plugin: 'keel', from: '1.0.6', to: '1.1.0' }, { plugin: 'ks-karmasuite', from: '0.11.1', to: '0.11.2', dependent: true }] });
  const h2 = harness(delegatingPlan(), () => ({ code: 0, out: both, stdout: both }), pluginDir('0.2.2'));
  h2.out();
  assert.deepEqual(h2.order, ['keel-setup', 'bootstrap', 'daemon', 'board']);
  const h3 = harness(delegatingPlan(), () => ({ code: 0, out: stdout, stdout }), pluginDir('0.3.0'));
  h3.out();
  assert.deepEqual(h3.order, ['keel-setup', 'bootstrap', 'daemon', 'board']);
});

test('runUpdate: keel-setup exit 2 (its usage) → failed; nothing rebuilt', () => {
  const h = harness(delegatingPlan(), () => ({ code: 2, out: 'keel-setup: unknown command: update\n', stdout: '' }));
  const out = h.out();
  assert.deepEqual(h.order, ['keel-setup']);
  assert.equal(out.state, 'failed');
  assert.match(out.reason ?? '', /^keel update failed \(exit 2\): keel-setup: unknown command/);
});

test('runUpdate: nothing under board/ changed → the rebuild moves the version on; the daemon is not restarted, the board kept', () => {
  const stdout = json({ plugins: [{ plugin: 'keel', from: '2.54.0', to: '2.54.1' }] });
  const same = harness(delegatingPlan(), () => ({ code: 0, out: stdout, stdout }));
  same.deps.unchanged = () => (same.order.push('same?'), true);
  const out = same.out();
  assert.deepEqual(same.order, ['keel-setup', 'bootstrap', 'same?', 'board (kept)']);
  assert.deepEqual([out.state, out.to], ['ok', '0.3.0']);
  assert.ok(same.logs.some((l) => l.includes('without a restart')), same.logs.join('\n'));

  const changed = harness(delegatingPlan(), () => ({ code: 0, out: stdout, stdout }));
  changed.deps.unchanged = () => false;
  changed.out();
  assert.deepEqual(changed.order, ['keel-setup', 'bootstrap', 'daemon', 'board']);
});

test('runUpdate: a failed rebuild → failed with its output; nothing is restarted', () => {
  const stdout = json({ plugins: [{ plugin: 'keel', from: '2.54.0', to: '2.54.1' }] });
  const h = harness(delegatingPlan(), () => ({ code: 0, out: stdout, stdout }));
  h.deps.bootstrap = () => (h.order.push('bootstrap'), { code: 1, out: 'the daemon did not build\n' });
  const out = h.out();
  assert.deepEqual(h.order, ['keel-setup', 'bootstrap']);
  assert.equal(out.state, 'failed');
  assert.equal(out.reason, 'rebuild failed (exit 1): the daemon did not build');
  assert.equal(h.states.at(-1)?.state, 'failed');
});

test('daemonCurrent: the running daemon was started from the board/ build.json names', () => {
  const data = tmp();
  const daemon = join(data, 'daemon');
  mkdirSync(daemon);
  const status = (o: object) => writeFileSync(join(data, 'daemon-status.json'), JSON.stringify({ updatedAt: 'x', listeners: [], pid: 7, ...o }));
  const alive = (pid: number) => pid === 7;
  const built = (o: object) => writeFileSync(join(daemon, 'build.json'), JSON.stringify(o));
  built({ version: '2.54.1', boardHash: 'aa' });
  assert.equal(daemonCurrent(daemon, data, alive), false, 'no daemon status');
  status({ boardHash: 'aa' });
  assert.equal(daemonCurrent(daemon, data, alive), true);
  status({ boardHash: 'bb' });
  assert.equal(daemonCurrent(daemon, data, alive), false, 'other code');
  status({});
  assert.equal(daemonCurrent(daemon, data, alive), false, 'a daemon from before');
  status({ boardHash: 'aa', pid: 8 });
  assert.equal(daemonCurrent(daemon, data, alive), false, 'gone');
  built({ version: '2.54.1' });
  status({});
  assert.equal(daemonCurrent(daemon, data, alive), false, 'a build.json from before');
});

test('movedBuild: taken by a running daemon only for the board/ it started from, and only when something is new', () => {
  const seen = { version: '2.54.0', pluginRoot: '/code/2.54.0/board', boardHash: 'aa' };
  const next = { version: '2.54.1', pluginRoot: '/code/2.54.1/board', boardHash: 'aa' };
  assert.equal(movedBuild(next, 'aa', seen), next);
  assert.equal(movedBuild(seen, 'aa', seen), null, 'nothing new');
  assert.equal(movedBuild({ ...next, boardHash: 'bb' }, 'aa', seen), null, 'other code: a restart brings it');
  assert.equal(movedBuild(next, null, seen), null, 'started from a build.json without a hash');
  assert.equal(movedBuild(null, 'aa', seen), null);
  // Only the folder moved (a clone, or Keel's copy in place of Claude Code's).
  const moved = { ...seen, pluginRoot: '/clone/board' };
  assert.equal(movedBuild(moved, 'aa', seen), moved);
});

test('runUpdate: exit 3 (another update runs) → busy: no rebuild; "busy" replaces the running record, never failed/refused', () => {
  const stdout = json({ state: 'busy', mode: null, reason: 'another update is running (pid 4242)' });
  const h = harness(delegatingPlan(), () => ({ code: 3, out: stdout, stdout }));
  const out = h.out();
  assert.equal(out.state, 'busy');
  assert.equal(out.reason, 'another update is running');
  assert.deepEqual(h.order, ['keel-setup']);
  assert.deepEqual(h.states.map((s) => s.state), ['running', 'busy'], 'no "running" record left behind with a pid about to exit');
  assert.ok(h.states.at(-1)?.endedAt, 'busy is a finished record');
  assert.ok(h.logs.some((l) => l.includes('another update is running')));
});

test('runUpdate: exit 3 without JSON is busy too', () => {
  const h = harness(delegatingPlan(), () => ({ code: 3, out: '', stdout: '' }));
  assert.equal(h.out().state, 'busy');
});

test('runUpdate: keel-setup refused / failed → that state with its reason and log path; nothing restarted', () => {
  const refused = json({ state: 'refused', mode: 'clone', reason: 'the clone has no upstream' });
  const r = harness(delegatingPlan(), () => ({ code: 1, out: refused, stdout: refused }));
  const ro = r.out();
  assert.equal(ro.state, 'refused');
  assert.equal(ro.reason, 'keel update refused: the clone has no upstream (log /cfg/update.log)');
  assert.deepEqual(r.order, ['keel-setup']);
  assert.equal(r.states.at(-1)?.state, 'refused');

  const failed = json({ state: 'failed', reason: 'claude plugin update keel@keel failed in /p' });
  const f = harness(delegatingPlan(), () => ({ code: 1, out: failed, stdout: failed }));
  assert.equal(f.out().state, 'failed');
  assert.equal(f.states.at(-1)?.reason, 'keel update failed: claude plugin update keel@keel failed in /p (log /cfg/update.log)');

  // No JSON at all: the exit code and output tail.
  const n = harness(delegatingPlan(), () => ({ code: 1, out: 'bash: jq: command not found\n', stdout: '' }));
  const no = n.out();
  assert.equal(no.state, 'failed');
  assert.match(no.reason ?? '', /^keel update failed \(exit 1\): bash: jq: command not found/);
});

test('--no-fetch: an empty plan goes straight to rebuild and restart', () => {
  const { home, root } = installed();
  const plan = planUpdate({ pluginRoot: root, projectPath: null, git: fakeGit({}), home, noFetch: true });
  const h = harness(plan, () => assert.fail('no fetch'));
  const out = h.out();
  assert.deepEqual(h.order, ['bootstrap', 'daemon', 'board']);
  assert.equal(out.state, 'ok');
  assert.deepEqual(h.states.map((s) => s.state), ['running', 'ok']);
});

// ── the JSON line ──────────────────────────────────────────────────────────

test('parseKsSetup: the JSON line among other output; changedPlugins lists only moved plugins', () => {
  const j = parseKsSetup(`not json\n{broken\n${json({ state: 'current' })}\n`);
  assert.equal(j?.state, 'current');
  assert.equal(parseKsSetup('nothing here\n'), null);
  assert.equal(parseKsSetup('{"other":1}\n'), null);
  assert.equal(changedPlugins({ state: 'updated', plugins: [{ plugin: 'keel', from: '1', to: '1' }] }), 'nothing new');
});

// ── a stub keel-setup on disk: the argv it gets and the stdout keel-board reads ──

test('stub keel-setup: receives the delegation argv in the checkout; its stdout JSON drives the run', () => {
  const dir = tmp();
  const argvFile = join(dir, 'argv');
  const stub = join(dir, 'keel-setup');
  writeFileSync(
    stub,
    [
      '#!/bin/bash',
      `printf '%s\\n' "$PWD" "$@" > ${JSON.stringify(argvFile)}`,
      'echo "keel-setup: updating keel" >&2',
      `echo '${json({ plugins: [{ plugin: 'keel-board', from: '0.2.2', to: '0.3.0', projects: [] }] })}'`,
      'exit 0',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  const { home, root, proj } = installed();
  const plan = planUpdate({ pluginRoot: root, projectPath: proj, git: fakeGit({}), home, ksSetup: stub, auto: true });
  const h = harness(plan, (s) => {
    const r = spawnSync(s.cmd, s.args, { cwd: s.cwd, encoding: 'utf8' });
    return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
  });
  const out = h.out();
  assert.equal(out.state, 'ok');
  const [cwd, ...argv] = readFileSync(argvFile, 'utf8').trim().split('\n');
  assert.equal(cwd.replace(/^\/private/, ''), proj.replace(/^\/private/, ''));
  assert.deepEqual(argv, ['update', '--no-restart', '--json', '--auto']);
});
