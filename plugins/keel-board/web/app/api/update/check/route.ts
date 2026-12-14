// POST /api/update/check — the toolbar's "Check for updates": runs
// `keel setup update --check --json` on this Mac (it refreshes the marketplaces
// and compares; it installs nothing) and answers
//   { ok, upToDate, plugins: [{ name, installed, latest }], raw, reason? }
// (lib/updateCheck.ts). `ok: false` = the check itself failed (another update is
// running, offline…); `reason` says why. A POST, not a GET: it runs a command and
// refreshes the marketplaces, and a browser sends no Origin on a cross-site
// <img> GET, so only a write is held to the board's own origin (proxy.ts,
// lib/localguard.ts). A press within 20 s of the last
// answer gets that answer, so two tabs don't refresh the marketplaces twice.
import { NextResponse } from 'next/server';
import { boardDataDir } from '@/lib/boardConfig';
import { DEV_MODE_UPDATE_REFUSED, readDevMode } from '@/lib/devMode';
import { liveRoot, rootContext } from '@/lib/ksroot';
import { runShell } from '@/lib/shellrun';
import { parseUpdateCheck, type UpdateCheckResult } from '@/lib/updateCheck';

export const dynamic = 'force-dynamic';

const CACHE_MS = 20_000;
const TIMEOUT_MS = 120_000;
let last: { at: number; result: UpdateCheckResult } | null = null;
let inflight: Promise<UpdateCheckResult> | null = null;

async function check(): Promise<UpdateCheckResult> {
  // By path, as the daemon's update does (src/lib/update.ts): the script's file name is
  // the same in every keel version, and no shim on PATH is needed.
  const root = liveRoot('keel', rootContext());
  if (!root) return parseUpdateCheck('', 'the keel plugin was not found on this Mac', 1);
  const r = await runShell(`'${root.replace(/'/g, `'\\''`)}/scripts/keel-setup' update --check --json`, TIMEOUT_MS);
  return parseUpdateCheck(r.stdout, r.stderr, r.code);
}

export async function POST(): Promise<NextResponse> {
  // Dev mode (bin/keel-board-dev): the button is hidden; refuse a call that comes anyway.
  if (readDevMode(boardDataDir())) return NextResponse.json({ error: DEV_MODE_UPDATE_REFUSED }, { status: 409 });
  if (last && Date.now() - last.at < CACHE_MS) return NextResponse.json(last.result);
  inflight ??= check().finally(() => {
    inflight = null;
  });
  const result = await inflight;
  last = { at: Date.now(), result };
  return NextResponse.json(result);
}
