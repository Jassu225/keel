// /api/notes — standalone Notes-page entries (reminders collection, kind:'note').
//
// GET                                              → all note rows for the project
// POST   { section, text, dueAt?|relative? }       → create a note (+ optional reminder)
// PATCH  { uid, text?, dueAt?|relative?, clearDue?, cleared?, done? } → edit a note (only the changed
//        fields are sent, as a patch: two Macs editing different fields of one note both land)
// DELETE { uid }                                   → remove a note
//
// A note's reminder (dueAt) is fired by the daemon's reminder ticker — at due,
// then re-nagged once a day until `cleared` (same path as kind:'custom').
// Notes live on the master device (lib/serverdb.ts): on another device GET
// reads its last copy from the link and a write is a call to it; while it is
// away the answer carries `queued: true` and the note shows here at once.
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { writeFailure } from '@/lib/peerCalls';
import { deleteReminder, dropAnswer, getProjectId, hiddenAnswer, listReminders, patchReminder, personTarget, upsertReminder } from '@/lib/serverdb';
import { stamp } from '@/lib/personRows';
import type { ReminderDoc } from '@/lib/types';
import { readOnlyResponse, takeoverBlock } from '@/lib/readonly';

export const dynamic = 'force-dynamic';

type Section = 'generic' | 'slack' | 'linear';

// dueAt from an absolute ISO string OR a relative "30m" / "2h" / "1d".
// Returns undefined when neither supplied, null when supplied-but-invalid.
function resolveDueAt(body: { dueAt?: string; relative?: string }): string | null | undefined {
  if (typeof body.dueAt === 'string' && body.dueAt) {
    const t = Date.parse(body.dueAt);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  if (typeof body.relative === 'string' && body.relative.trim()) {
    const m = body.relative.trim().match(/^(\d+)\s*([mhd])$/i);
    if (!m) return null;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit === 'm' ? n * 60_000 : unit === 'h' ? n * 3_600_000 : n * 86_400_000;
    return new Date(Date.now() + ms).toISOString();
  }
  return undefined;
}

// GET /api/notes          → active notes (not cleared, not done)
// GET /api/notes?trash=1   → soft-deleted notes (cleared === true), for the Trash view
// GET /api/notes?archive=1 → completed notes (done === true), for the Archive view
export async function GET(req: Request): Promise<NextResponse> {
  const params = new URL(req.url).searchParams;
  const trash = params.get('trash') === '1';
  const archive = params.get('archive') === '1';
  try {
    const all = await listReminders();
    const notes = all.filter((r) => {
      if (r.kind !== 'note') return false;
      if (trash) return r.cleared === true;
      if (archive) return r.done === true && !r.cleared;
      return !r.cleared && !r.done;
    });
    // This device is the master and still takes the notes over from the old one: the page shows one line.
    const takingOver = takeoverBlock(personTarget().self);
    return NextResponse.json({ notes, ...(takingOver ? { takingOver } : {}) });
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'read failed' }, { status: 500 });
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: {
    section?: string;
    workType?: string;
    text?: string;
    dueAt?: string;
    relative?: string;
    sourceUrl?: string;
    sourceDate?: string;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const section = (body.section ?? 'generic') as Section;
  if (!['generic', 'slack', 'linear'].includes(section)) {
    return NextResponse.json({ error: 'invalid section' }, { status: 400 });
  }
  // Default Professional; the board splits Professional (left) / Personal (right).
  const workType: 'personal' | 'professional' =
    body.workType === 'personal' ? 'personal' : 'professional';
  const text = (body.text ?? '').trim();
  if (!text) return NextResponse.json({ error: 'text is required' }, { status: 400 });
  const due = resolveDueAt(body);
  if (due === null) {
    return NextResponse.json(
      { error: 'a valid dueAt (ISO) or relative ("30m" / "2h" / "1d") is required' },
      { status: 400 },
    );
  }
  // Optional source metadata — used by manually-added Slack notes (permalink +
  // the original message date, shown on the card).
  const sourceUrl =
    typeof body.sourceUrl === 'string' && body.sourceUrl.trim() ? body.sourceUrl.trim() : undefined;
  let sourceDate: string | undefined;
  if (typeof body.sourceDate === 'string' && body.sourceDate.trim()) {
    const t = Date.parse(body.sourceDate);
    if (!Number.isFinite(t)) {
      return NextResponse.json({ error: 'invalid sourceDate' }, { status: 400 });
    }
    sourceDate = new Date(t).toISOString();
  }
  const at = stamp();
  const doc: ReminderDoc = {
    uid: randomUUID(),
    projectId: getProjectId(),
    kind: 'note',
    section,
    workType,
    text,
    sourceUrl,
    sourceDate,
    dueAt: due ?? undefined,
    lastFiredAt: null,
    cleared: false,
    createdAt: at,
    updatedAt: at, // a person's change: a merged take-over keeps the newer copy by it
  };
  let queued = false;
  try {
    const r = await upsertReminder(doc);
    if (r.dropped) {
      const a = dropAnswer(r.dropped, 'note');
      return NextResponse.json(a.body, { status: a.status });
    }
    queued = r.queued;
  } catch (e) {
    const f = writeFailure(e, 'write failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
  return NextResponse.json({ ok: true, note: doc, ...(queued ? { queued } : {}) });
}

export async function PATCH(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = await readOnlyResponse();
  if (readOnly) return readOnly;
  let body: {
    uid?: string;
    text?: string;
    dueAt?: string;
    relative?: string;
    clearDue?: boolean;
    cleared?: boolean;
    done?: boolean;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const uid = (body.uid ?? '').trim();
  if (!uid) return NextResponse.json({ error: 'uid is required' }, { status: 400 });

  let existing: ReminderDoc | undefined;
  try {
    existing = (await listReminders()).find((r) => r.uid === uid && r.kind === 'note');
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'read failed' }, { status: 500 });
  }
  if (!existing) return NextResponse.json({ error: 'note not found' }, { status: 404 });

  // Only the fields this edit changes (a value equal to the copy's is not sent): the master applies each
  // onto its row when its time is at least the stored field's. Nothing changed: nothing is sent.
  const fields: Record<string, unknown> = {};
  if (typeof body.text === 'string' && body.text.trim() && body.text.trim() !== existing.text) fields.text = body.text.trim();
  if (typeof body.cleared === 'boolean' && body.cleared !== (existing.cleared ?? false)) fields.cleared = body.cleared;
  if (typeof body.done === 'boolean' && body.done !== (existing.done ?? false)) fields.done = body.done;
  if (body.clearDue) {
    if (existing.dueAt !== undefined) {
      fields.dueAt = null; // removes the field on the master
      fields.lastFiredAt = null; // part of the due change (the master's copy may have one this copy lacks)
    }
  } else {
    const due = resolveDueAt(body);
    if (due === null) {
      return NextResponse.json({ error: 'invalid dueAt / relative' }, { status: 400 });
    }
    if (due !== undefined && due !== existing.dueAt) {
      fields.dueAt = due;
      fields.lastFiredAt = null; // re-arm: a changed due time should fire again
    }
  }
  let queued = false;
  try {
    const r = await patchReminder(uid, fields);
    if (r.dropped) {
      const a = dropAnswer(r.dropped, 'note');
      return NextResponse.json(a.body, { status: a.status });
    }
    // Stored, but the note is not visible after it (deleted on the master meanwhile): not found for the person.
    if (r.hidden) {
      const a = hiddenAnswer('note');
      return NextResponse.json(a.body, { status: a.status });
    }
    queued = r.queued;
  } catch (e) {
    const f = writeFailure(e, 'write failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
  // The note as this edit leaves it (the fields laid over the copy that was read).
  const next: ReminderDoc = { ...existing, ...(fields as Partial<ReminderDoc>), ...(Object.keys(fields).length ? { updatedAt: new Date().toISOString() } : {}) };
  if (body.clearDue) delete next.dueAt;
  return NextResponse.json({ ok: true, note: next, ...(queued ? { queued } : {}) });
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
      const a = dropAnswer(r.dropped, 'note');
      return NextResponse.json(a.body, { status: a.status });
    }
    queued = r.queued;
  } catch (e) {
    const f = writeFailure(e, 'delete failed');
    return NextResponse.json({ error: f.error }, { status: f.status });
  }
  return NextResponse.json({ ok: true, ...(queued ? { queued } : {}) });
}
