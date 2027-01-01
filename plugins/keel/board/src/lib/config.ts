// lib/config.ts — resolves plugin configuration from the environment (the
// projects come from the keel registry: lib/projects.ts). userConfig values are exported to plugin
// subprocesses as CLAUDE_PLUGIN_OPTION_<KEY> (see plugins-reference).
import { resolveDataDir } from './datadir.mjs';
import { loadDataEnv } from './envfile.js';
import { tryBoardPort, tryMode, tryStorePort } from './trymode.js';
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
  /** Where the store is: `cloud` (a Firestore database, shared between Macs) or `local` (this Mac's own, lib/localstore.ts). */
  storeMode: StoreMode;
  gcpProjectId: string | undefined;
  firestoreClientEmail: string | undefined;
  firestorePrivateKey: string | undefined;
  firestoreCredentials: string | undefined;
  /** The port the daemon runs a local store on. */
  storePort: number;
  idleMinutes: number;
  notifyThrottleSec: number;
  boardPort: number;
}

export type StoreMode = 'local' | 'cloud';

/**
 * This Mac's own store, unless the person chose Firestore in the cloud
 * (`keel setup store firestore`); a Google Cloud project alone changes nothing. DB_PROVIDER=pocketbase (a board from before keel 2.59.0)
 * means local too. Try mode is always local: a cloud database is shared with the
 * live setup. Twin: web/lib/storeMode.ts.
 */
export function storeMode(v: { provider?: string; mode?: string; project?: string; tryMode?: boolean }): StoreMode {
  if (v.tryMode || v.provider === 'local' || v.provider === 'pocketbase') return 'local';
  return v.mode === 'cloud' && (v.project || v.provider === 'firestore') ? 'cloud' : 'local';
}

let envFileLoaded = false;

export function loadConfig(): Config {
  // Pull in $CLAUDE_PLUGIN_DATA/.env once (real env still wins).
  if (!envFileLoaded) {
    loadDataEnv(boardFiles(dataDir()).env);
    envFileLoaded = true;
  }
  const gcpProjectId = opt('gcp_project_id') ?? process.env.FIREBASE_PROJECT_ID;
  return {
    projectPath: opt('project_path'),
    workflowUser: opt('workflow_user'),
    storeMode: storeMode({
      provider: opt('db_provider') ?? process.env.DB_PROVIDER,
      mode: opt('firestore_mode') ?? process.env.FIRESTORE_MODE,
      project: gcpProjectId,
      tryMode: tryMode(),
    }),
    gcpProjectId,
    firestoreClientEmail: opt('firestore_client_email') ?? process.env.FIREBASE_CLIENT_EMAIL,
    firestorePrivateKey: opt('firestore_private_key') ?? process.env.FIREBASE_PRIVATE_KEY,
    firestoreCredentials: opt('firestore_credentials') ?? process.env.FIRESTORE_CREDENTIALS,
    // Try mode ignores the port options (Claude may fill them with the live ones): 8091 / 4318.
    storePort: tryStorePort() ?? num('store_port', 8090),
    idleMinutes: num('idle_minutes', 30),
    notifyThrottleSec: num('notify_throttle_sec', 20),
    boardPort: tryBoardPort() ?? num('board_port', 4317),
  };
}
