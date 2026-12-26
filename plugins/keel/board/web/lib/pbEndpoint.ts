// lib/pbEndpoint.ts — where the board reaches PocketBase: the daemon's reading
// (src/lib/config.ts configFromEnv), so both reach the one server the daemon
// starts. The daemon starts PocketBase on the port of the plugin option
// `pocketbase_port` (bootstrap carries only that option into the launchd plist;
// no process reads a raw POCKETBASE_PORT): an option that is empty or not a
// number is port 8090. POCKETBASE_URL is used when it is not empty (an empty
// line in .env is no URL); else http://127.0.0.1:<that port>.

import { tryPocketbasePort } from './tryMode';

type Env = Record<string, string | undefined>;

/** The port the daemon starts PocketBase on (config.ts `num('pocketbase_port', 8090)`). */
export function pocketbasePort(env: Env = process.env): number {
  // Try mode (KEEL_TRY=1): always its own PocketBase (8091), whatever the plugin option says.
  const forced = tryPocketbasePort(env);
  if (forced !== null) return forced;
  const v = env.CLAUDE_PLUGIN_OPTION_pocketbase_port;
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : 8090;
}

/** The URL of the daemon's PocketBase (config.ts `pocketbaseUrl`). */
export function pocketbaseUrl(env: Env = process.env): string {
  // Try mode never reads POCKETBASE_URL (src/lib/config.ts does the same).
  if (tryPocketbasePort(env) !== null) return `http://127.0.0.1:${pocketbasePort(env)}`;
  return env.POCKETBASE_URL || `http://127.0.0.1:${pocketbasePort(env)}`;
}
