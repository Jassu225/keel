// lib/boardConfig.ts — SERVER-only: resolves the board config at request time
// (no NEXT_PUBLIC build-baking) from project.conf + the CLAUDE_PLUGIN_OPTION_*
// environment the CLI passes to `next start`. Used by the root layout (which
// hands it to every page's shared data provider) and by app/page.tsx.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BoardConfig } from './types';
import { loadDataEnv } from '@/lib/envfile';
import { deviceId } from '@/lib/device';
import { pocketbaseUrl } from '@/lib/pbEndpoint';

/** The data dir this board reads. The launcher (bin/ks-flow open) pins
 * CLAUDE_PLUGIN_DATA to the derived dir; KS_FLOW_DATA overrides. See
 * src/lib/datadir.mjs (shared source of truth). */
export function boardDataDir(): string {
  return (
    process.env.KS_FLOW_DATA ||
    process.env.CLAUDE_PLUGIN_DATA ||
    join(homedir(), '.claude', 'plugins', 'data', 'ks-flow-karmasuite')
  );
}

// Pull $CLAUDE_PLUGIN_DATA/.env into process.env (the real environment wins,
// except for the names that pick the store: there a line in .env wins), so the
// board reads the same file, and the same store, as the daemon. Mirrors
// src/lib/envfile.ts.
export function loadBoardConfig(): BoardConfig {
  const dataDir = boardDataDir();
  loadDataEnv(join(dataDir, '.env'));
  let projectId = '';
  let projectPath = '';
  try {
    const conf = JSON.parse(readFileSync(join(dataDir, 'project.conf'), 'utf8'));
    projectId = conf.projectId ?? '';
    projectPath = conf.projectPath ?? '';
  } catch {
    /* project.conf not written yet */
  }
  const mode =
    (process.env.CLAUDE_PLUGIN_OPTION_firestore_mode as 'emulator' | 'cloud') ||
    (process.env.FIRESTORE_MODE as 'emulator' | 'cloud') ||
    'emulator';
  const rawGcp =
    process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id || process.env.FIREBASE_PROJECT_ID;
  const gcpProjectId = rawGcp || 'ks-flow-emulator';

  // Provider auto-selection — MUST match src/lib/config.ts resolveDbProvider so
  // the board reads from whatever the daemon is writing to.
  const explicitProvider =
    process.env.CLAUDE_PLUGIN_OPTION_db_provider || process.env.DB_PROVIDER;
  const dbProvider: 'pocketbase' | 'firestore' =
    explicitProvider === 'firestore' || explicitProvider === 'pocketbase'
      ? explicitProvider
      : mode === 'cloud' && rawGcp
        ? 'firestore'
        : 'pocketbase';

  return {
    projectId,
    projectPath,
    dataDir,
    dbProvider,
    firestoreMode: mode === 'cloud' ? 'cloud' : 'emulator',
    gcpProjectId,
    pocketbaseUrl: pocketbaseUrl(),
    deviceId: deviceId(dataDir),
  };
}
