// lib/fsync-dir.ts — make a rename or a hard link durable: fsync the folder it
// happened in (docs/ks-flow-links-spec.md section 32, item 12). A file that was
// fsynced and renamed into place can still be lost with the folder's entry when
// the Mac loses power before the folder reaches the disk: the lock, the journal
// and .env each end with this call after the rename or link that made them.
// The folder is opened read-only and fsynced; a platform that cannot (the open
// or the fsync throws EISDIR, EINVAL or EPERM) is ignored, and any other error
// is thrown.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync } from 'node:fs';

/** What the helper reaches the folder with (tests give their own). */
export interface DirIo {
  open(dir: string): number;
  fsync(fd: number): void;
  close(fd: number): void;
}

const REAL: DirIo = { open: (dir) => openSync(dir, 'r'), fsync: fsyncSync, close: closeSync };

/** The errors of a platform that cannot fsync a folder: ignored. */
const IGNORED = new Set(['EISDIR', 'EINVAL', 'EPERM']);

/** Tests: called with the folder after every call (whatever came of it). */
export const fsyncDirHook: { onCall?: (dir: string) => void } = {};

/** fsync `dir`. Throws only an error that is not one of the ignored ones. */
export function fsyncDir(dir: string, io: DirIo = REAL): void {
  try {
    let fd: number;
    try {
      fd = io.open(dir);
    } catch (e) {
      if (IGNORED.has((e as NodeJS.ErrnoException).code ?? '')) return;
      throw e;
    }
    try {
      io.fsync(fd);
    } catch (e) {
      if (!IGNORED.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
    } finally {
      try {
        io.close(fd);
      } catch {
        /* nothing to do */
      }
    }
  } finally {
    fsyncDirHook.onCall?.(dir);
  }
}

/**
 * A name for a temp file next to `path`: `<path>.<parts joined by dots>.<8 random hex>.tmp`
 * (item 10: a name made of the pid and a sequence alone can meet a file a killed
 * process left). lib/store-env.ts removeStaleTemps clears the ones that stay.
 */
export function tempPath(path: string, ...parts: Array<string | number>): string {
  return `${path}.${[...parts, randomBytes(4).toString('hex')].join('.')}.tmp`;
}
