// Try mode on the board server (lib/tryMode.ts, KEEL_TRY=1): its own data folder,
// label, ports and PocketBase; and which processes each board may list and stop.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { belongsHere, defaultDataDir, isTry, launchdLabel, pocketbaseMatch, tryBoardPort, tryPocketbasePort } from '@/lib/tryMode';
import { pocketbasePort, pocketbaseUrl } from '@/lib/pbEndpoint';

const TRY = { KEEL_TRY: '1' };

test('try mode only for KEEL_TRY=1', () => {
  assert.equal(isTry(TRY), true);
  assert.equal(isTry({}), false);
  assert.equal(isTry({ KEEL_TRY: '0' }), false);
});

test('the board in try mode: label, ports and data folder are the try ones; the live ones outside it', () => {
  assert.equal(launchdLabel(TRY), 'com.keel.board.try');
  assert.equal(launchdLabel({}), 'com.keel.board');
  assert.equal(tryBoardPort(TRY), 4318);
  assert.equal(tryBoardPort({}), null);
  assert.equal(tryPocketbasePort(TRY), 8091);
  assert.equal(tryPocketbasePort({ ...TRY, KEEL_TRY_PB_PORT: '9000' }), 9000);
  assert.equal(defaultDataDir(TRY, '/h'), '/h/.claude/plugins/data/keel-board/try');
  assert.equal(defaultDataDir({}, '/h'), '/h/.keel/plugins/keel/data/board');
});

test('the PocketBase pattern also matches one started before the folder moved; never for another folder', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'keel-pb-')));
  const now = join(home, '.keel/plugins/keel/data/board');
  const old = join(home, '.keel/plugins/keel-board/data');
  mkdirSync(now, { recursive: true });
  mkdirSync(join(old, '..'), { recursive: true });
  symlinkSync(now, old);
  const running = (dir: string) => `pocketbase serve --http=127.0.0.1:8090 --dir=${dir}/pocketbase/pb_data`;
  const match = new RegExp(pocketbaseMatch(8090, now, home));
  assert.match(running(now), match);
  assert.match(running(old), match);
  assert.doesNotMatch(running(join(home, '.claude/plugins/data/keel-board/try')), match);
  assert.doesNotMatch(running(old), new RegExp(pocketbaseMatch(8091, join(home, 'other'), home)));
  assert.equal(pocketbaseMatch(8090, join(home, 'other'), home).includes('|'), false);
  rmSync(home, { recursive: true, force: true });
});

test('PocketBase endpoint in try mode ignores the plugin option and POCKETBASE_URL', () => {
  const env = { ...TRY, CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090', POCKETBASE_URL: 'http://127.0.0.1:8090' };
  assert.equal(pocketbasePort(env), 8091);
  assert.equal(pocketbaseUrl(env), 'http://127.0.0.1:8091');
  assert.equal(pocketbaseUrl({ POCKETBASE_URL: 'http://127.0.0.1:8090' }), 'http://127.0.0.1:8090');
});

test('each board lists (and so can stop) only its own daemon and PocketBase', () => {
  const tryDir = '/h/.claude/plugins/data/keel-board/try';
  const liveDir = '/h/.claude/plugins/data/keel-board/mac';
  const tryDaemon = `/usr/bin/node ${tryDir}/daemon/dist/daemon.js`;
  const liveDaemon = `/usr/bin/node ${liveDir}/daemon/dist/daemon.js`;
  const tryPb = `${tryDir}/pocketbase/pocketbase serve --http=127.0.0.1:8091 --dir=${tryDir}/pocketbase/pb_data`;
  const livePb = `${liveDir}/pocketbase/pocketbase serve --http=127.0.0.1:8090 --dir=${liveDir}/pocketbase/pb_data`;
  assert.equal(belongsHere(tryDaemon, tryDir, TRY), true);
  assert.equal(belongsHere(tryPb, tryDir, TRY), true);
  assert.equal(belongsHere(liveDaemon, tryDir, TRY), false, 'the try board never lists the normal daemon');
  assert.equal(belongsHere(livePb, tryDir, TRY), false);
  assert.equal(belongsHere(liveDaemon, liveDir, {}), true);
  assert.equal(belongsHere(tryDaemon, liveDir, {}), false, 'the normal board does not list the try daemon as a stray one');
  assert.equal(belongsHere(tryPb, liveDir, {}), false);
});

test('try ports are never a live port (4317, 8090, either way round) or each other; the default is used instead', () => {
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '5000' }), 5000);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '4317' }), 4318);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '8090' }), 4318);
  assert.equal(tryPocketbasePort({ ...TRY, KEEL_TRY_PB_PORT: '8090' }), 8091);
  assert.equal(tryPocketbasePort({ ...TRY, KEEL_TRY_PB_PORT: '4317' }), 8091);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: 'nope' }), 4318);
  const same = { ...TRY, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_PB_PORT: '5000' };
  assert.equal(tryBoardPort(same), 4318);
  assert.equal(tryPocketbasePort(same), 8091);
  // The plugin options (Claude may fill them with the live ports) are never read in try mode.
  const opts = { ...TRY, CLAUDE_PLUGIN_OPTION_board_port: '4317', CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090' };
  assert.equal(tryBoardPort(opts), 4318);
  assert.equal(pocketbasePort(opts), 8091);
  assert.equal(pocketbasePort({ ...TRY, KEEL_TRY_PB_PORT: '8090' }), 8091);
});

test('the kill route\'s PocketBase pattern matches only its own setup: the live one never the try one, and the other way', () => {
  const tryDir = '/h/.claude/plugins/data/keel-board/try';
  const liveDir = '/h/.claude/plugins/data/keel-board/mac';
  const cmd = (dir: string, port: number) => `${dir}/pocketbase/pocketbase serve --http=127.0.0.1:${port} --dir=${dir}/pocketbase/pb_data --migrationsDir=${dir}/pocketbase/pb_migrations`;
  const live = new RegExp(pocketbaseMatch(8090, liveDir));
  const tr = new RegExp(pocketbaseMatch(8091, tryDir));
  assert.ok(live.test(cmd(liveDir, 8090)));
  assert.ok(!live.test(cmd(tryDir, 8091)), 'the live board does not match the try PocketBase');
  assert.ok(!live.test(cmd(tryDir, 8090)), 'nor a try folder on the live port');
  assert.ok(!live.test(cmd(liveDir, 80901 as number)), 'a longer port number is another port');
  assert.ok(tr.test(cmd(tryDir, 8091)));
  assert.ok(!tr.test(cmd(liveDir, 8090)), 'the try board does not match the live PocketBase');
  assert.ok(!tr.test(cmd(liveDir, 8091)));
  assert.equal(pocketbaseMatch(8090, `${liveDir}/`), pocketbaseMatch(8090, liveDir), 'a trailing slash does not matter');
  // A folder with a dot or a plus is matched as written, not as a pattern.
  assert.ok(new RegExp(pocketbaseMatch(8090, '/h/a.b+c')).test(cmd('/h/a.b+c', 8090)));
  assert.ok(!new RegExp(pocketbaseMatch(8090, '/h/a.b+c')).test(cmd('/h/aXb+c', 8090)));
});
