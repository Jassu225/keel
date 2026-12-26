#!/usr/bin/env node
// transcript-restore.ts — CLI: pull a unit's backed-up transcripts back to disk.
//
//   node dist/transcript-restore.js --unit <identifier> [--project <id|name>]
//                                  [--dry-run] [--json]
//                                  [--overwrite] [--workflow] [--overwrite-time-log]
//                                  [--workflow-only] [--workflow-dir <path>]
//
// The unit is looked up in its PROJECT's folder of the bucket
// (<prefix>/<projectId>/<unit>/). The project is --project, else the current
// folder's (tracked.json), else the only project this Mac follows, else the
// restore is refused (lib/backup-project.ts).
//
// The counterpart to transcript-backup.ts, invoked by the board's Restore
// button. LOCAL FILES WIN by default: only sessions missing from
// ~/.claude/projects/<encoded worktree> (Codex's: from ~/.codex/sessions, wherever
// Codex keeps them now) are written, because a transcript on
// disk is the live one Claude Code may still be appending to. `--overwrite`
// exists for the "my local copy is truncated" case and is never the default.
//
// The time log is merged by default (cloud events the local log lacks are
// appended); `--overwrite-time-log` replaces the local log with the cloud copy —
// an escape hatch for a corrupted local log only, so the board does not offer it:
// backups upload the union of both logs, so replacing can only drop local events
// logged since the last backup.
// `--workflow` also unpacks workflow.tar.zst into the unit's workflow folder —
// the live worktree's, else the main checkout's — filling in missing files only
// unless `--overwrite`. `--workflow-only` restores just that folder (no
// sessions, no time log) and `--workflow-dir` names where it goes: keel start
// restores the folder before it writes state.yaml, and the sessions only once
// the worktree they belong to exists. The time log is written to
// <KEEL_TIME_DIR>/<projectId>/<unit>.jsonl.
//
// Restores the CONVERSATION, not the worktree. If the worktree is gone, the
// encoded transcript path matches no live directory and `--resume` still won't
// list the session until that worktree exists again — the board says so.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, loadConfig } from './lib/config.js';
import { loadDataEnv } from './lib/envfile.js';
import { listObjects, readArchiveSettings, resolveBinary, resolveGcsConfig } from './lib/archive-core.js';
import {
  discoverCompletedTargets,
  discoverTargets,
  bucketUnitId,
  matchUnitId,
  restoreUnit,
  unitPrefix,
  type UnitTarget,
} from './lib/transcript-archive.js';
import { isCodexRel } from './lib/codex-sessions.js';
import { loadArchiveIndex } from './lib/archive-index.js';
import { createProvider } from './lib/db/index.js';
import { CLAUDE_PROJECTS_DIR, encodeProjectDir } from './lib/paths.js';
import { flagValue, resolveBackupProject } from './lib/backup-project.js';
import { boardFiles } from './lib/keel-home.mjs';

function log(m: string): void {
  process.stdout.write(`[keel-board restore] ${m}\n`);
}
function err(m: string): void {
  process.stderr.write(`[keel-board restore] ${m}\n`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const unit = argv[argv.indexOf('--unit') + 1];
  const dryRun = argv.includes('--dry-run');
  const overwrite = argv.includes('--overwrite');
  const overwriteTimeLog = argv.includes('--overwrite-time-log');
  const workflowOnly = argv.includes('--workflow-only');
  const workflow = workflowOnly || argv.includes('--workflow');
  const workflowDirAt = argv.indexOf('--workflow-dir');
  const workflowDir = workflowDirAt >= 0 ? argv[workflowDirAt + 1] : undefined;
  const json = argv.includes('--json');
  const projectArg = flagValue(argv, '--project');
  const fail = (msg: string, code = 1): never => {
    if (json) process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
    else err(msg);
    process.exit(code);
  };

  if (!unit || unit.startsWith('--')) fail('usage: transcript-restore --unit <identifier>', 2);
  if (workflowDirAt >= 0 && (!workflowDir || workflowDir.startsWith('--'))) fail('--workflow-dir needs a path', 2);

  loadDataEnv(boardFiles(dataDir()).env);

  // Prefer a live worktree, so the restore lands where Claude Code will look.
  // Then the same fallbacks the board's status uses to decide a Restore is on
  // offer (unitStatuses): the completed-unit record in the main checkout's
  // workflow/ tree, the location stamped on the objects, then the backup index.
  // Resolving any narrower here would show a Restore button that then fails.
  const provider = createProvider(loadConfig());
  const chosen = await resolveBackupProject({
    dataDir: dataDir(),
    arg: projectArg,
    getRows: async () => (await provider.devices().getProjects()).map((r) => ({ id: r.uid, name: r.name })),
  });
  if ('error' in chosen) fail(chosen.error, 2);
  const project = chosen as Exclude<typeof chosen, { error: string }>;
  const projectId = project.id;
  // The project's own archive settings (lib/projectsettings.ts).
  const settings = readArchiveSettings(projectId);
  if (!settings.enabled) fail('GCS archive is disabled in settings — nothing to restore from.');

  const { config, missing } = resolveGcsConfig(settings);
  const zstdPath = resolveBinary('zstd');
  if (!config) fail('GCS archive misconfigured: ' + missing.join('; '));
  if (!zstdPath) fail('zstd not installed (brew install zstd)');
  // The unit id is matched ignoring case everywhere (L13): the local units, the
  // bucket's folder, the backup index; each answer keeps its own spelling.
  const pick = (list: UnitTarget[]): UnitTarget | undefined => {
    const id = matchUnitId(unit, list.map((t) => t.identifier));
    return id === null ? undefined : list.find((t) => t.identifier === id);
  };
  let target: UnitTarget | undefined = pick(discoverTargets(project.scope)) ?? pick(discoverCompletedTargets(project.scope));
  const bucketId = await bucketUnitId(config!, projectId, target?.identifier ?? unit).catch(() => null);
  if (!target && bucketId) {
    // Objects uploaded since stamping began carry their source location.
    const objects = await listObjects(config!, unitPrefix(config!, projectId, bucketId)).catch(() => []);
    const stamped = objects.find((o) => o.srcTranscriptDir || o.srcWorktree);
    if (stamped) {
      target = {
        identifier: bucketId,
        worktreePath: stamped.srcWorktree ?? '',
        transcriptDir:
          stamped.srcTranscriptDir ||
          join(CLAUDE_PROJECTS_DIR, encodeProjectDir(stamped.srcWorktree!)),
        workflowDir: null,
      };
    }
  }
  if (!target) {
    // The backup index (in the store) remembers where the unit's transcripts lived.
    const index = await loadArchiveIndex(provider.backups(), projectId).catch(() => null);
    const known = index ? matchUnitId(unit, Object.keys(index.units)) : null;
    const remembered = known ? index?.units[known] : undefined;
    if (remembered) {
      target = {
        identifier: known!,
        worktreePath: remembered.worktreePath,
        transcriptDir:
          remembered.transcriptDir ||
          join(CLAUDE_PROJECTS_DIR, encodeProjectDir(remembered.worktreePath)),
        workflowDir: null,
      };
    }
  }
  if (!target) {
    fail(
      `no live worktree and no backup record for ${unit} — cannot tell where its ` +
        `transcripts belong. Recreate the worktree, then restore.`,
    );
  }

  const res = await restoreUnit({
    projectId,
    target: target!,
    bucketId,
    gcs: config!,
    zstdPath: zstdPath!,
    overwrite,
    timeLog: overwriteTimeLog ? 'overwrite' : 'merge',
    workflow,
    sessions: !workflowOnly,
    workflowDir,
    projectPath: project.root,
    dryRun,
    log: json ? () => {} : log,
  });

  if (json) {
    process.stdout.write(
      JSON.stringify({
        ok: res.errors.length === 0,
        transcriptDir: target!.transcriptDir,
        worktreeExists: Boolean(target!.worktreePath) && existsSync(target!.worktreePath),
        ...res,
      }) + '\n',
    );
  } else if (!workflowOnly) {
    // --workflow-only: restoreWorkflow already logged the one line there is.
    log(
      `${dryRun ? '[dry run] ' : ''}restored ${res.restored.length}, kept ${res.keptLocal.length} ` +
        `local${res.errors.length ? `, ${res.errors.length} error(s)` : ''} → ${target!.transcriptDir}` +
        `${[...res.restored, ...res.keptLocal].some(isCodexRel) ? " (Codex's: its own sessions folder)" : ''}`,
    );
    if (res.timeLog) {
      const tl = res.timeLog;
      log(
        tl.action === 'merged'
          ? `time log: merged ${tl.added} cloud-only event(s)`
          : tl.action === 'current'
            ? 'time log: already current'
            : `time log: ${tl.action}`,
      );
    }
    // A restored workflow already reported itself (restoreWorkflow logs its line).
    if (res.workflowObject && !workflow) {
      log(`workflow archive available (not restored — pass --workflow): ${res.workflowObject}`);
    }
  }
  process.exit(res.errors.length === 0 ? 0 : 1);
}

main().catch((e) => {
  err(`failed: ${e?.message ?? e}`);
  process.exit(1);
});
