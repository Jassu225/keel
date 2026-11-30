// GET /api/briefing/master — is the master session up? On the master device:
// from <dataDir>/master/session.json + heartbeat.json and a live check of its
// pid (lib/masterFiles.ts). On another device (board-settings.json names the
// master): from the status that device publishes in its `device` topic, as
// this device's daemon keeps its last copy (peers/<id>/device.json), with
// `device` saying where the master runs and whether that device is offline
// (not heard from for 5 min). Polled by the shared header every 15 s: it reads
// only local files, never the store.
import { NextResponse } from 'next/server';
import { masterStatus, masterStatusAnywhere } from '@/lib/masterFiles';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<NextResponse> {
  try {
    return NextResponse.json(await masterStatusAnywhere());
  } catch (e) {
    // An unreadable file: this device's master files are still the best answer.
    console.error('[ks-flow] master status: daemon files not readable, using the master files:', (e as Error)?.message ?? e);
    return NextResponse.json(masterStatus());
  }
}
