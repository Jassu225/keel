// POST /api/briefing/request — "Brief me now" / "Restart master" / "Start
// master" on a project's Desk master card. Writes
// <dataDir>/master/<projectId>/requests/<iso>-<trigger>.json; the project's
// master's mod submits it when the session is idle. Each press is also one
// master_events record (written, dropped or failed, with the projectId) for the
// Activity Log; a failed record is logged and never fails the request.
//
// Body: { trigger: 'button' | 'restart' | 'start', projectId } → { ok, file, dropped }
// 400 without a valid projectId. dropped: one of that trigger was already
// waiting, so nothing new was written. 'start' ("Start master", shown when the
// master is down) leaves start-request.json for the daemon instead of a request
// file; the daemon records that event.
// 'button' is refused (409) where Briefing does not apply to the project
// (Settings → Briefing off, or the project's profile names no source).
// 'button' and 'restart' with no master running are refused (409): a request
// file would sit unread, and a master started later must not act on it. All
// three are refused (409) for a project with no master device (Settings →
// Masters) and while its master is stopped (use Start there).
//
// The master on another device (meta/settings.masters[projectId].deviceId): the
// same three buttons write a masterRequests doc instead ({trigger, from,
// createdAt, projectId}); that device's daemon writes the file, records the
// master event, and drops a request older than 15 min. Refused (409) while the
// master device is offline (no heartbeat for 5 min) for 'button', and when its
// published status says no master runs (button, restart) or one already does
// (start).
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { masterBriefingApplies } from '@/lib/desk';
import { briefingOf, deskProjectOf } from '@/lib/deskProject';
import {
  masterStatus,
  masterTarget,
  remoteMasterStatus,
  writeRemoteRequest,
  writeRequest,
  writeStartRequest,
  type BoardTrigger,
  type MasterTarget,
} from '@/lib/masterFiles';
import { addMasterEvent, queuedWriteRefusal } from '@/lib/serverdb';
import type { MasterEventDoc } from '@/lib/types';

export const dynamic = 'force-dynamic';

const REASON: Record<BoardTrigger, string> = {
  button: 'Brief me now (board)',
  restart: 'Restart master (board)',
};

async function record(projectId: string, trigger: BoardTrigger, result: NonNullable<MasterEventDoc['result']>, detail: string): Promise<void> {
  try {
    // A store that doesn't answer must not hold up the button's reply.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('store did not answer in 5 s')), 5_000);
    });
    const write = addMasterEvent({
      uid: randomUUID(),
      at: new Date().toISOString(),
      kind: 'request',
      projectId,
      trigger,
      slot: null,
      reason: REASON[trigger],
      by: 'board',
      result,
      detail,
    });
    write.catch(() => {}); // a failure after the timeout: already logged as the timeout
    try {
      await Promise.race([write, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    console.error('[keel-board] could not record the master event:', (e as Error)?.message ?? e);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  // 409 while behind the store's data format or waiting for the move; queued while the daemon starts (lib/serverdb.ts queuedWriteRefusal).
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let body: { trigger?: string; projectId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  if (body.trigger !== 'start' && body.trigger !== 'button' && body.trigger !== 'restart') {
    return NextResponse.json({ error: "trigger must be 'button', 'restart' or 'start'" }, { status: 400 });
  }
  const project = await deskProjectOf(body.projectId);
  if ('error' in project) return NextResponse.json({ error: project.error }, { status: 400 });
  const projectId = project.projectId;
  const b = body.trigger === 'button' ? await briefingOf(project.projectId) : null;
  if (b && !masterBriefingApplies(b.enabled, project.row, b.readFrom)) {
    return NextResponse.json(
      { error: 'Briefing does not apply to this project: turn it on in Settings → Briefing and check a source under "Read from" that the project uses.' },
      { status: 409 },
    );
  }
  let target: MasterTarget;
  try {
    target = await masterTarget(projectId);
  } catch {
    target = { local: true, masterDeviceId: null, stopped: false }; // store unreachable: this device's files
  }
  if (target.local && target.none) {
    return NextResponse.json(
      { error: 'This project has no master: pick a device in Settings → Masters.' },
      { status: 409 },
    );
  }
  if (target.stopped) {
    return NextResponse.json(
      { error: 'The master is stopped. Start it first (the Start switch here or in Settings → Masters).' },
      { status: 409 },
    );
  }
  if (!target.local) return remote(target, projectId, body.trigger);
  if (body.trigger === 'start') {
    try {
      const s = writeStartRequest(projectId);
      return NextResponse.json({ ok: true, dropped: s.dropped, why: s.why });
    } catch (e) {
      return NextResponse.json({ error: (e as Error)?.message ?? 'write failed' }, { status: 500 });
    }
  }
  if (body.trigger !== 'button' && body.trigger !== 'restart') {
    return NextResponse.json({ error: "trigger must be 'button', 'restart' or 'start'" }, { status: 400 });
  }
  const trigger = body.trigger as BoardTrigger;
  // Both need a running master: a request file nobody reads would sit there,
  // and a later master would act on a click that is long stale.
  if (!masterStatus(projectId).alive) {
    return NextResponse.json(
      {
        error:
          trigger === 'restart'
            ? 'No master is running, so there is nothing to restart. Use Start master.'
            : 'No master is running. Start one first, then ask for a briefing.',
      },
      { status: 409 },
    );
  }
  let r: ReturnType<typeof writeRequest>;
  try {
    r = writeRequest(projectId, trigger);
  } catch (e) {
    const msg = (e as Error)?.message ?? 'write failed';
    await record(projectId, trigger, 'failed', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
  await record(
    projectId,
    trigger,
    r.dropped ? 'dropped' : 'ok',
    r.dropped ? `a ${trigger} request was already pending` : (r.file ?? 'request written'),
  );
  return NextResponse.json({ ok: true, ...r });
}

/** The master runs on another device: ask its daemon through a masterRequests doc. */
async function remote(
  target: Extract<MasterTarget, { local: false }>,
  projectId: string,
  trigger: 'start' | 'button' | 'restart',
): Promise<NextResponse> {
  const st = remoteMasterStatus(target, projectId);
  const name = st.device?.name ?? target.masterDeviceId;
  if (trigger === 'button' && st.device?.offline) {
    return NextResponse.json({ error: `master device ${name} is offline` }, { status: 409 });
  }
  if (trigger === 'start' && (st.alive || st.state === 'starting')) {
    return NextResponse.json({
      ok: true,
      dropped: true,
      why: st.alive ? `the master is already running on ${name}` : `the master is still starting on ${name}`,
    });
  }
  if (trigger !== 'start' && !st.alive) {
    return NextResponse.json(
      {
        error:
          trigger === 'restart'
            ? `No master is running on ${name}, so there is nothing to restart. Use Start master.`
            : `No master is running on ${name}. Start one first, then ask for a briefing.`,
      },
      { status: 409 },
    );
  }
  try {
    const doc = await writeRemoteRequest(target, projectId, trigger);
    return NextResponse.json({
      ok: true,
      dropped: false,
      remote: true,
      file: null,
      uid: doc.uid,
      why: `asked ${name}${st.device?.offline ? ' (offline now: the request is dropped unless it is back within 15 min)' : ''}`,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'request failed' }, { status: 500 });
  }
}
