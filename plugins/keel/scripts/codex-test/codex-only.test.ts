// A Mac with only Codex, the real one, without an account (npm run test:codex): no ~/.claude, a throwaway
// HOME, this working tree as the remote. First install, `keel setup codex`, a project with a shared plugin
// list, a unit of work started, a session in its worktree with the rules, and `keel update`.
// What needs no real Codex is in lib/first-install.spec.ts. Skipped when `codex` isn't installed.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { GIT_ID, releaseWorkingTree, REPO, SCRIPTS } from '../lib/spec-remote.js';

// Node's test runner sets this in a terminal, and what the tests read (Codex's output too) would come coloured.
delete process.env.FORCE_COLOR;

const codex = (process.env.PATH ?? '').split(delimiter).map((d) => join(d, 'codex')).find((p) => existsSync(p));
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-codex-only-')));
after(() => rmSync(T, { recursive: true, force: true }));
const home = join(T, 'home');
const bin = join(T, 'bin');
const remote = join(T, 'remote');
const proj = join(home, 'work/proj');
const config = join(home, '.codex/config.toml');
const env: Record<string, string> = {
  HOME: home,
  CODEX_HOME: join(home, '.codex'),
  PATH: [join(home, '.local/bin'), bin, dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  SHELL: '/bin/zsh',
  TMPDIR: process.env.TMPDIR ?? tmpdir(),
  KEEL_APPS: 'codex',
  KEEL_CODEX_BIN: codex ?? '',
  KEEL_NPM_BIN: join(bin, 'npm'),
  KEEL_COPIES_URL: remote,
  KEEL_SECURITY_BIN: '/usr/bin/false',
  ...GIT_ID,
};
const run = (cmd: string, args: string[], cwd = proj) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', input: '', timeout: 300_000 });
  return { ...r, all: `${r.stdout}\n${r.stderr}` };
};
const keel = (...args: string[]) => run(join(home, '.local/bin/keel'), args);
const ok = (r: ReturnType<typeof run>) => { assert.equal(r.status, 0, r.all); return r; };

/** `codex exec` in `cwd` against fake-model.mjs; the requests the model got. */
async function session(cwd: string): Promise<{ text: string; requests: string[] }> {
  const out = mkdtempSync(join(T, 'run-'));
  const model = spawn(process.execPath, [join(SCRIPTS, 'codex-test/fake-model.mjs'), out], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((r) => model.stdout.once('data', (d) => r(String(d).trim())));
  writeFileSync(config, readFileSync(config, 'utf8').replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`));
  // KEEL_ROOT_KEEL_BOARD: the session's start must not set up a keel-board daemon on this Mac (keel-hook).
  const p = spawn(codex!, ['exec', '--skip-git-repo-check', 'hello'], { env: { ...env, KEEL_ROOT_KEEL_BOARD: join(T, 'no-board') }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
  const timer = setTimeout(() => p.kill(), 90_000);
  await new Promise((r) => p.on('close', r));
  clearTimeout(timer);
  model.kill();
  return { text, requests: readdirSync(out).filter((f) => f.startsWith('req-')).sort().map((f) => readFileSync(join(out, f), 'utf8')) };
}

test('a Mac with only Codex, from the first install to a session of a unit', { skip: codex ? false : 'codex is not installed', timeout: 900_000 }, async (t) => {
  mkdirSync(bin, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(dirname(config), { recursive: true });
  // npm ci without the network: this clone's own dependencies, linked.
  writeFileSync(join(bin, 'npm'), `#!/bin/bash\nd=keel; case "$PWD" in *keel-linear*) d=keel-linear ;; esac\nln -sfn "${REPO}/plugins/$d/scripts/node_modules" node_modules\n`, { mode: 0o755 });
  writeFileSync(config, 'model = "fake"\nmodel_provider = "fake"\n\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:0/v1"\nwire_api = "responses"\n');
  releaseWorkingTree(remote);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: proj });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: proj, env: { ...process.env, ...GIT_ID } });
  let wt = '';

  await t.test('first install, then keel setup codex: Keel in Codex, off for the user', () => {
    execFileSync('git', ['clone', '-q', remote, join(T, 'starter')]);
    ok(run(join(T, 'starter/plugins/keel/init'), []));
    // --source: the list Codex reads, GitHub's on a real Mac.
    ok(keel('setup', 'codex', '--yes', '--source', remote));
    assert.match(readFileSync(config, 'utf8'), /\[plugins\."keel@keel"\]\s*\nenabled = false/);
  });

  await t.test('a project\'s shared list: keel setup sync brings its plugin into Codex', () => {
    ok(keel('project', 'add', '--yes', '--no-board'));
    ok(keel('project', 'plugins', 'seed'));
    ok(keel('project', 'plugins', 'add', 'keel-linear@keel'));
    const s = ok(keel('setup', 'sync'));
    const listed = JSON.parse(ok(run(codex!, ['plugin', 'list', '--json'])).stdout) as { installed: { name: string }[] };
    assert.deepEqual(listed.installed.map((p) => p.name).filter((n) => n.startsWith('keel')).sort(), ['keel', 'keel-linear'], s.all);
  });

  await t.test('keel start: the unit\'s worktree and state, for Codex without --app', () => {
    const start = ok(keel('start', 'Fix the broken thing', '--no-launch'));
    wt = /^KEEL_WORKTREE=(.+)$/m.exec(start.stdout)?.[1] ?? '';
    assert.ok(wt && existsSync(join(wt, '.git')), start.all);
    const state = execFileSync('/usr/bin/find', [join(wt, 'workflow'), '-name', 'state.yaml'], { encoding: 'utf8' }).trim();
    assert.match(readFileSync(state, 'utf8'), /^version: 2$/m);
    assert.match(readFileSync(state, 'utf8'), /^app: codex$/m);
  });

  await t.test('a session there has Keel: its rules, its skills, the project\'s plugin', async () => {
    const setup = join(home, '.keel/plugins/keel/code/current/scripts/codex-setup.mjs');
    ok(run(process.execPath, [setup, 'worktree', wt], wt));
    // What the person does once in Codex: trust the checkout, approve Keel's hooks.
    appendFileSync(config, `\n[projects."${proj}"]\ntrust_level = "trusted"\n`);
    const asked = ok(run(process.execPath, ['--input-type=module', '-e', `const { ask } = await import(${JSON.stringify(setup)}); console.log(JSON.stringify(await ask(${JSON.stringify(wt)})))`]));
    const { hooks } = JSON.parse(asked.stdout.trim().split('\n').pop()!) as { hooks: { key: string; currentHash: string; trustStatus: string }[] };
    appendFileSync(config, hooks.filter((h) => h.trustStatus !== 'trusted').map((h) => `\n[hooks.state.${JSON.stringify(h.key)}]\ntrusted_hash = "${h.currentHash}"\n`).join(''));
    ok(run(process.execPath, [setup, 'ready', wt], wt));
    const s = await session(wt);
    assert.ok(s.requests.length > 0, s.text);
    for (const part of ['# Keel in Codex', '# Keel Plugin Rules', 'keel:project-manager', 'keel:demo-video', 'keel:codebase-locator', 'keel-linear:linear']) assert.ok(s.requests[0].includes(part), part);
  });

  await t.test('keel update: current, and Claude Code\'s folder was never made', () => {
    const u = ok(keel('update', '--json', '--no-restart'));
    const j = JSON.parse(u.stdout.trim().split('\n').pop()!) as { mode: string; state: string };
    assert.deepEqual([j.mode, j.state], ['keel', 'current'], u.all);
    assert.ok(!existsSync(join(home, '.claude')));
  });
});
