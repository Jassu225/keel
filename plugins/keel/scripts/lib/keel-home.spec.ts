// ~/.keel (docs/keel-home-plan.md): the shell and TypeScript answers agree, the
// copies in keel-board are the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardDataDir, boardFiles, codeDir, configDir, configFile, copyMarketplace, copyVersionDir, devPluginRoot, isKeelCopy, keelCopyRoot, timeDir } from './keel-home.mjs';

const LIB = dirname(fileURLToPath(import.meta.url));
const BOARD = join(LIB, '..', '..', 'board');
const tempHome = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'keel-home-')));
const put = (file: string, text = 'x'): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const read = (file: string): string => readFileSync(file, 'utf8');
const DATA = '.keel/plugins/keel/data/board';
const CONFIG = '.keel/plugins/keel/config/board';
/** Where Keel's files were before ~/.keel, and keel-board's before it was part of keel: never looked at. */
const OLD = ['.config/keel', '.claude/keel-time', '.claude/plugins/data/keel-board/mac', '.keel/plugins/keel-board/data', '.keel/plugins/keel-board/config'];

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
    ['keel-home.sh', 'scripts/keel-home.sh'],
  ]) assert.equal(read(join(BOARD, b)), read(join(LIB, a)), `${b} differs from keel's scripts/lib/${a}`);
});

test('shell and TypeScript give the same folders: overrides, try mode, folders from before', () => {
  const fresh = tempHome();
  const before = tempHome();
  for (const d of OLD) put(join(before, d, 'keel.env'));
  for (const h of [fresh, before]) {
    const dirs = [join(h, DATA), join(h, '.keel/plugins/keel-board/data'), join(h, 'somewhere/')];
    for (const extra of [
      {},
      { KEEL_CONFIG_DIR: join(h, 'c'), KEEL_TIME_DIR: join(h, 't'), KEEL_BOARD_DATA: join(h, 'd') },
      { KEEL_BOARD_DATA: join(h, DATA) },
      { KEEL_TRY: '1' },
      { KEEL_TRY: '1', KEEL_BOARD_DATA: join(h, 'd') },
    ] as Record<string, string>[]) assert.deepEqual(shell(h, extra, dirs), ts(h, extra, dirs), `${h} ${JSON.stringify(extra)}`);
  }
});

test('one place for each folder, whatever older ones are still there', () => {
  const h = tempHome();
  for (const d of OLD) put(join(h, d, 'keel.env'));
  const env = { HOME: h };
  assert.equal(configDir(env), join(h, '.keel/config'));
  assert.equal(timeDir(env), join(h, '.keel/time'));
  assert.equal(configFile('gcs', env), join(h, CONFIG, 'gcs.env'));
  assert.equal(boardDataDir(env), join(h, DATA));
  assert.equal(boardFiles(join(h, DATA), env).env, join(h, CONFIG, '.env'));
  assert.equal(boardFiles(join(h, DATA), env).settings, join(h, CONFIG, 'board-settings.json'));
});

test("the data folder's name from before, still a link: the same folder, so its files are where the new one's are", () => {
  const h = tempHome();
  mkdirSync(join(h, DATA), { recursive: true });
  mkdirSync(join(h, '.keel/plugins/keel-board'), { recursive: true });
  const old = join(h, '.keel/plugins/keel-board/data');
  symlinkSync(join(h, DATA), old);
  const env = { HOME: h, KEEL_BOARD_DATA: old };
  assert.equal(boardDataDir(env), join(h, DATA));
  assert.deepEqual(shell(h, { KEEL_BOARD_DATA: old }, [old]), ts(h, { KEEL_BOARD_DATA: old }, [old]));
  assert.equal(boardFiles(old, env).env, join(h, CONFIG, '.env'));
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
  plug(join(clone, 'plugins', 'keel', 'board'), 'keel-board');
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
  assert.equal(devPluginRoot('keel-board', env), join(clone, 'plugins', 'keel', 'board'));
  assert.equal(sh('kh_dev_plugin_root', 'keel-board'), join(clone, 'plugins', 'keel', 'board'));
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
