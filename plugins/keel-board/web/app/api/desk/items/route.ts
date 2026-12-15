// /api/desk/items — typed Desk items (Briefing items with no Slack source).
//
// POST  { projectId, text, dueAt?|relative? } → create one: key `typed:<uuid>`;
//       with a due an `ask` (dueSetByYou), without one an `fyi` (Worth knowing,
//       never past warm). projectId must be a known project.
// PATCH { uid, text }                         → edit a typed item's text (its due
//       goes through /api/briefing/due); refused for an item that has a Slack source.
//
// Slack items stay as the master wrote them; archiving and due changes use
// /api/briefing/archive and /api/briefing/due.
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { applyTypedText, buildTypedItem, isTyped, resolveDueAt } from '@/lib/desk';
import { deskProjectOf } from '@/lib/deskProject';
import { withDeskRefs } from '@/lib/deskRefs';
import { createBriefingItem, getBriefingItems, putBriefingItem, queuedWriteRefusal } from '@/lib/serverdb';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  // 409 while behind the store's data format or waiting for the move; queued while the daemon starts (lib/serverdb.ts queuedWriteRefusal).
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let body: { projectId?: unknown; text?: unknown; dueAt?: unknown; relative?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const project = await deskProjectOf(body.projectId);
  if ('error' in project) return NextResponse.json({ error: project.error }, { status: 400 });
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return NextResponse.json({ error: 'text is required' }, { status: 400 });
  const now = new Date();
  const due = resolveDueAt(body, now);
  if (due === null) {
    return NextResponse.json({ error: 'a valid dueAt (ISO) or relative ("30m" / "2h" / "1d") is required' }, { status: 400 });
  }
  // Its Desk reference (KS-D7) is given as it is written.
  const item = await withDeskRefs(buildTypedItem({ projectId: project.projectId, text, dueAt: due, uuid: randomUUID(), now }), project.row);
  try {
    await createBriefingItem(item);
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'write failed' }, { status: 500 });
  }
  return NextResponse.json({ ok: true, item });
}

export async function PATCH(req: Request): Promise<NextResponse> {
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let body: { uid?: unknown; text?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
  if (!uid) return NextResponse.json({ error: 'uid is required' }, { status: 400 });
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) return NextResponse.json({ error: 'text is required' }, { status: 400 });
  try {
    const [item] = await getBriefingItems([uid]);
    if (!item) return NextResponse.json({ error: 'no such item' }, { status: 404 });
    if (!isTyped(item)) return NextResponse.json({ error: 'only typed items can be edited' }, { status: 409 });
    if (item.status !== 'open') return NextResponse.json({ error: 'the item is archived' }, { status: 409 });
    const next = applyTypedText(item, text, new Date());
    await putBriefingItem(next);
    return NextResponse.json({ ok: true, item: next });
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'write failed' }, { status: 500 });
  }
}
