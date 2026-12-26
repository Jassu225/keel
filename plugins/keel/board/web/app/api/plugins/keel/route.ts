// GET  /api/plugins/keel?project=<id> — Keel's own optional plugins (what each is for, its steps) and the project's list.
// POST /api/plugins/keel { projectId, action: 'add'|'remove', key } — one of them on or off the project's shared list.
// Both run `keel project plugins …` in the project's folder; an add also puts the plugin's source (Linear, Slack,
// Grain) in the project's profile, a remove takes it out. The daemon shares it and every Mac installs by itself.
import { NextResponse } from 'next/server';
import { keelArgs, type OptionalPlugin } from '@/lib/pluginStatus';
import { localProject } from '@/lib/profileRoute';
import { spawnRunner, type Runner } from '@/lib/profileServer';

export const dynamic = 'force-dynamic';

interface Listed {
  plugins: string[] | null;
  optional: OptionalPlugin[];
}

async function read(run: Runner, id: string): Promise<Listed | { error: string }> {
  const r = await run(['plugins', '--json', '--project', id]);
  try {
    const d = JSON.parse(r.stdout) as Partial<Listed>;
    return { plugins: Array.isArray(d.plugins) ? d.plugins : null, optional: Array.isArray(d.optional) ? d.optional : [] };
  } catch {
    return { error: words(r.stderr) || `keel project failed (${r.code ?? 'stopped'})` };
  }
}
const words = (stderr: string): string | undefined => stderr.trim().split('\n').filter(Boolean).pop()?.replace(/^keel[ -]project: /, '');

export async function GET(req: Request): Promise<NextResponse> {
  const target = localProject(new URL(req.url).searchParams.get('project'));
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const now = await read(spawnRunner(target.root), target.id);
  return 'error' in now ? NextResponse.json(now, { status: 500 }) : NextResponse.json(now);
}

export async function POST(req: Request): Promise<NextResponse> {
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const target = localProject(body.projectId);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const run = spawnRunner(target.root);
  const before = await read(run, target.id);
  if ('error' in before) return NextResponse.json(before, { status: 500 });
  const args = keelArgs(body, before.optional);
  if (!args) return NextResponse.json({ error: "one of Keel's optional plugins is required" }, { status: 400 });
  const r = await run(['plugins', ...args, '--project', target.id]);
  if (r.code !== 0) return NextResponse.json({ error: words(r.stderr) || `keel project failed (${r.code ?? 'stopped'})` }, { status: r.code === 1 ? 422 : 500 });
  const after = await read(run, target.id);
  return 'error' in after ? NextResponse.json(after, { status: 500 }) : NextResponse.json(after);
}
