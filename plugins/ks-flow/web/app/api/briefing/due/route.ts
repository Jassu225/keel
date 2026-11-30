// POST /api/briefing/due — the person changes an item's due time.
//
// Body: { uid, dueAt (ISO), reason? } → { ok, item }
// Writes dueAt, dueSetByYou: true and a dueHistory entry by 'you' (a later due
// time counts as a push: derived from the history, lib/personRows.ts
// pushedCountOf; lib/briefingActions.ts). Refuses an archived item.
// On a device that is not the master the read and the write are calls to the
// master device; while it is away the write waits (`queued: true`).
import { NextResponse } from 'next/server';
import { DUE_FIELDS, applyDue, itemPatch } from '@/lib/briefingActions';
import { writeFailure } from '@/lib/peerCalls';
import { dropAnswer, getBriefingItems, hiddenAnswer, putBriefingItem } from '@/lib/serverdb';
import { stamp } from '@/lib/personRows';
import { readOnlyResponse } from '@/lib/readonly';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: { uid?: string; dueAt?: string; reason?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const uid = (body.uid ?? '').trim();
  if (!uid) return NextResponse.json({ error: 'uid is required' }, { status: 400 });
  const t = typeof body.dueAt === 'string' ? Date.parse(body.dueAt) : NaN;
  if (!Number.isFinite(t)) return NextResponse.json({ error: 'a valid dueAt (ISO) is required' }, { status: 400 });
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;

  try {
    // Read right before the write (only the pure applyDue in between); only the
    // due fields that changed are sent, each with its time (a run's own fields keep theirs).
    const [item] = await getBriefingItems([uid]);
    if (!item) return NextResponse.json({ error: 'no such item' }, { status: 404 });
    if (item.status !== 'open') return NextResponse.json({ error: 'the item is archived' }, { status: 409 });
    const next = applyDue(item, new Date(t).toISOString(), reason, new Date(stamp()));
    const { queued, dropped, hidden } = await putBriefingItem(uid, itemPatch(item, next, DUE_FIELDS));
    if (dropped) {
      const a = dropAnswer(dropped, 'item');
      return NextResponse.json(a.body, { status: a.status });
    }
    // Stored, but the item is not visible after it (deleted on the master meanwhile): not found for the person.
    if (hidden) {
      const a = hiddenAnswer('item');
      return NextResponse.json(a.body, { status: a.status });
    }
    return NextResponse.json({ ok: true, item: next, ...(queued ? { queued } : {}) });
  } catch (e) {
    const f = writeFailure(e, 'write failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
}
