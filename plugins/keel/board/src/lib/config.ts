// lib/config.ts — resolves plugin configuration from the environment (the
// projects come from the keel registry: lib/projects.ts). userConfig values are exported to plugin
// subprocesses as CLAUDE_PLUGIN_OPTION_<KEY> (see plugins-reference).
import { resolveDataDir } from './datadir.mjs';
import { loadDataEnv } from './envfile.js';
import { tryBoardPort, tryMode, tryPocketbasePort } from './trymode.js';
import { boardFiles } from './keel-home.mjs';

function opt(key: string): string | undefined {
  const v = process.env[`CLAUDE_PLUGIN_OPTION_${key}`];
  return v === undefined || v === '' ? undefined : v;
}

function num(key: string, dflt: number): number {
  const v = opt(key);
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/**
 * The plugin data dir, resolved by the shared single-source-of-truth module
 * (src/lib/datadir.mjs): $KEEL_BOARD_DATA, else (KEEL_TRY=1, try mode) the try
 * folder ~/.claude/plugins/data/keel-board/try, else the per-Mac folder
 * ~/.keel/plugins/keel/data/board.
 */
export function dataDir(): string {
  return resolveDataDir();
}

export interface Config {
  projectPath: string | undefined;
  workflowUser: string | undefined;
  dbProvider: string;
  firestoreMode: 'emulator' | 'cloud';
  gcpProjectId: string | undefined;
  firestoreClientEmail: string | undefined;
  firestorePrivateKey: string | undefined;
  firestoreCredentials: string | undefined;
  pocketbasePort: number;
  pocketbaseUrl: string;
  /** How long one PocketBase call may take before it throws (default 30 s; set by tests only). */
  pocketbaseTimeoutMs?: number;
  idleMinutes: number;
  notifyThrottleSec: number;
  boardPort: number;
}

/**
 * Provider auto-selection. An explicit `db_provider` always wins. Otherwise we
 * pick `firestore` only when a real cloud project is configured, and fall back
 * to `pocketbase` — the zero-config local default (no GCP, no emulator, no
 * creds). Both the daemon and the board compute this from the SAME signals
 * (db_provider / firestore_mode / gcp_project_id) so they never disagree.
 */
function resolveDbProvider(
  mode: 'emulator' | 'cloud',
  gcpProjectId: string | undefined,
): string {
  // Try mode (KEEL_TRY=1) is PocketBase only, whatever db_provider / DB_PROVIDER / the .env say:
  // a Firestore database is shared with the live setup (the board's serverdb.ts does the same).
  if (tryMode()) return 'pocketbase';
  const explicit = opt('db_provider') ?? process.env.DB_PROVIDER;
  if (explicit) return explicit;
  if (mode === 'cloud' && gcpProjectId) return 'firestore';
  return 'pocketbase';
}

let envFileLoaded = false;

export function loadConfig(): Config {
  // Pull in $CLAUDE_PLUGIN_DATA/.env once (real env still wins).
  if (!envFileLoaded) {
    loadDataEnv(boardFiles(dataDir()).env);
    envFileLoaded = true;
  }
  const mode = (opt('firestore_mode') ?? process.env.FIRESTORE_MODE ?? 'emulator') as
    | 'emulator'
    | 'cloud';
  const firestoreMode = mode === 'cloud' ? 'cloud' : 'emulator';
  // gcp_project_id (userConfig) with a raw-env fallback for manual runs
  const gcpProjectId = opt('gcp_project_id') ?? process.env.FIREBASE_PROJECT_ID;
  // Only the plugin option names the port the daemon starts PocketBase on (bootstrap puts it in the plist from the option alone); a raw POCKETBASE_PORT is not read, here or in the board.
  // Try mode (KEEL_TRY=1) ignores the port options (Claude may fill them with the live ones): 8091 / 4318.
  const pocketbasePort = tryPocketbasePort() ?? num('pocketbase_port', 8090);
  return {
    projectPath: opt('project_path'),
    workflowUser: opt('workflow_user'),
    dbProvider: resolveDbProvider(firestoreMode, gcpProjectId),
    firestoreMode,
    gcpProjectId,
    firestoreClientEmail: opt('firestore_client_email') ?? process.env.FIREBASE_CLIENT_EMAIL,
    firestorePrivateKey: opt('firestore_private_key') ?? process.env.FIREBASE_PRIVATE_KEY,
    firestoreCredentials: opt('firestore_credentials') ?? process.env.FIRESTORE_CREDENTIALS,
    pocketbasePort,
    // An empty POCKETBASE_URL (a bare line in .env) is no URL: the server the daemon starts on pocketbasePort is the one to reach.
    // The board reads both the same way (web/lib/pbEndpoint.ts).
    // Try mode never reads POCKETBASE_URL: its PocketBase is the one it starts itself.
    pocketbaseUrl: (!tryPocketbasePort() && process.env.POCKETBASE_URL) || `http://127.0.0.1:${pocketbasePort}`,
    idleMinutes: num('idle_minutes', 30),
    notifyThrottleSec: num('notify_throttle_sec', 20),
    boardPort: tryBoardPort() ?? num('board_port', 4317),
  };
}
