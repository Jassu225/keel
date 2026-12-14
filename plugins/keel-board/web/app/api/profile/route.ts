// /api/profile — Settings → "Profile and this Mac": one project's setup on this Mac.
//
// GET  ?project=<id> → { local: true, kind, profile, legacy, overrides, settings, roots, updatedAt,
//        updatedBy, problems, events, plugins } read through `keel-project` (the entry, the shape
//        of the profile, its checks) and the plugins switched on in the project's folder
//        (`events.worktree-setup` of each, read-only). `{ local: false, reason }` for a project
//        this Mac does not follow: there are no device values and nothing to edit here.
// POST { projectId, action: 'set' | 'unset' | 'override-set' | 'override-unset', path | key, value }
//      → runs `keel-project profile set|unset` / `override set|unset --project <id>` in the project's
//        folder (arguments as an argument list, never a command line). 200 { ok }, 422 { ok: false,
//        kind: 'refused', message, problems } when the edit would fail the profile's checks (nothing
//        written), 500 for anything else. The board never writes projects.json; the daemon pushes
//        the edit to the store and brings other Macs' in (src/lib/profile-sync.ts).
//
// Behind web/proxy.ts like every route: only this Mac's own board pages may call it.
import { NextResponse } from 'next/server';
import { switchedOnPlugins, worktreeSetupEvents } from '@/lib/pluginFolders';
import { parseEdit } from '@/lib/profileModel';
import { localProject } from '@/lib/profileRoute';
import { applyEdit, loadProfileView, spawnRunner } from '@/lib/profileServer';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<NextResponse> {
  const id = new URL(req.url).searchParams.get('project');
  const target = localProject(id);
  if (!target.ok) {
    // Not following it is an answer, not an error: the page shows the store's copy, read-only.
    if (target.status === 404) return NextResponse.json({ local: false, reason: target.error });
    return NextResponse.json({ error: target.error }, { status: target.status });
  }
  const loaded = await loadProfileView(spawnRunner(target.root), target.id);
  if (!loaded.ok) return NextResponse.json({ error: loaded.error }, { status: 502 });
  return NextResponse.json({
    local: true,
    ...loaded.view,
    events: worktreeSetupEvents(target.root),
    plugins: switchedOnPlugins(target.root).map((p) => ({ name: p.name, found: p.folder !== null })),
  });
}

export async function POST(req: Request): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const target = localProject((body as { projectId?: unknown } | null)?.projectId);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const edit = parseEdit(body);
  if ('error' in edit) return NextResponse.json({ error: edit.error }, { status: 400 });
  const out = await applyEdit(spawnRunner(target.root), target.id, edit);
  if (out.ok) return NextResponse.json({ ok: true, output: out.output });
  return NextResponse.json({ ok: false, kind: out.kind, message: out.message, problems: out.problems }, { status: out.kind === 'refused' ? 422 : 500 });
}
