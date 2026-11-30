// lib/config.ts — resolves plugin configuration from the environment and
// the persisted project.conf. userConfig values are exported to plugin
// subprocesses as CLAUDE_PLUGIN_OPTION_<KEY> (see plugins-reference).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from './datadir.mjs';
import { loadDataEnv } from './envfile.js';
import { DEFAULT_DOOR_PORT, DEFAULT_TAILNET_PORT } from './peer/layout.js';
import { DEFAULT_FIRESTORE_ROOT } from './db/rooted.js';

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
 * (src/lib/datadir.mjs): $KS_FLOW_DATA → derived → $CLAUDE_PLUGIN_DATA → legacy.
 * The daemon is launched by the launchd plist with CLAUDE_PLUGIN_DATA already
 * set to the derived dir, so no cwd is needed here.
 */
export function dataDir(): string {
  return resolveDataDir();
}

export interface ProjectConf {
  projectPath: string;
  commonDir: string;
  projectId: string;
  worktreePaths: string[];
}

/** project.conf is written by bootstrap.sh / `ks-flow set-project`. */
export function readProjectConf(): ProjectConf | null {
  try {
    const raw = readFileSync(join(dataDir(), 'project.conf'), 'utf8');
    const conf = JSON.parse(raw) as Partial<ProjectConf>;
    if (!conf.projectPath || !conf.commonDir || !conf.projectId) return null;
    return {
      projectPath: conf.projectPath,
      commonDir: conf.commonDir,
      projectId: conf.projectId,
      worktreePaths: conf.worktreePaths ?? [],
    };
  } catch {
    return null;
  }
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
  /**
   * The root collection under which each device has its own part of a
   * Firestore database (`<firestoreRoot>/<deviceId>/…`, lib/db/rooted.ts).
   * `firestore_root` (a CLAUDE_PLUGIN_OPTION_ line in the data folder's .env,
   * or FIRESTORE_ROOT), default `ksFlowDevices`.
   */
  firestoreRoot: string;
  pocketbasePort: number;
  pocketbaseUrl: string;
  /** How long one PocketBase call may take before it throws (default 30 s; set by tests only). */
  pocketbaseTimeoutMs?: number;
  idleMinutes: number;
  notifyThrottleSec: number;
  boardPort: number;
  /** The door's local port and its HTTPS port on the tailnet (docs/ks-flow-links-spec.md section 5, "Ports"). */
  doorPort: number;
  doorTailnetPort: number;
}

/**
 * Provider auto-selection. An explicit `db_provider` always wins (a line in the
 * data folder's .env, when there is one, over the environment: lib/envfile.ts). Otherwise we
 * pick `firestore` only when a real cloud project is configured, and fall back
 * to `pocketbase` — the zero-config local default (no GCP, no emulator, no
 * creds). Both the daemon and the board compute this from the SAME signals
 * (db_provider / firestore_mode / gcp_project_id) so they never disagree.
 */
function resolveDbProvider(
  mode: 'emulator' | 'cloud',
  gcpProjectId: string | undefined,
): string {
  const explicit = opt('db_provider') ?? process.env.DB_PROVIDER;
  if (explicit) return explicit;
  if (mode === 'cloud' && gcpProjectId) return 'firestore';
  return 'pocketbase';
}

let envFileLoaded = false;

export function loadConfig(): Config {
  // Pull in $CLAUDE_PLUGIN_DATA/.env once (the real environment wins, except
  // for the names that pick the store: there a line in .env wins, lib/envfile.ts).
  if (!envFileLoaded) {
    loadDataEnv(join(dataDir(), '.env'));
    envFileLoaded = true;
  }
  return configFromEnv();
}

/** The config from this process's environment as it stands (loadConfig loads .env into it first). */
export function configFromEnv(): Config {
  const mode = (opt('firestore_mode') ?? process.env.FIRESTORE_MODE ?? 'emulator') as
    | 'emulator'
    | 'cloud';
  const firestoreMode = mode === 'cloud' ? 'cloud' : 'emulator';
  // gcp_project_id (userConfig) with a raw-env fallback for manual runs
  const gcpProjectId = opt('gcp_project_id') ?? process.env.FIREBASE_PROJECT_ID;
  // Only the plugin option names the port the daemon starts PocketBase on (bootstrap puts it in the plist from the option alone); a raw POCKETBASE_PORT is not read, here or in the board.
  const pocketbasePort = num('pocketbase_port', 8090);
  return {
    projectPath: opt('project_path'),
    workflowUser: opt('workflow_user'),
    dbProvider: resolveDbProvider(firestoreMode, gcpProjectId),
    firestoreMode,
    gcpProjectId,
    firestoreClientEmail: opt('firestore_client_email') ?? process.env.FIREBASE_CLIENT_EMAIL,
    firestorePrivateKey: opt('firestore_private_key') ?? process.env.FIREBASE_PRIVATE_KEY,
    firestoreCredentials: opt('firestore_credentials') ?? process.env.FIRESTORE_CREDENTIALS,
    firestoreRoot: opt('firestore_root') ?? (process.env.FIRESTORE_ROOT || DEFAULT_FIRESTORE_ROOT),
    pocketbasePort,
    // An empty POCKETBASE_URL (a bare line in .env) is no URL: the server the daemon starts on pocketbasePort is the one to reach.
    // The board reads both the same way (web/lib/pbEndpoint.ts).
    pocketbaseUrl: process.env.POCKETBASE_URL || `http://127.0.0.1:${pocketbasePort}`,
    idleMinutes: num('idle_minutes', 30),
    notifyThrottleSec: num('notify_throttle_sec', 20),
    boardPort: num('board_port', 4317),
    doorPort: num('door_port', DEFAULT_DOOR_PORT),
    doorTailnetPort: num('door_tailnet_port', DEFAULT_TAILNET_PORT),
  };
}
