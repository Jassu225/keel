// GET /api/profile/file?project=<id>&ref=<plugin>:<path> → { ref, text, truncated }
// The read-only view of a prompt file a profile names. Held to the profile's own rules for a
// reference (lib/pluginFolders.ts readPromptFile): the plugin is switched on in the project and
// found, the path relative, ending in .md, with no `..`, and the file inside the plugin's folder.
import { NextResponse } from 'next/server';
import { readPromptFile } from '@/lib/pluginFolders';
import { localProject } from '@/lib/profileRoute';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<NextResponse> {
  const params = new URL(req.url).searchParams;
  const target = localProject(params.get('project'));
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const ref = params.get('ref');
  const r = readPromptFile(ref, target.root);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ref, text: r.text, truncated: r.truncated });
}
