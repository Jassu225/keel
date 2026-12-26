// POST /api/update/run — the toolbar's "Update now": runs `keel board update` on
// this Mac and STREAMS its output as NDJSON (the same lines as the backup
// stream: {type:'stdout'|'stderr', data} … {type:'exit', code}), for the board's
// bottom-right log panel.
//
// Where board/ changed, the update restarts this board at its end, so the stream just stops
// (the process serving it is gone, no `exit` line): the page then says "Board
// restarting…", polls until the board answers with a new build id and reloads
// (components/UpdateCheck.tsx). The command runs detached, writing to
// <dataDir>/update-run.log, so the restart does not kill it halfway
// (lib/detachedStream.ts). One at a time (409 while a previous run lives).
// Not gated by the read-only mode: an update is what ends it.
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { pidAlive, streamDetached } from '@/lib/detachedStream';
import { DEV_MODE_UPDATE_REFUSED, readDevMode } from '@/lib/devMode';
import { SHELL, shellArgs, updateEnv } from '@/lib/shellrun';

export const dynamic = 'force-dynamic';

const TIMEOUT_MS = 30 * 60_000;
let running: number | undefined;

export async function POST(): Promise<Response> {
  // Dev mode (bin/keel-board-dev): an update would put the installed copy back.
  if (readDevMode(boardDataDir())) return NextResponse.json({ error: DEV_MODE_UPDATE_REFUSED }, { status: 409 });
  if (pidAlive(running)) {
    return NextResponse.json({ error: 'An update is already running: wait for it to finish.' }, { status: 409 });
  }
  const { response, pid } = streamDetached({
    command: SHELL,
    args: shellArgs('echo "$ keel board update"; keel board update 2>&1'),
    logFile: join(boardDataDir(), 'update-run.log'),
    // Not the board's own NODE_ENV=production (npm would skip devDependencies and the rebuild fail), port or old plugin root.
    env: { ...updateEnv(), KEEL_BOARD_NO_BROWSER: '1' },
    timeoutMs: TIMEOUT_MS,
  });
  running = pid;
  return response;
}
