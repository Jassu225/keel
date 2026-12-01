// /api/transcript-backup — transcript backup status, and manual backup runs.
//
// GET  → { ok, lastSweepAt, units: [{ identifier, projectId?, localSessions, cloudSessions,
//          missingLocally, lastArchivedAt, transcriptDir }] }   (?unit=<identifier>&project=<id> narrows)
// POST { unit?: string, projectId?: string } → run the sweep now (`unit` = the
//        identifier; omit it for the whole project), with `--project <id>` and the
//        project's root on this Mac as the cwd,
//        streaming the CLI's output as NDJSON so the board's log panel can show
//        progress live. A backup can take minutes on a long transcript, and a
//        button that just sits there looks broken.
//
// Status comes from the daemon's backup-status.json (Firestore: kept current
// from its listeners, the bucket listed only after a backup; lib/daemonFiles.ts),
// so the board's polls read no store and list no bucket. Without a fresh file
// (PocketBase, the daemon down) it comes from the CLI (`transcript-backup
// --status`, below), which lists the bucket and reads the store once per call.
// `lastSweepAt` is when the last sweep finished.
//
// The work itself is delegated to dist/transcript-backup.js (the same CLI the
// daemon's end-of-day sweep runs) so there is one implementation of the upload
// rules, not two.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { streamProcess } from '@/lib/streamproc';
import { readOnlyResponse } from '@/lib/readonly';
import { readBackupStatusFile } from '@/lib/daemonFiles';
import { isProjectId } from '@/lib/projects';
import { projectRoot } from '@/lib/trackedFile';
import { defaultDataDir } from '@/lib/tryMode';

export const dynamic = 'force-dynamic';

function dataDir(): string {
  return (
    process.env.KEEL_BOARD_DATA ||
    process.env.CLAUDE_PLUGIN_DATA ||
    defaultDataDir()
  );
}

/**
 * Status is produced by the CLI (`transcript-backup --status`), not computed here.
 *
 * Two reasons. The board has no GCS client — it is a separate npm package — and
 * status must be derived from the BUCKET, because a unit archived before the
 * backup index existed (or on another machine, or after the store was cleared)
 * must still offer a Restore. Reading only the backup index meant the cards with
 * the most to recover showed nothing at all.
 *
 * Cached briefly so several open tabs and the 60s client poll share one listing.
 */
interface UnitStatus {
  identifier: string;
  /** The project the unit belongs to (absent from a status file written before projects). */
  projectId?: string;
  transcriptDir: string;
  worktreePath: string;
  worktreeExists: boolean;
  localSessions: number;
  cloudSessions: number;
  missingCount: number;
  pendingCount: number;
  legacyOnly: boolean;
  lastArchivedAt: string | null;
}

interface StatusPayload {
  ok: boolean;
  units: UnitStatus[];
  lastSweepAt: string | null;
  error?: string;
}

const STATUS_TTL_MS = 30_000;
let cache: { at: number; payload: StatusPayload } | null = null;

async function readStatus(): Promise<StatusPayload> {
  const file = readBackupStatusFile();
  if (file) {
    return {
      ok: file.ok,
      units: file.units as UnitStatus[],
      lastSweepAt: file.lastSweepAt,
      ...(file.error ? { error: file.error } : {}),
    };
  }
  if (cache && Date.now() - cache.at < STATUS_TTL_MS) return cache.payload;

  const script = join(dataDir(), 'daemon', 'dist', 'transcript-backup.js');
  if (!existsSync(script)) {
    return { ok: false, units: [], lastSweepAt: null, error: `backup script not found at ${script}` };
  }
  const payload = await new Promise<StatusPayload>((resolve) => {
    execFile(
      process.execPath,
      [script, '--status'],
      { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!stdout) {
          resolve({ ok: false, units: [], lastSweepAt: null, error: stderr.trim() || err?.message || 'no output' });
          return;
        }
        try {
          const lines = stdout.trim().split('\n');
          const parsed = JSON.parse(lines[lines.length - 1]) as { units?: UnitStatus[]; lastSweepAt?: string | null };
          resolve({ ok: true, units: parsed.units ?? [], lastSweepAt: parsed.lastSweepAt ?? null });
        } catch {
          resolve({ ok: false, units: [], lastSweepAt: null, error: stdout.slice(-500) });
        }
      },
    );
  });
  cache = { at: Date.now(), payload };
  return payload;
}

export async function GET(req: Request): Promise<NextResponse> {
  const q = new URL(req.url).searchParams;
  const wanted = q.get('unit');
  const project = q.get('project');
  const status = await readStatus();
  let units = wanted ? status.units.filter((u) => u.identifier === wanted) : status.units;
  if (project) units = units.filter((u) => !u.projectId || u.projectId === project);
  return NextResponse.json({ ...status, units });
}

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = readOnlyResponse();
  if (readOnly) return readOnly;
  let unit: string | undefined;
  let projectId: string | undefined;
  try {
    const body = (await req.json()) as { unit?: string; projectId?: string };
    unit = typeof body?.unit === 'string' && body.unit ? body.unit : undefined;
    projectId = isProjectId(body?.projectId) ? body.projectId : undefined;
  } catch {
    // no body → the whole project
  }

  const script = join(dataDir(), 'daemon', 'dist', 'transcript-backup.js');
  if (!existsSync(script)) {
    return NextResponse.json(
      { ok: false, error: `backup script not found at ${script} — run keel-board bootstrap.` },
      { status: 500 },
    );
  }

  // No --since-hours: a manual backup should bring the target fully up to date,
  // not just whatever moved in the last day.
  const args = [script];
  if (projectId) args.push('--project', projectId);
  if (unit) args.push('--unit', unit);

  cache = null; // a backup changes status; don't serve a stale card for 30s
  return streamProcess({
    command: process.execPath,
    args,
    cwd: projectRoot(dataDir(), projectId),
    timeoutMs: 30 * 60_000,
    banner: unit
      ? `[keel-board] backing up ${unit} — transcript + workflow…\n`
      : `[keel-board] backing up every live worktree${projectId ? ` of ${projectId}` : ''} — transcript + workflow…\n`,
  });
}
