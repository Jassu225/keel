// POST /api/plugins/sync { projectId, deviceId } — "Try again" on Settings → Plugins: asks that Mac's daemon
// (this one's too) to apply the project's shared plugin list now, with the fixed message-board command
// `sync-plugins` (src/lib/device-commands.ts; Firestore only). Nothing of the request reaches a shell.
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { deviceId as thisDeviceId } from '@/lib/device';
import { isProjectId } from '@/lib/projects';
import { addDeviceCommandDoc, getDeviceDoc, queuedWriteRefusal } from '@/lib/serverdb';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  const b = ((await req.json().catch(() => null)) ?? {}) as { projectId?: unknown; deviceId?: unknown };
  if (!isProjectId(b.projectId)) return NextResponse.json({ error: 'projectId is required' }, { status: 400 });
  if (typeof b.deviceId !== 'string' || !b.deviceId || b.deviceId.length > 128) return NextResponse.json({ error: 'deviceId is required' }, { status: 400 });
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  try {
    const target = await getDeviceDoc(b.deviceId);
    if (!target || target.forgotten) return NextResponse.json({ error: 'that device is not on the board' }, { status: 404 });
    const uid = randomUUID();
    await addDeviceCommandDoc({
      uid,
      to: b.deviceId,
      from: { deviceId: thisDeviceId(boardDataDir()), by: 'board' },
      command: 'sync-plugins',
      args: { project: b.projectId as string },
      note: 'Try again on Settings → Plugins',
      createdAt: new Date().toISOString(),
      status: 'queued',
    });
    return NextResponse.json({ ok: true, uid });
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'the store did not answer' }, { status: 502 });
  }
}
