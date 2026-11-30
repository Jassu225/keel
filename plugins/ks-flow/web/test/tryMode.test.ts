// Try mode on the board server (lib/tryMode.ts, KS_TRY=1): its own data folder,
// label, ports and PocketBase; and which processes each board may list and stop.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { belongsHere, defaultDataDir, isTry, launchdLabel, tryBoardPort, tryPocketbasePort } from '@/lib/tryMode';
import { pocketbasePort, pocketbaseUrl } from '@/lib/pbEndpoint';

const TRY = { KS_TRY: '1' };

test('try mode only for KS_TRY=1', () => {
  assert.equal(isTry(TRY), true);
  assert.equal(isTry({}), false);
  assert.equal(isTry({ KS_TRY: '0' }), false);
});

test('the board in try mode: label, ports and data folder are the try ones; the live ones outside it', () => {
  assert.equal(launchdLabel(TRY), 'com.ksflow.ingester.try');
  assert.equal(launchdLabel({}), 'com.ksflow.ingester');
  assert.equal(tryBoardPort(TRY), 4318);
  assert.equal(tryBoardPort({}), null);
  assert.equal(tryPocketbasePort(TRY), 8091);
  assert.equal(tryPocketbasePort({ ...TRY, KS_TRY_PB_PORT: '9000' }), 9000);
  assert.equal(defaultDataDir(TRY, '/h'), '/h/.claude/plugins/data/ks-flow/try');
  assert.equal(defaultDataDir({}, '/h'), '/h/.claude/plugins/data/ks-flow/mac');
});

test('PocketBase endpoint in try mode ignores the plugin option and POCKETBASE_URL', () => {
  const env = { ...TRY, CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090', POCKETBASE_URL: 'http://127.0.0.1:8090' };
  assert.equal(pocketbasePort(env), 8091);
  assert.equal(pocketbaseUrl(env), 'http://127.0.0.1:8091');
  assert.equal(pocketbaseUrl({ POCKETBASE_URL: 'http://127.0.0.1:8090' }), 'http://127.0.0.1:8090');
});

test('each board lists (and so can stop) only its own daemon and PocketBase', () => {
  const tryDir = '/h/.claude/plugins/data/ks-flow/try';
  const liveDir = '/h/.claude/plugins/data/ks-flow/mac';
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
