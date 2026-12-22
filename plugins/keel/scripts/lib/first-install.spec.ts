// A first install on a Mac with only Codex, as a person types it (docs/app-neutral-setup-plan.md,
// "Step 5"): this working tree is the "remote" repository, the home folder is a fake one with no
// ~/.claude, and the starter clone's `init` makes Keel's own copy and hands over to it. Then the
// shim, a Codex hook through it, the doctor (no Claude Code check, nothing written into ~/.claude),
// a project, and `keel setup update` in `keel` mode. A fake npm links this clone's node_modules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO = dirname(dirname(dirname(SCRIPTS)));
const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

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
  // The "remote": this working tree as it is (tracked and new files, never what git ignores).
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: REPO, encoding: 'utf8' }).split('\0').filter(Boolean);
  for (const f of files) {
    if (!existsSync(join(REPO, f))) continue; // deleted in the working tree
    mkdirSync(dirname(join(remote, f)), { recursive: true });
    copyFileSync(join(REPO, f), join(remote, f));
    chmodSync(join(remote, f), statSync(join(REPO, f)).mode & 0o777);
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: remote });
  execFileSync('git', ['add', '-A'], { cwd: remote });
  execFileSync('git', ['commit', '-qm', 'snapshot'], { cwd: remote, env: { ...process.env, ...GIT_ID } });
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
  // The copies: keel, and keel-board asked for by name.
  const v = keelVersion();
  assert.equal(readlinkSync(join(home, '.keel/plugins/keel/code/current')), v);
  assert.ok(existsSync(join(home, '.keel/plugins/keel-board/code/current')), 'keel-board copied at first install');
  assert.ok(!existsSync(join(home, '.claude')), 'nothing of Claude Code written');
  // The shim runs the copy, not the starter.
  const root = run(join(home, '.local/bin/keel'), ['root', 'keel']);
  assert.equal(root.status, 0, root.stderr);
  assert.equal(realpathSync(root.stdout.trim()), realpathSync(join(home, '.keel/plugins/keel/code', v)));
  // A Codex hook, as codex/hooks.json runs it: through the shim, never failing.
  const hook = run('/bin/bash', ['-c', '"$HOME/.local/bin/keel" hook event'], { input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: home, session_id: 'x' }) });
  assert.equal(hook.status, 0, hook.stderr);
  // The doctor: apps named, no Claude Code check, Codex's own line not "optional".
  const d = run(join(home, '.local/bin/keel'), ['setup', 'doctor', '--json']);
  const doc = JSON.parse(d.stdout) as { mode: string; checks: { id: string; ok: boolean; level: string; message: string }[] };
  const ids = doc.checks.map((c) => c.id);
  assert.equal(doc.mode, 'none');
  assert.match(doc.checks.find((c) => c.id === 'apps')?.message ?? '', /^apps: Codex$/);
  for (const id of ['sandbox:keel-setup', 'load', 'plugins:copies', 'sandbox', 'secrets:deny', 'claude:sandbox', 'settings:statusline', 'remote-control', 'memory']) {
    assert.ok(!ids.includes(id), `no ${id} without Claude Code`);
  }
  assert.ok(!existsSync(join(home, '.claude')), 'the doctor wrote nothing of Claude Code');
});

test('a project, then keel setup update takes Keel\'s copy (keel mode)', { timeout: 900_000 }, () => {
  const proj = join(home, 'work/proj');
  mkdirSync(proj, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: proj });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: proj, env: { ...process.env, ...GIT_ID } });
  const add = run(join(home, '.local/bin/keel'), ['project', 'add', '--yes', '--no-board'], { cwd: proj });
  assert.equal(add.status, 0, `${add.stdout}\n${add.stderr}`);
  const doc = JSON.parse(run(join(home, '.local/bin/keel'), ['setup', 'doctor', '--json']).stdout) as { checks: { id: string; ok: boolean; level: string }[] };
  const noList = doc.checks.find((c) => c.id.startsWith('plugins:list:'));
  assert.equal(noList?.level, 'warn', 'a project without a shared list is said, as a warning without Claude Code');
  assert.ok(!doc.checks.some((c) => c.id === 'projects:none'));
  const u = run(join(home, '.local/bin/keel'), ['setup', 'update', '--json', '--no-restart']);
  const j = JSON.parse(u.stdout.trim().split('\n').pop() ?? '{}') as { mode?: string; state?: string; reason?: string };
  assert.equal(j.mode, 'keel', u.stderr);
  assert.ok(['current', 'updated'].includes(j.state ?? ''), `${j.state}: ${j.reason}`);
  assert.ok(!existsSync(join(home, '.claude')), 'nothing of Claude Code written');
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
  const other = () => (JSON.parse(keel(['setup', 'doctor', '--json']).stdout) as { checks: { id: string; ok: boolean; message: string; fix: string | null }[] }).checks.find((c) => c.id.startsWith('plugins:other:'));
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
  const u = keel(['setup', 'update', '--json', '--no-restart']);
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
  const held = JSON.parse(keel(['setup', 'update', '--check', '--json']).stdout.trim().split('\n').pop() ?? '{}') as { state: string; plugins: { plugin: string; from: string; to: string; held?: string; offered?: string }[] };
  assert.equal(held.state, 'current');
  assert.deepEqual(held.plugins.filter((p) => p.plugin === 'ks-own').map((p) => [p.from, p.to, p.offered]), [['0.1.0', '0.1.0', '0.2.0']]);
  release('0.3.0', { keel: '>=2.0.0' });
  const again = JSON.parse(keel(['setup', 'update', '--json', '--no-restart']).stdout.trim().split('\n').pop() ?? '{}') as { state: string };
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
  const d = run(join(home, '.local/bin/keel'), ['setup', 'doctor', '--json'], { extra: { KEEL_APPS: 'claude' } });
  const doc = JSON.parse(d.stdout) as { checks: { id: string; message: string }[] };
  assert.match(doc.checks.find((c) => c.id === 'apps')?.message ?? '', /^apps: Claude Code$/);
  assert.ok(!doc.checks.some((c) => c.id.startsWith('codex')), 'no Codex check without Codex');
  const a = run(process.execPath, [join(home, '.keel/plugins/keel/code/current/scripts/lib/apps.mjs'), 'present'], { extra: { KEEL_APPS: 'claude' } });
  assert.equal(a.stdout.trim(), 'claude');
});
