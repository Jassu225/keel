// Try mode on the board server (lib/tryMode.ts, KEEL_TRY=1): its own data folder,
// label, ports and store; and which processes each board may list and stop.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { belongsHere, defaultDataDir, isTry, launchdLabel, storeMatch, tryBoardPort, tryStorePort } from '@/lib/tryMode';
import { storeOf } from '@/lib/storeMode';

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
  assert.equal(tryStorePort(TRY), 8091);
  assert.equal(tryStorePort({ ...TRY, KEEL_TRY_STORE_PORT: '9000' }), 9000);
  assert.equal(defaultDataDir(TRY, '/h'), '/h/.claude/plugins/data/keel-board/try');
  assert.equal(defaultDataDir({}, '/h'), '/h/.keel/plugins/keel/data/board');
});

test("the store pattern matches this folder's own process, never another's", () => {
  const running = (dir: string) => `/x/bin/firenook firestore --host 127.0.0.1 --port 8090 --rules ${dir}/store/firestore.rules --data-dir ${dir}/store/data`;
  const match = new RegExp(storeMatch(8090, '/h/.keel/plugins/keel/data/board/'));
  assert.match(running('/h/.keel/plugins/keel/data/board'), match);
  assert.doesNotMatch(running('/h/.claude/plugins/data/keel-board/try'), match);
  assert.doesNotMatch(running('/h/.keel/plugins/keel/data/board'), new RegExp(storeMatch(8091, '/h/.keel/plugins/keel/data/board')));
});

const storePort = (env: Record<string, string>): number => storeOf({ KEEL_BOARD_DATA: '/nowhere', ...env }).storePort;

test('the store in try mode is always a local one on the try port, whatever the options name', () => {
  const env = { ...TRY, CLAUDE_PLUGIN_OPTION_store_port: '8090', DB_PROVIDER: 'firestore', FIRESTORE_MODE: 'cloud', FIREBASE_PROJECT_ID: 'p' };
  assert.deepEqual(storeOf({ KEEL_BOARD_DATA: '/nowhere', ...env }), { storeMode: 'local', storePort: 8091, gcpProjectId: '' });
  assert.equal(storePort({ CLAUDE_PLUGIN_OPTION_store_port: '9000' }), 9000);
});

test('each board lists (and so can stop) only its own daemon and store', () => {
  const tryDir = '/h/.claude/plugins/data/keel-board/try';
  const liveDir = '/h/.keel/plugins/keel/data/board';
  const tryDaemon = `/usr/bin/node ${tryDir}/daemon/dist/daemon.js`;
  const liveDaemon = `/usr/bin/node ${liveDir}/daemon/dist/daemon.js`;
  const tryStore = `/x/bin/firenook firestore --host 127.0.0.1 --port 8091 --rules ${tryDir}/store/firestore.rules --data-dir ${tryDir}/store/data`;
  const liveStore = `/x/bin/firenook firestore --host 127.0.0.1 --port 8090 --rules ${liveDir}/store/firestore.rules --data-dir ${liveDir}/store/data`;
  assert.equal(belongsHere(tryDaemon, tryDir, TRY), true);
  assert.equal(belongsHere(tryStore, tryDir, TRY), true);
  assert.equal(belongsHere(liveDaemon, tryDir, TRY), false, 'the try board never lists the normal daemon');
  assert.equal(belongsHere(liveStore, tryDir, TRY), false);
  assert.equal(belongsHere(liveDaemon, liveDir, {}), true);
  assert.equal(belongsHere(tryDaemon, liveDir, {}), false, 'the normal board does not list the try daemon as a stray one');
  assert.equal(belongsHere(tryStore, liveDir, {}), false);
});

test('try ports are never a live port (4317, 8090, either way round) or each other; the default is used instead', () => {
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '5000' }), 5000);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '4317' }), 4318);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '8090' }), 4318);
  assert.equal(tryStorePort({ ...TRY, KEEL_TRY_STORE_PORT: '8090' }), 8091);
  assert.equal(tryStorePort({ ...TRY, KEEL_TRY_STORE_PORT: '4317' }), 8091);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: 'nope' }), 4318);
  const same = { ...TRY, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_STORE_PORT: '5000' };
  assert.equal(tryBoardPort(same), 4318);
  assert.equal(tryStorePort(same), 8091);
  // The plugin options (Claude may fill them with the live ports) are never read in try mode.
  const opts = { ...TRY, CLAUDE_PLUGIN_OPTION_board_port: '4317', CLAUDE_PLUGIN_OPTION_store_port: '8090' };
  assert.equal(tryBoardPort(opts), 4318);
  assert.equal(storePort(opts), 8091);
  assert.equal(storePort({ ...TRY, KEEL_TRY_STORE_PORT: '8090' }), 8091);
});

test('the kill route\'s store pattern matches only its own setup: the live one never the try one, and the other way', () => {
  const tryDir = '/h/.claude/plugins/data/keel-board/try';
  const liveDir = '/h/.keel/plugins/keel/data/board';
  const cmd = (dir: string, port: number) => `/x/bin/firenook firestore --host 127.0.0.1 --port ${port} --rules ${dir}/store/firestore.rules --data-dir ${dir}/store/data`;
  const live = new RegExp(storeMatch(8090, liveDir));
  const tr = new RegExp(storeMatch(8091, tryDir));
  assert.ok(live.test(cmd(liveDir, 8090)));
  assert.ok(!live.test(cmd(tryDir, 8091)), 'the live board does not match the try store');
  assert.ok(!live.test(cmd(tryDir, 8090)), 'nor a try folder on the live port');
  assert.ok(!live.test(cmd(liveDir, 80901 as number)), 'a longer port number is another port');
  assert.ok(tr.test(cmd(tryDir, 8091)));
  assert.ok(!tr.test(cmd(liveDir, 8090)), 'the try board does not match the live store');
  assert.ok(!tr.test(cmd(liveDir, 8091)));
  assert.equal(storeMatch(8090, `${liveDir}/`), storeMatch(8090, liveDir), 'a trailing slash does not matter');
  // A folder with a dot or a plus is matched as written, not as a pattern.
  assert.ok(new RegExp(storeMatch(8090, '/h/a.b+c')).test(cmd('/h/a.b+c', 8090)));
  assert.ok(!new RegExp(storeMatch(8090, '/h/a.b+c')).test(cmd('/h/aXb+c', 8090)));
});
