// lib/checkpoints.ts — local, per-file ingestion bookkeeping.
//
// Byte offsets / inode / size live ONLY here (in $CLAUDE_PLUGIN_DATA), never
// in the cloud store: this is per-line churn that must not incur DB writes.
// Restart re-reads from the persisted newline-aligned offset (no loss). Also
// caches the stable per-file inProject decision (a file's cwd never changes).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sameFile } from './keel-home.mjs';
import { CHECKPOINTS_PATH, EVENTS_PATH } from './paths.js';

export interface Checkpoint {
  byteOffset: number;
  fileSize: number;
  inode: number;
  sessionId: string;
  inProject?: boolean; // cached membership decision (stable per file)
  /** The followed project the file's cwd is in (null: none when last decided); absent: not decided yet. */
  projectId?: string | null;
}

type CheckpointMap = Record<string, Checkpoint>;

export class Checkpoints {
  private map: CheckpointMap = {};
  private dirty = false;

  load(): void {
    try {
      this.map = JSON.parse(readFileSync(CHECKPOINTS_PATH, 'utf8')) as CheckpointMap;
    } catch {
      this.map = {};
    }
    // The data folder moved (keel-home-move.mjs): its events file has a new name; resume, don't replay.
    if (!this.map[EVENTS_PATH]) {
      const old = Object.entries(this.map).find(([p, c]) => c.sessionId === '__events__' && sameFile(p, EVENTS_PATH));
      if (old) this.map[EVENTS_PATH] = { ...old[1] };
    }
  }

  get(path: string): Checkpoint | undefined {
    return this.map[path];
  }

  set(path: string, cp: Checkpoint): void {
    this.map[path] = cp;
    this.dirty = true;
  }

  /**
   * Forget every "in no followed project" decision, so the next read decides
   * again: the followed projects changed (one was added, a root moved). The
   * paths whose decision was forgotten, for a re-read.
   */
  forgetOutsiders(): string[] {
    const out: string[] = [];
    for (const [path, cp] of Object.entries(this.map)) {
      if (cp.sessionId === '__events__') continue;
      if (cp.projectId === null || (cp.projectId === undefined && cp.inProject === false)) {
        delete cp.projectId;
        delete cp.inProject;
        out.push(path);
      }
    }
    if (out.length) this.dirty = true;
    return out;
  }

  /**
   * Forget every project decision that names a project not followed now (a
   * realigned id, a dropped project), so the next read decides again from the
   * file's cwd. The paths whose decision was forgotten, for a re-read.
   */
  forgetUnfollowed(followed: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const [path, cp] of Object.entries(this.map)) {
      if (cp.sessionId === '__events__') continue;
      if (typeof cp.projectId === 'string' && !followed.has(cp.projectId)) {
        delete cp.projectId;
        delete cp.inProject;
        out.push(path);
      }
    }
    if (out.length) this.dirty = true;
    return out;
  }

  delete(path: string): void {
    delete this.map[path];
    this.dirty = true;
  }

  /** Atomic write (tmp + rename) so a crash mid-write can't corrupt the file. */
  flush(): void {
    if (!this.dirty) return;
    mkdirSync(dirname(CHECKPOINTS_PATH), { recursive: true });
    const tmp = `${CHECKPOINTS_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.map), 'utf8');
    renameSync(tmp, CHECKPOINTS_PATH);
    this.dirty = false;
  }
}

/**
 * A session file's project: the cached decision while it is "none" or names a
 * project followed now; else (not decided yet, or a project no longer followed:
 * a realigned id, a dropped project) decided again from the file's cwd with
 * `decide`. undefined: no cwd read yet.
 */
export function decideFileProject(
  cp: Pick<Checkpoint, 'projectId'> | undefined,
  cwd: string | null | undefined,
  followed: (id: string) => boolean,
  decide: (cwd: string) => string | null,
): string | null | undefined {
  if (cp && cp.projectId !== undefined && (cp.projectId === null || followed(cp.projectId))) return cp.projectId;
  return cwd ? decide(cwd) : undefined;
}
