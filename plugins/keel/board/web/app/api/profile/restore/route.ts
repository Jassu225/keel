// POST /api/profile/restore { projectId, uid } — put a saved version back as the project's profile.
//
// The version is read from the store here (the request names only its uid, never a profile), then
// put back with one `keel project profile replace --project <id>`, the whole profile on its stdin
// (lib/profileServer.ts applyRestore): checked and written as a whole, or refused with nothing
// changed. 200 { ok }, or 422 / 500 { ok: false, kind, message, problems }.
// The daemon sends the result to the store like any hand edit (it is a new version, so a restore is
// itself undoable).
import { NextResponse } from 'next/server';
import { localProject } from '@/lib/profileRoute';
import { applyRestore, spawnRunner } from '@/lib/profileServer';
import { getProfileVersion } from '@/lib/serverdb';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  let body: { projectId?: unknown; uid?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const target = localProject(body.projectId);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  if (typeof body.uid !== 'string' || !body.uid) return NextResponse.json({ error: 'uid (the version) is required' }, { status: 400 });
  let version;
  try {
    version = await getProfileVersion(target.id, body.uid);
  } catch (e) {
    return NextResponse.json({ error: `the store could not be read: ${(e as Error)?.message ?? 'no answer'}` }, { status: 502 });
  }
  if (!version) return NextResponse.json({ error: 'no such version of this project' }, { status: 404 });
  const out = await applyRestore(spawnRunner(target.root), target.id, version.profile);
  if (out.ok) return NextResponse.json(out);
  return NextResponse.json(out, { status: out.kind === 'refused' ? 422 : 500 });
}
