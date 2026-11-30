// lib/move-pocketbase.ts — the PocketBase server a store move starts for itself
// (lib/store-switch.ts; src/store-switch.ts gives the real program). ks-flow is
// stopped while a Mac moves, so when the move needs PocketBase (the store it
// leaves, or the one it moves to) and none answers, it starts one, on the same
// port and data folder ks-flow's own uses. Before it starts it, it refreshes the
// migrations from the plugin, always, the way bootstrap.sh does: a server with
// older migrations would lack a collection the move writes (device_commands),
// and the move would back out every time.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

/** Replace `to` by a fresh copy of the plugin's migrations (`from`). Throws a sentence when the plugin's are not found. */
export function refreshMigrations(from: string | null, to: string): void {
  if (!from || !existsSync(from)) throw new Error('the PocketBase migrations of the plugin were not found');
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true });
}

export interface OwnServer {
  stop(): void;
  pid(): number | undefined;
}

/**
 * PocketBase at `url` for a move: the server that answers there (ks-flow's own,
 * while it runs), or one started for the move with fresh migrations. `started`
 * is null when one answered already. Throws a sentence when the program is not
 * on this Mac, or the address is not this Mac's own PocketBase port.
 */
export async function pocketbaseForMove(o: {
  url: string;
  port: number;
  up(url: string): Promise<boolean>;
  /** null when the program is there; else the sentence that says where to get it. */
  programMissing(): string | null;
  migrations: { from: string | null; to: string };
  start(port: number): Promise<OwnServer>;
}): Promise<{ started: OwnServer | null }> {
  if (await o.up(o.url)) return { started: null };
  const u = new URL(o.url);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port) !== o.port) throw new Error(`PocketBase does not answer at ${o.url}`);
  const missing = o.programMissing();
  if (missing) throw new Error(missing);
  refreshMigrations(o.migrations.from, o.migrations.to);
  return { started: await o.start(o.port) };
}
