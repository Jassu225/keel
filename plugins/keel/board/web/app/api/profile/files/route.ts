// GET /api/profile/files?project=<id> → { plugins: [{ plugin, files: ["rules/x.md", …] }] }
// The picker's choices for the profile's prompt files (`rules`, `master.rules`): the `.md` files
// of each plugin switched on in the project's folder on this Mac, as `<plugin>:<path>` once chosen.
import { NextResponse } from 'next/server';
import { promptChoices } from '@/lib/pluginFolders';
import { localProject } from '@/lib/profileRoute';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<NextResponse> {
  const target = localProject(new URL(req.url).searchParams.get('project'));
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  return NextResponse.json({ plugins: promptChoices(target.root) });
}
