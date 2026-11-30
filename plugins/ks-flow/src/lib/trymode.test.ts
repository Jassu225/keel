// Try mode (KS_TRY=1, bin/ks-flow-try): the daemon-side helper (which side
// effects are off, which store, which ports, the data folder) and the places
// that read it (datadir.mjs, config.ts, pick-datadir.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { macDataDir, resolveDataDir, tryDataDir } from './datadir.mjs';
import { pickDataDir } from './pick-datadir.js';
import {
  daemonGates,
  launchdLabel,
  LIVE_LABEL,
  tryBackupAllowed,
  tryBoardPort,
  tryMode,
  tryModeLogLine,
  tryPocketbasePort,
  tryStoreRefusal,
  TRY_LABEL,
} from './trymode.js';
import { loadConfig } from './config.js';

const TRY = { KS_TRY: '1' } as NodeJS.ProcessEnv;
const LIVE = {} as NodeJS.ProcessEnv;

test('tryMode is on only for KS_TRY=1', () => {
  assert.equal(tryMode(TRY), true);
  assert.equal(tryMode(LIVE), false);
  assert.equal(tryMode({ KS_TRY: '0' }), false);
  assert.equal(tryMode({ KS_TRY: 'true' }), false);
  assert.equal(tryMode({ KS_TRY: '' }), false);
});

test('every daemon side effect is on outside try mode and off in it (one place)', () => {
  assert.deepEqual(daemonGates(LIVE), { memory: true, master: true, update: true, backup: true });
  assert.deepEqual(daemonGates(TRY), { memory: false, master: false, update: false, backup: false });
});

test('the cloud sweep in try mode needs the try data folder\'s own settings to name a bucket', () => {
  assert.equal(tryBackupAllowed({ enabled: false, bucket: '' }, LIVE), true, 'outside try mode the board settings decide');
  assert.equal(tryBackupAllowed({ enabled: false, bucket: '' }, TRY), false);
  assert.equal(tryBackupAllowed({ enabled: true, bucket: '' }, TRY), false, 'on but no bucket: the KS config bucket does not count');
  assert.equal(tryBackupAllowed({ enabled: false, bucket: 'b' }, TRY), false);
  assert.equal(tryBackupAllowed({ enabled: true, bucket: 'b' }, TRY), true);
});

test('try mode: its own label and ports, never the plugin options; none outside it', () => {
  assert.equal(launchdLabel(TRY), TRY_LABEL);
  assert.equal(TRY_LABEL, 'com.ksflow.ingester.try');
  assert.equal(launchdLabel(LIVE), LIVE_LABEL);
  assert.equal(tryBoardPort(TRY), 4318);
  assert.equal(tryPocketbasePort(TRY), 8091);
  assert.equal(tryBoardPort(LIVE), null);
  assert.equal(tryPocketbasePort(LIVE), null);
  assert.equal(tryBoardPort({ ...TRY, KS_TRY_BOARD_PORT: '5000' }), 5000);
  assert.equal(tryBoardPort({ ...TRY, KS_TRY_BOARD_PORT: 'nope' }), 4318);
});

test('try mode refuses any store but PocketBase, with the reason', () => {
  assert.equal(tryStoreRefusal('pocketbase', TRY), null);
  assert.match(tryStoreRefusal('firestore', TRY) ?? '', /PocketBase store.*shared with your normal ks-flow/);
  assert.equal(tryStoreRefusal('firestore', LIVE), null, 'the normal setup is not limited');
});

test('one log line names what try mode turned off (none outside it)', () => {
  assert.equal(tryModeLogLine(LIVE), null);
  const line = tryModeLogLine(TRY) ?? '';
  for (const part of ['TRY MODE', 'com.ksflow.ingester.try', '4318', '8091', 'shared memory sync', 'master session', 'self-update', 'release announce', 'cloud backup']) {
    assert.ok(line.includes(part), `${part} in: ${line}`);
  }
});

test('data folder: try folder in try mode, KS_FLOW_DATA wins, else the per-Mac one', () => {
  const was = { ...process.env };
  try {
    delete process.env.KS_FLOW_DATA;
    delete process.env.KS_TRY;
    assert.equal(resolveDataDir(), macDataDir());
    process.env.KS_TRY = '1';
    assert.equal(resolveDataDir(), tryDataDir());
    assert.match(tryDataDir('/h'), /^\/h\/\.claude\/plugins\/data\/ks-flow\/try$/);
    process.env.KS_FLOW_DATA = '/x/y';
    assert.equal(resolveDataDir(), '/x/y');
    assert.equal(pickDataDir({ env: { KS_TRY: '1' }, home: '/h' }).dir, '/h/.claude/plugins/data/ks-flow/try');
    assert.equal(pickDataDir({ env: {}, home: '/h' }).dir, '/h/.claude/plugins/data/ks-flow/mac');
  } finally {
    process.env = was;
  }
});

test('config in try mode: ports 4318/8091 and PocketBase URL whatever the options and POCKETBASE_URL say', () => {
  const was = { ...process.env };
  try {
    process.env.KS_TRY = '1';
    process.env.KS_FLOW_DATA = '/nonexistent-try-folder';
    process.env.CLAUDE_PLUGIN_OPTION_board_port = '4317';
    process.env.CLAUDE_PLUGIN_OPTION_pocketbase_port = '8090';
    process.env.POCKETBASE_URL = 'http://127.0.0.1:8090';
    process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'pocketbase';
    const c = loadConfig();
    assert.equal(c.boardPort, 4318);
    assert.equal(c.pocketbasePort, 8091);
    assert.equal(c.pocketbaseUrl, 'http://127.0.0.1:8091');
    assert.equal(c.dbProvider, 'pocketbase');
    delete process.env.KS_TRY;
    const live = loadConfig();
    assert.equal(live.boardPort, 4317);
    assert.equal(live.pocketbasePort, 8090);
    assert.equal(live.pocketbaseUrl, 'http://127.0.0.1:8090');
  } finally {
    process.env = was;
  }
});

test('a fresh PocketBase store starts at schemaVersion 2 (initialSchemaVersion on an empty store)', async () => {
  const { initialSchemaVersion } = await import('./versioning.js');
  assert.equal(initialSchemaVersion({ workUnits: 0, sessions: 0, backupUnits: 0, backupRuns: 0 }), 2);
  assert.equal(initialSchemaVersion({}), 2);
  assert.equal(initialSchemaVersion({ workUnits: 3 }), 1, 'old rows still need the move');
});
