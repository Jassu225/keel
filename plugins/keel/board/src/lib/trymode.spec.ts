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
  tryStorePort,
  tryPorts,
  tryPortsRefusal,
  TRY_LABEL,
} from './trymode.js';
import { loadConfig, storeMode } from './config.js';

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
  assert.equal(tryStorePort(TRY), 8091);
  assert.equal(tryBoardPort(LIVE), null);
  assert.equal(tryStorePort(LIVE), null);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '5000' }), 5000);
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: 'nope' }), 4318);
});

test('try ports are never the live ones (4317, 8090) or each other, from any env value: the default is used and the reason is given', () => {
  assert.deepEqual(tryPorts(TRY), { board: 4318, store: 8091, problem: null });
  assert.equal(tryPortsRefusal(TRY), null);
  assert.equal(tryPortsRefusal(LIVE), null, 'outside try mode there is nothing to refuse');
  // The live ports, either way round.
  const liveBoard = { ...TRY, KEEL_TRY_BOARD_PORT: '4317' };
  assert.equal(tryBoardPort(liveBoard), 4318);
  assert.match(tryPortsRefusal(liveBoard) ?? '', /KEEL_TRY_BOARD_PORT=4317 is the live keel-board's board port/);
  const livePb = { ...TRY, KEEL_TRY_STORE_PORT: '8090' };
  assert.equal(tryStorePort(livePb), 8091, '8090 would let `stop` kill the live store');
  assert.match(tryPortsRefusal(livePb) ?? '', /KEEL_TRY_STORE_PORT=8090 is the live keel-board's store port/);
  // Either live port is refused for either try port (the stop kills whatever listens there).
  assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: '8090' }), 4318);
  assert.equal(tryStorePort({ ...TRY, KEEL_TRY_STORE_PORT: '4317' }), 8091);
  // Each other.
  const same = { ...TRY, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_STORE_PORT: '5000' };
  assert.deepEqual(tryPorts(same), { board: 4318, store: 8091, problem: 'the try board and store ports are both 5000' });
  assert.match(tryPortsRefusal(same) ?? '', /both 5000/);
  // Not a port.
  for (const bad of ['0', '70000', '-1', 'nope', '4318.5']) {
    assert.equal(tryBoardPort({ ...TRY, KEEL_TRY_BOARD_PORT: bad }), 4318, bad);
    assert.match(tryPortsRefusal({ ...TRY, KEEL_TRY_BOARD_PORT: bad }) ?? '', /not a port number/, bad);
  }
  // A good override still works; the plugin options are not a source in try mode.
  assert.deepEqual(tryPorts({ ...TRY, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_STORE_PORT: '5001' }), { board: 5000, store: 5001, problem: null });
  assert.deepEqual(tryPorts({ ...TRY, CLAUDE_PLUGIN_OPTION_board_port: '4317', CLAUDE_PLUGIN_OPTION_store_port: '8090' }), { board: 4318, store: 8091, problem: null });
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
    assert.equal(pickDataDir({ env: {}, home: '/h' }).dir, '/h/.keel/plugins/keel/data/board');
  } finally {
    process.env = was;
  }
});

test('config in try mode: ports 4318/8091 and a local store, whatever the options and the environment say', () => {
  const was = { ...process.env };
  try {
    for (const k of ['CLAUDE_PLUGIN_OPTION_db_provider', 'DB_PROVIDER', 'FIRESTORE_MODE', 'FIREBASE_PROJECT_ID']) delete process.env[k];
    process.env.KEEL_BOARD_DATA = '/nonexistent-try-folder';
    process.env.CLAUDE_PLUGIN_OPTION_board_port = '4317';
    process.env.CLAUDE_PLUGIN_OPTION_store_port = '8090';
    process.env.CLAUDE_PLUGIN_OPTION_firestore_mode = 'cloud';
    process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id = 'ks-flow';
    for (const provider of [undefined, 'firestore']) {
      if (provider) process.env.DB_PROVIDER = provider;
      process.env.KEEL_TRY = '1';
      const c = loadConfig();
      assert.deepEqual([c.boardPort, c.storePort, c.storeMode], [4318, 8091, 'local']);
      delete process.env.KEEL_TRY;
      const live = loadConfig();
      assert.deepEqual([live.boardPort, live.storePort, live.storeMode], [4317, 8090, 'cloud'], 'outside try mode the same settings count');
    }
  } finally {
    process.env = was;
  }
});

test('storeMode: cloud only when a Firestore project is set up; an earlier PocketBase board is local', () => {
  const cloud = { mode: 'cloud', project: 'p' };
  assert.equal(storeMode({}), 'local');
  assert.equal(storeMode(cloud), 'cloud');
  assert.equal(storeMode({ ...cloud, provider: 'firestore' }), 'cloud');
  assert.equal(storeMode({ provider: 'firestore', mode: 'cloud' }), 'cloud', 'the missing project is said by the client, never a silent local store');
  assert.equal(storeMode({ ...cloud, provider: 'pocketbase' }), 'local');
  assert.equal(storeMode({ ...cloud, provider: 'local' }), 'local');
  assert.equal(storeMode({ mode: 'cloud' }), 'local');
  assert.equal(storeMode({ provider: 'firestore', mode: 'emulator', project: 'p' }), 'local');
  assert.equal(storeMode({ ...cloud, tryMode: true }), 'local');
});

test('a fresh local store starts at schemaVersion 2 (initialSchemaVersion on an empty store)', async () => {
  const { initialSchemaVersion } = await import('./versioning.js');
  assert.equal(initialSchemaVersion({ workUnits: 0, sessions: 0, backupUnits: 0, backupRuns: 0 }), 2);
  assert.equal(initialSchemaVersion({}), 2);
  assert.equal(initialSchemaVersion({ workUnits: 3 }), 1, 'old rows still need the move');
});
