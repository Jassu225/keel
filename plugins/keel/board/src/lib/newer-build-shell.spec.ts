// The newest copy wins the one daemon and board per Mac (scripts/newer-build.sh):
// kb_newer_root, sourced into bash, against build.json files in a throwaway folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { heldRelease } from './update.js';

const FLOW = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIB = join(FLOW, 'scripts', 'newer-build.sh');
const BOOTSTRAP = join(FLOW, 'scripts', 'bootstrap.sh');
const KEEL_BOARD = join(FLOW, 'bin', 'keel-board');

function copy(base: string, name: string, version: string): string {
  const root = join(base, name);
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
  return root;
}

function newerRoot(build: string, version: string, env: Record<string, string> = {}): { status: number | null; out: string } {
  const r = spawnSync('bash', ['-c', `. "${LIB}"; kb_newer_root "$1" "$2"`, 'x', build, version], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  return { status: r.status, out: r.stdout };
}

test('kb_newer_root: an older copy is handed to the newer one that built; same, older, gone or overridden builds are not', () => {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-newer-')));
  const v0214 = copy(base, '0.21.4', '0.21.4');
  const build = join(base, 'build.json');
  const built = (version: string, pluginRoot: string) => writeFileSync(build, JSON.stringify({ version, pluginRoot, builtAt: 'now' }));

  built('0.21.4', v0214);
  // An older copy (0.21.3, and 0.9.0: compared as versions, not as text) hands over.
  assert.deepEqual(newerRoot(build, '0.21.3'), { status: 0, out: v0214 });
  assert.deepEqual(newerRoot(build, '0.9.0'), { status: 0, out: v0214 });
  // The same version, or a newer copy: this one builds.
  assert.equal(newerRoot(build, '0.21.4').status, 1);
  assert.equal(newerRoot(build, '0.21.10').status, 1);
  // keel-board-dev off (going back to the installed copy) overrides.
  assert.equal(newerRoot(build, '0.21.3', { KEEL_BOARD_ALLOW_OLDER: '1' }).status, 1);
  // The newer folder is gone, or no longer that version (a clone that moved): this one builds.
  built('0.21.5', join(base, 'gone'));
  assert.equal(newerRoot(build, '0.21.3').status, 1);
  built('0.21.5', v0214);
  assert.equal(newerRoot(build, '0.21.3').status, 1);
  // No build yet, or an unreadable one.
  assert.equal(newerRoot(join(base, 'none.json'), '0.21.3').status, 1);
  writeFileSync(build, 'not json');
  assert.equal(newerRoot(build, '0.21.3').status, 1);
});

// The wiring: the real bootstrap.sh and `keel board open`, in a throwaway HOME with
// stand-ins for launchctl, lsof, npm and curl, against a fake newer copy that only logs.
function wiring(newerVersion: string) {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-newer-wiring-')));
  const home = join(base, 'home');
  const stubs = join(base, 'stubs');
  const log = join(base, 'log');
  const data = join(home, 'data');
  for (const d of [log, join(home, 'Library', 'LaunchAgents'), join(data, 'daemon'), join(data, 'web')]) mkdirSync(d, { recursive: true });
  const exe = (file: string, body: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/bash\n${body}\n`);
    chmodSync(file, 0o755);
  };
  const L = (n: string) => `echo "$*" >> "${log}/${n}"`;
  for (const c of ['launchctl', 'lsof', 'npm', 'curl', 'open', 'pkill', 'pgrep']) exe(join(stubs, c), `${L(c)}\nexit 1`);
  // The newer copy: its version, and a bootstrap and CLI that only log.
  const newer = copy(base, 'newer', newerVersion);
  exe(join(newer, 'scripts', 'bootstrap.sh'), `${L('newer')}\necho bootstrap >> "${log}/newer"`);
  exe(join(newer, 'bin', 'keel-board'), `echo "cli $*" >> "${log}/newer"`);
  const build = JSON.stringify({ version: newerVersion, pluginRoot: newer, builtAt: 'then' });
  writeFileSync(join(data, 'daemon', 'build.json'), build);
  writeFileSync(join(data, 'web', '.keel-board-build.json'), build);
  const logOf = (n: string): string[] => (existsSync(join(log, n)) ? readFileSync(join(log, n), 'utf8').split('\n').filter(Boolean) : []);
  const run = (file: string, args: string[], more: Record<string, string> = {}) =>
    spawnSync(file, args, {
      encoding: 'utf8',
      cwd: home,
      timeout: 120_000,
      env: {
        PATH: `${stubs}:${process.env.PATH ?? ''}`,
        HOME: home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        KEEL_BOARD_DATA: data,
        KEEL_CONFIG_DIR: join(home, '.config', 'keel'),
        KEEL_BOARD_NO_RESTART: '1',
        KEEL_BOARD_NO_BROWSER: '1',
        ...more,
      },
    });
  return { data, build, logOf, run };
}

test('bootstrap.sh and keel board open: an older copy hands over to the newer one that built, and builds nothing', () => {
  const w = wiring('99.0.0');
  const b = w.run(BOOTSTRAP, []);
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stderr, /handing over to/);
  const o = w.run(KEEL_BOARD, ['open']);
  assert.equal(o.status, 0, o.stderr);
  assert.deepEqual(w.logOf('newer'), ['bootstrap', 'cli open']);
  assert.deepEqual(w.logOf('npm'), [], 'no build');
  assert.deepEqual(w.logOf('launchctl'), [], 'no launchd change');
  assert.equal(readFileSync(join(w.data, 'daemon', 'build.json'), 'utf8'), w.build);
  assert.equal(readFileSync(join(w.data, 'web', '.keel-board-build.json'), 'utf8'), w.build);
});

test('bootstrap.sh: with KEEL_BOARD_ALLOW_OLDER=1 (keel-board-dev) the older copy builds itself', () => {
  const w = wiring('99.0.0');
  const b = w.run(BOOTSTRAP, [], { KEEL_BOARD_ALLOW_OLDER: '1' });
  assert.deepEqual(w.logOf('newer'), [], `not handed over: ${b.stderr}`);
  assert.ok(w.logOf('npm').some((l) => l.includes('install')), `it builds: ${b.stderr}`);
});

// kb_keel_copy_root: a Claude Code cache copy hands over to Keel's own copy of the same or a newer
// release, except under either dev marker; Keel's own copy (not under the cache) never hands over.
test("kb_keel_copy_root: a cache copy hands over to Keel's copy (>= its version); dev markers, ALLOW_OLDER and the copy itself don't", () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-keelcopy-')));
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  const folder = (dir: string, version: string): string => {
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
    mkdirSync(join(dir, 'bin'), { recursive: true });
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
    for (const f of ['bin/keel-board', 'scripts/bootstrap.sh']) {
      writeFileSync(join(dir, f), '#!/bin/bash\n');
      chmodSync(join(dir, f), 0o755);
    }
    return dir;
  };
  const code = join(home, '.keel', 'plugins', 'keel-board', 'code');
  const keel = folder(join(code, '0.40.0'), '0.40.0');
  symlinkSync('0.40.0', join(code, 'current'));
  const cache = (v: string): string => folder(join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', v), v);
  const ask = (version: string, root: string, env: Record<string, string> = {}): { status: number | null; out: string } => {
    const r = spawnSync('bash', ['-c', `. "${FLOW}/scripts/keel-home.sh"; . "${LIB}"; kb_keel_copy_root "$1" "$2" "$3"`, 'x', version, root, data], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: home, ...env },
    });
    return { status: r.status, out: r.stdout };
  };
  assert.deepEqual(ask('0.39.0', cache('0.39.0')), { status: 0, out: keel }, 'older cache copy');
  assert.deepEqual(ask('0.40.0', cache('0.40.0')), { status: 0, out: keel }, 'the same release');
  assert.equal(ask('0.41.0', cache('0.41.0')).status, 1, 'a newer cache copy builds itself');
  assert.equal(ask('0.40.0', keel).status, 1, "Keel's own copy never hands over");
  assert.equal(ask('0.39.0', cache('0.39.0'), { KEEL_BOARD_ALLOW_OLDER: '1' }).status, 1, 'ALLOW_OLDER');
  const clone = folder(join(home, 'clone'), '0.50.0');
  writeFileSync(join(data, 'dev-mode.json'), JSON.stringify({ root: clone }));
  assert.equal(ask('0.39.0', cache('0.39.0')).status, 1, "keel-board's dev marker");
  rmSync(join(data, 'dev-mode.json'));
  mkdirSync(join(home, '.keel', 'config'), { recursive: true });
  writeFileSync(join(home, '.keel', 'config', 'dev.json'), JSON.stringify({ root: join(home, 'clone') }));
  assert.equal(ask('0.39.0', cache('0.39.0')).status, 1, "Keel's dev marker");
  rmSync(join(home, '.keel', 'config', 'dev.json'));
  assert.equal(ask('0.39.0', cache('0.39.0')).status, 0, 'no marker: hands over again');
  // a CLAUDE_CONFIG_DIR elsewhere counts as the cache too
  const other = join(home, 'cc');
  const alt = folder(join(other, 'plugins', 'cache', 'keel', 'keel-board', '0.38.0'), '0.38.0');
  assert.equal(ask('0.38.0', alt, { CLAUDE_CONFIG_DIR: other }).status, 0);
  assert.equal(ask('0.38.0', alt).status, 1, 'not under this Mac\'s cache without CLAUDE_CONFIG_DIR');
});

// A rollback (keel setup copies use, .meta/hold.json): Keel's copy wins up to the version left.
test('a held rollback: no newer build or copy up to the one left wins over Keel\'s copy; a newer release does', () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-held-')));
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  const folder = (dir: string, version: string): string => {
    for (const d of ['.claude-plugin', 'bin', 'scripts']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
    for (const f of ['bin/keel-board', 'scripts/bootstrap.sh']) {
      writeFileSync(join(dir, f), '#!/bin/bash\n');
      chmodSync(join(dir, f), 0o755);
    }
    return dir;
  };
  const code = join(home, '.keel', 'plugins', 'keel-board', 'code');
  const held = folder(join(code, '0.45.0'), '0.45.0');
  const left = folder(join(code, '0.46.0'), '0.46.0');
  symlinkSync('0.45.0', join(code, 'current'));
  const cache = (v: string): string => folder(join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', v), v);
  const sh = (call: string, ...args: string[]): { status: number | null; out: string } => {
    const r = spawnSync('/bin/bash', ['-uc', `. "${FLOW}/scripts/keel-home.sh"; . "${LIB}"; ${call} "$@"`, 'x', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home } });
    return { status: r.status, out: r.stdout };
  };
  const build = join(data, 'build.json');
  const built = (version: string, pluginRoot: string) => writeFileSync(build, JSON.stringify({ version, pluginRoot }));
  const hold = (h: string) => { mkdirSync(join(code, '.meta'), { recursive: true }); writeFileSync(join(code, '.meta', 'hold.json'), h); };
  built('0.46.0', left);
  assert.equal(sh('kb_newer_root', build, '0.45.0').out, left, 'no hold: the newer build wins');

  hold(JSON.stringify({ version: '0.45.0', left: '0.46.0' }));
  assert.equal(heldRelease('keel-board', home), '0.46.0');
  assert.equal(sh('kb_newer_root', build, '0.45.0').status, 1, 'the held copy builds itself');
  assert.deepEqual(sh('kb_keel_copy_root', '0.46.0', cache('0.46.0'), data), { status: 0, out: held }, "Claude Code's newer copy hands over");
  assert.deepEqual(sh('kb_keel_copy_root', '0.46.0', left, data), { status: 0, out: held }, 'the copy left too');
  assert.equal(sh('kb_keel_copy_root', '0.45.0', held, data).status, 1, 'the held copy never hands over: no loop');
  built('0.45.0', held);
  assert.equal(sh('kb_newer_root', build, '0.44.0').out, held, 'an older copy still hands over to it');
  // A release newer than the one left.
  const next = cache('0.47.0');
  assert.equal(sh('kb_keel_copy_root', '0.47.0', next, data).status, 1);
  built('0.47.0', next);
  assert.equal(sh('kb_newer_root', build, '0.45.0').out, next);
  // Not a hold: another version's, or not JSON.
  for (const h of [JSON.stringify({ version: '0.44.0', left: '0.46.0' }), 'garbage', 'null']) {
    hold(h);
    assert.equal(heldRelease('keel-board', home), null, h);
    assert.equal(sh('kb_keel_copy_root', '0.46.0', cache('0.46.0'), data).status, 1, h);
  }
});

test('bootstrap.sh and keel board open: a held keel-board that knows no holds (before 0.45) builds itself, never handed back and forth', () => {
  const w = wiring('99.0.0');
  const home = join(w.data, '..');
  const mine = JSON.parse(readFileSync(join(FLOW, '.claude-plugin', 'plugin.json'), 'utf8')).version as string;
  // This release as Claude Code's cache has it, and as what built last.
  const cache = join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', mine);
  for (const d of ['.claude-plugin', 'bin', 'scripts', 'src', 'launchd']) cpSync(join(FLOW, d), join(cache, d), { recursive: true, filter: (f) => !f.includes('node_modules') });
  const build = JSON.stringify({ version: mine, pluginRoot: cache });
  writeFileSync(join(w.data, 'daemon', 'build.json'), build);
  writeFileSync(join(w.data, 'web', '.keel-board-build.json'), build);
  // The one a person went back to, as 0.44.2 acts: back to the newer build, unless told not to.
  const code = join(home, '.keel', 'plugins', 'keel-board', 'code');
  const held = copy(code, '0.44.2', '0.44.2');
  const log = join(home, 'held');
  for (const [f, what] of [['scripts/bootstrap.sh', 'bootstrap'], ['bin/keel-board', 'cli']]) {
    mkdirSync(dirname(join(held, f)), { recursive: true });
    writeFileSync(join(held, f), `#!/bin/bash\nif [ -n "\${KEEL_BOARD_ALLOW_OLDER:-}" ]; then echo "built ${what}" >>"${log}"; exit 0; fi\necho back >>"${log}"; exec "${join(cache, f)}" "$@"\n`);
    chmodSync(join(held, f), 0o755);
  }
  symlinkSync('0.44.2', join(code, 'current'));
  mkdirSync(join(code, '.meta'));
  writeFileSync(join(code, '.meta', 'hold.json'), JSON.stringify({ version: '0.44.2', left: mine }));
  const b = w.run(join(cache, 'scripts', 'bootstrap.sh'), []);
  assert.equal(b.status, 0, b.stderr);
  // From the held one: it hands to what built last, once, and is sent back to build itself.
  assert.equal(w.run(join(held, 'scripts', 'bootstrap.sh'), []).status, 0);
  const o = w.run(join(held, 'bin', 'keel-board'), ['open']);
  assert.equal(o.status, 0, o.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['built bootstrap', 'back', 'built bootstrap', 'back', 'built cli']);
});

// keel's copy with board/ inside: the version folder and its code/.meta are keel's, not board's parent.
test("keel's copy's board/: a cache copy hands over to it, and a held keel rollback is read from keel's code/.meta", () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-inside-')));
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  const folder = (dir: string, version: string): string => {
    for (const d of ['.claude-plugin', 'bin', 'scripts']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version }));
    for (const f of ['bin/keel-board', 'scripts/bootstrap.sh']) {
      writeFileSync(join(dir, f), '#!/bin/bash\n');
      chmodSync(join(dir, f), 0o755);
    }
    return dir;
  };
  const code = join(home, '.keel', 'plugins', 'keel', 'code');
  const held = folder(join(code, '2.55.0', 'board'), '2.55.0');
  const left = folder(join(code, '2.56.0', 'board'), '2.56.0');
  symlinkSync('2.55.0', join(code, 'current'));
  const cache = (v: string): string => folder(join(home, '.claude', 'plugins', 'cache', 'keel', 'keel', v, 'board'), v);
  const sh = (call: string, ...args: string[]): { status: number | null; out: string } => {
    const r = spawnSync('/bin/bash', ['-uc', `. "${FLOW}/scripts/keel-home.sh"; . "${LIB}"; ${call} "$@"`, 'x', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home } });
    return { status: r.status, out: r.stdout };
  };
  assert.deepEqual(sh('kb_keel_copy_root', '2.55.0', cache('2.55.0'), data), { status: 0, out: held });
  assert.equal(sh('kb_keel_copy_root', '2.56.0', cache('2.56.0'), data).status, 1, 'no hold: a newer cache copy builds itself');
  assert.equal(heldRelease('keel-board', home), null);

  mkdirSync(join(code, '.meta'), { recursive: true });
  writeFileSync(join(code, '.meta', 'hold.json'), JSON.stringify({ version: '2.55.0', left: '2.56.0' }));
  assert.equal(heldRelease('keel-board', home), '2.56.0');
  assert.deepEqual(sh('kb_held'), { status: 0, out: '2.56.0' });
  assert.deepEqual(sh('kb_keel_copy_root', '2.56.0', cache('2.56.0'), data), { status: 0, out: held }, "Claude Code's newer copy hands over");
  assert.deepEqual(sh('kb_keel_copy_root', '2.56.0', left, data), { status: 0, out: held }, 'the copy left, another version folder, too');
  assert.equal(sh('kb_keel_copy_root', '2.55.0', held, data).status, 1, 'the held copy never hands over');
});
