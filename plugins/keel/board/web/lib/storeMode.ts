// lib/storeMode.ts — where the store is, as the daemon decides it. Twin of
// storeMode() in src/lib/config.ts and localProject() in src/lib/localstore.ts
// (web can't import src; test/storeMode.spec.ts compares them).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boardDataDir, isTry, tryStorePort } from './tryMode';

export type StoreMode = 'local' | 'cloud';

type Env = Record<string, string | undefined>;

/** The store this board's environment names (the data folder's .env loaded before). */
export function storeOf(env: Env = process.env): { storeMode: StoreMode; storePort: number; gcpProjectId: string } {
  const project = env.CLAUDE_PLUGIN_OPTION_gcp_project_id || env.FIREBASE_PROJECT_ID;
  const mode = storeMode({
    provider: env.CLAUDE_PLUGIN_OPTION_db_provider || env.DB_PROVIDER,
    mode: env.CLAUDE_PLUGIN_OPTION_firestore_mode || env.FIRESTORE_MODE,
    project,
    tryMode: isTry(env),
  });
  const port = Number(env.CLAUDE_PLUGIN_OPTION_store_port || NaN);
  return { storeMode: mode, storePort: tryStorePort(env) ?? (Number.isFinite(port) ? port : 8090), gcpProjectId: mode === 'local' ? localProject(boardDataDir(env)) : (project ?? '') };
}

/** The id the local store's data is under: a secret the daemon made (never sent to the browser); '' before its first start. */
function localProject(dataDir: string): string {
  try {
    return readFileSync(join(dataDir, 'store', 'project-id'), 'utf8').trim();
  } catch {
    return '';
  }
}

export function storeMode(v: { provider?: string; mode?: string; project?: string; tryMode?: boolean }): StoreMode {
  if (v.tryMode || v.provider === 'local' || v.provider === 'pocketbase') return 'local';
  return v.mode === 'cloud' && (v.project || v.provider === 'firestore') ? 'cloud' : 'local';
}
