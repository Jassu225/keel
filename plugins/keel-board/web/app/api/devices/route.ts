// /api/devices — Settings → Devices (store-only; lib/devicesdb.ts).
//
// GET  → { devices, settings, self } (the board reads them live; this is for scripts and checks)
// POST { changes: [
//        { action: 'rename', deviceId, name: string | null },   // null/'' = back to its default name
//        { action: 'label', deviceId, label: string | null },   // 1–3 chars A–Z/0–9, a letter first (uppercased);
//                                                               // unique among non-forgotten devices (409);
//                                                               // null/'' = its daemon assigns one
//        { action: 'forget', deviceId, forgotten: boolean },    // only a stale device that runs no master
//        { action: 'masterDevice', projectId, deviceId: string | null }, // meta/settings.masters[projectId].deviceId:
//                                                               // a project the store has a row for (404 else);
//                                                               // null = the project has no master; any other device must
//                                                               // not be forgotten and follow the project (409 else); while the
//                                                               // store has no `masters` and the old master is on another device
//                                                               // with no masterProjectId: 409 (its daemon carries it over first)
//        { action: 'masterApp', projectId, app },               // meta/settings.masters[projectId].app: one the master's
//                                                               // device has (409 else)
//        { action: 'masterStop', projectId, stopped: boolean } ] } // meta/settings.masters[projectId].stopped / stoppedAt
//                                                               // (409 for a project with no master)
//   (POST /api/settings takes the three master actions alone, one per request, and runs the same code.)
//   Every change is checked first; then all are written (merges), or none. A
//   device taken back onto a label another device holds gives it up (null).
//   409 before the device backfill (no meta/settings).
import { NextResponse } from 'next/server';
import { queuedWriteRefusal } from '@/lib/serverdb';
import { applyDevicesChanges, DevicesError, parseChanges, readDevices } from '@/lib/devicesdb';

export const dynamic = 'force-dynamic';

function fail(e: unknown): NextResponse {
  if (e instanceof DevicesError) return NextResponse.json({ error: e.message }, { status: e.status });
  return NextResponse.json({ error: (e as Error)?.message ?? 'store error' }, { status: 500 });
}

export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await readDevices());
  } catch (e) {
    return fail(e);
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  // 409 while behind the store's data format or waiting for the move; queued while the daemon starts (lib/serverdb.ts queuedWriteRefusal).
  const readOnly = queuedWriteRefusal();
  if (readOnly) return readOnly;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  try {
    const state = await applyDevicesChanges(parseChanges(body));
    return NextResponse.json({ ok: true, ...state });
  } catch (e) {
    return fail(e);
  }
}
