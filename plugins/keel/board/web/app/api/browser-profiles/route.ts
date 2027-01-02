// /api/browser-profiles — Settings → "Browser tests": the test profile a project's browser tests use
// (`keel project browser`). This Mac's own choice, never in the store.
//
// GET  ?project=<id> → { local: true, chosen, isOn, profiles, browsers } or { local: false } for a project this Mac doesn't follow.
// POST { projectId, action: 'choose', profile, browser? } → chooses it ('' = a clean browser); a new name makes the
//        profile, in `browser`, and opens its window for the person to sign in.
// POST { projectId, action: 'sign-in' } → opens the chosen profile's window again.
//
// Behind web/proxy.ts like every route: only this Mac's own board pages may call it.
import { NextResponse } from 'next/server';
import { browserArgs, parseBrowserChoice } from '@/lib/browserProfiles';
import { localProject } from '@/lib/profileRoute';
import { spawnRunner } from '@/lib/profileServer';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<NextResponse> {
  const target = localProject(new URL(req.url).searchParams.get('project'));
  if (!target.ok) return target.status === 404 ? NextResponse.json({ local: false }) : NextResponse.json({ error: target.error }, { status: target.status });
  const r = await spawnRunner(target.root)(['browser', '--json', '--project', target.id]);
  const choice = r.code === 0 ? parseBrowserChoice(r.stdout) : null;
  if (!choice) return NextResponse.json({ error: r.stderr.trim() || "couldn't read this Mac's test profiles" }, { status: 502 });
  return NextResponse.json({ local: true, ...choice });
}

export async function POST(req: Request): Promise<NextResponse> {
  const body: unknown = await req.json().catch(() => null);
  const target = localProject((body as { projectId?: unknown } | null)?.projectId);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const args = browserArgs(body, target.id);
  if (!args) return NextResponse.json({ error: "a test profile's name has lowercase letters, digits and dashes, e.g. personal" }, { status: 400 });
  const r = await spawnRunner(target.root)(args);
  if (r.code !== 0) return NextResponse.json({ error: r.stderr.trim() || 'the command failed' }, { status: r.code === 1 ? 422 : 500 });
  return NextResponse.json({ ok: true });
}
