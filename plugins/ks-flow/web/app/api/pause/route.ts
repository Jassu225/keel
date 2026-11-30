// /api/pause — pause / resume the stop-nudge for a session (server-side DB write).
//
// POST { sessionId, unitId?, paused: boolean }
//   paused=true  → write a `kind:'pause'` record (uid = `pause:<sessionId>`)
//   paused=false → delete it
// The daemon skips nudging paused sessions, and auto-deletes the pause record
// when the session resumes (so the badge returns to Active on its own).
// Pause records are reminders, so they live on the master device: on another
// device this is a call to it (`queued: true` while it is away).
import { NextResponse } from 'next/server';
import { writeFailure } from '@/lib/peerCalls';
import { deleteReminder, dropAnswer, getProjectId, upsertReminder, type WriteResult } from '@/lib/serverdb';
import { stamp } from '@/lib/personRows';
import type { ReminderDoc } from '@/lib/types';
import { readOnlyResponse } from '@/lib/readonly';

export const dynamic = 'force-dynamic';

const pauseUid = (sessionId: string): string => `pause:${sessionId}`;

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: { sessionId?: string; unitId?: string; paused?: boolean };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const sessionId = (body.sessionId ?? '').trim();
  if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });

  let queued = false;
  try {
    let r: WriteResult;
    if (body.paused) {
      // This process's stamping clock (section 37, item 6): a pause and its unpause keep their order.
      const at = stamp();
      const doc: ReminderDoc = {
        uid: pauseUid(sessionId),
        projectId: getProjectId(),
        kind: 'pause',
        sessionId,
        unitId: typeof body.unitId === 'string' ? body.unitId : undefined,
        pausedAt: at,
        createdAt: at,
        updatedAt: at,
      };
      r = await upsertReminder(doc);
    } else {
      r = await deleteReminder(pauseUid(sessionId));
    }
    if (r.dropped) {
      const a = dropAnswer(r.dropped, 'pause');
      return NextResponse.json(a.body, { status: a.status });
    }
    queued = r.queued;
  } catch (e) {
    const f = writeFailure(e, 'write failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
  return NextResponse.json({ ok: true, paused: !!body.paused, ...(queued ? { queued } : {}) });
}
