// keel-copies.mjs: Keel's own copy of its plugins (docs/app-neutral-setup-plan.md, "Step 3"), in a
// fake HOME with a local repository as the keel marketplace and a fake npm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appliedPlugins, cleanup, currentVersion, heldFrom, lock, run, status, unlock, use, wantedPlugins } from '../keel-copies.mjs';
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

test('wantedPlugins: keel, installed or named ones, those with a copy; keel-master wherever keel is; never keel-board', () => {
  assert.deepEqual(
    wantedPlugins(['keel', 'keel-browser', 'keel-slack', 'keel-master', 'keel-grain', 'keel-linear'], new Set(['keel-browser', 'keel-slack']), new Set(['keel-grain']), new Set()),
    ['keel', 'keel-browser', 'keel-slack', 'keel-master', 'keel-grain'],
  );
  assert.deepEqual(wantedPlugins(['keel', 'keel-linear'], new Set(), new Set(), new Set(['keel-linear'])), ['keel', 'keel-linear']);
  const all = ['keel', 'keel-master', 'keel-board'];
  assert.deepEqual(wantedPlugins(all, new Set(['keel-board']), new Set(['keel-board']), new Set(['keel-board'])), ['keel', 'keel-master'], 'installed, listed or copied: still not from the marketplace');
  assert.deepEqual(wantedPlugins(['keel', 'keel-master'], new Set(), new Set(), new Set()), ['keel', 'keel-master']);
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
    // Nothing listed, nothing named.
    writeFileSync(join(config, 'projects.json'), JSON.stringify({ v: 1, projects: { a: { roots: ['~/here'], board: true } } }));
    assert.deepEqual([...appliedPlugins(config, home)], []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('--with names a plugin to copy; an older caller naming keel-board gets no copy and no error', () => {
  const m = mac({ installed: ['keel'] });
  const r = run('ensure', { ...m.env, KEEL_COPIES_WITH: 'keel-slack,keel-board' }, m.quiet);
  assert.equal(r.state, 'updated', r.reason ?? '');
  assert.equal(r.reason, null);
  assert.equal(cur(m.home, 'keel-slack'), '0.5.0');
  assert.equal(cur(m.home, 'keel-board'), null);
  assert.equal(cur(m.home, 'keel-master'), '0.2.0', 'keel-master comes with keel');
});

test('ensure: the first copies from Claude Code\'s clone, with their dependencies, then current', () => {
  const m = mac();
  const r = run('ensure', m.env, m.quiet);
  assert.equal(r.state, 'updated', r.reason ?? '');
  assert.equal(cur(m.home, 'keel'), '1.0.0');
  assert.equal(cur(m.home, 'keel-slack'), '0.5.0');
  assert.equal(cur(m.home, 'keel-board'), null, 'never from the marketplace');
  assert.equal(cur(m.home, 'keel-master'), '0.2.0', 'wherever keel is');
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
  put(join(m.home, '.keel', 'config', 'projects.json'), JSON.stringify({ projects: { p: { keelPluginsApplied: ['keel-board@keel', 'keel-slack@keel', 'ks-x@other'] } } }));
  assert.equal(run('ensure', m.env, m.quiet).state, 'updated');
  assert.equal(cur(m.home, 'keel-slack'), '0.5.0');
  assert.equal(cur(m.home, 'keel-board'), null);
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

test('use: back to a kept copy, held until a release newer than the one left; the one left ends the hold', () => {
  const m = mac({ installed: ['keel', 'keel-slack'] });
  run('ensure', m.env, m.quiet);
  m.bump('keel', '2.40.0');
  run('update', m.env, m.quiet);
  m.bump('keel', '2.41.0');
  run('update', m.env, m.quiet);
  const holds = () => status(m.env).find((x: { plugin: string }) => x.plugin === 'keel')?.heldFrom;

  assert.deepEqual(use('keel', '2.40.0', m.env), { ok: true, from: '2.41.0', to: '2.40.0', held: '2.41.0' });
  assert.equal(cur(m.home, 'keel'), '2.40.0');
  const meta = (v: string) => JSON.parse(readFileSync(join(codeDir('keel', m.home), '.meta', `${v}.json`), 'utf8'));
  assert.equal(meta('2.40.0').retiredAt, null, 'in use again: never cleaned up');
  assert.ok(meta('2.41.0').retiredAt);
  // The release left is not taken again; check, update and ensure agree. Other plugins still move.
  m.bump('keel-slack', '0.6.0');
  assert.deepEqual(run('check', m.env, m.quiet).plugins.find((x: { plugin: string }) => x.plugin === 'keel'), { plugin: 'keel', from: '2.40.0', to: '2.40.0' });
  assert.equal(run('update', m.env, m.quiet).state, 'updated');
  assert.equal(cur(m.home, 'keel-slack'), '0.6.0');
  assert.equal(cur(m.home, 'keel'), '2.40.0');
  assert.equal(run('update', m.env, m.quiet).state, 'current');
  assert.equal(run('ensure', m.env, m.quiet).state, 'current');

  // Further back: still held from the newest one left; a keel that doesn't know holds is said so.
  const back = use('keel', '1.0.0', m.env);
  assert.equal(back.ok && back.held, '2.41.0');
  assert.match((back.ok && back.warning) || '', /does not know this hold/);
  // However long the hold lasts, the one left stays: it is the way out.
  cleanup(m.home, Date.now() + 90 * 24 * 3600 * 1000);
  assert.ok(existsSync(join(codeDir('keel', m.home), '2.41.0')));
  assert.equal(existsSync(join(codeDir('keel', m.home), '2.40.0')), false);
  // Forward to the one left: no hold any more.
  assert.equal(holds(), '2.41.0');
  assert.deepEqual(use('keel', '2.41.0', m.env), { ok: true, from: '1.0.0', to: '2.41.0', held: null });
  assert.equal(holds(), undefined);

  // A newer release ends a hold by itself, and an old hold file says nothing then.
  use('keel', '1.0.0', m.env);
  m.bump('keel', '2.42.0');
  assert.equal(run('check', m.env, m.quiet).state, 'available');
  run('update', m.env, m.quiet);
  assert.equal(cur(m.home, 'keel'), '2.42.0');
  assert.equal(holds(), undefined);
  m.bump('keel', '2.43.0');
  run('update', m.env, m.quiet);
  assert.equal(cur(m.home, 'keel'), '2.43.0');
});

test('use: refuses what is not a kept copy, and changes nothing', () => {
  const m = mac({ installed: ['keel'] });
  run('ensure', m.env, m.quiet);
  const why = (p: string, v: string) => { const r = use(p, v, m.env); return r.ok ? '' : r.reason; };
  assert.match(why('keel', '0.9.0'), /no copy of keel 0\.9\.0 here \(there are: 1\.0\.0\)/);
  assert.match(why('keel-slack', '0.5.0'), /no copy of keel-slack in use/);
  assert.match(why('../keel', '1.0.0'), /not a plugin's name/);
  assert.match(why('keel', 'current'), /not a version/);
  assert.match(why('keel', '../1.0.0'), /not a version/);
  assert.equal(cur(m.home, 'keel'), '1.0.0');
  assert.deepEqual(use('keel', '1.0.0', m.env), { ok: true, from: '1.0.0', to: '1.0.0', held: null });
  assert.equal(existsSync(join(codeDir('keel', m.home), '.meta', 'hold.json')), false);
  const cli = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), '..', 'keel-copies.mjs'), 'use', 'keel'], { env: m.env, encoding: 'utf8' });
  assert.equal(cli.status, 2);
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

// ── keel-board is part of keel (docs/keel-board-merge-plan.md) ──

/** Release `version` of keel with the board inside; keel-board leaves the marketplace. */
function merged(m: ReturnType<typeof mac>, version: string): void {
  put(join(m.remote, '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'keel',
    plugins: ['keel', 'keel-slack', 'keel-master'].map((n) => ({ name: n, source: `./plugins/${n}` })),
  }));
  rmSync(join(m.remote, 'plugins', 'keel-board'), { recursive: true, force: true });
  put(join(m.remote, 'plugins', 'keel', 'board', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
  m.bump('keel', version);
}
/** keel-board's own copy, as a Mac from before the merge has it. */
function ownBoard(home: string, version: string): void {
  const dir = codeDir('keel-board', home);
  put(join(dir, version, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
  put(join(dir, '.meta', `${version}.json`), JSON.stringify({ version, retiredAt: null }));
  rmSync(join(dir, 'current'), { force: true });
  symlinkSync(version, join(dir, 'current'));
}
const LINK = '../../keel/code/current/board';
const boardMeta = (home: string, v: string) => JSON.parse(readFileSync(join(codeDir('keel-board', home), '.meta', `${v}.json`), 'utf8'));

test('the board: keel-board\'s current becomes a link to keel\'s board/, its own copies retired; never a version again', () => {
  const m = mac({ installed: ['keel', 'keel-board'] });
  run('ensure', m.env, m.quiet);
  ownBoard(m.home, '0.1.0');
  put(join(codeDir('keel-board', m.home), '.meta', 'hold.json'), JSON.stringify({ version: '0.1.0', left: '0.2.0' }));
  merged(m, '2.54.0');
  const r = run('update', m.env, m.quiet);
  assert.equal(r.state, 'updated', r.reason ?? '');
  assert.equal(r.reason, null, 'a marketplace without keel-board is no failure');
  assert.equal(r.plugins.find((x: { plugin: string }) => x.plugin === 'keel-board'), undefined);
  assert.equal(cur(m.home, 'keel-board'), LINK);
  assert.equal(keelCopyRoot('keel-board', m.home), join(codeDir('keel', m.home), '2.54.0', 'board'));
  assert.equal(currentVersion('keel-board', m.home), null);
  assert.equal(heldFrom('keel-board', m.home), null);
  assert.equal(existsSync(join(codeDir('keel-board', m.home), '.meta', 'hold.json')), false, 'held with keel now');
  const row = status(m.env).find((x: { plugin: string }) => x.plugin === 'keel-board');
  assert.deepEqual(row, { plugin: 'keel-board', current: null, partOf: 'keel', copies: ['0.1.0'] });
  const retired = boardMeta(m.home, '0.1.0').retiredAt;
  assert.ok(retired, 'retired when the link took over');
  // Again: nothing changes, and a check says nothing of it.
  const ino = lstatSync(join(codeDir('keel-board', m.home), 'current')).ino;
  assert.equal(run('update', m.env, m.quiet).state, 'current');
  assert.equal(run('ensure', m.env, m.quiet).state, 'current');
  assert.equal(lstatSync(join(codeDir('keel-board', m.home), 'current')).ino, ino);
  assert.equal(boardMeta(m.home, '0.1.0').retiredAt, retired);
  assert.equal(run('check', m.env, m.quiet).plugins.find((x: { plugin: string }) => x.plugin === 'keel-board'), undefined);
  // 14 days later the old copy goes; the link stays.
  cleanup(m.home, Date.now() + 15 * 864e5, m.quiet);
  assert.equal(existsSync(join(codeDir('keel-board', m.home), '0.1.0')), false);
  assert.equal(cur(m.home, 'keel-board'), LINK);
  assert.ok(existsSync(join(codeDir('keel-board', m.home), 'current', '.claude-plugin', 'plugin.json')));
});

test('the board: an older updater moved keel already: ensure (keel setup shims) and link-board still make the link', () => {
  const m = mac({ installed: ['keel'] });
  run('ensure', m.env, m.quiet);
  merged(m, '2.54.0');
  run('update', m.env, m.quiet);
  assert.equal(cur(m.home, 'keel-board'), LINK, 'also on a Mac that never had keel-board');
  ownBoard(m.home, '0.1.0');
  const r = run('ensure', m.env, m.quiet, 'keel');
  assert.equal(r.state, 'current');
  assert.equal(cur(m.home, 'keel-board'), LINK);
  assert.ok(boardMeta(m.home, '0.1.0').retiredAt);
  ownBoard(m.home, '0.1.0');
  const cli = spawnSync(process.execPath, [SCRIPT, 'link-board'], { env: m.env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cur(m.home, 'keel-board'), LINK);
  // A check and a run for the other marketplaces only leave it alone.
  ownBoard(m.home, '0.1.0');
  run('check', m.env, m.quiet);
  run('ensure', m.env, m.quiet, 'others');
  assert.equal(cur(m.home, 'keel-board'), '0.1.0');
});

test('the board: use keel from before the merge puts keel-board back on its own newest copy; moving up links it again', () => {
  const m = mac({ installed: ['keel'] });
  run('ensure', m.env, m.quiet);
  ownBoard(m.home, '0.1.0');
  ownBoard(m.home, '0.2.0');
  merged(m, '2.54.0');
  run('update', m.env, m.quiet);
  const refused = use('keel-board', '0.2.0', m.env);
  assert.match(refused.ok ? '' : refused.reason, /part of keel now: keel setup copies use keel <version>/);

  const back = use('keel', '1.0.0', m.env);
  assert.match((back.ok && back.board) || '', /keel-board is on its own copy 0\.2\.0/);
  assert.equal(cur(m.home, 'keel-board'), '0.2.0');
  assert.equal(boardMeta(m.home, '0.2.0').retiredAt, null, 'in use: never cleaned up');
  assert.ok(boardMeta(m.home, '0.1.0').retiredAt);
  assert.equal(keelCopyRoot('keel-board', m.home), join(codeDir('keel-board', m.home), '0.2.0'));
  run('update', m.env, m.quiet);
  assert.equal(cur(m.home, 'keel-board'), '0.2.0', 'keel is held, so is its board');

  const up = use('keel', '2.54.0', m.env);
  assert.equal(up.ok && up.board, undefined);
  assert.equal(cur(m.home, 'keel-board'), LINK);
  assert.ok(boardMeta(m.home, '0.2.0').retiredAt);

  // No copy of its own left: still goes back, and says so.
  for (const v of ['0.1.0', '0.2.0']) rmSync(join(codeDir('keel-board', m.home), v), { recursive: true, force: true });
  const bare = use('keel', '1.0.0', m.env);
  assert.equal(bare.ok, true, bare.ok ? '' : bare.reason);
  assert.match((bare.ok && bare.board) || '', /board isn't on this Mac/);
  assert.equal(cur(m.home, 'keel-board'), null);
  assert.equal(keelCopyRoot('keel-board', m.home), null);
  use('keel', '2.54.0', m.env);
  assert.equal(cur(m.home, 'keel-board'), LINK);
});

// ── other marketplaces ("Step 5b") ──────────────────────────────────────────

/** A Mac with only Codex, one project here listing plugins of a second marketplace, `ks`. */
function codexMac(list: string[] = ['ks-own@ks', 'keel-slack@keel'], over: { name?: string; claude?: boolean } = {}) {
  const m = mac({ installed: [] });
  const ks = join(m.root, 'ks');
  mkdirSync(ks, { recursive: true });
  sh(ks, 'init', '-q', '-b', 'main');
  const files = new Map<string, unknown>();
  const market = (plugins: unknown[]) => files.set('.claude-plugin/marketplace.json', { name: over.name ?? 'ks', plugins });
  const own = (name: string, version: string, decl: unknown = { autoUpdate: true }, deps: unknown = ['keel@keel']) => {
    files.set(`plugins/${name}/.claude-plugin/plugin.json`, { name, version, dependencies: deps });
    files.set(`plugins/${name}/keel-plugin.json`, decl);
  };
  const push = () => {
    for (const [f, v] of files) put(join(ks, f), JSON.stringify(v));
    sh(ks, 'add', '-A');
    sh(ks, 'commit', '-q', '--allow-empty', '-m', 'x');
  };
  market([{ name: 'ks-own', source: './plugins/ks-own' }]);
  own('ks-own', '0.1.0');
  push();
  mkdirSync(join(m.home, 'here'), { recursive: true });
  const projects = (p: Record<string, unknown>) => put(join(m.home, '.keel', 'config', 'projects.json'), JSON.stringify({ v: 1, projects: p }));
  const src = { ks: { source: 'git', url: 'git@github.com:x/ks.git' } };
  projects({ a: { roots: ['~/here'], settings: { keelPlugins: list, keelMarketplaces: src } } });
  const env: Record<string, string | undefined> = { ...m.env, KEEL_APPS: over.claude ? 'claude' : 'codex', KEEL_COPIES_URLS: JSON.stringify({ ks }) };
  const state = () => JSON.parse(readFileSync(join(m.home, '.keel', 'plugins', 'keel', 'data', 'marketplaces.json'), 'utf8'));
  return { ...m, ks, env, market, own, push, projects, src, state };
}
type Entry = { plugin: string; from: string | null; to: string | null; held?: string; offered?: string; error?: string; marketplace?: string; dependent?: boolean };
const entry = (r: { plugins: Entry[] }, name: string): Entry | undefined => r.plugins.find((x) => x.plugin === name);

test('others: ensure makes the first copy from the list\'s marketplace; the lookup is by marketplace', () => {
  const m = codexMac();
  const r = run('ensure', m.env, m.quiet, 'others');
  assert.equal(r.state, 'updated', r.reason ?? '');
  assert.deepEqual(entry(r, 'ks-own'), { plugin: 'ks-own', marketplace: 'ks', dependent: true, from: null, to: '0.1.0' });
  assert.equal(cur(m.home, 'keel'), null, '--only others leaves the keel marketplace alone');
  const dir = join(codeDir('ks-own', m.home), '0.1.0');
  assert.equal(keelCopyRoot('ks-own', m.home), dir, 'by name alone: any marketplace');
  assert.equal(keelCopyRoot('ks-own', m.home, undefined, 'ks'), dir);
  assert.equal(keelCopyRoot('ks-own', m.home, undefined, 'elsewhere'), null);
  const sh2 = (mk: string) => spawnSync('/bin/bash', ['-c', `. "${join(dirname(SCRIPT), 'lib', 'keel-home.sh')}"; kh_copy_root ks-own ${mk}`], { env: { PATH: process.env.PATH, HOME: m.home }, encoding: 'utf8' }).stdout;
  assert.equal(sh2('ks'), dir);
  assert.equal(sh2('elsewhere'), '');
  assert.deepEqual(m.state(), { markets: {}, held: {} });
  // Nothing missing: no network, even with the repository gone.
  rmSync(m.ks, { recursive: true });
  assert.equal(run('ensure', m.env, m.quiet, 'others').state, 'current');
  // `both` is one result.
  const both = run('ensure', m.env, m.quiet);
  assert.equal(both.state, 'updated');
  assert.equal(cur(m.home, 'keel'), '1.0.0');
});

test('others: a newer release only with autoUpdate, or by name; a check offers exactly what an update does', () => {
  const m = codexMac();
  run('ensure', m.env, m.quiet, 'others');
  assert.equal(run('check', m.env, m.quiet, 'others').state, 'current');
  m.own('ks-own', '0.2.0', { autoUpdate: false });
  m.push();
  const c = run('check', m.env, m.quiet, 'others');
  assert.equal(c.state, 'available');
  assert.equal(entry(c, 'ks-own')?.to, '0.2.0');
  assert.equal(cur(m.home, 'ks-own'), '0.1.0');
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'updated');
  assert.equal(cur(m.home, 'ks-own'), '0.2.0');
  // Rolled back: the release left is not offered again.
  assert.equal(use('ks-own', '0.1.0', m.env).ok, true);
  assert.equal(run('check', m.env, m.quiet, 'others').state, 'current');
  assert.equal(run('update', { ...m.env, KEEL_COPIES_WITH: 'ks-own' }, m.quiet, 'others').state, 'current');
  assert.equal(cur(m.home, 'ks-own'), '0.1.0');
  assert.equal(use('ks-own', '0.2.0', m.env).ok, true);
  // 0.2.0 does not opt in: the next one waits for a person.
  m.own('ks-own', '0.3.0');
  m.push();
  assert.equal(run('check', m.env, m.quiet, 'others').state, 'current');
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'current');
  assert.equal(run('update', { ...m.env, KEEL_COPIES_WITH: 'ks-own' }, m.quiet, 'others').state, 'updated');
  assert.equal(cur(m.home, 'ks-own'), '0.3.0');
  // Taken off the list, a copy still follows its marketplace: it wins the lookup, so it must not go stale.
  m.projects({});
  m.own('ks-own', '0.4.0');
  m.push();
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'updated');
});

test('others: a master-only plugin the profile names comes with the listed plugin that declares it', () => {
  const m = codexMac(['ks-own@ks']);
  m.market(['ks-own', 'ks-master', 'ks-other'].map((name) => ({ name, source: `./plugins/${name}` })));
  m.own('ks-own', '0.1.0', { autoUpdate: true, masterPlugins: ['ks-master'] });
  m.own('ks-master', '0.1.0');
  m.own('ks-other', '0.1.0');
  m.push();
  const e = { roots: ['~/here'], settings: { keelPlugins: ['ks-own@ks'], keelMarketplaces: m.src } };
  run('ensure', m.env, m.quiet, 'others');
  assert.equal(cur(m.home, 'ks-master'), null, 'declared, but no profile names it');
  // Named in the profile: the next run makes it; ks-other is declared by no listed plugin.
  m.projects({ a: { ...e, keelProfile: { master: { plugins: ['ks-master', 'ks-other', '../x'] } } } });
  assert.equal(run('ensure', m.env, m.quiet, 'others').state, 'updated');
  assert.equal(cur(m.home, 'ks-master'), '0.1.0');
  assert.equal(cur(m.home, 'ks-other'), null);
  // A first run makes both.
  rmSync(join(m.home, '.keel', 'plugins'), { recursive: true });
  run('ensure', m.env, m.quiet, 'others');
  assert.deepEqual([cur(m.home, 'ks-own'), cur(m.home, 'ks-master')], ['0.1.0', '0.1.0']);
});

test('others: requires holds a release back, the first copy too; what this run brings counts', () => {
  const m = codexMac();
  m.own('ks-own', '0.1.0', { autoUpdate: true, requires: { keel: '>=1.5.0' } });
  m.push();
  const r = run('ensure', m.env, m.quiet, 'others');
  assert.equal(r.state, 'current');
  assert.match(entry(r, 'ks-own')?.held ?? '', /requires keel >=1\.5\.0, which Keel has no copy of here/);
  assert.equal(entry(r, 'ks-own')?.offered, '0.1.0');
  assert.match(m.state().held['ks-own@ks'], /requires keel/);
  run('ensure', m.env, m.quiet, 'keel');
  const c = run('check', m.env, m.quiet, 'others');
  assert.equal(c.state, 'current', 'a held release is not offered');
  assert.match(entry(c, 'ks-own')?.held ?? '', /this Mac has 1\.0\.0/);
  assert.equal(run('update', { ...m.env, KEEL_COPIES_VERSIONS: '{"keel":"1.5.0"}' }, m.quiet, 'others').state, 'updated');
  assert.deepEqual(m.state().held, {});
});

test('others: requires keel-board is answered by the board inside keel', () => {
  const m = codexMac();
  m.own('ks-own', '0.1.0', { autoUpdate: true, requires: { 'keel-board': '>=2.54.0' } });
  m.push();
  run('ensure', m.env, m.quiet, 'keel');
  assert.match(entry(run('ensure', m.env, m.quiet, 'others'), 'ks-own')?.held ?? '', /requires keel-board >=2\.54\.0, which Keel has no copy of here/);
  // What this run brings: keel's version is the board's.
  assert.equal(entry(run('check', { ...m.env, KEEL_COPIES_VERSIONS: '{"keel":"2.54.0"}' }, m.quiet, 'others'), 'ks-own')?.to, '0.1.0');
  assert.match(entry(run('check', { ...m.env, KEEL_COPIES_VERSIONS: '{"keel":"2.53.3"}' }, m.quiet, 'others'), 'ks-own')?.held ?? '', /requires keel-board/);
  // What is here: the board/ of keel's copy.
  merged(m, '2.54.0');
  run('update', m.env, m.quiet, 'keel');
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'updated');
  assert.equal(cur(m.home, 'ks-own'), '0.1.0');
});

test('others: refused names, folders, versions and plugins are held, never copied, never "available"', () => {
  const list = ['keel-evil@ks', 'Keel-Evil@ks', 'plain@ks', 'opt@ks', 'up@ks', 'ver@ks', 'gone@ks', 'obj@ks', '../x@ks', 'a@Keel'];
  const m = codexMac(list);
  m.market([
    { name: 'keel-evil', source: './plugins/keel-evil' }, { name: 'plain', source: './plugins/plain' },
    { name: 'opt', source: './--output=x' }, { name: 'up', source: './../up' }, { name: 'ver', source: './plugins/ver' },
    { name: 'obj', source: { source: 'github', repo: 'a/b' } },
  ]);
  m.own('keel-evil', '9.0.0');
  m.own('plain', '1.0.0', {}, ['other@ks']);
  m.own('ver', '../../1.0.0');
  m.push();
  for (const mode of ['check', 'ensure', 'update'] as const) {
    const r = run(mode, m.env, m.quiet, 'others');
    assert.equal(r.state, 'current', `${mode}: ${r.reason}`);
    const why = (n: string) => entry(r, n)?.held ?? '';
    assert.match(why('keel-evil'), /is the keel marketplace's/);
    assert.match(why('Keel-Evil'), /is the keel marketplace's/);
    assert.match(why('a'), /is the keel marketplace's/, 'a marketplace called Keel would share keel.git');
    assert.match(why('plain'), /does not depend on keel/);
    assert.match(why('opt'), /not a plain path/);
    assert.match(why('up'), /not a plain path/);
    assert.match(why('ver'), /not x\.y\.z/);
    assert.match(why('gone'), /has no plugin gone|no plugin gone/);
    assert.match(why('obj'), /not a folder of its marketplace/);
    assert.ok(!r.plugins.some((x: Entry) => x.from !== x.to));
  }
  for (const n of ['keel-evil', 'plain', 'opt', 'up', 'ver']) assert.equal(cur(m.home, n), null, n);
});

test('others: one marketplace has a name; two repositories for one marketplace, or a wrong one, are refused', () => {
  const m = codexMac();
  run('ensure', m.env, m.quiet, 'others');
  // The same plugin name listed from another marketplace.
  m.projects({ a: { roots: ['~/here'], settings: { keelPlugins: ['ks-own@two'], keelMarketplaces: { two: { source: 'github', repo: 'x/two' } } } } });
  const r = run('update', m.env, m.quiet, 'others');
  assert.ok(r.plugins.some((x: Entry) => x.marketplace === 'two' && /from marketplace ks/.test(x.held ?? '')));
  // Two projects, two repositories.
  const n = codexMac();
  const src = (repo: string) => ({ roots: ['~/here'], settings: { keelPlugins: ['ks-own@ks'], keelMarketplaces: { ks: { source: 'github', repo } } } });
  n.projects({ a: src('x/ks'), b: src('y/ks') });
  assert.match(entry(run('ensure', { ...n.env, KEEL_COPIES_URLS: '{}' }, n.quiet, 'others'), 'ks-own')?.held ?? '', /different repositories/);
  // A repository that says it is another marketplace: not kept.
  const w = codexMac(undefined, { name: 'other' });
  assert.match(entry(run('ensure', w.env, w.quiet, 'others'), 'ks-own')?.held ?? '', /is not marketplace ks \(its marketplace\.json says other\)/);
  assert.ok(!existsSync(join(w.home, '.keel', 'marketplaces', 'ks.git')));
  // No source at all.
  const s = codexMac();
  s.projects({ a: { roots: ['~/here'], keelPluginsApplied: ['ks-own@ks'] } });
  assert.match(entry(run('ensure', { ...s.env, KEEL_COPIES_URLS: '{}' }, s.quiet, 'others'), 'ks-own')?.held ?? '', /no list here names/);
});

test('others: an unreachable repository waits longer each time; update tries at once; keel is not held up', () => {
  const m = codexMac();
  const env = { ...m.env, KEEL_COPIES_URLS: JSON.stringify({ ks: join(m.root, 'nowhere') }) };
  const r = run('ensure', env, m.quiet);
  assert.equal(r.state, 'updated', 'keel\'s own copies are made');
  assert.match(r.reason ?? '', /marketplace ks: .*nowhere can't be read/);
  const one = m.state();
  assert.equal(one.markets.ks.failures, 1);
  assert.match(one.held['ks-own@ks'], /can't be read/);
  const wait = one.markets.ks.nextTryAt - Date.now();
  assert.ok(wait > 14 * 60_000 && wait <= 15 * 60_000);
  // Reachable again, but its turn hasn't come: ensure leaves it and says so without failing.
  const again = run('ensure', m.env, m.quiet, 'others');
  assert.equal(again.state, 'current');
  assert.match(entry(again, 'ks-own')?.error ?? '', /can't be read/);
  assert.equal(run('update', env, m.quiet, 'others').state, 'failed');
  assert.equal(m.state().markets.ks.failures, 2);
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'updated');
  assert.deepEqual(m.state(), { markets: {}, held: {} });
  // Offline with a copy: it stays, the failure is said.
  const off = run('check', env, m.quiet, 'others');
  assert.equal(off.state, 'current', 'the clone\'s own origin is what counts now');
  rmSync(m.ks, { recursive: true });
  assert.equal(run('check', m.env, m.quiet, 'others').state, 'failed');
  assert.equal(cur(m.home, 'ks-own'), '0.1.0');
});

test('others: with Claude Code nothing is copied, and its install takes over a copy from before', () => {
  const fresh = codexMac(undefined, { claude: true });
  const f = run('update', fresh.env, fresh.quiet, 'others');
  assert.deepEqual([f.state, f.plugins], ['current', []]);
  const m = codexMac();
  run('ensure', m.env, m.quiet, 'others');
  const env = { ...m.env, KEEL_APPS: 'claude,codex' };
  // Claude Code is here but has not installed it yet: the copy stays and follows its marketplace.
  assert.equal(run('ensure', env, m.quiet, 'others').state, 'current');
  assert.equal(cur(m.home, 'ks-own'), '0.1.0');
  const installPath = join(m.home, 'cache', 'ks-own');
  mkdirSync(installPath, { recursive: true });
  put(join(m.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'ks-own@ks': [{ scope: 'local', installPath, version: '0.1.0' }] } }));
  assert.deepEqual(run('check', env, m.quiet, 'others').plugins, []);
  assert.equal(cur(m.home, 'ks-own'), '0.1.0', 'a check changes nothing');
  run('ensure', env, m.quiet, 'others');
  assert.equal(cur(m.home, 'ks-own'), null);
  assert.ok(existsSync(join(codeDir('ks-own', m.home), '0.1.0')), 'the folder stays 14 days');
  assert.ok(JSON.parse(readFileSync(join(codeDir('ks-own', m.home), '.meta', '0.1.0.json'), 'utf8')).retiredAt);
  // Claude Code gone again: the copy is back.
  assert.equal(run('ensure', m.env, m.quiet, 'others').state, 'updated');
  assert.equal(JSON.parse(readFileSync(join(codeDir('ks-own', m.home), '.meta', '0.1.0.json'), 'utf8')).retiredAt, null);
});

test('others: the clone follows the repository\'s default branch, renamed or changed; one commit deep', () => {
  const m = codexMac();
  run('ensure', m.env, m.quiet, 'others');
  sh(m.ks, 'branch', '-m', 'main', 'trunk');
  m.own('ks-own', '0.2.0');
  m.push();
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'updated');
  assert.equal(cur(m.home, 'ks-own'), '0.2.0');
  // Another branch becomes the default, the old one stays.
  sh(m.ks, 'checkout', '-q', '-b', 'next');
  m.own('ks-own', '0.3.0');
  m.push();
  assert.equal(run('update', m.env, m.quiet, 'others').state, 'updated');
  assert.equal(cur(m.home, 'ks-own'), '0.3.0');
});

test('others: a retired copy of the same version from another marketplace holds the plugin; check and update agree', () => {
  const m = codexMac();
  run('ensure', m.env, m.quiet, 'others');
  const meta = join(codeDir('ks-own', m.home), '.meta', '0.1.0.json');
  put(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')), marketplace: 'one' }));
  rmSync(join(codeDir('ks-own', m.home), 'current'));
  for (const mode of ['check', 'ensure', 'update'] as const) {
    const r = run(mode, m.env, m.quiet, 'others');
    assert.equal(r.state, 'current', mode);
    assert.match(entry(r, 'ks-own')?.held ?? '', /is marketplace one's copy/);
  }
});
