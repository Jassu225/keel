// GET /api/briefing/master?project=<id> — is the project's master session up?
// On the master device (and on PocketBase, or before the device backfill): from
// <dataDir>/master/<id>/session.json + heartbeat.json and a live check of its
// pid (lib/masterFiles.ts). On another device: from the status the master
// device's daemon publishes to devices/{master}.masters[id], as this device's
// daemon keeps it in devices.json (its devices listener), with `device` saying
// where the master runs and whether that device is offline (no heartbeat for
// 5 min). A project with no master device answers state "none". `stopped` is
// set while the project's master is stopped from the board. Polled by the
// shared header every 15 s: it reads only local files, never the store.
// 400 without a project id.
import { NextResponse } from 'next/server';
import { masterStatus, masterStatusAnywhere } from '@/lib/masterFiles';
import { isProjectId } from '@/lib/projects';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<NextResponse> {
  const projectId = new URL(req.url).searchParams.get('project');
  if (!isProjectId(projectId)) return NextResponse.json({ error: 'project must be a project id' }, { status: 400 });
  try {
    return NextResponse.json(await masterStatusAnywhere(projectId));
  } catch (e) {
    // An unreadable file: this device's master files are still the best answer.
    console.error('[keel-board] master status: daemon files not readable, using the master files:', (e as Error)?.message ?? e);
    return NextResponse.json(masterStatus(projectId));
  }
}
