// A Mac with only Grok Build, the real one, without an account (npm run test:grok): no ~/.claude, no
// ~/.codex, a throwaway HOME, this working tree as the remote. First install, `keel setup grok`, a project
// with a shared plugin list, a unit of work started, a session in its worktree started by `keel session
// start`, and `keel update`. What needs no real Grok is in lib/first-install.spec.ts. Skipped when `grok`
// isn't installed; can't run inside a sandbox (Grok's background service opens a local socket).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { GIT_ID, releaseWorkingTree, REPO, SCRIPTS } from '../lib/spec-remote.js';

delete process.env.FORCE_COLOR;

const grok = [join(homedir(), '.grok/bin/grok')].find((p) => existsSync(p));
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-grok-only-')));
after(() => {
  // Grok's background service of this home only: its command names the home.
  for (const l of spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n')) if (l.includes(T)) { try { process.kill(Number(l.trim().split(' ')[0])); } catch { /* gone */ } }
  rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const home = join(T, 'home');
const bin = join(T, 'bin');
const remote = join(T, 'remote');
const proj = join(home, 'work/proj');
const env: Record<string, string> = {
  HOME: home,
  GROK_HOME: join(home, '.grok'),
  PATH: [join(home, '.local/bin'), bin, dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  SHELL: '/bin/zsh',
  TERM: 'dumb',
  TMPDIR: join(T, 'tmp'),
  // Not KEEL_APPS: that Grok counts only after `keel setup grok` is part of what is tested.
  KEEL_CLAUDE_BIN: '/nonexistent/claude',
  KEEL_CODEX_BIN: '/nonexistent/codex',
  KEEL_GROK_BIN: grok ?? '',
  KEEL_NPM_BIN: join(bin, 'npm'),
  KEEL_COPIES_URL: remote,
  KEEL_SECURITY_BIN: '/usr/bin/false',
  // No session or setup here may start a keel-board daemon on this Mac.
  KEEL_ROOT_KEEL_BOARD: join(T, 'no-board'),
  ...GIT_ID,
};
type Ran = { status: number | null; stdout: string; all: string };
const run = (cmd: string, args: string[], cwd = proj): Ran => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', input: '', timeout: 300_000 });
  return { status: r.status, stdout: r.stdout, all: `${r.stdout}\n${r.stderr}` };
};
const keel = (...args: string[]) => run(join(home, '.local/bin/keel'), args);
const ok = (r: Ran) => { assert.equal(r.status, 0, r.all); return r; };

/** One headless run against fake-model.mjs; the requests the model got. */
async function session(cmd: string, args: string[], cwd: string): Promise<{ code: number | null; text: string; requests: string[] }> {
  const out = mkdtempSync(join(T, 'run-'));
  const model = spawn(process.execPath, [join(SCRIPTS, 'grok-test/fake-model.mjs'), out], { env: { ...env, FAKE_CALLS: '[]' }, stdio: 'ignore' });
  for (let i = 0; i < 100 && !existsSync(join(out, 'port')); i++) await new Promise((r) => setTimeout(r, 50));
  mkdirSync(join(home, '.grok'), { recursive: true });
  writeFileSync(join(home, '.grok/config.toml'), `[cli]\nauto_update = false\n[features]\ntelemetry = false\n[models]\ndefault = "fake"\n[model.fake]\nmodel = "fake"\nbase_url = "http://127.0.0.1:${readFileSync(join(out, 'port'), 'utf8')}/v1"\napi_key = "x"\n`);
  const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  const timer = setTimeout(() => p.kill('SIGKILL'), 60_000);
  const code = await new Promise<number | null>((r) => p.on('close', r));
  clearTimeout(timer);
  model.kill();
  return { code, text, requests: readdirSync(out).filter((f) => f.startsWith('req-')).map((f) => readFileSync(join(out, f), 'utf8')) };
}

test('a Mac with only Grok Build, from the first install to a session of a unit', { skip: grok ? false : 'grok is not installed', timeout: 600_000 }, async (t) => {
  for (const d of [bin, proj, env.TMPDIR]) mkdirSync(d, { recursive: true });
  // npm ci without the network: this clone's own dependencies, linked.
  writeFileSync(join(bin, 'npm'), `#!/bin/bash\nd=keel; case "$PWD" in *keel-linear*) d=keel-linear ;; esac\nln -sfn "${REPO}/plugins/$d/scripts/node_modules" node_modules\n`, { mode: 0o755 });
  for (const c of ['open', 'osascript']) writeFileSync(join(bin, c), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  releaseWorkingTree(remote);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: proj });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: proj, env: { ...process.env, ...GIT_ID } });
  let wt = '';

  await t.test('first install, then keel setup grok', () => {
    execFileSync('git', ['clone', '-q', remote, join(T, 'starter')]);
    run(join(T, 'starter/plugins/keel/init'), []); // no app counts yet: what it says then is first-install.spec.ts's
    ok(keel('setup', 'grok', '--yes'));
    ok(keel('project', 'add', '--yes', '--no-board'));
    ok(keel('project', 'plugins', 'seed'));
    ok(keel('project', 'plugins', 'add', 'keel-linear@keel'));
    ok(keel('setup', 'sync'));
  });

  await t.test('before the checkout is trusted in Grok, nothing starts and it says what to do (Grok itself calls this empty one trusted)', () => {
    const r = keel('start', 'Too early', '--no-launch');
    assert.notEqual(r.status, 0);
    assert.match(r.all, /doesn't trust this project yet[\s\S]*grok --trust/);
    assert.match(keel('doctor').stdout, /Grok Build doesn't trust it yet/);
    assert.ok(!existsSync(join(home, 'work/proj-worktree')));
  });

  await t.test("keel start: the unit's worktree and state, for Grok without --app", async () => {
    await session(grok!, ['--trust', '-p', 'hello'], proj); // what the person does once in Grok
    const start = ok(keel('start', 'Fix the broken thing', '--no-launch'));
    wt = /^KEEL_WORKTREE=(.+)$/m.exec(start.stdout)?.[1] ?? '';
    assert.ok(wt && existsSync(join(wt, '.git')), start.all);
    assert.match(readFileSync(join(wt, 'workflow/me/units', basename(wt), 'state.yaml'), 'utf8'), /^app: grok$/m);
  });

  await t.test("a session there has Keel: its rules, its skills, the project's plugin", async () => {
    const s = await session(join(home, '.local/bin/keel'), ['session', 'start', '--', '--always-approve', '-p', 'hello'], wt);
    assert.equal(s.code, 0, s.text);
    const all = s.requests.join('\n');
    for (const part of ['Keel Plugin Rules', 'keel-project-manager', 'keel-codebase-locator', 'keel-linear-linear']) assert.ok(all.includes(part), `${part}: ${s.text.slice(0, 300)}`);
  });

  await t.test("keel update: current; the other apps' folders were never made", () => {
    const u = ok(keel('update', '--json', '--no-restart'));
    const j = JSON.parse(u.stdout.trim().split('\n').pop()!) as { mode: string; state: string };
    assert.deepEqual([j.mode, j.state], ['keel', 'current'], u.all);
    for (const d of ['.claude', '.codex']) assert.ok(!existsSync(join(home, d)), d);
  });
});
