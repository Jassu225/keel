// GET  /api/plugins/keel?project=<id> — Keel's own optional plugins (what each is for, its steps) and the project's list.
// POST /api/plugins/keel { projectId, action: 'add'|'remove', key } — one of them on or off the project's shared list.
// Both run `keel project plugins …` in the project's folder; an add also puts the plugin's source (Linear, Slack,
// Grain) in the project's profile, a remove takes it out. The POST then applies the list on this Mac (`keel setup sync`)
// and streams both as NDJSON for the log panel; the daemon shares the list and the other Macs apply it by themselves.
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { pidAlive, streamDetached } from '@/lib/detachedStream';
import { liveRoot, rootContext } from '@/lib/ksroot';
import { keelArgs, type OptionalPlugin } from '@/lib/pluginStatus';
import { localProject } from '@/lib/profileRoute';
import { spawnRunner, type Runner } from '@/lib/profileServer';
import { SHELL, shellArgs, updateEnv } from '@/lib/shellrun';

export const dynamic = 'force-dynamic';

interface Listed {
  plugins: string[] | null;
  optional: OptionalPlugin[];
  /** This Mac's setup steps, done or not. */
  setup?: Record<string, boolean>;
}

async function read(run: Runner, id: string): Promise<Listed | { error: string }> {
  const r = await run(['plugins', '--json', '--project', id]);
  try {
    const d = JSON.parse(r.stdout) as Partial<Listed>;
    return { plugins: Array.isArray(d.plugins) ? d.plugins : null, optional: Array.isArray(d.optional) ? d.optional : [], ...(d.setup ? { setup: d.setup } : {}) };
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

/** $1 keel's scripts folder, $2 add|remove, $3 the plugin, $4 the project. Exit 3 of the sync: another run holds its lock. */
const CHANGE = `
"$1/keel-project" plugins "$2" "$3" --project "$4" || exit
echo; echo "On this Mac now:"
for n in {1..30}; do
  "$1/keel-setup" sync --project "$4"; rc=$?
  [ $rc = 3 ] || break
  [ $n != 1 ] || echo "Waiting for it to finish…"
  sleep 10
done
[ $rc != 0 ] || { echo; echo "Done on this Mac. The other Macs do the same by themselves while they are awake."; }
exit $rc`;
const running = new Map<string, number | undefined>();

export async function POST(req: Request): Promise<Response> {
  const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const target = localProject(body.projectId);
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: target.status });
  const keel = liveRoot('keel', rootContext());
  if (!keel) return NextResponse.json({ error: 'the keel plugin was not found on this Mac' }, { status: 500 });
  const now = await read(spawnRunner(target.root), target.id);
  if ('error' in now) return NextResponse.json(now, { status: 500 });
  const args = keelArgs(body, now.optional);
  if (!args) return NextResponse.json({ error: "one of Keel's optional plugins is required" }, { status: 400 });
  const [action, key] = args;
  const name = `${target.id}-${key.replace(/@.*$/, '')}`;
  if (pidAlive(running.get(name))) return NextResponse.json({ error: 'This plugin is being changed already: wait for it to finish.' }, { status: 409 });
  // The arguments are the shell's own list, never part of its command.
  const { response, pid } = streamDetached({
    command: SHELL,
    args: [...shellArgs(CHANGE), 'keel', join(keel, 'scripts'), action, key, target.id],
    cwd: target.root,
    logFile: join(boardDataDir(), 'plugin-runs', `${name}.log`),
    env: { ...updateEnv(), GIT_TERMINAL_PROMPT: '0' },
    timeoutMs: 15 * 60_000,
  });
  running.set(name, pid);
  return response;
}
