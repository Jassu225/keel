// ~/.keel (docs/keel-home-plan.md): the shell and TypeScript answers agree, the
// copies in keel-board are the same files, and the move loses nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardDataDir, boardFiles, codeDir, configDir, configFile, copyMarketplace, copyVersionDir, devPluginRoot, isKeelCopy, keelCopyRoot, timeDir } from './keel-home.mjs';
import { boardNeedsMove, mergeStray, moveBoard, moveShared, status } from './keel-home-move.mjs';

const LIB = dirname(fileURLToPath(import.meta.url));
const BOARD = join(LIB, '..', '..', 'board');
const tempHome = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'keel-home-')));
const put = (file: string, text = 'x'): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string): string => readFileSync(file, 'utf8');
const isLink = (p: string): boolean => lstatSync(p).isSymbolicLink();
const OLD_BOARD = '.claude/plugins/data/keel-board/mac';
const DATA = '.keel/plugins/keel/data/board';
const CONFIG = '.keel/plugins/keel/config/board';

/** A Mac from before ~/.keel. */
function oldMac(): string {
  const h = tempHome();
  put(join(h, '.config/keel/keel.env'), 'KEEL_PROJECT_ROOT_PATH=~/w\n');
  put(join(h, '.config/keel/projects.json'), '{}');
  put(join(h, '.config/keel/gcs.env'), 'GCS_BUCKET=b\n');
  put(join(h, '.config/keel/grain.env'), 'GRAIN_CRV_BIN=c\n');
  put(join(h, '.claude/keel-time/p/KAR-1.jsonl'), '{"n":1}\n');
  put(join(h, OLD_BOARD, '.env'), 'DB_PROVIDER=firestore\n');
  put(join(h, OLD_BOARD, 'board-settings.json'), '{"a":1}');
  put(join(h, OLD_BOARD, 'device.json'), '{"deviceId":"d"}');
  put(join(h, OLD_BOARD, 'outbox/1.json'), '{}');
  put(join(h, OLD_BOARD, 'master/p-1/session.json'), '{}');
  return h;
}

/** The board's move as a plain caller: no KEEL_* variables of the session running the tests. */
const move = (h: string) => moveBoard(h, { env: {} });

/** The shell's answers, one per line. */
function shell(home: string, extra: Record<string, string>, dataDirs: string[]): string[] {
  const script = `. "${LIB}/keel-home.sh"
kh_config_dir; echo; kh_time_dir; echo; kh_board_data; echo
for n in keel gcs linear slack grain; do kh_config_file $n; echo; done
for d in "$@"; do for p in env settings device master; do kh_board_file "$d" $p; echo; done; done`;
  return execFileSync('/bin/bash', ['-c', script, 'x', ...dataDirs], { env: { PATH: process.env.PATH, HOME: home, ...extra }, encoding: 'utf8' }).trimEnd().split('\n');
}
function ts(home: string, extra: Record<string, string>, dataDirs: string[]): string[] {
  const env = { HOME: home, ...extra };
  return [
    configDir(env),
    timeDir(env),
    boardDataDir(env),
    ...['keel', 'gcs', 'linear', 'slack', 'grain'].map((n) => configFile(n, env)),
    ...dataDirs.flatMap((d) => {
      const f = boardFiles(d, env);
      return [f.env, f.settings, f.device, f.master];
    }),
  ];
}

test('the copies in keel-board are the same files', () => {
  for (const [a, b] of [
    ['keel-home.mjs', 'src/lib/keel-home.mjs'],
    ['keel-home.mjs', 'web/lib/keel-home.mjs'],
    ['keel-home-move.mjs', 'src/lib/keel-home-move.mjs'],
    ['keel-home.sh', 'scripts/keel-home.sh'],
  ]) assert.equal(read(join(BOARD, b)), read(join(LIB, a)), `${b} differs from keel's scripts/lib/${a}`);
});

test('shell and TypeScript give the same folders: new Mac, old Mac, moved Mac, overrides, try mode', () => {
  const fresh = tempHome();
  const before = oldMac();
  const after = oldMac();
  moveShared(after, {});
  move(after);
  for (const h of [fresh, before, after]) {
    const dirs = [join(h, DATA), join(h, '.keel/plugins/keel-board/data'), join(h, OLD_BOARD), join(h, 'somewhere/')];
    for (const extra of [
      {},
      { KEEL_CONFIG_DIR: join(h, 'c'), KEEL_TIME_DIR: join(h, 't'), KEEL_BOARD_DATA: join(h, 'd') },
      { KEEL_BOARD_DATA: join(h, OLD_BOARD) },
      { KEEL_TRY: '1' },
      { KEEL_TRY: '1', KEEL_BOARD_DATA: join(h, 'd') },
    ] as Record<string, string>[]) assert.deepEqual(shell(h, extra, dirs), ts(h, extra, dirs), `${h} ${JSON.stringify(extra)}`);
  }
});

test('the folder in use: the new one on a new Mac, the old one until the move, then the new one', () => {
  const env = (HOME: string, o = {}) => ({ HOME, ...o });
  const fresh = tempHome();
  assert.equal(configDir(env(fresh)), join(fresh, '.keel/config'));
  const h = oldMac();
  assert.equal(configDir(env(h)), join(h, '.config/keel'));
  assert.equal(configFile('gcs', env(h)), join(h, '.config/keel/gcs.env'));
  assert.equal(boardDataDir(env(h)), join(h, OLD_BOARD));
  // ~/.keel alone, or another plugin's folder in it, is not "moved".
  mkdirSync(join(h, '.keel/plugins/keel-board/config'), { recursive: true });
  mkdirSync(join(h, DATA), { recursive: true });
  assert.equal(boardDataDir(env(h)), join(h, OLD_BOARD));
  rmdirSync(join(h, DATA));
  moveShared(h, {});
  move(h);
  assert.equal(configDir(env(h)), join(h, '.keel/config'));
  assert.equal(configFile('gcs', env(h)), join(h, CONFIG, 'gcs.env'));
  // keel-board exported the old path to its own children: no override.
  assert.equal(boardDataDir(env(h, { KEEL_BOARD_DATA: join(h, OLD_BOARD) })), join(h, DATA));
});

test('the move: everything is in its new place, and reachable by its old path', () => {
  const h = oldMac();
  const shared = moveShared(h, {});
  assert.equal(shared.error, null);
  assert.equal(move(h).error, null);
  const k = (p: string) => join(h, '.keel', p);
  assert.match(read(k('config/keel.env')), /KEEL_PROJECT_ROOT_PATH/);
  assert.equal(read(k('plugins/keel/config/board/gcs.env')), 'GCS_BUCKET=b\n');
  assert.equal(read(k('plugins/keel-grain/config/grain.env')), 'GRAIN_CRV_BIN=c\n');
  assert.equal(read(k('time/p/KAR-1.jsonl')), '{"n":1}\n');
  assert.equal(read(k('plugins/keel/config/board/.env')), 'DB_PROVIDER=firestore\n');
  assert.equal(read(k('plugins/keel/config/board/board-settings.json')), '{"a":1}');
  assert.equal(read(k('config/device.json')), '{"deviceId":"d"}');
  assert.ok(existsSync(k('plugins/keel/data/board/outbox/1.json')));
  assert.ok(existsSync(k('plugins/keel-master/data/p-1/session.json')));
  for (const p of ['.config/keel', '.claude/keel-time', OLD_BOARD, '.keel/plugins/keel-board/data', '.keel/plugins/keel-board/config']) {
    assert.ok(isLink(join(h, p)), p);
  }
  for (const p of ['.config/keel/gcs.env', '.config/keel/grain.env', `${OLD_BOARD}/.env`, `${OLD_BOARD}/board-settings.json`, `${OLD_BOARD}/device.json`, `${OLD_BOARD}/master/p-1/session.json`]) {
    assert.ok(existsSync(join(h, p)), p);
  }
  const s = status(h);
  assert.deepEqual(Object.values(s.folders).map((f) => f.state), ['new', 'new', 'new', 'new']);
  assert.deepEqual(s.files, []);
  // Again: nothing to do, nothing said.
  assert.deepEqual(moveShared(h, {}).lines, []);
  assert.deepEqual(move(h).lines, []);
  assert.equal(boardNeedsMove(h), false);
});

test('the board first, the shared folders later: device.json follows the config folder', () => {
  const h = oldMac();
  move(h);
  assert.equal(read(join(h, '.config/keel/device.json')), '{"deviceId":"d"}');
  assert.equal(existsSync(join(h, '.keel/config')), false);
  moveShared(h, {});
  assert.equal(read(join(h, '.keel/config/device.json')), '{"deviceId":"d"}');
  assert.equal(read(join(h, OLD_BOARD, 'device.json')), '{"deviceId":"d"}');
});

test('both folders are there as real ones: neither is touched', () => {
  const h = oldMac();
  put(join(h, '.keel/time/q/KAR-2.jsonl'));
  moveShared(h, {});
  assert.ok(!isLink(join(h, '.claude/keel-time')));
  assert.ok(existsSync(join(h, '.claude/keel-time/p/KAR-1.jsonl')));
  assert.equal(status(h).folders.time.state, 'both');
  assert.equal(status(h).folders.config.state, 'new');
});

test('folders their variables point elsewhere are left alone', () => {
  const h = oldMac();
  assert.deepEqual(moveShared(h, { KEEL_CONFIG_DIR: '/c', KEEL_TIME_DIR: '/t' }).lines, []);
  assert.ok(!isLink(join(h, '.config/keel')));
});

test('older code that saved a file over its link: the newer one is kept, the other beside it', () => {
  const h = oldMac();
  moveShared(h, {});
  move(h);
  const at = join(h, OLD_BOARD, 'board-settings.json');
  const to = join(h, CONFIG, 'board-settings.json');
  const overwrite = (text: string, when: number): void => {
    execFileSync('/bin/sh', ['-c', 'printf %s "$2" >"$1.tmp" && mv "$1.tmp" "$1"', 'x', at, text]);
    utimesSync(at, when, when);
  };
  const now = Date.now() / 1000;
  overwrite('{"a":2}', now + 60);
  assert.ok(!isLink(at));
  assert.equal(status(h).files.length, 1);
  assert.equal(boardNeedsMove(h), true);
  move(h);
  assert.equal(read(to), '{"a":2}');
  assert.ok(isLink(at));
  overwrite('{"a":0}', now - 600);
  move(h);
  assert.equal(read(to), '{"a":2}');
  const kept = readdirSync(dirname(to)).filter((f) => f.startsWith('board-settings.json.before-')).map((f) => read(join(dirname(to), f))).sort();
  assert.deepEqual(kept, ['{"a":0}', '{"a":1}']);
});

test('what a hook wrote at the old path during the move is merged, nothing lost', () => {
  const h = tempHome();
  put(join(h, 'to/p/KAR-1.jsonl'), '1\n');
  put(join(h, 'to/same.txt'), 'there');
  put(join(h, 'from/p/KAR-1.jsonl'), '2\n');
  put(join(h, 'from/p/KAR-9.jsonl'), '9\n');
  put(join(h, 'from/same.txt'), 'stray');
  mergeStray(join(h, 'from'), join(h, 'to'), 7);
  assert.equal(read(join(h, 'to/p/KAR-1.jsonl')), '1\n2\n');
  assert.equal(read(join(h, 'to/p/KAR-9.jsonl')), '9\n');
  assert.equal(read(join(h, 'to/same.txt')), 'there');
  assert.equal(read(join(h, 'to/same.txt.before-7')), 'stray');
  assert.equal(existsSync(join(h, 'from')), false);
});

test('a step that fails takes the whole move back', () => {
  const h = oldMac();
  // keel-master's folder can't be made: plugins/keel-master is a file.
  put(join(h, '.keel/plugins/keel-master'), 'in the way');
  const r = move(h);
  assert.equal(r.ok, false);
  const old = join(h, OLD_BOARD);
  assert.ok(!isLink(old));
  for (const f of ['.env', 'board-settings.json', 'device.json', 'master', 'outbox/1.json']) {
    assert.ok(existsSync(join(old, f)), f);
    assert.ok(!isLink(join(old, f)), `${f} is the real one again`);
  }
  assert.equal(boardDataDir({ HOME: h }), old);
});

test('a lock left by a process that is gone is taken over; a live one is waited out', () => {
  const h = oldMac();
  put(join(h, '.keel/.moving/pid'), String(process.pid));
  assert.equal(move(h).ok, false);
  assert.ok(!isLink(join(h, '.config/keel')));
  writeFileSync(join(h, '.keel/.moving/pid'), '999999');
  assert.equal(moveShared(h, {}).ok, true);
  assert.ok(isLink(join(h, '.config/keel')));
  assert.equal(existsSync(join(h, '.keel/.moving')), false);
});

test('a hook that writes a log all through the move loses no line', async () => {
  const h = oldMac();
  // time-log.sh's own way: make the folder, append a line, by the OLD path (an open session).
  const hook = join(h, 'hook.sh');
  put(hook, 'd="$HOME/.claude/keel-time/p"; i=0; while [ $i -lt 400 ]; do i=$((i+1)); mkdir -p "$d" 2>/dev/null && echo "$i" >>"$d/KAR-1.jsonl" && echo "$i" >>"$HOME/written"; done\n');
  chmodSync(hook, 0o755);
  const p = spawn('/bin/sh', [hook], { env: { PATH: process.env.PATH, HOME: h } });
  const done = new Promise((r) => p.on('close', r));
  while (!existsSync(join(h, 'written'))) await new Promise((r) => setTimeout(r, 1));
  assert.equal(moveShared(h, {}).error, null);
  await done;
  const log = read(join(h, '.keel/time/p/KAR-1.jsonl')).split('\n');
  for (const n of read(join(h, 'written')).trim().split('\n')) assert.ok(log.includes(n), `line ${n}`);
});

test('a link at the old path that points elsewhere is reported', () => {
  const h = tempHome();
  put(join(h, '.keel/config/keel.env'));
  mkdirSync(join(h, '.config'), { recursive: true });
  mkdirSync(join(h, 'else'));
  symlinkSync(join(h, 'else'), join(h, '.config/keel'));
  assert.equal(readlinkSync(join(h, '.config/keel')), join(h, 'else'));
  assert.equal(status(h).folders.config.state, 'elsewhere');
});

test('keel doctor: says what has not moved and what to run; quiet once it has', () => {
  const h = oldMac();
  const doctor = (): { id: string; ok: boolean; fix?: string }[] => {
    const r = spawnSync(join(LIB, '..', 'keel-setup'), ['doctor', '--json'], {
      env: { PATH: process.env.PATH ?? '', HOME: h, KEEL_SECURITY_BIN: '/usr/bin/false', KSC_LEGACY_FILES: '', KEEL_CLAUDE_BIN: '/usr/bin/false' },
      encoding: 'utf8',
    });
    return (JSON.parse(r.stdout).checks as { id: string; ok: boolean; fix?: string }[]).filter((c) => c.id === 'home' || c.id.startsWith('home:'));
  };
  assert.deepEqual(doctor().map((c) => [c.id, c.ok, c.fix]), [
    ['home:config', false, 'keel setup apply'],
    ['home:time', false, 'keel setup apply'],
    ['home:board', false, 'keel board restart'],
  ]);
  moveShared(h, {});
  move(h);
  assert.deepEqual(doctor().map((c) => [c.id, c.ok]), [['home', true]]);
});

test('Keel copies and the dev marker: the shell and node agree', () => {
  const h = tempHome();
  const plug = (dir: string, name: string): void => put(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
  put(join(h, '.keel/config/keel.env'), '');
  plug(join(codeDir('keel', h), '2.29.0'), 'keel');
  symlinkSync('2.29.0', join(codeDir('keel', h), 'current'));
  plug(join(codeDir('keel-slack', h), '1.0.0'), 'not-slack');
  symlinkSync('1.0.0', join(codeDir('keel-slack', h), 'current'));
  const clone = join(h, 'git', 'keel');
  plug(join(clone, 'plugins', 'keel-board'), 'keel-board');
  const env = { HOME: h };
  const sh = (fn: string, arg: string): string => {
    const r = spawnSync('/bin/bash', ['-c', `. "${LIB}/keel-home.sh"; ${fn} "$1"`, 'x', arg], { env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' });
    return r.status === 0 ? r.stdout : '';
  };
  assert.equal(keelCopyRoot('keel', h), join(codeDir('keel', h), '2.29.0'));
  assert.equal(sh('kh_copy_root', 'keel'), join(codeDir('keel', h), '2.29.0'));
  assert.equal(keelCopyRoot('keel-slack', h), null, 'a copy must declare its name');
  assert.equal(sh('kh_copy_root', 'keel-slack'), '');
  assert.equal(keelCopyRoot('keel-board', h), null);
  assert.equal(devPluginRoot('keel-board', env), null, 'no marker');
  assert.equal(sh('kh_dev_plugin_root', 'keel-board'), '');
  put(join(h, '.keel/config/dev.json'), JSON.stringify({ root: `${clone}/` }));
  assert.equal(devPluginRoot('keel-board', env), join(clone, 'plugins', 'keel-board'));
  assert.equal(sh('kh_dev_plugin_root', 'keel-board'), join(clone, 'plugins', 'keel-board'));
  assert.equal(devPluginRoot('keel', env), null, 'the clone has no keel');
  for (const [dir, want] of [
    [join(codeDir('keel', h), '2.29.0'), true],
    [join(codeDir('keel', h), '2.29.0', 'scripts'), true],
    [join(codeDir('keel', h), 'current'), true],
    [join(codeDir('keel', h), '.tmp-2.30.0-1'), false],
    [join(h, '.keel/plugins/keel/data'), false],
    [clone, false],
  ] as const) {
    assert.equal(isKeelCopy(dir, h), want, dir);
    assert.equal(sh('kh_is_copy', dir) !== '' || spawnSync('/bin/bash', ['-c', `. "${LIB}/keel-home.sh"; kh_is_copy "$1"`, 'x', dir], { env: { PATH: process.env.PATH, HOME: h } }).status === 0, want, `sh ${dir}`);
  }
});

test("keel's copy with board/ inside: it is keel-board, and its version folder and .meta are keel's, not board's parent's own", () => {
  const h = tempHome();
  const plug = (dir: string, name: string): void => put(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
  put(join(h, '.keel/config/keel.env'), '');
  const version = join(codeDir('keel', h), '2.54.0');
  const board = join(version, 'board');
  plug(version, 'keel');
  plug(board, 'keel-board');
  symlinkSync('2.54.0', join(codeDir('keel', h), 'current'));
  // A record that names another marketplace shows which file was read.
  put(join(codeDir('keel', h), '.meta', '2.54.0.json'), JSON.stringify({ version: '2.54.0', marketplace: 'other' }));
  const sh = (fn: string, ...args: string[]): { out: string; code: number | null } => {
    const r = spawnSync('/bin/bash', ['-c', `. "${LIB}/keel-home.sh"; ${fn} "$@"`, 'x', ...args], { env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' });
    return { out: r.stdout, code: r.status };
  };
  assert.equal(keelCopyRoot('keel-board', h), board);
  assert.equal(sh('kh_copy_root', 'keel-board').out, board);
  for (const [dir, want] of [[board, version], [version, version], [join(h, 'code', 'x', 'plugins', 'keel', 'board'), join(h, 'code', 'x', 'plugins', 'keel', 'board')]]) {
    assert.equal(copyVersionDir(dir), want, dir);
    assert.equal(sh('kh_copy_version_dir', dir).out, want, `sh ${dir}`);
  }
  assert.equal(copyMarketplace(board), 'other');
  assert.equal(sh('kh_copy_marketplace', board).out, 'other');
  assert.equal(keelCopyRoot('keel-board', h, undefined, 'other'), board);
  assert.equal(keelCopyRoot('keel-board', h, undefined, 'keel'), null);
  assert.equal(sh('kh_copy_root', 'keel-board', 'other').out, board);
  assert.equal(sh('kh_copy_root', 'keel-board', 'keel').code, 1);
  assert.equal(isKeelCopy(board, h), true);
  assert.equal(sh('kh_is_copy', board).code, 0);
});

test('the dev marker: keel-board is plugins/keel/board, before an older plugins/keel-board', () => {
  const h = tempHome();
  const plug = (dir: string, name: string): void => put(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }));
  const clone = join(h, 'git', 'keel');
  put(join(h, '.keel/config/dev.json'), JSON.stringify({ root: clone }));
  const sh = (): string => spawnSync('/bin/bash', ['-c', `. "${LIB}/keel-home.sh"; kh_dev_plugin_root keel-board`], { env: { PATH: process.env.PATH, HOME: h }, encoding: 'utf8' }).stdout;
  plug(join(clone, 'plugins', 'keel-board'), 'keel-board');
  assert.equal(devPluginRoot('keel-board', { HOME: h }), join(clone, 'plugins', 'keel-board'));
  plug(join(clone, 'plugins', 'keel', 'board'), 'keel-board');
  assert.equal(devPluginRoot('keel-board', { HOME: h }), join(clone, 'plugins', 'keel', 'board'));
  assert.equal(sh(), join(clone, 'plugins', 'keel', 'board'));
});
