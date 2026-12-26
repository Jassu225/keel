// /api/jobs/run — Run now for a plugin job, from the Processes page.
//
// POST { job: "<plugin>/<name>", projectId }
//   Checks the job against what the daemon last published (daemon-status.json
//   `jobs`: it exists, is enabled in its plugin, is not refused) and appends a
//   `RunJob` event to events.jsonl, the file the daemon already tails. The
//   daemon decides again (the job's lock, a run already going) and logs a
//   refusal. Like every write, it is refused by proxy.ts unless it comes from
//   this Mac's own board pages.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { DAEMON_STATUS_FRESH_MS, readDaemonStatusFile } from '@/lib/daemonFiles';
import { boardDataDir } from '@/lib/boardConfig';

export const dynamic = 'force-dynamic';

const JOB_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

export async function POST(req: Request): Promise<NextResponse> {
  let body: { job?: unknown; projectId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid request body' }, { status: 400 });
  }
  const job = typeof body.job === 'string' ? body.job : '';
  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  if (!JOB_RE.test(job) || !PROJECT_RE.test(projectId)) {
    return NextResponse.json({ ok: false, error: 'job (<plugin>/<name>) and projectId are required' }, { status: 400 });
  }
  const status = readDaemonStatusFile();
  if (!status || Date.now() - Date.parse(status.updatedAt) > DAEMON_STATUS_FRESH_MS) {
    return NextResponse.json({ ok: false, error: 'the daemon is not running' }, { status: 409 });
  }
  const j = (status.jobs ?? []).find((x) => x.id === job && x.projectId === projectId);
  if (!j) return NextResponse.json({ ok: false, error: 'no such job in that project' }, { status: 404 });
  if (!j.enabled) return NextResponse.json({ ok: false, error: 'the job is not enabled in its plugin' }, { status: 409 });
  if (j.state === 'refused' || j.state === 'not-armed') {
    return NextResponse.json({ ok: false, error: j.note ?? `the job is ${j.state}` }, { status: 409 });
  }
  if (j.state === 'running') return NextResponse.json({ ok: false, error: 'it is running now' }, { status: 409 });
  try {
    appendFileSync(join(boardDataDir(), 'events.jsonl'), JSON.stringify({ kind: 'RunJob', job, projectId, ts: new Date().toISOString() }) + '\n');
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
