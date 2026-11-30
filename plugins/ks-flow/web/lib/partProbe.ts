// lib/partProbe.ts — SERVER-only: the board's look at this device's part of a
// Firestore store when store-copy.json does not exist (lib/readonly.ts
// `copyHoldFor`; the daemon's twin is src/lib/copy-gate.ts `copyHold`). Kept out
// of readonly.ts (which the store code imports) and loaded when needed.
import { copyHoldFor } from './readonly';
import { adminFirestore, projectPath, serverConfig } from './serverdb';

/** Why a board write into this device's Firestore part is held for want of `meta/port`, or null (PocketBase: never). */
export async function partCopyHold(dataDir: string): Promise<string | null> {
  const cfg = serverConfig();
  return copyHoldFor({
    dataDir,
    firestore: cfg.dbProvider === 'firestore',
    probe: async () => (await (await adminFirestore(cfg)).doc(projectPath(cfg, 'meta/port')).get()).exists,
  });
}
