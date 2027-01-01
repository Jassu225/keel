// lib/boardConfig.ts — SERVER-only: resolves the board config at request time
// (no NEXT_PUBLIC build-baking) from the CLAUDE_PLUGIN_OPTION_* environment the
// CLI passes to `next start`, plus the projects this Mac follows
// (<dataDir>/tracked.json: there is no project.conf any more). Used by the root layout (which
// hands it to every page's shared data provider) and by app/page.tsx.
import type { BoardConfig } from './types';
import { loadDataEnv } from '@/lib/envfile';
import { expandHome } from '@/lib/ksconfig';
import { deviceId } from '@/lib/device';
import { storeOf } from '@/lib/storeMode';
import { readTrackedProjects } from '@/lib/trackedFile';
import { boardDataDir } from '@/lib/tryMode';
import { boardFiles } from './keel-home.mjs';

export { boardDataDir };

// Pull $CLAUDE_PLUGIN_DATA/.env into process.env (real env wins), so the
// board reads the same file the daemon does. Mirrors src/lib/envfile.ts.
export function loadBoardConfig(): BoardConfig {
  const dataDir = boardDataDir();
  loadDataEnv(boardFiles(dataDir).env);
  return {
    tracked: readTrackedProjects(dataDir),
    projectRootPath: process.env.KEEL_PROJECT_ROOT_PATH ? expandHome(process.env.KEEL_PROJECT_ROOT_PATH) : null,
    dataDir,
    storeMode: storeOf().storeMode,
    deviceId: deviceId(dataDir),
  };
}
