// GET /api/version — this device's version status, as its daemon published it
// (<dataDir>/version-status.json; src/lib/versioning.ts): its release and data
// format, the store's, whether it is behind, read-only, a dev build, and its
// last update. { status: null } before the daemon has written it.
// `board`: the keel-board version this board was built from, as `keel-board open`
// recorded it (.keel-board-version in the board's folder), else the plugin it was
// started from. `keel`: the keel plugin's version on this Mac (its live folder).
// `build`: this board's Next.js build id (.next/BUILD_ID): an open tab that
// sees it change reloads itself (lib/boardData.tsx), so an update never leaves
// a tab showing the old board.
// `instance`: this server process (pid and start time): it changes on every restart,
// even one that rebuilt nothing, so a page waiting for the board to come back after
// an update (components/UpdateCheck.tsx) knows it is a new process.
// `try`: this board runs in try mode (KEEL_TRY=1): the header shows a TRY chip.
// `devMode`: dev mode is on (bin/keel-board-dev; <dataDir>/dev-mode.json): { root, since }
// or null. The header shows DEV and hides "Check for updates".
// Polled by the shared header (lib/boardData.tsx) for the version
// banner and the version next to the keel-board name.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { readVersionStatus } from '@/lib/readonly';
import { liveRoot, rootContext } from '@/lib/ksroot';
import { isTry } from '@/lib/tryMode';
import { boardDataDir } from '@/lib/boardConfig';
import { readDevMode } from '@/lib/devMode';

export const dynamic = 'force-dynamic';

function boardVersion(): string | null {
  try {
    const v = readFileSync(join(process.cwd(), '.keel-board-version'), 'utf8').trim();
    if (v) return v;
  } catch {
    /* a board built before the file existed */
  }
  const root = process.env.KEEL_BOARD_PLUGIN_ROOT;
  if (!root) return null;
  try {
    return (JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/** This board's build id: a new one on every build (an update rebuilds the board). */
function buildId(): string | null {
  try {
    return readFileSync(join(process.cwd(), '.next', 'BUILD_ID'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** The keel plugin's version on this Mac (its live folder: what the Keel commands and new sessions run). */
function ksVersion(): string | null {
  const root = liveRoot('keel', rootContext());
  if (!root) return null;
  try {
    return (JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/** This server process: its pid and the second it started, worked out once (a restart gives another pid or another second). */
const INSTANCE = `${process.pid}-${Math.round(Date.now() / 1000 - process.uptime())}`;

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    status: readVersionStatus(),
    board: boardVersion(),
    keel: ksVersion(),
    build: buildId(),
    instance: INSTANCE,
    try: isTry(),
    devMode: readDevMode(boardDataDir()),
  });
}
