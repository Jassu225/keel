// lib/devMode.ts — dev mode as the board server sees it (bin/keel-board-dev on):
// the daemon and board run from a clone named in <dataDir>/dev-mode.json, on the
// real data folder and store (src/lib/build-info.ts readDevMode is the daemon's
// copy; web can't import src/). While it is on the board hides "Check for
// updates" and its routes refuse: an update would put the installed copy back.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEV_MODE_FILE = 'dev-mode.json';

export interface DevMode {
  /** The clone the daemon and board run from. */
  root: string;
  since: string | null;
}

/** Dev mode's marker in `dataDir`, or null when dev mode is off, the file is unreadable, or its clone has no
 * bin/keel-board (moved or deleted: bin/keel-board and bootstrap.sh ignore such a marker too). */
export function readDevMode(dataDir: string): DevMode | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, DEV_MODE_FILE), 'utf8')) as { root?: unknown; since?: unknown };
    if (typeof j.root !== 'string' || !j.root || !existsSync(join(j.root, 'bin', 'keel-board'))) return null;
    return { root: j.root, since: typeof j.since === 'string' ? j.since : null };
  } catch {
    return null;
  }
}

export const DEV_MODE_UPDATE_REFUSED =
  'keel-board is in dev mode (it runs from a clone): no update check or update until `keel-board-dev off`.';
