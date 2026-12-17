// lib/boardConfig.ts — SERVER-only: resolves the board config at request time
// (no NEXT_PUBLIC build-baking) from the CLAUDE_PLUGIN_OPTION_* environment the
// CLI passes to `next start`, plus the projects this Mac follows
// (<dataDir>/tracked.json: there is no project.conf any more). Used by the root layout (which
// hands it to every page's shared data provider) and by app/page.tsx.
import type { BoardConfig } from './types';
import { loadDataEnv } from '@/lib/envfile';
import { expandHome } from '@/lib/ksconfig';
import { deviceId } from '@/lib/device';
import { pocketbaseUrl } from '@/lib/pbEndpoint';
import { readTrackedProjects } from '@/lib/trackedFile';
import { boardDataDir } from '@/lib/tryMode';
import { boardFiles } from './keel-home.mjs';

export { boardDataDir };

// Pull $CLAUDE_PLUGIN_DATA/.env into process.env (real env wins), so the
// board reads the same file the daemon does. Mirrors src/lib/envfile.ts.
export function loadBoardConfig(): BoardConfig {
  const dataDir = boardDataDir();
  loadDataEnv(boardFiles(dataDir).env);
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
    tracked: readTrackedProjects(dataDir),
    projectRootPath: process.env.KEEL_PROJECT_ROOT_PATH ? expandHome(process.env.KEEL_PROJECT_ROOT_PATH) : null,
    dataDir,
    dbProvider,
    firestoreMode: mode === 'cloud' ? 'cloud' : 'emulator',
    gcpProjectId,
    pocketbaseUrl: pocketbaseUrl(),
    deviceId: deviceId(dataDir),
  };
}
