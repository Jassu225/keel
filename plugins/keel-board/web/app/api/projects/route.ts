// /api/projects — the projects, for Settings → Projects.
//
// GET  → { tracked: [{ id, name, roots, backup }] }  the projects this Mac
//        follows, from <dataDir>/tracked.json (the daemon writes it; there is
//        no project.conf any more).
// POST { uid, name?, colour? } → change the shared row `projects/<uid>` (every
//        device sees it). `colour` is one of the eight project colours; the row
//        must exist (the daemon creates it for each project it follows). Adding
//        a project is `keel-project add` in a terminal, never the board; removing
//        one from this Mac is POST /api/projects/stop.
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { isProjectColour, isProjectId } from '@/lib/projects';
import { getProjectDoc, mergeProjectDoc, queuedWriteRefusal } from '@/lib/serverdb';
import { readTrackedProjects } from '@/lib/trackedFile';

export const dynamic = 'force-dynamic';

const NAME_MAX = 60;

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({ tracked: readTrackedProjects(boardDataDir()) });
}

export async function POST(req: Request): Promise<NextResponse> {
  // 409 while behind the store's data format or waiting for the move; queued while the daemon starts (lib/serverdb.ts queuedWriteRefusal).
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let body: { uid?: unknown; name?: unknown; colour?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  if (!isProjectId(body.uid)) return NextResponse.json({ error: 'uid (the project id) is required' }, { status: 400 });
  const patch: { name?: string; colour?: string } = {};
  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > NAME_MAX) {
      return NextResponse.json({ error: `name must be 1 to ${NAME_MAX} characters` }, { status: 400 });
    }
    patch.name = name;
  }
  if (body.colour !== undefined) {
    if (!isProjectColour(body.colour)) return NextResponse.json({ error: 'colour must be one of the project colours' }, { status: 400 });
    patch.colour = body.colour.toLowerCase();
  }
  if (!patch.name && !patch.colour) return NextResponse.json({ error: 'nothing to change' }, { status: 400 });
  try {
    if (!(await getProjectDoc(body.uid))) {
      return NextResponse.json({ error: `no project ${body.uid} in the store (the daemon creates it)` }, { status: 404 });
    }
    await mergeProjectDoc(body.uid, patch);
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'write failed' }, { status: 500 });
  }
  return NextResponse.json({ ok: true, ...patch });
}
