// POST /api/auto { projectId, unit, on, deviceId? } — the AUTO switch on a card
// (docs/auto-mode-plan.md, B): turns auto-mode on or off for a ticket or unit.
//
// On a card of this device (no deviceId, or this device's): writes `auto: { on, since,
// by: board }` into the card's live state.yaml (the `stateYamlPath` of its card in the
// store, the copy the daemon ingests; the request never names a path) through the daemon's dist/auto-cli.js, which uses the shared writer
// (src/lib/auto-state.ts: the `yaml` Document API, temp file + rename; this side has no
// `yaml` package). The daemon picks the change up on its next scan and the card follows.
// On another device's card (deviceId = its owner): posts the fixed message-board
// command `auto` ({unit, on, project}) for that device's daemon, which writes it there
// the same way (src/lib/device-commands.ts); Firestore only.
//
// No shell: the script runs with argv. The unit, the path and the on/off word are
// checked first (lib/auto.ts; the script checks the path again: a `state.yaml` in
// workflow/…/<unit>/). The route is behind the board's localhost / same-origin guard
// (web/proxy.ts) like every other.
import { execFile } from 'node:child_process';
import { childEnv } from '@/lib/child-env';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { cardStatePath, parseAutoRequest } from '@/lib/auto';
import { boardDataDir } from '@/lib/boardConfig';
import { deviceId as thisDeviceId } from '@/lib/device';
import { isProjectId } from '@/lib/projects';
import { addDeviceCommandDoc, getCardRef, getDeviceDoc, queuedWriteRefusal } from '@/lib/serverdb';
import { readTrackedProjects } from '@/lib/trackedFile';

export const dynamic = 'force-dynamic';

/** The compiled writer (bootstrap builds src/ into <dataDir>/daemon/dist). */
const autoScript = (dataDir: string): string => join(dataDir, 'daemon', 'dist', 'auto-cli.js');

function runLocal(dataDir: string, path: string, unit: string, on: boolean): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath, // the board's own node
      [autoScript(dataDir), '--path', path, '--unit', unit, '--by', 'board', on ? 'on' : 'off'],
      { timeout: 30_000, maxBuffer: 1024 * 1024, env: childEnv() },
      (err, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim();
        if (!err) return resolve({ code: 0, output });
        const code = typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : -1;
        resolve({ code, output: output || err.message });
      },
    );
  });
}

export async function POST(req: Request): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  const r = parseAutoRequest(body, isProjectId);
  if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 });
  const dataDir = boardDataDir();
  const self = thisDeviceId(dataDir);

  if (!r.deviceId || r.deviceId === self) {
    if (!readTrackedProjects(dataDir).some((t) => t.id === r.projectId)) {
      return NextResponse.json({ error: `this Mac does not follow ${r.projectId}` }, { status: 404 });
    }
    // The state.yaml is the card's own (from the store), never one the request names.
    let card: Awaited<ReturnType<typeof getCardRef>>;
    try {
      card = await getCardRef(r.projectId, r.unit);
    } catch (e) {
      return NextResponse.json({ error: `the card could not be read: ${(e as Error)?.message ?? 'the store did not answer'}` }, { status: 502 });
    }
    const target = cardStatePath(card, self);
    if ('error' in target) return NextResponse.json({ error: target.error }, { status: target.status });
    const out = await runLocal(dataDir, target.path, r.unit, r.on);
    if (out.code !== 0) {
      return NextResponse.json({ error: `auto-mode not changed: ${out.output}` }, { status: 500 });
    }
    return NextResponse.json({ ok: true, remote: false, output: out.output });
  }

  // Another device's card: a message-board command for its daemon.
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let target: Awaited<ReturnType<typeof getDeviceDoc>>;
  try {
    target = await getDeviceDoc(r.deviceId);
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'the store did not answer' }, { status: 502 });
  }
  if (!target || target.forgotten) return NextResponse.json({ error: 'that device is not on the board' }, { status: 404 });
  const name = target.name?.trim() || target.defaultName || r.deviceId;
  const seen = target.lastSeenAt ? Date.parse(target.lastSeenAt) : NaN;
  const asleep = !Number.isFinite(seen) || Date.now() - seen > 5 * 60_000;
  try {
    const uid = randomUUID();
    await addDeviceCommandDoc({
      uid,
      to: r.deviceId,
      from: { deviceId: self, by: 'board' },
      command: 'auto',
      args: { unit: r.unit, on: r.on, project: r.projectId },
      note: `AUTO switch on the board: ${r.unit} ${r.on ? 'on' : 'off'}`,
      createdAt: new Date().toISOString(),
      status: 'queued',
    });
    return NextResponse.json({ ok: true, remote: true, uid, why: asleep
        ? `asked ${name}, which is offline now: the command is dropped unless it is back within 15 min`
        : `asked ${name}: it turns auto-mode ${r.on ? 'on' : 'off'} for ${r.unit} within a minute`,
    });
  } catch (e) {
    return NextResponse.json({ error: (e as Error)?.message ?? 'could not post the command' }, { status: 500 });
  }
}
