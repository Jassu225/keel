// POST /api/projects/stop { id } — "Stop showing on this Mac" (Settings → Projects):
// turns the project's board switch off in the keel registry,
// `keel project set <id> board off`, so this Mac's daemon stops following it. Its
// cards and its shared row stay in the store and come back when the switch is
// turned on again (`keel project set <id> board on`).
//
// Run through the login shell like the worktree-removal command (the Keel
// commands are on PATH from the user's profile, not in the board's own
// environment). The project id is passed as an environment variable, never
// interpolated into the command line, and must be one this Mac follows.
import { execFile } from 'node:child_process';
import { childEnv } from '@/lib/child-env';
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { liveRoot, rootContext } from '@/lib/ksroot';
import { isProjectId } from '@/lib/projects';
import { projectRoot, readTrackedProjects } from '@/lib/trackedFile';

export const dynamic = 'force-dynamic';

/** Source the profile like `zsh -l` would (see app/api/run-command/route.ts). */
const PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null; ';

export async function POST(req: Request): Promise<NextResponse> {
  let body: { id?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const id = body.id;
  if (!isProjectId(id)) return NextResponse.json({ error: 'id (the project id) is required' }, { status: 400 });
  const dataDir = boardDataDir();
  if (!readTrackedProjects(dataDir).some((t) => t.id === id)) {
    return NextResponse.json({ error: `this Mac does not follow ${id}` }, { status: 404 });
  }
  // keel-project by path (its file name is the same in every keel version; no shim needed).
  const keel = liveRoot('keel', rootContext());
  if (!keel) return NextResponse.json({ error: 'the keel plugin was not found on this Mac' }, { status: 500 });
  const out = await new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      '/bin/zsh',
      ['-c', `${PRELUDE}"$KEEL_PROJECT_SCRIPT" set "$KEEL_PROJECT_ID" board off`],
      { cwd: projectRoot(dataDir, id), env: { ...childEnv(), KEEL_PROJECT_ID: id, KEEL_PROJECT_SCRIPT: `${keel}/scripts/keel-project` }, timeout: 30_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim();
        if (!err) return resolve({ code: 0, output });
        const code = typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : -1;
        resolve({ code, output: output || err.message });
      },
    );
  });
  if (out.code !== 0) {
    return NextResponse.json({ error: `keel project set ${id} board off failed: ${out.output}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true, output: out.output });
}
