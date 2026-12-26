// lib/transcript-archive.ts — the daily transcript backup sweep, and restore.
//
// WHY THIS EXISTS
// Claude Code prunes ~/.claude/projects/**/*.jsonl at 30 days (verified: on this
// machine the oldest surviving JSONL was exactly 30 days old, with none older).
// A session you leave and come back to after a month has therefore lost its
// transcript — `--resume` finds nothing. Until now the ONLY thing that pushed a
// transcript to GCS was the board's Remove button, i.e. the one case where you
// were finished with the work anyway. This sweep covers the opposite case.
//
// WHAT IT UPLOADS
// One object per session JSONL, keyed by its path relative to the transcript
// dir, NOT a tarball of the directory:
//
//   <prefix>/<identifier>/transcript/<sessionId>.jsonl.zst
//   <prefix>/<identifier>/transcript/subagents/<id>.jsonl.zst
//   <prefix>/<identifier>/codex/<YYYY>/<MM>/<DD>/rollout-….jsonl.zst
//
// The last are Codex's session files (lib/codex-sessions.ts), matched to a unit by the
// folder in their first line and copied whole: Codex continues one that is only put back in
// its place, its own database needs nothing. They are not under transcript/, because a
// keel-board from before them restores everything there into Claude Code's folder.
//
// A directory tarball would be actively dangerous here. Once local pruning has
// removed an old session, re-tarring the directory uploads a tree that has LOST
// that file, overwriting a good cloud copy with a lesser one — silently, and
// exactly for the long-lived units this feature is meant to protect. Per-file
// objects make that impossible: pruning locally never deletes from the bucket.
//
// TRIGGER vs ACTION — these are deliberately different
// TRIGGER: a session file whose size or mtime differs from the backup index (see
// archive-index.ts). That is the only trigger; a lone state.yaml touch does
// nothing. state.yaml changes are made from inside a session, so the session
// file changes with them and triggers the unit anyway. That matters: workflow/
// is gitignored, so the workflow.tar.zst refreshed then is its only copy off
// this machine.
//
// ACTION: back up the WHOLE worktree — every session file not already in the
// bucket, plus a refreshed workflow.tar.zst. Not just the file that changed.
//
// Getting this wrong loses data, and did: with the action scoped to files
// modified inside the window, KAR-12770 had 17 local sessions and exactly ONE in
// the bucket. The other 16 were older than the window, so they were skipped —
// and they would never be uploaded, because a finished session never changes
// again. They would simply reach 30 days and be pruned. A session update now
// sweeps up everything that unit has, so resuming an old session finds it.
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  buildTarZst,
  compressFile,
  decompressFile,
  downloadJson,
  downloadObject,
  listObjects,
  type RemoteObject,
  uploadFile,
  uploadJson,
  type GcsConfig,
} from './archive-core.js';
import {
  joinCodex,
  loadArchiveIndex,
  splitCodex,
  unitsOfProject,
  needsUpload,
  safeId,
  reindexOwner,
  saveUnit,
  type ArchiveIndex,
  type ArchivedSession,
  type UnitArchive,
} from './archive-index.js';
import type { BackupStore, RunUpload } from './db/types.js';
import { CodexHistory, isCodexRel, type CodexFiles } from './codex-sessions.js';
import { dataDir } from './config.js';
import { deviceId } from './device.js';
import { CLAUDE_PROJECTS_DIR, encodeProjectDir, ksTimeDir } from './paths.js';
import { isProjectId, type ProjectContext } from './projects.js';
import { parseStateYaml } from './stateyaml.js';
import { mergeLogs, missingLines } from './time-log-merge.js';
import { listWorktrees } from './worktree.js';

/** What the target discovery needs of a project: its main checkouts (the registry allows two clones). A `ProjectContext` fits. */
export type ProjectScope = Pick<ProjectContext, 'roots'>;

/** A unit the sweep can act on: one git worktree of the tracked project. */
export interface UnitTarget {
  identifier: string;
  worktreePath: string;
  transcriptDir: string; // ~/.claude/projects/<encoded worktree path>
  workflowDir: string | null; // <worktree>/workflow, when present
}

/** Object-name-safe identifier — mirrors the removal path's rule so both write
 * under the same per-unit prefix. */
/** Per-unit manifest object name, written next to the unit's data. */
export const MANIFEST_NAME = 'manifest.json';

/** The unit's time log in the bucket, beside its transcript/ and workflow. */
export const TIME_LOG_OBJECT = 'time-log.jsonl.zst';

/** Where this unit's time log is written now: `<KEEL_TIME_DIR>/<projectId>/<unit>.jsonl` (D9). Restore and merge write here. */
export function timeLogPath(projectId: string, identifier: string): string {
  return join(ksTimeDir(), projectId, `${safeId(identifier)}.jsonl`);
}

/** The flat path from before projects, `<KEEL_TIME_DIR>/<unit>.jsonl`: read when the new one is missing. */
export function legacyTimeLogPath(identifier: string): string {
  return join(ksTimeDir(), `${safeId(identifier)}.jsonl`);
}

/** The time log to read: the new path, else the old flat one, else the new path (which does not exist yet). */
export function readableTimeLogPath(projectId: string, identifier: string): string {
  const now = timeLogPath(projectId, identifier);
  if (existsSync(now)) return now;
  const old = legacyTimeLogPath(identifier);
  return existsSync(old) ? old : now;
}

export { safeId };

/** A project's folder in the bucket: `<prefix>/<projectId>/` (D8). Throws for a project id that is not one: an empty one would address the old flat layout. */
export function projectRoot(gcs: GcsConfig, projectId: string): string {
  if (!isProjectId(projectId)) throw new Error(`not a project id: ${JSON.stringify(projectId)}`);
  return [gcs.prefix, projectId].filter(Boolean).join('/') + '/';
}

/** A unit's folder in the bucket: `<prefix>/<projectId>/<safeId(unit)>/`. */
export function unitPrefix(gcs: GcsConfig, projectId: string, identifier: string): string {
  return `${projectRoot(gcs, projectId)}${safeId(identifier)}/`;
}

/** Whether `tail` is a path a unit folder holds: its manifest, workflow, time log, a per-file transcript or the old tarball. */
export function isUnitTail(tail: string): boolean {
  return (
    tail === MANIFEST_NAME ||
    tail === 'workflow.tar.zst' ||
    tail === TIME_LOG_OBJECT ||
    tail === 'transcript.tar.zst' ||
    (tail.startsWith('transcript/') && tail.endsWith('.zst') && tail.length > 'transcript/.zst'.length) ||
    isCodexTail(tail)
  );
}

const isCodexTail = (tail: string): boolean => tail.endsWith('.zst') && isCodexRel(tail.slice(0, -'.zst'.length));

/** A session file's name under the unit's folder in the bucket: `rel` is relative to transcript/, or a Codex one's own `codex/…`. */
const objectTail = (rel: string): string => (isCodexRel(rel) ? `${rel}.zst` : `transcript/${rel}.zst`);

/** The other way: a tail's `rel`, or null when it is no session file. */
function sessionRel(tail: string): string | null {
  if (isCodexTail(tail)) return tail.slice(0, -'.zst'.length);
  return tail.startsWith('transcript/') && tail.endsWith('.zst') ? tail.slice('transcript/'.length, -'.zst'.length) : null;
}

/**
 * A unit's session files on this Mac, `rel` → path: Claude Code's from its transcript
 * folder, Codex's by the folder they began in. `known` (what the bucket has of the unit)
 * adds the Codex files that name another folder, as one restored from a Mac with other paths.
 */
function localSessions(t: Pick<UnitTarget, 'transcriptDir' | 'worktreePath'>, codex: CodexFiles, known: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  if (t.transcriptDir) for (const rel of sessionFiles(t.transcriptDir)) out.set(rel, join(t.transcriptDir, rel));
  for (const f of codex.of(realpathOr(t.worktreePath))) out.set(f.rel, f.abs);
  for (const rel of known) {
    const abs = isCodexRel(rel) && !out.has(rel) ? codex.find(rel) : null;
    if (abs) out.set(rel, abs);
  }
  return out;
}

/**
 * Split an object name of the D8 layout, `<prefix>/<projectId>/<unit>/<tail>`.
 * Null for a name outside `gcs.prefix`, one with fewer than three parts, a
 * first part that is not a project id, or a tail no unit folder holds
 * (`isUnitTail`): the last test is what tells the OLD layout
 * `<prefix>/<unit>/transcript/<id>.jsonl.zst` (a unit whose name happens to be
 * a valid project id, such as `fix-login`) from the new one, since its tail
 * would read `<id>.jsonl.zst`. `_legacy-backup/…` never parses.
 */
export function parseObjectName(gcs: GcsConfig, name: string): { projectId: string; unit: string; tail: string } | null {
  const root = gcs.prefix ? `${gcs.prefix}/` : '';
  if (!name.startsWith(root)) return null;
  const parts = name.slice(root.length).split('/');
  if (parts.length < 3) return null;
  const [projectId, unit, ...rest] = parts;
  const tail = rest.join('/');
  if (!isProjectId(projectId) || !unit || !isUnitTail(tail)) return null;
  return { projectId, unit, tail };
}

/**
 * Every worktree of the project (each of its roots' `git worktree list`), as a sweep target.
 *
 * Scope is deliberately "reachable via a live worktree": a session whose
 * worktree is gone was removed through the board, which already archived it,
 * and its transcript can no longer grow. `git worktree list` is the authority —
 * the daemon's last-known worktreePaths can lag.
 */
export function discoverTargets(scope: ProjectScope): UnitTarget[] {
  const targets: UnitTarget[] = [];
  const seen = new Set<string>();
  for (const { root: projectPath } of scope.roots) {
    const index = buildIdentityIndex(projectPath);
    for (const wt of listWorktrees(projectPath)) {
      const real = realpathOr(wt.path);
      if (seen.has(real)) continue;
      seen.add(real);
      const found = index.get(real) ?? identityFromWorktree(wt.path);
      // Prefer the worktree's OWN copy of the unit's workflow dir — that is the
      // one being edited. But a worktree whose branch predates the commit that
      // added its workflow dir does not have that copy, and returning null there
      // meant the unit's workflow was never archived at all; fall back to the main
      // checkout's copy, which is better than nothing.
      const own = found ? join(wt.path, found.workflowRel) : null;
      const shared = found ? join(projectPath, found.workflowRel) : null;
      targets.push({
        identifier: found?.identifier ?? basename(wt.path),
        worktreePath: wt.path,
        transcriptDir: join(CLAUDE_PROJECTS_DIR, encodeProjectDir(wt.path)),
        workflowDir: own && existsSync(own) ? own : shared && existsSync(shared) ? shared : null,
      });
    }
  }
  return targets;
}

/**
 * Units whose worktree is GONE — completed work that `discoverTargets` cannot
 * see because `git worktree list` no longer mentions it.
 *
 * Discovery runs off the main checkout's workflow tree: each
 * state.yaml records the `worktree_dir` it belonged to, and the transcript dir
 * survives under ~/.claude/projects/ after `git worktree remove`, so the
 * conversation is still recoverable even though the code checkout is not. Units
 * whose worktree is still live are skipped — they belong to discoverTargets.
 *
 * This is the old `backfill-archive` selection rule, kept as a target set rather
 * than a second uploader so everything funnels through one sweep().
 */
export function discoverCompletedTargets(scope: ProjectScope): UnitTarget[] {
  const live = new Set(scope.roots.flatMap((r) => listWorktrees(r.root).map((w) => realpathOr(w.path))));
  const targets: UnitTarget[] = [];
  const seen = new Set<string>();
  for (const path of scope.roots.flatMap((r) => findStateYamls(join(r.root, 'workflow')))) {
    const parsed = parseStateYaml(path);
    if (!parsed?.doc.identifier) continue;
    const { identifier, worktreeDir } = parsed.doc;
    if (!worktreeDir || live.has(realpathOr(worktreeDir))) continue;
    if (seen.has(identifier)) continue; // two clones of one project hold the same record
    seen.add(identifier);
    const transcriptDir = join(CLAUDE_PROJECTS_DIR, encodeProjectDir(worktreeDir));
    const workflowDir = dirname(path);
    // Nothing left on disk for either half → nothing this tool can archive.
    if (!existsSync(transcriptDir) && !existsSync(workflowDir)) continue;
    targets.push({
      identifier,
      worktreePath: worktreeDir,
      transcriptDir,
      workflowDir: existsSync(workflowDir) ? workflowDir : null,
    });
  }
  return targets;
}

/** A unit's identity, plus where its workflow dir sits relative to a worktree
 * root (`workflow/<user>/<slug>` or `workflow/<user>/tickets/<id>`). */
interface UnitIdentity {
  identifier: string;
  workflowRel: string;
}

/**
 * Map realpath(worktree_dir) → unit identity, built ONCE from the main
 * checkout's workflow tree.
 *
 * Two traps this navigates. First, `workflow/` is gitignored but copied whole
 * into each new worktree (create-worktree), so every worktree carries every
 * unit's state.yaml — the only file that identifies a given
 * worktree is the one whose own `worktree_dir` points back at it, never "the
 * first one on disk" (that bug made five unrelated worktrees share one object
 * prefix). Second, the tree is not one shape: project units sit at
 * `workflow/<user>/<slug>/` while tickets sit at
 * `workflow/<user>/tickets/<id>/`, so this walks instead of globbing a fixed
 * depth — the fixed-depth version silently matched nothing for every ticket.
 *
 * Taking the identifier from state.yaml also keeps the sweep aligned with the
 * removal path, which keys on the board card's identifier — the same value, so
 * both write under the same per-unit prefix.
 */
function buildIdentityIndex(projectPath: string): Map<string, UnitIdentity> {
  const index = new Map<string, UnitIdentity>();
  for (const path of findStateYamls(join(projectPath, 'workflow'))) {
    const parsed = parseStateYaml(path);
    if (!parsed?.doc.identifier || !parsed.doc.worktreeDir) continue;
    index.set(realpathOr(parsed.doc.worktreeDir), {
      identifier: parsed.doc.identifier,
      workflowRel: relative(projectPath, dirname(path)),
    });
  }
  return index;
}

/** Fallback for a unit whose state.yaml has not reached the main checkout yet:
 * walk the worktree's own workflow tree. Only runs for worktrees the index
 * missed, so the common case parses each state.yaml once per sweep. */
function identityFromWorktree(worktreePath: string): UnitIdentity | null {
  const self = realpathOr(worktreePath);
  for (const path of findStateYamls(join(worktreePath, 'workflow'))) {
    const parsed = parseStateYaml(path);
    if (!parsed?.doc.identifier || !parsed.doc.worktreeDir) continue;
    if (realpathOr(parsed.doc.worktreeDir) !== self) continue;
    return { identifier: parsed.doc.identifier, workflowRel: relative(worktreePath, dirname(path)) };
  }
  return null;
}

/** Every state.yaml under `root`, depth-capped so a stray deep tree can't turn
 * the sweep into a full-disk walk. */
function findStateYamls(root: string, maxDepth = 5): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    for (const e of safeDirents(dir)) {
      if (e.isDirectory()) walk(join(dir, e.name), depth + 1);
      else if (e.isFile() && e.name === 'state.yaml') out.push(join(dir, e.name));
    }
  };
  walk(root, 0);
  return out;
}

/** Total bytes of the files under `dir`: a workflow folder's size before it is tarred and compressed. */
function dirBytes(dir: string): number {
  let total = 0;
  for (const e of safeDirents(dir)) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(p);
    else if (e.isFile()) {
      try {
        total += statSync(p).size;
      } catch {
        // vanished mid-walk
      }
    }
  }
  return total;
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p; // path may not exist (a stale worktree_dir) — compare as written
  }
}

/** Session JSONL paths under a transcript dir, relative to it (so
 * `subagents/x.jsonl` stays distinct from `x.jsonl`). */
export function sessionFiles(transcriptDir: string): string[] {
  const rels: string[] = [];
  for (const e of safeDirents(transcriptDir)) {
    if (e.isFile() && e.name.endsWith('.jsonl')) rels.push(e.name);
  }
  for (const e of safeDirents(join(transcriptDir, 'subagents'))) {
    if (e.isFile() && e.name.endsWith('.jsonl')) rels.push(join('subagents', e.name));
  }
  return rels;
}

function safeDirents(dir: string): import('node:fs').Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * A sweep target for one worktree, for callers that have a path in hand rather
 * than a project root — notably the removal hook, which runs against a worktree
 * that is about to be deleted.
 */
export function targetForWorktree(worktreePath: string, identifier?: string, scope?: ProjectScope): UnitTarget {
  const id = identifier?.trim() || null;
  const roots = (scope?.roots ?? []).map((r) => r.root);
  // Older state.yamls carry no worktree_dir, so identityFromWorktree misses them;
  // the removal hook still hands us the identifier, which names the unit's dir.
  // Never fall back to the whole `workflow/` folder: it holds every unit's
  // tree (create-worktree copies it whole), and restoring that archive nested
  // the lot inside one ticket's folder.
  let found: UnitIdentity | null = identityFromWorktree(worktreePath) ?? (id ? identityByIdentifier(worktreePath, id) : null);
  // The main checkout's copy of the unit's workflow dir, from the first root that has one.
  let shared: string | null = null;
  for (const root of roots) {
    const f = found ?? (id ? identityByIdentifier(root, id) : null);
    if (!f) continue;
    const dir = join(root, f.workflowRel);
    if (found === null) found = f;
    if (existsSync(dir)) {
      shared = dir;
      break;
    }
  }
  const own = found ? join(worktreePath, found.workflowRel) : null;
  return {
    identifier: id || found?.identifier || basename(worktreePath),
    worktreePath,
    transcriptDir: join(CLAUDE_PROJECTS_DIR, encodeProjectDir(worktreePath)),
    workflowDir: own && existsSync(own) ? own : shared,
  };
}

/** The unit whose state.yaml names `identifier`, under `root`'s workflow tree. */
function identityByIdentifier(root: string, identifier: string): UnitIdentity | null {
  for (const path of findStateYamls(join(root, 'workflow'))) {
    if (parseStateYaml(path)?.doc.identifier === identifier) {
      return { identifier, workflowRel: relative(root, dirname(path)) };
    }
  }
  return null;
}

/**
 * The local time log merged with the bucket's copy, written to a temp file the
 * caller uploads and deletes. `added` counts the cloud-only events kept.
 */
async function mergeWithCloudTimeLog(
  gcs: GcsConfig,
  zstdPath: string,
  localFile: string,
  object: string,
): Promise<{ file: string; added: number }> {
  const tmpZst = join(tmpdir(), `keel-board-sweep-time-${process.pid}-${randomUUID()}.zst`);
  const tmpCloud = `${tmpZst}.jsonl`;
  const out = join(tmpdir(), `keel-board-sweep-time-${process.pid}-${randomUUID()}.merged.jsonl`);
  try {
    await downloadObject(gcs, object, tmpZst);
    await decompressFile(tmpZst, tmpCloud, zstdPath);
    const local = readFileSync(localFile, 'utf8');
    const cloud = readFileSync(tmpCloud, 'utf8');
    writeFileSync(out, mergeLogs(local, cloud));
    return { file: out, added: missingLines(local, cloud).length };
  } finally {
    for (const f of [tmpZst, tmpCloud]) {
      try {
        unlinkSync(f);
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

/** Compress one session file, upload it with its source stamp, and return the
 * index record for it. The single place a session object is written — the sweep
 * and the legacy migration both go through here, so stamps and object naming
 * cannot drift apart. */
export async function compressAndStamp(opts: {
  gcs: GcsConfig;
  zstdPath: string;
  file: string;
  object: string;
  size: number;
  mtimeMs: number;
  worktreePath?: string;
  transcriptDir?: string;
}): Promise<ArchivedSession> {
  const { gcs, zstdPath, file, object, size, mtimeMs, worktreePath, transcriptDir } = opts;
  const tmp = join(tmpdir(), `keel-board-obj-${process.pid}-${randomUUID()}.zst`);
  try {
    await compressFile(file, tmp, zstdPath);
    const compressedSize = statSync(tmp).size;
    await uploadFile(gcs, tmp, object, {
      srcSize: size,
      srcMtimeMs: mtimeMs,
      srcWorktree: worktreePath,
      srcTranscriptDir: transcriptDir,
    });
    return {
      size,
      mtimeMs,
      compressedSize,
      object: `gs://${gcs.bucket}/${object}`,
      uploadedAt: new Date().toISOString(),
    };
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort temp cleanup
    }
  }
}

export interface SweepOpts {
  targets: UnitTarget[];
  gcs: GcsConfig;
  zstdPath: string;
  /** Only consider session files modified at or after this epoch ms. */
  sinceMs: number;
  /** Ignore both the window and the index — re-upload everything present. */
  force?: boolean;
  dryRun?: boolean;
  log: (msg: string) => void;
  /** Where the index lives. Null: the store is down and the run goes without
   * one (only a `force` run can: it ignores the index anyway). */
  store: BackupStore | null;
  projectId: string;
}

export interface UnitSweepResult {
  identifier: string;
  uploaded: string[]; // rel paths
  skipped: number; // already in the bucket / outside the trigger window
  workflow: boolean;
  /** The time log went up this sweep. */
  timeLog: boolean;
  /** Everything this unit put in the bucket this sweep, with source sizes (the run history lists them). */
  uploads: RunUpload[];
  errors: string[];
  /** Nothing to do: no session file differs from what is already archived. */
  upToDate: boolean;
  /** Session files this unit has on disk, for an honest "N already backed up". */
  localSessions: number;
}

export interface SweepResult {
  units: UnitSweepResult[];
  uploadedCount: number;
  errorCount: number;
  dryRun: boolean;
}

/**
 * Upload every changed session file for each target, plus a refreshed
 * workflow.tar.zst for units that had one.
 *
 * The index is written after EACH unit rather than once at the end, so an
 * interrupted sweep doesn't re-upload everything it already did.
 */
export async function sweep(opts: SweepOpts): Promise<SweepResult> {
  const { targets, gcs, zstdPath, sinceMs, force = false, dryRun = false, log, store, projectId } = opts;
  const index: ArchiveIndex = store ? await loadArchiveIndex(store, projectId) : { units: {} };
  const codex = new CodexHistory().backupFiles();
  const results: UnitSweepResult[] = [];
  let uploadedCount = 0;
  let errorCount = 0;

  for (const t of targets) {
    const res: UnitSweepResult = {
      identifier: t.identifier,
      uploaded: [],
      skipped: 0,
      workflow: false,
      timeLog: false,
      uploads: [],
      errors: [],
      upToDate: false,
      localSessions: 0,
    };
    const prev = index.units[t.identifier];
    const sessions: Record<string, ArchivedSession> = { ...(prev?.sessions ?? {}) };
    const prefix = unitPrefix(gcs, projectId, t.identifier);

    // Reconcile the index against the BUCKET before trusting it. The index is a
    // cache, and an object deleted in the cloud (console, lifecycle rule, a
    // colleague tidying up) leaves the cache claiming a backup that no longer
    // exists — the sweep then reports "nothing to upload" and the data stays
    // gone. One list call per unit makes deletion self-healing.
    let remote: Set<string>;
    try {
      remote = new Set((await listObjects(gcs, prefix)).map((o) => o.name));
    } catch (e) {
      // A listing failure must not stop the sweep; fall back to trusting the
      // index, which errs towards uploading less rather than losing data.
      log(`WARNING: could not list gs://${gcs.bucket}/${prefix} — ${(e as Error).message}`);
      remote = new Set(
        [...Object.values(sessions), ...(prev?.timeLog ? [prev.timeLog] : [])].map((v) =>
          v.object.replace(`gs://${gcs.bucket}/`, ''),
        ),
      );
    }
    let vanished = 0;
    for (const rel of Object.keys(sessions)) {
      if (!remote.has(`${prefix}${objectTail(rel)}`)) {
        delete sessions[rel];
        vanished++;
      }
    }
    const workflowGone = Boolean(prev?.workflow) && !remote.has(`${prefix}workflow.tar.zst`);
    if (vanished || workflowGone) {
      log(
        `${t.identifier}: ${vanished} archived session(s)${workflowGone ? ' + workflow' : ''} ` +
          `missing from the bucket — re-uploading`,
      );
    }

    // Pass 1 — stat everything and work out whether this unit is triggered.
    interface Candidate {
      rel: string;
      abs: string;
      size: number;
      mtimeMs: number;
      changed: boolean;
    }
    const candidates: Candidate[] = [];
    const inBucket = [...remote].map((name) => sessionRel(name.slice(prefix.length))).filter((rel) => rel !== null);
    for (const [rel, abs] of localSessions(t, codex, inBucket)) {
      if (abs.endsWith('.zst')) continue; // compressed by Codex: the bucket's copy is the whole session
      try {
        const st = statSync(abs);
        candidates.push({
          rel,
          abs,
          size: st.size,
          mtimeMs: st.mtimeMs,
          changed: needsUpload(sessions[rel], st.size, st.mtimeMs),
        });
      } catch {
        continue; // pruned or rotated between readdir and stat
      }
    }
    // `sinceMs` narrows only the TRIGGER (a cheap "did anything happen lately"
    // filter for the nightly run) — never which files get uploaded.
    const triggered =
      force ||
      workflowGone ||
      // A Codex file the bucket never had counts at any age: a ticket quiet since before
      // keel-board backed Codex up would otherwise never send its sessions.
      candidates.some((c) => c.changed && (c.mtimeMs >= sinceMs || (isCodexRel(c.rel) && !sessions[c.rel])));
    res.skipped = triggered ? candidates.filter((c) => !c.changed).length : candidates.length;
    res.localSessions = candidates.length;
    res.upToDate = !triggered;

    // Say so out loud. "0 file(s)" alone is indistinguishable from a failure —
    // the user cannot tell "already safe" from "silently did nothing", and a
    // no-op click reads as a broken button.
    if (!triggered && candidates.length > 0 && targets.length <= 5) {
      const known = Object.keys(prev?.sessions ?? {}).length;
      const when = prev?.lastArchivedAt
        ? ` (last backed up ${new Date(prev.lastArchivedAt).toLocaleString()})`
        : '';
      log(
        `${t.identifier}: up to date — ${candidates.length} session file(s) on disk, ` +
          `${known} already in the bucket, nothing changed${when}`,
      );
    }

    // Pass 2 — the unit is in play, so bring the whole worktree up to date.
    const due = triggered ? candidates.filter((x) => force || x.changed) : [];
    for (const c of due) {
      const { rel, abs, size, mtimeMs } = c;

      const object = `${prefix}${objectTail(rel)}`;
      if (dryRun) {
        log(`would upload ${t.identifier}/${rel} → gs://${gcs.bucket}/${object}`);
        res.uploaded.push(rel);
        uploadedCount++;
        continue;
      }

      try {
        sessions[rel] = await compressAndStamp({
          gcs,
          zstdPath,
          file: abs,
          object,
          size,
          mtimeMs,
          worktreePath: t.worktreePath,
          transcriptDir: t.transcriptDir,
        });
        res.uploaded.push(rel);
        res.uploads.push({ path: objectTail(rel).slice(0, -'.zst'.length), kind: 'session', size, compressedSize: sessions[rel]?.compressedSize });
        uploadedCount++;
        log(`uploaded ${t.identifier}/${rel} (${size} B)`);
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        res.errors.push(`${rel}: ${msg}`);
        errorCount++;
        log(`FAILED ${t.identifier}/${rel} — ${msg}`);
      }
    }

    // Workflow travels with the transcript: a triggered unit refreshes it too,
    // even if every session file turned out to be already uploaded. Under
    // `force` (an explicit archive — a removal, or a manual --force) it goes up
    // regardless, since a worktree whose transcripts were already pruned still
    // has workflow state worth keeping.
    let workflow = workflowGone ? null : prev?.workflow ?? null;
    if (t.workflowDir && (force || triggered || workflowGone)) {
      const object = `${prefix}workflow.tar.zst`;
      if (dryRun) {
        log(`would refresh ${t.identifier} workflow → gs://${gcs.bucket}/${object}`);
        res.workflow = true;
      } else {
        const tmp = join(tmpdir(), `keel-board-sweep-wf-${process.pid}.tar.zst`);
        try {
          await buildTarZst(dirname(t.workflowDir), basename(t.workflowDir), tmp, zstdPath, [
            '-19',
          ]);
          await uploadFile(gcs, tmp, object);
          workflow = {
            object: `gs://${gcs.bucket}/${object}`,
            size: statSync(tmp).size,
            uploadedAt: new Date().toISOString(),
          };
          res.workflow = true;
          res.uploads.push({ path: 'workflow.tar.zst', kind: 'workflow', size: dirBytes(t.workflowDir), compressedSize: workflow.size });
          log(`refreshed ${t.identifier} workflow.tar.zst`);
        } catch (e) {
          const msg = (e as Error)?.message ?? String(e);
          res.errors.push(`workflow: ${msg}`);
          errorCount++;
          log(`FAILED ${t.identifier} workflow — ${msg}`);
        } finally {
          try {
            unlinkSync(tmp);
          } catch {
            // best-effort temp cleanup
          }
        }
      }
    }

    // The time log goes up whenever it changed, on its own clock: it grows with
    // every turn, and unlike a transcript nothing else (a session file changing)
    // has to trigger it. Same stamping and object rules as a session file.
    let timeLog = prev?.timeLog ?? null;
    const timeLogObject = `${prefix}${TIME_LOG_OBJECT}`;
    if (timeLog && !remote.has(timeLogObject)) timeLog = null; // deleted in the cloud: re-upload
    const timeLogFile = readableTimeLogPath(projectId, t.identifier);
    let timeLogStat: { size: number; mtimeMs: number } | null = null;
    try {
      timeLogStat = statSync(timeLogFile);
    } catch {
      timeLogStat = null; // nothing logged for this unit (yet)
    }
    if (timeLogStat && (force || needsUpload(timeLog ?? undefined, timeLogStat.size, timeLogStat.mtimeMs))) {
      if (dryRun) {
        log(`would upload ${t.identifier} time log → gs://${gcs.bucket}/${timeLogObject}`);
        res.timeLog = true;
      } else {
        let merged: { file: string; added: number } | null = null;
        try {
          // Upload the UNION with the cloud copy, never the local file alone: a
          // fresh local log (a short session on a new machine, before any
          // restore) would otherwise replace the bucket's full history. The
          // stamp stays the local file's, so change detection is unaffected.
          if (remote.has(timeLogObject)) merged = await mergeWithCloudTimeLog(gcs, zstdPath, timeLogFile, timeLogObject);
          timeLog = await compressAndStamp({
            gcs,
            zstdPath,
            file: merged?.file ?? timeLogFile,
            object: timeLogObject,
            size: timeLogStat.size,
            mtimeMs: timeLogStat.mtimeMs,
          });
          res.timeLog = true;
          res.uploads.push({ path: TIME_LOG_OBJECT, kind: 'time-log', size: timeLogStat.size, compressedSize: timeLog.compressedSize });
          log(
            `uploaded ${t.identifier} time log (${timeLogStat.size} B)` +
              (merged?.added ? `, keeping ${merged.added} cloud-only event(s)` : ''),
          );
        } catch (e) {
          const msg = (e as Error)?.message ?? String(e);
          res.errors.push(`time log: ${msg}`);
          errorCount++;
          log(`FAILED ${t.identifier} time log — ${msg}`);
        } finally {
          if (merged) {
            try {
              unlinkSync(merged.file);
            } catch {
              // best-effort temp cleanup
            }
          }
        }
      }
    }

    // Only record a unit that actually has something in the bucket. Writing an
    // entry for every worktree scanned left 28 empty records in a 33-worktree
    // project, which the board would then render as units "known to the backup"
    // with nothing behind them.
    const hasContent = Object.keys(sessions).length > 0 || workflow !== null || timeLog !== null;
    if (!dryRun && hasContent && (res.uploaded.length > 0 || res.timeLog || res.errors.length === 0)) {
      const unit: UnitArchive = {
        identifier: t.identifier,
        worktreePath: t.worktreePath,
        transcriptDir: t.transcriptDir,
        sessions,
        workflow,
        timeLog,
        lastArchivedAt:
          res.uploaded.length > 0 ? new Date().toISOString() : prev?.lastArchivedAt ?? '',
      };
      index.units[t.identifier] = unit;
      await persistUnit(store, projectId, unit, log);

      // Per-unit manifest, uploaded alongside the data it describes. The index
      // lives in this machine's store — lose that and every unit goes blind at
      // once — whereas this travels WITH the unit: one manifest per
      // worktree, owned by that worktree, readable straight from the console,
      // and enough to rebuild the index entry exactly. Object metadata can do
      // the same job but only via a full listing, and is easy to overlook.
      if (res.uploaded.length > 0 || res.workflow || res.timeLog) {
        await uploadJson(gcs, `${prefix}${MANIFEST_NAME}`, splitCodex(unit)).catch((e: Error) =>
          log(`WARNING: could not write ${t.identifier} manifest — ${e.message}`),
        );
      }
    }
    results.push(res);
  }

  return { units: results, uploadedCount, errorCount, dryRun };
}

/** The index is a CACHE of what was uploaded, so a failed write must never fail
 * the sweep: the objects are already in the bucket, and the removal hook aborts
 * a worktree deletion on any non-zero exit. Losing an entry only costs a
 * redundant upload next run. */
async function persistUnit(
  store: BackupStore | null,
  projectId: string,
  unit: UnitArchive,
  log: (msg: string) => void,
): Promise<void> {
  if (!store) return;
  try {
    await saveUnit(store, projectId, unit);
  } catch (e) {
    log(`WARNING: could not record ${unit.identifier} in the backup index — ${(e as Error)?.message ?? e}`);
  }
}

/**
 * Rebuild the backup index entry for one unit from the bucket.
 *
 * The index is a cache, and losing it (new machine, cleared plugin data dir) used
 * to mean the board went blind and the next sweep re-uploaded everything. Since
 * uploads stamp the source size/mtime onto each object, a single listing is
 * enough to reconstruct exactly what a sweep would have written.
 *
 * Objects uploaded before stamping existed carry no source metadata; those are
 * recorded with size/mtime 0 so they read as "changed" and re-upload once, which
 * is the safe direction.
 */
export async function reindexUnit(
  projectId: string,
  identifier: string,
  target: Pick<UnitTarget, 'worktreePath' | 'transcriptDir'> | null,
  gcs: GcsConfig,
  log: (msg: string) => void,
): Promise<UnitArchive | null> {
  const unitRoot = unitPrefix(gcs, projectId, identifier);

  // The manifest is authoritative when present: it was written by the sweep that
  // uploaded the data, so it needs no reconstruction.
  const manifest = await downloadJson<UnitArchive>(gcs, `${unitRoot}${MANIFEST_NAME}`);
  if (manifest?.sessions && manifest.transcriptDir) {
    const unit = joinCodex(manifest);
    log(
      `${identifier}: ${Object.keys(unit.sessions).length} session(s) from manifest` +
        `${unit.workflow ? ' + workflow' : ''}`,
    );
    return unit;
  }

  const objects = await listObjects(gcs, unitRoot);
  if (objects.length === 0) {
    log(`${identifier}: nothing in the bucket`);
    return null;
  }

  const sessions: Record<string, ArchivedSession> = {};
  let workflow: UnitArchive['workflow'] = null;
  let timeLog: ArchivedSession | null = null;
  let unstamped = 0;
  // Prefer the location stamped on the objects: for a unit whose worktree is
  // gone, that is the only surviving record of where its transcripts belonged.
  let worktreePath = target?.worktreePath ?? '';
  let transcriptDir = target?.transcriptDir ?? '';

  for (const obj of objects) {
    if (obj.name === `${unitRoot}workflow.tar.zst`) {
      workflow = {
        object: `gs://${gcs.bucket}/${obj.name}`,
        size: obj.size,
        uploadedAt: obj.updated ?? '',
      };
      continue;
    }
    if (obj.name === `${unitRoot}${TIME_LOG_OBJECT}`) {
      timeLog = {
        size: obj.srcSize ?? 0,
        mtimeMs: obj.srcMtimeMs ?? 0,
        object: `gs://${gcs.bucket}/${obj.name}`,
        uploadedAt: obj.updated ?? '',
      };
      continue;
    }
    if (obj.name === `${unitRoot}${MANIFEST_NAME}`) continue;
    const rel = sessionRel(obj.name.slice(unitRoot.length));
    if (rel === null) continue;
    if (obj.srcSize === undefined || obj.srcMtimeMs === undefined) unstamped++;
    if (!worktreePath && obj.srcWorktree) worktreePath = obj.srcWorktree;
    if (!transcriptDir && obj.srcTranscriptDir) transcriptDir = obj.srcTranscriptDir;
    sessions[rel] = {
      size: obj.srcSize ?? 0,
      mtimeMs: obj.srcMtimeMs ?? 0,
      object: `gs://${gcs.bucket}/${obj.name}`,
      uploadedAt: obj.updated ?? '',
    };
  }

  log(
    `${identifier}: ${Object.keys(sessions).length} session object(s)` +
      `${workflow ? ' + workflow' : ''}` +
      `${timeLog ? ' + time log' : ''}` +
      `${unstamped ? `, ${unstamped} without source metadata (will re-upload once)` : ''}`,
  );

  if (!transcriptDir) {
    log(`${identifier}: no stamped transcript dir and no live worktree — cannot place a restore`);
    return null;
  }
  return {
    identifier,
    worktreePath,
    transcriptDir,
    sessions,
    workflow,
    timeLog,
    lastArchivedAt: objects.reduce((latest, o) => (o.updated && o.updated > latest ? o.updated : latest), ''),
  };
}

/**
 * The unit folders (names as the bucket has them: safe identifiers) that hold
 * objects under `<prefix>/<projectId>/`, from a listing of the bucket or of
 * that folder. Objects of other projects, and of the old flat layout, are not
 * seen: they are not under the project's folder.
 */
export function unitsInObjects(gcs: GcsConfig, projectId: string, objects: readonly Pick<RemoteObject, 'name'>[]): string[] {
  const root = projectRoot(gcs, projectId);
  const ids = new Set<string>();
  for (const o of objects) {
    if (!o.name.startsWith(root)) continue;
    const id = o.name.slice(root.length).split('/')[0];
    if (id) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * The one of `candidates` that names `unit` (review round 25 L13: a unit id is
 * typed in any case, KAR-123 as kar-123): the same text, else the only one
 * equal to it ignoring case; null when none is, or several are.
 */
export function matchUnitId(unit: string, candidates: Iterable<string>): string | null {
  const list = [...candidates];
  if (list.includes(unit)) return unit;
  const low = unit.toLowerCase();
  const same = [...new Set(list.filter((c) => c.toLowerCase() === low))];
  return same.length === 1 ? same[0] : null;
}

/**
 * The unit's folder name in the bucket, matched ignoring case: the name as
 * typed, upper case or lower case when one of those holds objects (one small
 * listing each), else the project's folder listed once and matched by
 * matchUnitId. Null when the bucket has none.
 */
export async function bucketUnitId(
  gcs: GcsConfig,
  projectId: string,
  unit: string,
  list: (gcs: GcsConfig, prefix: string) => Promise<Array<Pick<RemoteObject, 'name'>>> = listObjects,
): Promise<string | null> {
  for (const id of [...new Set([safeId(unit), safeId(unit.toUpperCase()), safeId(unit.toLowerCase())])]) {
    if ((await list(gcs, unitPrefix(gcs, projectId, id))).length > 0) return id;
  }
  return matchUnitId(safeId(unit), unitsInObjects(gcs, projectId, await list(gcs, projectRoot(gcs, projectId))));
}

/** Every unit identifier that has objects under the project's folder in the bucket. */
export async function bucketUnits(gcs: GcsConfig, projectId: string): Promise<string[]> {
  return unitsInObjects(gcs, projectId, await listObjects(gcs, projectRoot(gcs, projectId)));
}

/**
 * Rebuild the whole backup index (in the store) from the bucket, for every unit found there.
 *
 * Live worktrees supply their own transcript dir; units whose worktree is gone
 * fall back to the location stamped on their objects. Returns the number of
 * units recovered and skipped.
 */
export async function reindexAll(
  scope: ProjectScope | null,
  gcs: GcsConfig,
  log: (msg: string) => void,
  store: BackupStore,
  projectId: string,
  owners: { self: string; devices: Array<{ deviceId: string; worktreePaths?: string[]; forgotten?: boolean }> } = {
    self: deviceId(dataDir()),
    devices: [],
  },
): Promise<{ recovered: number; skipped: number }> {
  // Three sources for "where does this unit's transcript live", in order of
  // authority: a live worktree, the completed-unit record in the main checkout's
  // workflow tree (worktree removed, state.yaml still on disk there), and finally the
  // location stamped on the objects themselves (inside reindexUnit). The middle
  // one matters most for old archives: objects uploaded before stamping existed
  // carry no location, and without it 35 of 40 units in the first real bucket
  // could not be placed.
  const known = new Map<string, UnitTarget>();
  const liveHere = new Set<string>();
  if (scope) {
    for (const t of discoverCompletedTargets(scope)) known.set(t.identifier, t);
    for (const t of discoverTargets(scope)) {
      known.set(t.identifier, t); // live wins
      liveHere.add(t.identifier);
    }
  }
  // Each entry keeps the device it already names; else the one with its live worktree.
  const existing = new Map<string, string | undefined>();
  for (const u of unitsOfProject(await store.getBackupUnits(projectId).catch(() => []), projectId)) existing.set(u.identifier, u.deviceId);

  let recovered = 0;
  let skipped = 0;
  for (const id of await bucketUnits(gcs, projectId)) {
    const unit = await reindexUnit(projectId, id, known.get(id) ?? null, gcs, log);
    if (!unit) {
      skipped++;
      continue;
    }
    const owner = reindexOwner({
      existing: existing.get(unit.identifier),
      liveHere: liveHere.has(id) || liveHere.has(unit.identifier),
      self: owners.self,
      worktreePath: unit.worktreePath,
      devices: owners.devices,
    });
    await saveUnit(store, projectId, { ...unit, deviceId: owner }, { keepOwner: true });
    recovered++;
  }
  return { recovered, skipped };
}

// ── status ───────────────────────────────────────────────────────────────────
export interface UnitStatus {
  identifier: string;
  transcriptDir: string;
  worktreePath: string;
  worktreeExists: boolean;
  localSessions: number;
  cloudSessions: number;
  /** Archived but no longer on disk → restorable. */
  missingCount: number;
  /** How many of those are Codex's (none where Codex isn't on this Mac). */
  missingCodex: number;
  /** On disk but not archived, or changed since it was. */
  pendingCount: number;
  /** Only a pre-migration transcript.tar.zst exists for this unit. */
  legacyOnly: boolean;
  lastArchivedAt: string | null;
}

/** The whole bucket's prefix ('' or `<prefix>/`): every project's folder is under it (the daemon lists it once). */
export function bucketRoot(gcs: GcsConfig): string {
  return gcs.prefix ? `${gcs.prefix}/` : '';
}

/**
 * Per-unit backup status, computed from the BUCKET rather than from the local
 * index.
 *
 * The index only lists units this machine has backed up, so a unit archived
 * before the index existed — or on another machine, or after the index was
 * cleared — appeared to have no backup at all, and the board offered no Restore
 * for precisely the sessions that had been pruned locally. Listing the bucket
 * once and reading the source stamps off the objects removes that blind spot;
 * the index is consulted only for `lastArchivedAt` and for objects too old to
 * carry stamps.
 */
export async function unitStatuses(
  scope: ProjectScope | null,
  gcs: GcsConfig,
  store: BackupStore | null,
  projectId: string,
  /** Already in hand (the daemon: its cached bucket listing, the index from its listener): not read again. */
  known: { objects?: RemoteObject[]; index?: ArchiveIndex } = {},
): Promise<UnitStatus[]> {
  // Only this project's folder: a listing of the whole bucket (the daemon's) is cut down to it.
  const root = projectRoot(gcs, projectId);
  const objects = (known.objects ?? (await listObjects(gcs, root))).filter((o) => o.name.startsWith(root));
  // The index only adds lastArchivedAt and a fallback location: status still answers without it.
  const index: ArchiveIndex =
    known.index ?? (store ? await loadArchiveIndex(store, projectId).catch(() => ({ units: {} })) : { units: {} });

  // Where each unit's transcripts live: live worktree, else completed-unit
  // record, else the location stamped on its objects, else the index.
  const targets = new Map<string, UnitTarget>();
  if (scope) {
    for (const t of discoverCompletedTargets(scope)) targets.set(t.identifier, t);
    for (const t of discoverTargets(scope)) targets.set(t.identifier, t);
  }

  interface Acc {
    archived: Map<string, { size?: number; mtimeMs?: number }>;
    legacy: boolean;
    stampedDir?: string;
    stampedWorktree?: string;
    newest: string;
  }
  const byUnit = new Map<string, Acc>();
  for (const o of objects) {
    const rest = o.name.slice(root.length);
    const id = rest.split('/')[0];
    if (!id || id.startsWith('_legacy-backup')) continue;
    const acc: Acc = byUnit.get(id) ?? { archived: new Map(), legacy: false, newest: '' };
    if (o.updated && o.updated > acc.newest) acc.newest = o.updated;
    const tail = rest.slice(id.length + 1);
    const rel = sessionRel(tail);
    if (tail === 'transcript.tar.zst') acc.legacy = true;
    else if (rel !== null) {
      acc.archived.set(rel, {
        size: o.srcSize,
        mtimeMs: o.srcMtimeMs,
      });
      if (!acc.stampedDir && o.srcTranscriptDir) acc.stampedDir = o.srcTranscriptDir;
      if (!acc.stampedWorktree && o.srcWorktree) acc.stampedWorktree = o.srcWorktree;
    }
    byUnit.set(id, acc);
  }

  // Live/known units with no objects yet still deserve a row: the board wants to
  // show "nothing backed up" for them, not omit them.
  for (const id of targets.keys()) {
    if (!byUnit.has(id)) {
      const empty: Acc = { archived: new Map(), legacy: false, newest: '' };
      byUnit.set(id, empty);
    }
  }

  const codex = new CodexHistory().backupFiles();
  const out: UnitStatus[] = [];
  for (const [id, acc] of byUnit) {
    const known = targets.get(id);
    const recorded = index.units[id];
    const transcriptDir =
      known?.transcriptDir || acc.stampedDir || recorded?.transcriptDir || '';
    const worktreePath = known?.worktreePath || acc.stampedWorktree || recorded?.worktreePath || '';

    const local = new Map<string, { size: number; mtimeMs: number }>();
    const compressed = new Set<string>(); // by Codex: here, but nothing to compare
    for (const [rel, abs] of localSessions({ transcriptDir, worktreePath }, codex, acc.archived.keys())) {
      try {
        const st = statSync(abs);
        if (abs.endsWith('.zst')) compressed.add(rel);
        else local.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // vanished mid-scan
      }
    }

    const missing = [...acc.archived.keys()].filter((rel) => !local.has(rel) && !compressed.has(rel) && (codex.here || !isCodexRel(rel)));
    const pending = [...local.entries()].filter(([rel, st]) => {
      const a = acc.archived.get(rel);
      if (!a) return true; // not archived at all
      // An object without stamps (pre-migration) cannot be compared; treat it as
      // archived rather than nagging about every legacy unit forever.
      if (a.size === undefined || a.mtimeMs === undefined) return false;
      return a.size !== st.size || Math.floor(a.mtimeMs) !== Math.floor(st.mtimeMs);
    });

    out.push({
      identifier: id,
      transcriptDir,
      worktreePath,
      worktreeExists: Boolean(worktreePath) && existsSync(worktreePath),
      localSessions: local.size,
      cloudSessions: acc.archived.size,
      missingCount: missing.length,
      missingCodex: missing.filter(isCodexRel).length,
      pendingCount: pending.length,
      legacyOnly: acc.legacy && acc.archived.size === 0,
      lastArchivedAt: recorded?.lastArchivedAt || acc.newest || null,
    });
  }
  return out.sort((a, b) => a.identifier.localeCompare(b.identifier));
}

// ── restore ──────────────────────────────────────────────────────────────────
export interface RestoreOpts {
  /** The project the unit belongs to: its folder in the bucket, its time log folder. */
  projectId: string;
  target: UnitTarget;
  /** The unit's folder in the bucket when its case differs from `target.identifier` (bucketUnitId); default: the identifier's. */
  bucketId?: string | null;
  gcs: GcsConfig;
  zstdPath: string;
  /** Overwrite a local session file (or workflow file) that already exists (default: never). */
  overwrite?: boolean;
  /** The time log: 'merge' (default) adds the cloud events the local log lacks;
   * 'overwrite' replaces the local log with the cloud copy. */
  timeLog?: 'merge' | 'overwrite';
  /** Also unpack workflow.tar.zst into the unit's workflow folder. */
  workflow?: boolean;
  /** Restore the session transcripts and the time log (default: true). False
   * with `workflow` restores only the workflow folder. */
  sessions?: boolean;
  /** Where the workflow folder goes, overriding workflowDestination(). For a
   * caller that knows it, e.g. keel start before it writes state.yaml. */
  workflowDir?: string;
  /** The main checkout — where the workflow folder goes when the worktree is gone. */
  projectPath?: string | null;
  dryRun?: boolean;
  log: (msg: string) => void;
}

export interface RestoreResult {
  restored: string[];
  keptLocal: string[]; // present locally, left alone — local always wins
  /** What happened to the time log; null when the bucket has none. */
  timeLog: { action: 'restored' | 'merged' | 'overwritten' | 'current'; added: number } | null;
  /** Where the workflow folder went and how many files came back; null when not asked for or not archived. */
  workflow: { dir: string; restored: number; kept: number } | null;
  errors: string[];
  workflowObject: string | null;
}

/**
 * Give a restored file its source's mtime, so the next sweep sees it as already
 * backed up instead of changed (it compares size and floor(mtimeMs) with the
 * stamp). Set to mid-millisecond so float rounding can never land it in the
 * millisecond before.
 */
function setMtime(file: string, mtimeMs: number): void {
  utimesSync(file, new Date(), (Math.floor(mtimeMs) + 0.5) / 1000);
}

/**
 * Pull a unit's session objects back into ~/.claude/projects/<encoded> (Codex's into
 * its own sessions folder, when this Mac has Codex), then its time log and (when asked) its workflow folder.
 *
 * Local files win by default: a transcript on disk is the live one the CLI may
 * be appending to, and clobbering it with an older cloud copy would lose the
 * newest turns. Only the files that are MISSING locally get written — which is
 * exactly the pruned-after-30-days case this exists for.
 *
 * Note this restores the conversation, not the worktree: if the worktree itself
 * is gone, the encoded transcript path won't match any live directory and
 * `--resume` still won't list the session until that worktree exists again.
 */
export async function restoreUnit(opts: RestoreOpts): Promise<RestoreResult> {
  const { target, gcs, zstdPath, overwrite = false, dryRun = false, log } = opts;
  const sessions = opts.sessions ?? true;
  const unitRoot = unitPrefix(gcs, opts.projectId, opts.bucketId || target.identifier);
  const prefix = `${unitRoot}transcript/`;
  const objects = sessions ? await listObjects(gcs, prefix) : [];
  let codexObjects = sessions ? (await listObjects(gcs, `${unitRoot}codex/`)).filter((o) => isCodexTail(o.name.slice(unitRoot.length))) : [];
  const codex = new CodexHistory().backupFiles();
  if (codexObjects.length > 0 && !codex.here) {
    log(`${codexObjects.length} Codex session file(s) left in the bucket: Codex isn't on this Mac`);
    codexObjects = [];
  }
  const out: RestoreResult = {
    restored: [],
    keptLocal: [],
    timeLog: null,
    workflow: null,
    errors: [],
    workflowObject: null,
  };

  if (sessions && objects.length === 0) {
    // Nothing in the per-file layout. Units archived by the removal hook before
    // this feature existed (and by backfill-archive) hold a single
    // transcript.tar.zst instead — 35 of them in the first bucket this ran
    // against. Falling back keeps those restorable instead of reporting an empty
    // archive for work that is definitely backed up.
    const legacy = await listObjects(gcs, `${unitRoot}transcript.tar.zst`);
    if (legacy.length > 0) {
      log(`no per-file objects — restoring from the legacy ${legacy[0].name}`);
      await restoreFromTarball(legacy[0].name, opts, out);
    } else if (codexObjects.length === 0) {
      log(`no cloud transcript objects under gs://${gcs.bucket}/${prefix}`);
    }
  }

  for (const obj of [...objects, ...codexObjects]) {
    if (!obj.name.endsWith('.jsonl.zst')) continue;
    const rel = sessionRel(obj.name.slice(unitRoot.length))!; // <id>.jsonl | subagents/<id>.jsonl | codex/<day>/rollout-….jsonl
    const dest = isCodexRel(rel) ? codex.find(rel) ?? codex.dest(rel) : join(target.transcriptDir, rel);
    if (existsSync(dest) && !overwrite) {
      out.keptLocal.push(rel);
      continue;
    }
    if (dryRun) {
      log(`would restore ${rel} → ${dest}`);
      out.restored.push(rel);
      continue;
    }
    const tmpZst = join(tmpdir(), `keel-board-restore-${process.pid}-${out.restored.length}.zst`);
    const tmpOut = `${tmpZst}.jsonl`;
    try {
      await downloadObject(gcs, obj.name, tmpZst);
      await decompressFile(tmpZst, tmpOut, zstdPath);
      mkdirSync(dirname(dest), { recursive: true });
      renameSync(tmpOut, dest); // same filesystem ($TMPDIR is on /) — atomic
      if (obj.srcMtimeMs !== undefined) setMtime(dest, obj.srcMtimeMs);
      out.restored.push(rel);
      log(`restored ${rel}`);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      out.errors.push(`${rel}: ${msg}`);
      log(`FAILED ${rel} — ${msg}`);
    } finally {
      for (const f of [tmpZst, tmpOut]) {
        try {
          unlinkSync(f);
        } catch {
          // best-effort temp cleanup
        }
      }
    }
  }

  // Both transcript layouts share the rest: a legacy unit can still have a time
  // log (it goes up on its own clock) and a workflow archive.
  try {
    if (sessions) out.timeLog = await restoreTimeLog(opts, unitRoot);
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    out.errors.push(`time log: ${msg}`);
    log(`FAILED time log restore — ${msg}`);
  }

  const wf = await listObjects(gcs, `${unitRoot}workflow.tar.zst`);
  out.workflowObject = wf.length > 0 ? `gs://${gcs.bucket}/${wf[0].name}` : null;
  if (opts.workflow) {
    if (!wf[0]) {
      log('no workflow archive in the bucket — nothing to restore there');
    } else {
      try {
        out.workflow = await restoreWorkflow(opts, wf[0].name);
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        out.errors.push(`workflow: ${msg}`);
        log(`FAILED workflow restore — ${msg}`);
      }
    }
  }
  return out;
}

/** What bringing the cloud time log in will do, from what is on disk: nothing local → restored; local → merged (or overwritten). */
function timeLogAction(projectId: string, identifier: string, mode: 'merge' | 'overwrite'): 'restored' | 'merged' | 'overwritten' {
  const hasLocal = existsSync(timeLogPath(projectId, identifier)) || existsSync(legacyTimeLogPath(identifier));
  return !hasLocal ? 'restored' : mode === 'overwrite' ? 'overwritten' : 'merged';
}

/**
 * Put the cloud copy of a unit's time log (`cloud`, its text) on disk, always at
 * the NEW path `<KEEL_TIME_DIR>/<projectId>/<unit>.jsonl` (the folder is created).
 * A local log still at the old flat path counts as the local one: a merge
 * starts from its content and writes the result to the new path (the old file
 * is left as it is; the new one is read first from then on).
 */
export function applyCloudTimeLog(opts: {
  projectId: string;
  identifier: string;
  cloud: string;
  mode?: 'merge' | 'overwrite';
  log: (msg: string) => void;
}): NonNullable<RestoreResult['timeLog']> {
  const { projectId, identifier, cloud, mode = 'merge', log } = opts;
  const dest = timeLogPath(projectId, identifier);
  const action = timeLogAction(projectId, identifier, mode);
  if (action !== 'merged') {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, cloud);
    log(action === 'restored' ? 'restored the time log' : 'overwrote the local time log with the cloud copy');
    return { action, added: missingLines('', cloud).length };
  }
  const inPlace = existsSync(dest);
  const local = readFileSync(inPlace ? dest : legacyTimeLogPath(identifier), 'utf8');
  const add = missingLines(local, cloud);
  if (add.length === 0) {
    log('time log: the local copy already has every cloud event');
    return { action: 'current', added: 0 };
  }
  const sep = local && !local.endsWith('\n') ? '\n' : '';
  if (inPlace) appendFileSync(dest, sep + add.join('\n') + '\n');
  else {
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, local + sep + add.join('\n') + '\n');
  }
  log(`time log: merged ${add.length} cloud-only event(s) into the local copy`);
  return { action: 'merged', added: add.length };
}

/**
 * Bring the unit's time log back from the bucket.
 *
 * Missing locally (a new machine, a cleared ~/.keel/time): the cloud copy is
 * written as is. Present locally: by default the cloud events the local log
 * lacks are APPENDED — not a rewrite, because the hook may be appending to this
 * file right now and a rewrite would drop whatever it wrote in between; keel time
 * sorts by `ts`, so order on disk does not matter. 'overwrite' replaces the
 * local log with the cloud copy, discarding local-only events. Either way the
 * result is at the new per-project path (applyCloudTimeLog).
 */
async function restoreTimeLog(opts: RestoreOpts, unitRoot: string): Promise<RestoreResult['timeLog']> {
  const { target, gcs, zstdPath, timeLog: mode = 'merge', dryRun = false, log } = opts;
  const object = `${unitRoot}${TIME_LOG_OBJECT}`;
  if ((await listObjects(gcs, object)).length === 0) {
    log('no time log in the bucket');
    return null;
  }
  const action = timeLogAction(opts.projectId, target.identifier, mode);
  if (dryRun) {
    const dest = timeLogPath(opts.projectId, target.identifier);
    log(`would ${action === 'restored' ? 'restore' : action === 'overwritten' ? 'overwrite' : 'merge into'} the time log → ${dest}`);
    return { action, added: 0 };
  }

  const tmpZst = join(tmpdir(), `keel-board-restore-time-${process.pid}.zst`);
  const tmpOut = `${tmpZst}.jsonl`;
  try {
    await downloadObject(gcs, object, tmpZst);
    await decompressFile(tmpZst, tmpOut, zstdPath);
    return applyCloudTimeLog({ projectId: opts.projectId, identifier: target.identifier, cloud: readFileSync(tmpOut, 'utf8'), mode, log });
  } finally {
    for (const f of [tmpZst, tmpOut]) {
      try {
        unlinkSync(f);
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

/**
 * Unpack the unit's workflow.tar.zst into its workflow folder: the live
 * worktree's when the worktree exists, else the main checkout's. Like a
 * transcript, a file already on disk is the one being edited, so only MISSING
 * files are written unless `overwrite`. Each file keeps the mtime tar recorded.
 */
async function restoreWorkflow(
  opts: RestoreOpts,
  object: string,
): Promise<NonNullable<RestoreResult['workflow']>> {
  const { target, gcs, zstdPath, overwrite = false, dryRun = false, log } = opts;
  const workDir = mkdtempSync(join(tmpdir(), 'keel-board-workflow-'));
  try {
    const { src, treeRel } = unitFolderIn(await extractTarZst(gcs, object, zstdPath, workDir), target.identifier);
    const dir = opts.workflowDir ?? workflowDestination(target, opts.projectPath ?? null, src, treeRel);
    let restored = 0;
    let kept = 0;
    for (const rel of filesUnder(src)) {
      const dest = join(dir, rel);
      if (existsSync(dest) && !overwrite) {
        kept++;
        continue;
      }
      if (dryRun) {
        log(`would restore workflow ${rel} → ${dest}`);
        restored++;
        continue;
      }
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(src, rel), dest);
      setMtime(dest, statSync(join(src, rel)).mtimeMs);
      restored++;
    }
    log(`${dryRun ? '[dry run] ' : ''}workflow → ${dir}: restored ${restored} file(s), kept ${kept} local`);
    return { dir, restored, kept };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Where a restored workflow folder goes. The root is the live worktree when it
 * exists, else the main checkout. The folder's path under that root
 * (`workflow/<user>/tickets/<id>` or `workflow/<user>/<slug>`) comes from a
 * state.yaml that already names the unit — `create-worktree` copies the main
 * checkout's tree, so one usually does — else from the archived state.yaml's
 * type plus the only `workflow/<user>/` folder there is. A folder cut out of a
 * whole-tree archive already knows its path (`treeRel`).
 */
function workflowDestination(
  target: UnitTarget,
  projectPath: string | null,
  extracted: string,
  treeRel: string | null,
): string {
  const roots = [
    target.worktreePath && existsSync(target.worktreePath) ? target.worktreePath : null,
    projectPath && existsSync(projectPath) ? projectPath : null,
  ].filter((r): r is string => Boolean(r));
  if (roots.length === 0) throw new Error('neither the worktree nor the main checkout exists — nowhere to put it');
  const base = roots[0];

  for (const root of roots) {
    for (const path of findStateYamls(join(root, 'workflow'))) {
      if (parseStateYaml(path)?.doc.identifier === target.identifier) {
        return join(base, relative(root, dirname(path)));
      }
    }
  }
  if (treeRel) return join(base, 'workflow', treeRel);

  const users = safeDirents(join(base, 'workflow'))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name);
  if (users.length !== 1) {
    throw new Error(
      `cannot tell which workflow/<user>/ folder ${target.identifier} belongs in ` +
        `(found ${users.length ? users.join(', ') : 'none'} under ${base}/workflow)`,
    );
  }
  const type = parseStateYaml(join(extracted, 'state.yaml'))?.doc.type ?? 'ticket';
  return join(base, 'workflow', users[0], ...(type === 'ticket' ? ['tickets'] : []), basename(extracted));
}

/**
 * The unit's own folder inside an extracted workflow archive. Normally that is
 * the archive itself (its state.yaml at the top). Removal-time backups made
 * before the fix in targetForWorktree tarred the worktree's WHOLE `workflow/`
 * folder — every unit's tree — so find the state.yaml naming this unit and keep
 * only its folder, with its path under `workflow/` (`treeRel`).
 */
function unitFolderIn(extracted: string, identifier: string): { src: string; treeRel: string | null } {
  if (existsSync(join(extracted, 'state.yaml'))) return { src: extracted, treeRel: null };
  for (const path of findStateYamls(extracted)) {
    if (parseStateYaml(path)?.doc.identifier === identifier) {
      return { src: dirname(path), treeRel: relative(extracted, dirname(path)) };
    }
  }
  throw new Error(`the archive is a whole workflow/ tree with no folder for ${identifier} — nothing to restore`);
}

/** Every file under `dir`, relative to it. */
function filesUnder(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of safeDirents(join(dir, rel))) {
    const r = join(rel, e.name);
    if (e.isDirectory()) out.push(...filesUnder(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/**
 * Download and unpack a `.tar.zst` object into `workDir`, returning the
 * directory it produced.
 *
 * Archives are built as `tar -C <parent> -- <name>`, so entries are nested one
 * level down under a name we do not want to assume — take whatever directory
 * actually appeared. tar preserves each file's mtime.
 */
async function extractTarZst(gcs: GcsConfig, object: string, zstdPath: string, workDir: string): Promise<string> {
  const zst = join(workDir, 'archive.tar.zst');
  const tar = join(workDir, 'archive.tar');
  await downloadObject(gcs, object, zst);
  await decompressFile(zst, tar, zstdPath);
  const untar = spawnSync('/usr/bin/tar', ['-xf', tar, '-C', workDir], { encoding: 'utf8' });
  if (untar.status !== 0) throw new Error(`tar -xf: ${(untar.stderr || '').trim()}`);
  const roots = readdirSync(workDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(workDir, e.name));
  if (!roots[0]) throw new Error('archive contained no directory');
  return roots[0];
}

/**
 * Download and unpack a legacy `transcript.tar.zst` into `workDir`, returning the
 * directory the tarball produced. tar preserves each file's mtime, which is what
 * makes a converted object's source stamp match what a local sweep would compute.
 */
export async function extractLegacyTarball(
  gcs: GcsConfig,
  object: string,
  zstdPath: string,
  workDir: string,
): Promise<string> {
  return extractTarZst(gcs, object, zstdPath, workDir);
}

/**
 * Restore from the legacy whole-directory `transcript.tar.zst`.
 *
 * Unpacks to a temp dir and copies in only the sessions MISSING locally, same
 * rule as the per-file path — a tarball is a snapshot of the directory as it was
 * at archive time, so blindly overwriting could replace a live transcript with
 * an older copy of itself. Fills `out`; the time log and workflow are restoreUnit's.
 */
async function restoreFromTarball(object: string, opts: RestoreOpts, out: RestoreResult): Promise<void> {
  const { target, gcs, zstdPath, overwrite = false, dryRun = false, log } = opts;
  const workDir = mkdtempSync(join(tmpdir(), 'keel-board-legacy-'));
  try {
    const src = await extractLegacyTarball(gcs, object, zstdPath, workDir);

    for (const rel of sessionFiles(src)) {
      const dest = join(target.transcriptDir, rel);
      if (existsSync(dest) && !overwrite) {
        out.keptLocal.push(rel);
        continue;
      }
      if (dryRun) {
        log(`would restore ${rel} → ${dest} (from legacy tarball)`);
        out.restored.push(rel);
        continue;
      }
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(src, rel), dest);
      setMtime(dest, statSync(join(src, rel)).mtimeMs);
      out.restored.push(rel);
      log(`restored ${rel} (legacy tarball)`);
    }
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    out.errors.push(`legacy tarball: ${msg}`);
    log(`FAILED legacy restore — ${msg}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
