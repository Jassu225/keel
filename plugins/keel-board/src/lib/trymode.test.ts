// Try mode (KEEL_TRY=1, stash/bin/keel-board-try): the daemon-side helper (which side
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
  tryPorts,
  tryPortsRefusal,
  tryStoreRefusal,
  TRY_LABEL,
} from './trymode.js';
import { loadConfig } from './config.js';

const TRY = { KEEL_TRY: '1' } as NodeJS.ProcessEnv;
const LIVE = {} as NodeJS.ProcessEnv;

test('tryMode is on only for KEEL_TRY=1', () => {
  assert.equal(tryMode(TRY), true);
  assert.equal(tryMode(LIVE), false);
  assert.equal(tryMode({ KEEL_TRY: '0' }), false);
  assert.equal(tryMode({ KEEL_TRY: 'true' }), false);
  assert.equal(tryMode({ KEEL_TRY: '' }), false);
});

test('every daemon side effect is on outside try mode and off in it (one place)', () => {
  assert.deepEqual(daemonGates(LIVE), { memory: true, master: true, update: true, backup: true, jobs: true });
  assert.deepEqual(daemonGates(TRY), { memory: false, master: false, update: false, backup: false, jobs: false });
});

test('the cloud sweep in try mode needs the try data folder\'s own settings to name a bucket', () => {
  assert.equal(tryBackupAllowed({ enabled: false, bucket: '' }, LIVE), true, 'outside try mode the board settings decide');
  assert.equal(tryBackupAllowed({ enabled: false, bucket: '' }, TRY), false);
  assert.equal(tryBackupAllowed({ enabled: true, bucket: '' }, TRY), false, 'on but no bucket: the Keel config bucket does not count');
  assert.equal(tryBackupAllowed({ enabled: false, bucket: 'b' }, TRY), false);
  assert.equal(tryBackupAllowed({ enabled: true, bucket: 'b' }, TRY), true);
});

test('try mode: its own label and ports, never the plugin options; none outside it', () => {
  assert.equal(launchdLabel(TRY), TRY_LABEL);
  assert.equal(TRY_LABEL, 'com.keel.board.try');
  assert.equal(launchdLabel(LIVE), LIVE_LABEL);
  assert.equal(tryBoardPort(TRY), 4318);
  assert.equal(tryPocketbasePort(TRY), 8091);
  assert.equal(tryBoardPort(LIVE), null);
  assert.equal(tryPocketbasePort(LIVE), null);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '5000' }), 5000);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: 'nope' }), 4318);
});

test('try ports are never the live ones (4317, 8090) or each other, from any env value: the default is used and the reason is given', () => {
  assert.deepEqual(tryPorts(TRY), { board: 4318, pb: 8091, problem: null });
  assert.equal(tryPortsRefusal(TRY), null);
  assert.equal(tryPortsRefusal(LIVE), null, 'outside try mode there is nothing to refuse');
  // The live ports, either way round.
  const liveBoard = { ...TRY, KEEL_TRY_BOARD_PORT: '4317' };
  assert.equal(tryBoardPort(liveBoard), 4318);
  assert.match(tryPortsRefusal(liveBoard) ?? '', /KEEL_TRY_BOARD_PORT=4317 is the live keel-board's board port/);
  const livePb = { ...TRY, KEEL_TRY_PB_PORT: '8090' };
  assert.equal(tryPocketbasePort(livePb), 8091, '8090 would let `stop` kill the live PocketBase');
  assert.match(tryPortsRefusal(livePb) ?? '', /KEEL_TRY_PB_PORT=8090 is the live keel-board's PocketBase port/);
  // Either live port is refused for either try port (the stop kills whatever listens there).
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '8090' }), 4318);
  assert.equal(tryPocketbasePort({ ...TRY, KEEL_TRY_PB_PORT: '4317' }), 8091);
  // Each other.
  const same = { ...TRY, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_PB_PORT: '5000' };
  assert.deepEqual(tryPorts(same), { board: 4318, pb: 8091, problem: 'the try board and PocketBase ports are both 5000' });
  assert.match(tryPortsRefusal(same) ?? '', /both 5000/);
  // Not a port.
  for (const bad of ['0', '70000', '-1', 'nope', '4318.5']) {
    assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: bad }), 4318, bad);
    assert.match(tryPortsRefusal({ ...TRY, KEEL_TRY_BOARD_PORT: bad }) ?? '', /not a port number/, bad);
  }
  // A good override still works; the plugin options are not a source in try mode.
  assert.deepEqual(tryPorts({ ...TRY, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_PB_PORT: '5001' }), { board: 5000, pb: 5001, problem: null });
  assert.deepEqual(tryPorts({ ...TRY, CLAUDE_PLUGIN_OPTION_board_port: '4317', CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090' }), { board: 4318, pb: 8091, problem: null });
});

test('try mode refuses any store but PocketBase, with the reason', () => {
  assert.equal(tryStoreRefusal('pocketbase', TRY), null);
  assert.match(tryStoreRefusal('firestore', TRY) ?? '', /PocketBase store.*shared with your normal keel-board/);
  assert.equal(tryStoreRefusal('firestore', LIVE), null, 'the normal setup is not limited');
});

test('one log line names what try mode turned off (none outside it)', () => {
  assert.equal(tryModeLogLine(LIVE), null);
  const line = tryModeLogLine(TRY) ?? '';
  for (const part of ['TRY MODE', 'com.keel.board.try', '4318', '8091', 'shared memory sync', 'master session', 'self-update', 'release announce', 'cloud backup']) {
    assert.ok(line.includes(part), `${part} in: ${line}`);
  }
});

test('data folder: try folder in try mode, KEEL_BOARD_DATA wins, else the per-Mac one', () => {
  const was = { ...process.env };
  try {
    delete process.env.KEEL_BOARD_DATA;
    delete process.env.KEEL_TRY;
    assert.equal(resolveDataDir(), macDataDir());
    process.env.KEEL_TRY = '1';
    assert.equal(resolveDataDir(), tryDataDir());
    assert.match(tryDataDir('/h'), /^\/h\/\.claude\/plugins\/data\/keel-board\/try$/);
    process.env.KEEL_BOARD_DATA = '/x/y';
    assert.equal(resolveDataDir(), '/x/y');
    assert.equal(pickDataDir({ env: { KEEL_TRY: '1' }, home: '/h' }).dir, '/h/.claude/plugins/data/keel-board/try');
    assert.equal(pickDataDir({ env: {}, home: '/h' }).dir, '/h/.claude/plugins/data/keel-board/mac');
  } finally {
    process.env = was;
  }
});

test('config in try mode: ports 4318/8091 and PocketBase URL whatever the options and POCKETBASE_URL say', () => {
  const was = { ...process.env };
  try {
    process.env.KEEL_TRY = '1';
    process.env.KEEL_BOARD_DATA = '/nonexistent-try-folder';
    process.env.CLAUDE_PLUGIN_OPTION_board_port = '4317';
    process.env.CLAUDE_PLUGIN_OPTION_pocketbase_port = '8090';
    process.env.POCKETBASE_URL = 'http://127.0.0.1:8090';
    process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'pocketbase';
    const c = loadConfig();
    assert.equal(c.boardPort, 4318);
    assert.equal(c.pocketbasePort, 8091);
    assert.equal(c.pocketbaseUrl, 'http://127.0.0.1:8091');
    assert.equal(c.dbProvider, 'pocketbase');
    delete process.env.KEEL_TRY;
    const live = loadConfig();
    assert.equal(live.boardPort, 4317);
    assert.equal(live.pocketbasePort, 8090);
    assert.equal(live.pocketbaseUrl, 'http://127.0.0.1:8090');
  } finally {
    process.env = was;
  }
});

test('config in try mode is PocketBase whatever db_provider / DB_PROVIDER / the cloud settings say; outside it they still decide', () => {
  const was = { ...process.env };
  try {
    process.env.KEEL_BOARD_DATA = '/nonexistent-try-folder';
    process.env.KEEL_TRY = '1';
    for (const k of ['CLAUDE_PLUGIN_OPTION_db_provider', 'DB_PROVIDER', 'CLAUDE_PLUGIN_OPTION_firestore_mode', 'CLAUDE_PLUGIN_OPTION_gcp_project_id']) delete process.env[k];
    process.env.CLAUDE_PLUGIN_OPTION_db_provider = 'firestore';
    assert.equal(loadConfig().dbProvider, 'pocketbase', 'the plugin option');
    delete process.env.CLAUDE_PLUGIN_OPTION_db_provider;
    process.env.DB_PROVIDER = 'firestore';
    assert.equal(loadConfig().dbProvider, 'pocketbase', 'the raw env (also what .env fills)');
    delete process.env.DB_PROVIDER;
    process.env.CLAUDE_PLUGIN_OPTION_firestore_mode = 'cloud';
    process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id = 'ks-flow';
    assert.equal(loadConfig().dbProvider, 'pocketbase', 'a cloud project configured');
    // Outside try mode the same settings pick Firestore (control).
    delete process.env.KEEL_TRY;
    assert.equal(loadConfig().dbProvider, 'firestore');
    process.env.DB_PROVIDER = 'firestore';
    assert.equal(loadConfig().dbProvider, 'firestore');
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
