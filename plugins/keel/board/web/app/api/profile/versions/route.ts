// GET /api/profile/versions?project=<id> → { versions: [{ uid, updatedAt, updatedBy, replaced, profile }] }
// The newest ten saved versions of the project's profile (store `profileVersions`, kept by the
// daemons; read only here), newest first. A `replaced` version is a hand edit another Mac's newer
// profile overwrote before it was sent.
import { NextResponse } from 'next/server';
import { isProjectId } from '@/lib/projects';
import { listProfileVersions } from '@/lib/serverdb';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<NextResponse> {
  const id = new URL(req.url).searchParams.get('project');
  if (!isProjectId(id)) return NextResponse.json({ error: 'project (the project id) is required' }, { status: 400 });
  try {
    return NextResponse.json({ versions: await listProfileVersions(id) });
  } catch (e) {
    return NextResponse.json({ error: `the store could not be read: ${(e as Error)?.message ?? 'no answer'}` }, { status: 502 });
  }
}
