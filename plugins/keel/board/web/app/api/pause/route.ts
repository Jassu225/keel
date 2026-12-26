// /api/pause — pause / resume the stop-nudge for a session (server-side DB write).
//
// POST { sessionId, unitId?, projectId (when pausing), paused: boolean }
//   paused=true  → write a `kind:'pause'` record (uid = `pause:<sessionId>`)
//   paused=false → delete it
// The daemon skips nudging paused sessions, and auto-deletes the pause record
// when the session resumes (so the badge returns to Active on its own).
import { NextResponse } from 'next/server';
import { deleteReminder, upsertReminder, queuedWriteRefusal } from '@/lib/serverdb';
import { isProjectId } from '@/lib/projects';
import type { ReminderDoc } from '@/lib/types';

export const dynamic = 'force-dynamic';

const pauseUid = (sessionId: string): string => `pause:${sessionId}`;

export async function POST(req: Request): Promise<NextResponse> {
  // 409 while behind the store's data format or waiting for the move; queued while the daemon starts (lib/serverdb.ts queuedWriteRefusal).
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let body: { sessionId?: string; unitId?: string; projectId?: string; paused?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const sessionId = (body.sessionId ?? '').trim();
  if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });

  try {
    if (body.paused) {
      const projectId = (body.projectId ?? '').trim();
      if (!isProjectId(projectId)) return NextResponse.json({ error: 'projectId is required (the card\'s project)' }, { status: 400 });
      const doc: ReminderDoc = {
        uid: pauseUid(sessionId),
        projectId,
        kind: 'pause',
        sessionId,
        unitId: typeof body.unitId === 'string' ? body.unitId : undefined,
        pausedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      };
      await upsertReminder(doc);
    } else {
      await deleteReminder(pauseUid(sessionId));
    }
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'write failed' }, { status: 500 });
  }
  return NextResponse.json({ ok: true, paused: !!body.paused });
}
