// A first install on a Mac with only Codex, as a person types it (docs/app-neutral-setup-plan.md,
// "Step 5"): this working tree is the "remote" repository, the home folder is a fake one with no
// ~/.claude, and the starter clone's `init` makes Keel's own copy and hands over to it. Then the
// shim, a Codex hook through it, the doctor (no Claude Code check, nothing written into ~/.claude),
// a project, and `keel update` in `keel` mode. A fake npm links this clone's node_modules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GIT_ID, releaseWorkingTree, REPO, SCRIPTS } from './spec-remote.js';

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-first-')));
const home = join(T, 'home');
const remote = join(T, 'remote');
const bin = join(T, 'bin');
let env: Record<string, string>;

const run = (cmd: string, args: string[], opts: { cwd?: string; input?: string; extra?: Record<string, string> } = {}) =>
  spawnSync(cmd, args, { cwd: opts.cwd ?? home, env: { ...env, ...opts.extra }, encoding: 'utf8', input: opts.input ?? '', timeout: 600_000 });

before(() => {
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  releaseWorkingTree(remote);
  // npm ci, without the network: this clone's own dependencies, linked.
  writeFileSync(join(bin, 'npm'), `#!/bin/bash\nln -sfn "${join(SCRIPTS, 'node_modules')}" node_modules\n`);
  // Codex, present and answering nothing much (keel setup codex only lists what it would change).
  writeFileSync(join(bin, 'codex'), '#!/bin/bash\ncase "$*" in *--version*) echo "codex-cli 0.200.0" ;; *) echo "{}" ;; esac\n');
  for (const f of ['npm', 'codex']) chmodSync(join(bin, f), 0o755);
  const node = dirname(process.execPath);
  env = {
    HOME: home,
    PATH: [join(home, '.local/bin'), node, '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin'].join(':'),
    SHELL: '/bin/zsh',
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    KEEL_APPS: 'codex',
    KEEL_CODEX_BIN: join(bin, 'codex'),
    KEEL_NPM_BIN: join(bin, 'npm'),
    KEEL_COPIES_URL: remote,
    ...GIT_ID,
  };
});
after(() => rmSync(T, { recursive: true, force: true }));

const keelVersion = () => JSON.parse(readFileSync(join(REPO, 'plugins/keel/.claude-plugin/plugin.json'), 'utf8')).version as string;

test('init from a starter clone: Keel\'s own copy, shims, no ~/.claude, the doctor per app', { timeout: 900_000 }, () => {
  const starter = join(T, 'starter');
  execFileSync('git', ['clone', '-q', remote, starter]);
  const r = run(join(starter, 'plugins/keel/init'), []);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  if (process.env.KEEL_PEEK) console.log(r.stdout, r.stderr);
  assert.match(r.stdout, /keel runs from .*\.keel\/plugins\/keel\/code\//);
  assert.match(r.stdout, /Keel is installed/);
  // The copy: keel, the board inside it.
  const v = keelVersion();
  assert.equal(readlinkSync(join(home, '.keel/plugins/keel/code/current')), v);
  assert.ok(existsSync(join(home, '.keel/plugins/keel/code/current/board/bin/keel-board')), 'the board is there at first install');
  assert.ok(!existsSync(join(home, '.claude')), 'nothing of Claude Code written');
  // The shim runs the copy, not the starter.
  const root = run(join(home, '.local/bin/keel'), ['root', 'keel']);
  assert.equal(root.status, 0, root.stderr);
  assert.equal(realpathSync(root.stdout.trim()), realpathSync(join(home, '.keel/plugins/keel/code', v)));
  // A Codex hook, as codex/hooks.json runs it: through the shim, never failing.
  const hook = run('/bin/bash', ['-c', '"$HOME/.local/bin/keel" hook event'], { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: home, session_id: 'x' }) });
  assert.equal(hook.status, 0, hook.stderr);
  // The doctor: apps named, no Claude Code check, Codex's own line not "optional".
  const d = run(join(home, '.local/bin/keel'), ['doctor', '--json']);
  const doc = JSON.parse(d.stdout) as { mode: string; checks: { id: string; ok: boolean; level: string; message: string }[] };
  const ids = doc.checks.map((c) => c.id);
  assert.equal(doc.mode, 'none');
  assert.match(doc.checks.find((c) => c.id === 'apps')?.message ?? '', /^apps: Codex$/);
  for (const id of ['sandbox:keel-setup', 'load', 'plugins:copies', 'sandbox', 'secrets:deny', 'claude:sandbox', 'settings:statusline', 'remote-control', 'memory']) {
    assert.ok(!ids.includes(id), `no ${id} without Claude Code`);
  }
  assert.ok(!existsSync(join(home, '.claude')), 'the doctor wrote nothing of Claude Code');
});

test('a project, then keel update takes Keel\'s copy (keel mode)', { timeout: 900_000 }, () => {
  const proj = join(home, 'work/proj');
  mkdirSync(proj, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: proj });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: proj, env: { ...process.env, ...GIT_ID } });
  const add = run(join(home, '.local/bin/keel'), ['project', 'add', '--yes', '--no-board'], { cwd: proj });
  assert.equal(add.status, 0, `${add.stdout}\n${add.stderr}`);
  const doc = JSON.parse(run(join(home, '.local/bin/keel'), ['doctor', '--json']).stdout) as { checks: { id: string; ok: boolean; level: string }[] };
  const noList = doc.checks.find((c) => c.id.startsWith('plugins:list:'));
  assert.equal(noList?.level, 'warn', 'a project without a shared list is said, as a warning without Claude Code');
  assert.ok(!doc.checks.some((c) => c.id === 'projects:none'));
  const u = run(join(home, '.local/bin/keel'), ['update', '--json', '--no-restart']);
  const j = JSON.parse(u.stdout.trim().split('\n').pop() ?? '{}') as { mode?: string; state?: string; reason?: string };
  assert.equal(j.mode, 'keel', u.stderr);
  assert.ok(['current', 'updated'].includes(j.state ?? ''), `${j.state}: ${j.reason}`);
  assert.ok(!existsSync(join(home, '.claude')), 'nothing of Claude Code written');
});

test('a unit of work before keel setup codex: refused, with a way on that this Mac has', { timeout: 300_000 }, () => {
  // Started for real, with the real Codex: codex-test/codex-only.test.ts.
  const start = run(join(home, '.local/bin/keel'), ['start', 'Fix the broken thing', '--no-launch'], { cwd: join(home, 'work/proj') });
  assert.equal(start.status, 1, start.stdout);
  assert.match(start.stderr, /Codex is not set up for Keel on this Mac: keel setup codex\.$/m);
  assert.doesNotMatch(start.stderr, /claude/i, 'Claude Code is not here to start in');
});

test('a project\'s own plugin from another marketplace, without Claude Code: listed, copied, run, updated', { timeout: 900_000 }, () => {
  const proj = join(home, 'work/proj');
  const keel = (args: string[], extra: Record<string, string> = {}) => run(join(home, '.local/bin/keel'), args, { cwd: proj, extra: { KEEL_COPIES_URLS: JSON.stringify({ ks: ks }), ...extra } });
  const ks = join(T, 'ks');
  const put = (f: string, text: string) => {
    mkdirSync(dirname(join(ks, f)), { recursive: true });
    writeFileSync(join(ks, f), text);
  };
  const release = (version: string, requires: Record<string, string>) => {
    put('.claude-plugin/marketplace.json', JSON.stringify({ name: 'ks', plugins: [{ name: 'ks-own', source: './plugins/ks-own' }] }));
    put('plugins/ks-own/.claude-plugin/plugin.json', JSON.stringify({ name: 'ks-own', version, dependencies: ['keel@keel'] }));
    put('plugins/ks-own/keel-plugin.json', JSON.stringify({ autoUpdate: true, requires, events: { 'worktree-setup': { before: 'scripts/b.sh' } } }));
    put('plugins/ks-own/hooks/hooks.json', '{}');
    put('plugins/ks-own/scripts/b.sh', '#!/bin/bash\n');
    chmodSync(join(ks, 'plugins/ks-own/scripts/b.sh'), 0o755);
    execFileSync('git', ['add', '-A'], { cwd: ks });
    execFileSync('git', ['commit', '-qm', version], { cwd: ks, env: { ...process.env, ...GIT_ID } });
  };
  mkdirSync(ks);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: ks });
  release('0.1.0', { keel: '>=2.0.0' });
  const other = () => (JSON.parse(keel(['doctor', '--json']).stdout) as { checks: { id: string; ok: boolean; message: string; fix: string | null }[] }).checks.find((c) => c.id.startsWith('plugins:other:'));
  const applied = () => (Object.values(JSON.parse(readFileSync(join(home, '.keel/config/projects.json'), 'utf8')).projects)[0] as { keelPluginsApplied?: string[] }).keelPluginsApplied;

  assert.equal(keel(['project', 'plugins', 'seed']).status, 0);
  const add = keel(['project', 'plugins', 'add', 'ks-own@ks', '--from', 'x/ks'], { KEEL_COPIES_URLS: JSON.stringify({ ks: join(T, 'nowhere') }) });
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /not on this Mac yet, so the plugins it needs could not be checked/);
  // Its repository can't be read: the list is applied, the note and the doctor say what is missing.
  const bad = keel(['setup', 'sync', '--json'], { KEEL_COPIES_URLS: JSON.stringify({ ks: join(T, 'nowhere') }) });
  assert.equal(bad.status, 0, `${bad.stdout}\n${bad.stderr}`);
  assert.deepEqual(applied(), ['ks-own@ks']);
  assert.match(bad.stdout, /Keel has no copy of it.*can't be read/);
  const lost = other();
  assert.equal(lost?.ok, false);
  assert.match(lost?.message ?? '', /no copy of ks-own: .*can't be read/);
  // An update tries again at once, and brings it.
  const u = keel(['update', '--json', '--no-restart']);
  const j = JSON.parse(u.stdout.trim().split('\n').pop() ?? '{}') as { state: string; plugins: { plugin: string; from: string | null; to: string; dependent?: boolean }[] };
  assert.equal(j.state, 'updated', u.stderr);
  assert.deepEqual(j.plugins.filter((p) => p.plugin === 'ks-own').map((p) => [p.from, p.to, p.dependent]), [[null, '0.1.0', true]]);
  const had = other();
  assert.match(had?.message ?? '', /ks-own 0\.1\.0 .*these don't: ks-own: its hooks/);
  // Its worktree setup is found, through the shell a worktree is made with.
  const lib = join(home, '.keel/plugins/keel/code/current/scripts/lib/project.sh');
  const ev = run('/bin/bash', ['-c', `. "${lib}"; ksp_event_script ks-own worktree-setup before "${proj}"`], { cwd: proj });
  assert.equal(ev.status, 0, ev.stderr);
  assert.match(ev.stdout, /plugins\/ks-own\/code\/0\.1\.0\/scripts\/b\.sh\n$/);
  // A release that needs a newer Keel is held: the check offers nothing, so keel-board doesn't loop.
  release('0.2.0', { keel: '>=99.0.0' });
  const held = JSON.parse(keel(['update', '--check', '--json']).stdout.trim().split('\n').pop() ?? '{}') as { state: string; plugins: { plugin: string; from: string; to: string; held?: string; offered?: string }[] };
  assert.equal(held.state, 'current');
  assert.deepEqual(held.plugins.filter((p) => p.plugin === 'ks-own').map((p) => [p.from, p.to, p.offered]), [['0.1.0', '0.1.0', '0.2.0']]);
  release('0.3.0', { keel: '>=2.0.0' });
  const again = JSON.parse(keel(['update', '--json', '--no-restart']).stdout.trim().split('\n').pop() ?? '{}') as { state: string };
  assert.equal(again.state, 'updated');
  assert.equal(readlinkSync(join(home, '.keel/plugins/ks-own/code/current')), '0.3.0');
  // The next sync makes nothing and says nothing of it.
  const s = keel(['setup', 'sync', '--json']);
  assert.equal(s.status, 0, s.stderr);
  assert.doesNotMatch(s.stdout, /no copy/);
  // A bundle: copied when it is added, so what it needs comes onto the list too.
  put('.claude-plugin/marketplace.json', JSON.stringify({ name: 'ks', plugins: [{ name: 'ks-own', source: './plugins/ks-own' }, { name: 'ks-all', source: './plugins/ks-all' }] }));
  put('plugins/ks-all/.claude-plugin/plugin.json', JSON.stringify({ name: 'ks-all', version: '1.0.0', dependencies: ['keel@keel', 'keel-linear@keel', 'ks-own'] }));
  execFileSync('git', ['add', '-A'], { cwd: ks });
  execFileSync('git', ['commit', '-qm', 'bundle'], { cwd: ks, env: { ...process.env, ...GIT_ID } });
  const all = keel(['project', 'plugins', 'add', 'ks-all@ks']);
  assert.match(all.stdout, /with what it needs: keel-linear@keel/, all.stderr);
  assert.deepEqual(JSON.parse(keel(['project', 'plugins', '--json']).stdout).plugins, ['keel-linear@keel', 'ks-all@ks', 'ks-own@ks']);
  assert.ok(!existsSync(join(home, '.claude')), 'nothing of Claude Code written');
});

test('with only Claude Code: no Codex check; the built-in agent is Claude Code', { timeout: 300_000 }, () => {
  const d = run(join(home, '.local/bin/keel'), ['doctor', '--json'], { extra: { KEEL_APPS: 'claude' } });
  const doc = JSON.parse(d.stdout) as { checks: { id: string; message: string }[] };
  assert.match(doc.checks.find((c) => c.id === 'apps')?.message ?? '', /^apps: Claude Code$/);
  assert.ok(!doc.checks.some((c) => c.id.startsWith('codex')), 'no Codex check without Codex');
  const a = run(process.execPath, [join(home, '.keel/plugins/keel/code/current/scripts/lib/apps.mjs'), 'present'], { extra: { KEEL_APPS: 'claude' } });
  assert.equal(a.stdout.trim(), 'claude');
});

test('with only Grok Build: its command alone changes nothing; apply asks, then it is an app like the others', { timeout: 300_000 }, () => {
  const grok = join(home, '.local/bin/grok');
  writeFileSync(grok, `#!/bin/bash\ncase "$1" in --version) echo "grok 2.0.31 (x)" ;; inspect) echo '{"projectTrusted":false}' ;; esac\n`);
  chmodSync(grok, 0o755);
  // The other two are not on this Mac, wherever the machine running the test has them.
  const { KEEL_APPS: _, ...rest } = env;
  const only = { ...rest, KEEL_CLAUDE_BIN: '/nonexistent/claude', KEEL_CODEX_BIN: '/nonexistent/codex' };
  const keel = (...a: string[]) => spawnSync(join(home, '.local/bin/keel'), a, { cwd: join(home, 'work/proj'), env: only, encoding: 'utf8', input: '', timeout: 300_000 });
  const apps = () => (JSON.parse(keel('doctor', '--json').stdout) as { checks: { id: string; ok: boolean; message: string; fix?: string }[] }).checks;
  const before = apps().find((c) => c.id === 'apps');
  assert.equal(before?.ok, false);
  assert.match(before?.fix ?? '', /keel setup grok/);
  // Nobody at a terminal and no --yes: it says what it would do.
  assert.match(keel('setup', 'apply').stdout, /== Grok Build[\s\S]*Nothing changed\. To do it: keel setup grok --yes/);
  const r = keel('setup', 'apply', '--yes');
  assert.match(r.stdout, /Grok Build is set up for Keel on this Mac/, r.stderr);
  const now = apps();
  assert.equal(now.find((c) => c.id === 'apps')?.message, 'apps: Grok Build');
  assert.ok(now.some((c) => c.id === 'grok:command' && c.ok) && !now.some((c) => c.id.startsWith('codex')));
  // A project's list counts as applied with nothing to install: its files are written at a session's start.
  const add = keel('project', 'plugins', 'add', 'keel-linear@keel');
  assert.equal(add.status, 0, add.stderr);
  const s = keel('setup', 'sync', '--json');
  assert.equal(s.status, 0, s.stderr + s.stdout);
  const p = Object.values(JSON.parse(readFileSync(join(home, '.keel/config/projects.json'), 'utf8')).projects as Record<string, { keelPluginsApplied?: string[] }>)[0];
  assert.ok(p.keelPluginsApplied?.includes('keel-linear@keel'), JSON.stringify(p.keelPluginsApplied));
  const a = run(process.execPath, [join(home, '.keel/plugins/keel/code/current/scripts/lib/agents.mjs'), 'session', home], { extra: { ...only, KEEL_APPS: 'grok' } });
  assert.equal(a.stdout.trim(), 'grok');
  assert.ok(!existsSync(join(home, '.claude')) && !existsSync(join(home, '.codex')) && readdirSync(join(home, '.grok')).join() === 'config.toml');
});
