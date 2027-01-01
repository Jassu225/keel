// lib/db/index.ts — the store the daemon and the CLIs use. There is one: Firestore
// (providers/firestore.ts), in the cloud or on this Mac (lib/localstore.ts).
import { loadConfig, type Config } from '../config.js';
import { createFirestoreProvider } from './providers/firestore.js';
import { createMemoryProvider } from './providers/memory.js';
import type { DbProvider } from './types.js';

export function createProvider(cfg: Config = loadConfig()): DbProvider {
  // Debug/dry-run: capture writes in memory, no transport.
  return process.env.KEEL_BOARD_DRYRUN === '1' ? createMemoryProvider() : createFirestoreProvider(cfg);
}

export * from './types.js';
