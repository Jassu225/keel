// /api/reminders — set / clear a per-card custom reminder (server-side DB write).
//
// POST   { unitId, dueAt? (ISO) | relative? ("30m"|"2h"|"1d"), note? } → create
// DELETE { uid } → remove
// The daemon polls the `reminders` collection and fires the notification.
// Reminders live on the master device (lib/serverdb.ts): on another device the
// write is a call to it, and while it is away the answer carries
// `queued: true` (the board shows the change at once; its daemon delivers it).
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { writeFailure } from '@/lib/peerCalls';
import { deleteReminder, dropAnswer, getProjectId, upsertReminder } from '@/lib/serverdb';
import { stamp } from '@/lib/personRows';
import type { ReminderDoc } from '@/lib/types';
import { readOnlyResponse } from '@/lib/readonly';

export const dynamic = 'force-dynamic';

function resolveDueAt(body: { dueAt?: string; relative?: string }): string | null {
  if (typeof body.dueAt === 'string' && body.dueAt) {
    const t = Date.parse(body.dueAt);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  if (typeof body.relative === 'string') {
    const m = body.relative.trim().match(/^(\d+)\s*([mhd])$/i);
    if (!m) return null;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit === 'm' ? n * 60_000 : unit === 'h' ? n * 3_600_000 : n * 86_400_000;
    return new Date(Date.now() + ms).toISOString();
  }
  return null;
}

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: { unitId?: string; dueAt?: string; relative?: string; note?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const unitId = (body.unitId ?? '').trim();
  if (!unitId) return NextResponse.json({ error: 'unitId is required' }, { status: 400 });
  const dueAt = resolveDueAt(body);
  if (!dueAt) {
    return NextResponse.json(
      { error: 'a valid dueAt (ISO) or relative ("30m" / "2h" / "1d") is required' },
      { status: 400 },
    );
  }
  const at = stamp();
  const doc: ReminderDoc = {
    uid: randomUUID(),
    projectId: getProjectId(),
    kind: 'custom',
    unitId,
    dueAt,
    note: typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined,
    lastFiredAt: null,
    cleared: false,
    createdAt: at,
    updatedAt: at, // a person's change: a merged take-over keeps the newer copy by it
  };
  let queued = false;
  try {
    const r = await upsertReminder(doc);
    if (r.dropped) {
      const a = dropAnswer(r.dropped, 'reminder');
      return NextResponse.json(a.body, { status: a.status });
    }
    queued = r.queued;
  } catch (e) {
    const f = writeFailure(e, 'write failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
  return NextResponse.json({ ok: true, reminder: doc, ...(queued ? { queued } : {}) });
}

export async function DELETE(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: { uid?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const uid = (body.uid ?? '').trim();
  if (!uid) return NextResponse.json({ error: 'uid is required' }, { status: 400 });
  let queued = false;
  try {
    const r = await deleteReminder(uid);
    if (r.dropped) {
      const a = dropAnswer(r.dropped, 'reminder');
      return NextResponse.json(a.body, { status: a.status });
    }
    queued = r.queued;
  } catch (e) {
    const f = writeFailure(e, 'delete failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
  return NextResponse.json({ ok: true, ...(queued ? { queued } : {}) });
}
