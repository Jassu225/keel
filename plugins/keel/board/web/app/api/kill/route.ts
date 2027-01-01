// POST /api/kill — stop the always-on daemon and its store child from the
// board. The browser can't signal processes, so this runs server-side in the
// Next process (started by `keel board open`, runs as the user).
//
// The daemon is a launchd KeepAlive agent, so a plain kill would be respawned —
// the real stop is `launchctl bootout`, which sends SIGTERM and unloads it. The
// daemon's SIGTERM handler stops this Mac's own store; we also pkill any orphan
// as a belt-and-suspenders in case the daemon was SIGKILLed. Nothing is
// destroyed: the store's folder and checkpoints.json persist, so the next daemon start (next
// Claude session, or `keel board install-daemon`) resumes and re-backfills.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { storeOf } from '@/lib/storeMode';
import { launchdLabel, storeMatch } from '@/lib/tryMode';

const pexec = promisify(execFile);
// Try mode (KEEL_TRY=1) stops its own job and its own store only; the live board stops only the live ones.
const LABEL = launchdLabel();

export const dynamic = 'force-dynamic';

export async function POST(): Promise<NextResponse> {
  const uid = process.getuid?.() ?? 0;
  const result: Record<string, string> = {};

  // 1. Stop the launchd daemon (cascades a SIGTERM → its store child stops).
  try {
    await pexec('launchctl', ['bootout', `gui/${uid}/${LABEL}`]);
    result.daemon = 'stopped';
  } catch (e) {
    const msg = String((e as { stderr?: string; message?: string })?.stderr ?? (e as Error)?.message ?? e);
    // bootout exits non-zero when the agent is already unloaded.
    result.daemon = /no such process|could not find|not find/i.test(msg)
      ? 'already stopped'
      : `error: ${msg.trim()}`;
  }

  // 2. Kill any orphaned local store (no-op if the daemon already did, or
  //    when the store is a shared Firestore and none runs: reported as 'none running').
  try {
    // Only THIS setup's server: its port and its data folder (the try board never matches the live store, nor the live board the try one).
    await pexec('pkill', ['-f', storeMatch(storeOf().storePort, boardDataDir())]);
    result.store = 'stopped';
  } catch {
    result.store = 'none running';
  }

  return NextResponse.json({ ok: true, ...result });
}
