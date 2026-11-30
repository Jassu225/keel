// POST /api/briefing/archive — the person archives one item or several (a
// card's "Archive all…"). The only archive path there is: the master's CLI
// has none, and nothing archives on its own.
//
// Body: { uids: string[] (or uid), resolution: 'done'|'not-mine'|'wont-do', note? }
// → { ok, archived: string[], skipped: string[], queued? } (skipped: missing or already archived)
// Briefing items live on the master device (lib/serverdb.ts): on another device
// each read and write is a call to it; while it is away the items come from its
// last copy and the writes wait (`queued: true`), shown here at once.
import { NextResponse } from 'next/server';
import { ARCHIVE_FIELDS, RESOLUTIONS, applyArchive, itemPatch } from '@/lib/briefingActions';
import { writeFailure } from '@/lib/peerCalls';
import { dropAnswer, getBriefingItems, hiddenAnswer, putBriefingItem } from '@/lib/serverdb';
import { stamp } from '@/lib/personRows';
import type { Resolution } from '@/lib/types';
import { readOnlyResponse } from '@/lib/readonly';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: { uid?: string; uids?: string[]; resolution?: string; note?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const uids = [...new Set([...(Array.isArray(body.uids) ? body.uids : []), ...(body.uid ? [body.uid] : [])])]
    .filter((u): u is string => typeof u === 'string' && u.trim() !== '')
    .map((u) => u.trim());
  if (uids.length === 0) return NextResponse.json({ error: 'uids is required' }, { status: 400 });
  const resolution = body.resolution as Resolution;
  if (!RESOLUTIONS.includes(resolution)) {
    return NextResponse.json({ error: `resolution must be one of ${RESOLUTIONS.join(', ')}` }, { status: 400 });
  }
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 2000) : null;

  try {
    const items = await getBriefingItems(uids);
    const now = new Date(stamp());
    const archived: string[] = [];
    let queued = false;
    for (const item of items) {
      if (item.status !== 'open') continue;
      // Re-read each item right before its write; only the archive's fields are
      // sent, each with its time, so a run's text or evidence keeps its own.
      const [fresh] = await getBriefingItems([item.uid]);
      if (!fresh || fresh.status !== 'open') continue;
      const r = await putBriefingItem(fresh.uid, itemPatch(fresh, applyArchive(fresh, resolution, note, now), ARCHIVE_FIELDS));
      // The master dropped it (section 35, E): one item alone answers with the reason; of several, it is skipped.
      if (r.dropped) {
        if (uids.length === 1) {
          const a = dropAnswer(r.dropped, 'item');
          return NextResponse.json(a.body, { status: a.status });
        }
        continue;
      }
      // Stored, but the item is not visible after it (deleted on the master meanwhile): not found, or skipped of several.
      if (r.hidden) {
        if (uids.length === 1) {
          const a = hiddenAnswer('item');
          return NextResponse.json(a.body, { status: a.status });
        }
        continue;
      }
      if (r.queued) queued = true;
      archived.push(item.uid);
    }
    return NextResponse.json({ ok: true, archived, skipped: uids.filter((u) => !archived.includes(u)), ...(queued ? { queued } : {}) });
  } catch (e) {
    const f = writeFailure(e, 'write failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
}
