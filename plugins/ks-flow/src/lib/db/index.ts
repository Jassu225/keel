// lib/db/index.ts — factory: selects a provider by config (db_provider).
// Adding a provider = implement the two interfaces in providers/<name>.ts and
// register it here; nothing else in the codebase changes.
import { dataDir, loadConfig, type Config } from '../config.js';
import { copyBlock, gatedProvider } from '../copy-gate.js';
import { createFirestoreProvider, type FirestoreProviderOptions } from './providers/firestore.js';
import { createMemoryProvider } from './providers/memory.js';
import { createPocketbaseProvider } from './providers/pocketbase.js';
import type { DbProvider } from './types.js';

/**
 * The store this device uses. On Firestore that is this device's own part of
 * the database (lib/db/rooted.ts); `o.deviceId` names the device (default: the
 * id the board and the CLIs resolve).
 */
export function createProvider(cfg: Config = loadConfig(), o: Pick<FirestoreProviderOptions, 'deviceId'> = {}): DbProvider {
  // Debug/dry-run: capture writes in memory, no transport.
  if (process.env.KS_FLOW_DRYRUN === '1') return createMemoryProvider();
  switch (cfg.dbProvider) {
    case 'pocketbase':
      // While a store switch moves this Mac's rows in (store-copy.json says copying), nothing else writes (lib/copy-gate.ts).
      return gatedProvider(createPocketbaseProvider(cfg), () => copyBlock(dataDir()));
    case 'firestore':
      return createFirestoreProvider(cfg, { deviceId: o.deviceId });
    case 'file':
    case 'sqlite':
      throw new Error(
        `db_provider="${cfg.dbProvider}" is a documented future slot, not implemented. Use "pocketbase" (default) or "firestore".`,
      );
    default:
      throw new Error(`Unknown db_provider: "${cfg.dbProvider}"`);
  }
}

export * from './types.js';
