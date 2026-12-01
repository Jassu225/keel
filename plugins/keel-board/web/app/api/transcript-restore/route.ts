// /api/transcript-restore — pull a unit's backed-up transcripts back to disk.
//
// POST { unit: string, projectId: string, overwrite?: boolean, dryRun?: boolean, workflow?: boolean }
//   → NDJSON stream ({ type: 'stdout'|'stderr'|'exit' }), same protocol as
//     /api/run-command and /api/transcript-backup, so the board's one log panel
//     renders a restore exactly like a remove or a backup.
//
// Delegates to dist/transcript-restore.js. Local files win unless `overwrite`
// is passed: a transcript on disk may be the live one Claude Code is appending
// to, so the default only fills in sessions that are MISSING locally — the
// pruned-after-30-days case this exists for.
// `workflow` also unpacks the workflow folder. The time log is always merged.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { streamProcess } from '@/lib/streamproc';
import { readOnlyResponse } from '@/lib/readonly';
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

export async function POST(req: Request): Promise<NextResponse> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = readOnlyResponse();
  if (readOnly) return readOnly;
  let unit = '';
  let projectId = '';
  let overwrite = false;
  let dryRun = false;
  let workflow = false;
  try {
    const body = (await req.json()) as {
      unit?: string;
      projectId?: string;
      overwrite?: boolean;
      dryRun?: boolean;
      workflow?: boolean;
    };
    unit = typeof body?.unit === 'string' ? body.unit.trim() : '';
    projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    overwrite = body?.overwrite === true;
    dryRun = body?.dryRun === true;
    workflow = body?.workflow === true;
  } catch {
    // fall through to the missing-unit error below
  }
  if (!unit) {
    return NextResponse.json({ ok: false, error: 'unit is required' }, { status: 400 });
  }
  if (!isProjectId(projectId)) {
    return NextResponse.json({ ok: false, error: 'projectId is required (the card\'s project)' }, { status: 400 });
  }

  const script = join(dataDir(), 'daemon', 'dist', 'transcript-restore.js');
  if (!existsSync(script)) {
    return NextResponse.json(
      { ok: false, error: `restore script not found at ${script} — run keel-board bootstrap.` },
      { status: 500 },
    );
  }

  const args = [script, '--project', projectId, '--unit', unit];
  if (overwrite) args.push('--overwrite');
  if (dryRun) args.push('--dry-run');
  if (workflow) args.push('--workflow');

  return streamProcess({
    command: process.execPath,
    args,
    cwd: projectRoot(dataDir(), projectId),
    timeoutMs: 30 * 60_000,
    banner: `[keel-board] restoring ${unit} — existing local transcripts are kept${
      overwrite ? ' (OVERWRITE requested)' : ''
    }${workflow ? ', + workflow folder' : ''}…\n`,
  });
}
