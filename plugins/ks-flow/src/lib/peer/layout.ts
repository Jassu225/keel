// lib/peer/layout.ts — where the link files live in the data folder, and the
// one way they are written.
//
// Every file of docs/ks-flow-links-spec.md section 3 is written as a temp file
// plus a rename, so a reader (the board, a CLI) sees the old file or the new
// one, never half of one. The names are here so the daemon side (net.ts,
// mirror.ts, away-queue.ts) and the read-only side (files.ts) agree.
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const LINKS_FILE = 'links.json';
export const DOOR_FILE = 'door.json';
export const PEERS_DIR = 'peers';
export const OUTBOX_DIR = 'peer-outbox';
export const FAILED_DIR = 'failed';
export const LINK_REQUEST_FILE = 'link-request.json';
export const LINK_RESULT_FILE = 'link-result.json';

/** The door's fixed local port and its fixed HTTPS port on the tailnet (spec section 5, "Ports"). */
export const DEFAULT_DOOR_PORT = 4327;
export const DEFAULT_TAILNET_PORT = 8460;

export const peersDir = (dataDir: string): string => join(dataDir, PEERS_DIR);
export const outboxDir = (dataDir: string): string => join(dataDir, OUTBOX_DIR);

let seq = 0;

/** Write JSON to `file` through a temp file in the same folder. Throws when it cannot. */
export function writeJsonAtomic(file: string, value: unknown, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${seq++}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode === undefined ? undefined : { mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
