// POST /api/plugins/external { projectId, action: 'add', repo, plugin? } | { projectId, action: 'remove', key }
//      | { projectId, action: 'updates', key, on } — Settings → Plugins: a project's plugins that aren't Keel's.
// Runs `keel project plugins …` in the project's folder (arguments as a list, never a command line), which
// writes projects.json; the daemon shares it with the other Macs and applies it here. Only git addresses are
// taken, never a command: keel checks them again. 422 with keel's own words when it refuses.
import { NextResponse } from 'next/server';
import { externalArgs } from '@/lib/pluginStatus';
import { localProject } from '@/lib/profileRoute';
import { spawnRunner } from '@/lib/profileServer';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<NextResponse> {
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const target = localProject(body.projectId);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const args = externalArgs(body);
  if (!args) return NextResponse.json({ error: 'a GitHub repository (owner/repo) or git address is required' }, { status: 400 });
  // An add reads the repository first.
  const r = await spawnRunner(target.root, 90_000)(['plugins', ...args, '--project', target.id]);
  if (r.code === 0) return NextResponse.json({ ok: true, message: r.stdout.trim().split('\n')[0] ?? '' });
  const why = r.stderr.trim().split('\n').filter(Boolean).pop()?.replace(/^keel[ -]project: /, '');
  return NextResponse.json({ error: why || `keel project failed (${r.code ?? 'stopped'})` }, { status: r.code === 1 ? 422 : 500 });
}
