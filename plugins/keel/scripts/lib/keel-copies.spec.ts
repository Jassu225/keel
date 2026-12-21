// keel-copies.mjs: Keel's own copy of its plugins (docs/app-neutral-setup-plan.md, "Step 3"), in a
// fake HOME with a local repository as the keel marketplace and a fake npm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appliedPlugins, cleanup, lock, run, unlock, wantedPlugins } from '../keel-copies.mjs';
import { codeDir, depsDir, keelCopyRoot } from './keel-home.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'keel-copies.mjs');
const put = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

function plugin(repo: string, name: string, version: string, lock?: string): void {
  put(join(repo, 'plugins', name, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version }));
  put(join(repo, 'plugins', name, 'bin', name), '#!/bin/bash\necho hi\n');
  if (lock) {
    put(join(repo, 'plugins', name, 'scripts', 'package.json'), '{"name":"x"}');
    put(join(repo, 'plugins', name, 'scripts', 'package-lock.json'), lock);
  }
}

/** A Mac with Claude Code's clone of the keel marketplace and some install records. */
function mac(opts: { installed?: string[]; npmFails?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'keel-copies-')));
  const home = join(root, 'home');
  const remote = join(root, 'remote');
  mkdirSync(remote, { recursive: true });
  sh(remote, 'init', '-q', '-b', 'main');
  put(join(remote, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'keel',
    plugins: ['keel', 'keel-board', 'keel-slack', 'keel-master'].map((n) => ({ name: n, source: `./plugins/${n}` })),
  }));
  plugin(remote, 'keel', '1.0.0', '{"lock":1}');
  plugin(remote, 'keel-board', '0.1.0');
  plugin(remote, 'keel-slack', '0.5.0', '{"lock":"slack"}');
  plugin(remote, 'keel-master', '0.2.0');
  sh(remote, 'add', '-A');
  sh(remote, 'commit', '-qm', 'one');
  const claudeClone = join(home, '.claude', 'plugins', 'marketplaces', 'keel');
  mkdirSync(dirname(claudeClone), { recursive: true });
  sh(root, 'clone', '-q', remote, claudeClone);
  put(join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({
    keel: { source: { source: 'git', url: remote }, installLocation: claudeClone },
  }));
  const plugins: Record<string, unknown[]> = {};
  for (const n of opts.installed ?? ['keel', 'keel-slack']) plugins[`${n}@keel`] = [{ scope: 'local', installPath: '/x', version: '0' }];
  put(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
  put(join(home, '.keel', 'config', 'keel.env'), '');
  const npm = join(root, 'npm');
  put(npm, `#!/bin/bash\ngrep -q '${opts.npmFails ?? 'NEVER'}' package-lock.json && { echo boom >&2; exit 1; }\nmkdir -p node_modules/tsx\n`);
  chmodSync(npm, 0o755);
  const env = { PATH: process.env.PATH, HOME: home, KEEL_NPM_BIN: npm, KEEL_COPIES_URL: remote };
  const bump = (name: string, version: string) => {
    plugin(remote, name, version, name === 'keel' ? `{"lock":"${version}"}` : undefined);
    sh(remote, 'add', '-A');
    sh(remote, 'commit', '-qm', `${name} ${version}`);
  };
  return { root, home, remote, env, bump, quiet: () => {} };
}

const cur = (home: string, p: string): string | null => {
  try {
    return readlinkSync(join(codeDir(p, home), 'current'));
  } catch {
    return null;
  }
};

test('wantedPlugins: keel, installed or named ones, those with a copy; never keel-master', () => {
  assert.deepEqual(
    wantedPlugins(['keel', 'keel-board', 'keel-slack', 'keel-master', 'keel-grain', 'keel-linear'], new Set(['keel-master', 'keel-slack']), new Set(['keel-grain']), new Set()),
    ['keel', 'keel-slack', 'keel-grain'],
  );
  assert.deepEqual(wantedPlugins(['keel', 'keel-linear'], new Set(), new Set(), new Set(['keel-linear'])), ['keel', 'keel-linear']);
});

test('appliedPlugins: applied lists everywhere; a shared list only where the project has a checkout here', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'keel-applied-')));
  try {
    mkdirSync(join(home, 'here'), { recursive: true });
    const config = join(home, '.keel/config');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'projects.json'), JSON.stringify({ v: 1, projects: {
      a: { roots: ['~/here'], settings: { keelPlugins: ['keel-linear@keel', 'ks-x@other'] } },
      b: { roots: ['~/gone'], settings: { keelPlugins: ['keel-slack@keel'] }, keelPluginsApplied: ['keel-grain@keel'] },
    } }));
    assert.deepEqual([...appliedPlugins(config, home)].sort(), ['keel-grain', 'keel-linear']);
    // The board on is not enough for keel-board: only a list naming it, or --with.
    writeFileSync(join(config, 'projects.json'), JSON.stringify({ v: 1, projects: { a: { roots: ['~/here'], board: true } } }));
    assert.deepEqual([...appliedPlugins(config, home)], []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('--with names a plugin to copy (a first install asks for keel-board)', () => {
  const m = mac();
  const r = run('ensure', { ...m.env, KEEL_COPIES_WITH: 'keel-board' }, m.quiet);
  assert.equal(r.state, 'updated', r.reason ?? '');
  assert.equal(cur(m.home, 'keel-board'), '0.1.0');
  assert.equal(cur(m.home, 'keel-master'), null, 'never keel-master, even asked');
});

test('ensure: the first copies from Claude Code\'s clone, with their dependencies, then current', () => {
  const m = mac();
  const r = run('ensure', m.env, m.quiet);
  assert.equal(r.state, 'updated', r.reason ?? '');
  assert.equal(cur(m.home, 'keel'), '1.0.0');
  assert.equal(cur(m.home, 'keel-slack'), '0.5.0');
  assert.equal(cur(m.home, 'keel-board'), null, 'not installed, not named: no copy');
  assert.equal(cur(m.home, 'keel-master'), null);
  assert.equal(keelCopyRoot('keel', m.home), join(codeDir('keel', m.home), '1.0.0'));
  assert.ok(existsSync(join(codeDir('keel', m.home), '1.0.0', 'bin', 'keel')));
  assert.ok(existsSync(join(codeDir('keel', m.home), '1.0.0', 'scripts', 'node_modules', 'tsx')), 'dependencies linked');
  assert.equal(JSON.parse(readFileSync(join(codeDir('keel', m.home), '.meta', '1.0.0.json'), 'utf8')).retiredAt, null);
  const origin = sh(join(m.home, '.keel', 'marketplaces', 'keel.git'), 'remote', 'get-url', 'origin').trim();
  assert.equal(origin, m.remote, 'origin set to the remote');
  // A second ensure changes nothing, even with a newer release out.
  m.bump('keel', '1.1.0');
  assert.equal(run('ensure', m.env, m.quiet).state, 'current');
  assert.equal(cur(m.home, 'keel'), '1.0.0');
});

test('applied lists bring a plugin in; update moves pointers upward and retires the old copy', () => {
  const m = mac({ installed: ['keel'] });
  put(join(m.home, '.keel', 'config', 'projects.json'), JSON.stringify({ projects: { p: { keelPluginsApplied: ['keel-board@keel', 'ks-x@other'] } } }));
  assert.equal(run('ensure', m.env, m.quiet).state, 'updated');
  assert.equal(cur(m.home, 'keel-board'), '0.1.0');
  m.bump('keel', '1.1.0');
  const c = run('check', m.env, m.quiet);
  assert.equal(c.state, 'available');
  assert.deepEqual(c.plugins.find((x: { plugin: string }) => x.plugin === 'keel'), { plugin: 'keel', from: '1.0.0', to: '1.1.0' });
  assert.equal(cur(m.home, 'keel'), '1.0.0', 'a check moves nothing');
  const u = run('update', m.env, m.quiet);
  assert.equal(u.state, 'updated');
  assert.equal(cur(m.home, 'keel'), '1.1.0');
  assert.ok(JSON.parse(readFileSync(join(codeDir('keel', m.home), '.meta', '1.0.0.json'), 'utf8')).retiredAt);
  assert.ok(existsSync(join(codeDir('keel', m.home), '1.0.0')), 'kept 14 days');
  assert.equal(run('update', m.env, m.quiet).state, 'current');
  // Never downward: the remote goes back to 1.0.0.
  m.bump('keel', '1.0.0');
  assert.equal(run('update', m.env, m.quiet).state, 'current');
  assert.equal(cur(m.home, 'keel'), '1.1.0');
});

test('a failed npm ci holds back only its own plugin', () => {
  const m = mac({ npmFails: 'slack' });
  const r = run('ensure', m.env, m.quiet);
  assert.equal(r.state, 'updated');
  assert.equal(cur(m.home, 'keel'), '1.0.0');
  assert.equal(cur(m.home, 'keel-slack'), null);
  assert.match(r.reason ?? '', /keel-slack: npm ci failed/);
});

test('cleanup: copies retired over 14 days ago and their unused dependencies go; temp folders after a day', () => {
  const m = mac({ installed: ['keel'] });
  run('ensure', m.env, m.quiet);
  m.bump('keel', '1.1.0');
  run('update', m.env, m.quiet);
  const meta = join(codeDir('keel', m.home), '.meta', '1.0.0.json');
  const oldDeps = readlinkSync(join(codeDir('keel', m.home), '1.0.0', 'scripts', 'node_modules'));
  const tmp = join(codeDir('keel', m.home), '.tmp-9.9.9-1');
  mkdirSync(tmp);
  cleanup(m.home, Date.now(), m.quiet);
  assert.ok(existsSync(join(codeDir('keel', m.home), '1.0.0')));
  assert.ok(existsSync(tmp));
  const j = JSON.parse(readFileSync(meta, 'utf8'));
  writeFileSync(meta, JSON.stringify({ ...j, retiredAt: new Date(Date.now() - 15 * 864e5).toISOString() }));
  const past = new Date(Date.now() - 2 * 864e5);
  utimesSync(tmp, past, past);
  cleanup(m.home, Date.now(), m.quiet);
  assert.ok(!existsSync(join(codeDir('keel', m.home), '1.0.0')));
  assert.ok(!existsSync(meta));
  assert.ok(!existsSync(dirname(oldDeps)), 'its dependencies too');
  assert.ok(existsSync(join(codeDir('keel', m.home), '1.1.0', 'scripts', 'node_modules', 'tsx')));
  assert.ok(!existsSync(tmp));
  assert.ok(existsSync(depsDir('keel', m.home)));
});

test('the lock: a live holder makes a run busy (exit 3); a dead one is taken over', () => {
  const m = mac();
  const file = join(m.home, '.keel', 'plugins', 'keel', 'data', 'copies.lock');
  mkdirSync(file, { recursive: true });
  writeFileSync(join(file, 'pid'), String(process.ppid));
  const r = spawnSync(process.execPath, [SCRIPT, 'ensure', '--json'], { env: m.env, encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).state, 'busy');
  writeFileSync(join(file, 'pid'), '999999');
  assert.equal(lock(file), true);
  unlock(file);
  assert.ok(!existsSync(file));
});

test('a clone that can\'t be read is cloned again; the command prints JSON', () => {
  const m = mac();
  run('ensure', m.env, m.quiet);
  writeFileSync(join(m.home, '.keel', 'marketplaces', 'keel.git', 'HEAD'), 'garbage');
  m.bump('keel', '2.0.0');
  const r = spawnSync(process.execPath, [SCRIPT, 'update', '--json'], { env: m.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).state, 'updated');
  assert.equal(cur(m.home, 'keel'), '2.0.0');
});

test('ensure follows Claude Code\'s clone forward (no network), never back', () => {
  const m = mac({ installed: ['keel'] });
  run('ensure', m.env, m.quiet);
  // Claude Code updates its clone; keel's copy was never made for 1.1.0 (say its npm ci failed): ensure picks it up.
  m.bump('keel-slack', '0.6.0');
  sh(join(m.home, '.claude', 'plugins', 'marketplaces', 'keel'), 'pull', '-q');
  put(join(m.home, '.keel', 'config', 'projects.json'), JSON.stringify({ projects: { p: { keelPluginsApplied: ['keel-slack'] } } }));
  assert.equal(run('ensure', m.env, m.quiet).state, 'updated');
  assert.equal(cur(m.home, 'keel-slack'), '0.6.0');
  // The clone ahead of Claude Code's (fetched from origin) stays ahead.
  m.bump('keel', '1.2.0');
  run('update', m.env, m.quiet);
  const head = sh(join(m.home, '.keel', 'marketplaces', 'keel.git'), 'rev-parse', 'HEAD');
  run('ensure', m.env, m.quiet);
  assert.equal(sh(join(m.home, '.keel', 'marketplaces', 'keel.git'), 'rev-parse', 'HEAD'), head);
});

test('a stale lock is taken by one run only', () => {
  const m = mac();
  const file = join(m.home, '.keel', 'plugins', 'keel', 'data', 'copies.lock');
  mkdirSync(file, { recursive: true });
  writeFileSync(join(file, 'pid'), '999999');
  assert.equal(lock(file), true);
  assert.equal(readFileSync(join(file, 'pid'), 'utf8'), String(process.pid));
  assert.equal(lock(file), false, 'now held by a live pid (this one)');
  unlock(file);
});
