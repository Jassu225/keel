// lib/db/file-lock.ts — one Mac's lock around a read-modify-write that its
// store can't make atomic (PocketBase's unit counter, review round 25 L12;
// PocketBase's meta/settings, round 26 M5: `<dataDir>/locks/meta-settings.lock`).
// A lock file created with O_EXCL; it holds the owner's pid, time and a random
// token. Another caller waits (polling) until it is gone; a lock whose holder
// is dead is taken over.
//
// Stale = the holder is DEAD (round 27: never by age while it lives). PocketBase
// is one Mac's store, so every holder is a process on this Mac: `kill(pid, 0)`
// says ESRCH when it is gone. Only a lock whose pid cannot be read (or parsed)
// falls back to its age (`staleMs`). A live holder that is slow (a Mac asleep, a
// request that hangs) keeps the lock; and `fn` is given `stillMine()` (the lock
// file is still the one it made) to call right before its final write.
//
// The take-over is race-free (round 26 L2): two waiters that both find the
// same dead holder's lock must not both remove it (the second would remove the
// first one's new lock). A waiter first gives the stale file a second name with
// link(), named after the file's identity (device, inode, time), which fails
// when the name is there: only one waiter wins each stale file. The winner
// checks the name points at the file it judged stale (inode and text; the
// inode can't be reused while that name holds it), then moves the lock aside
// under a name of its own and removes it only when it is that same file (a
// lock its live holder let go meanwhile, and one made after it, is put back).
// A holder removes the lock only while it is still its own.
//
// web/lib/fileLock.ts is the board's copy (web can't import src): the same
// file format and the same rules, so the board and the daemon exclude each other.
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

// One block of numbers for every holder of the PocketBase locks (the daemon's
// provider, the board's serverdb, the project move). Identical in web/lib/fileLock.ts.
/** Each PocketBase request (the daemon's client, the board's, the move's) is cut off after this long. */
export const PB_REQUEST_TIMEOUT_MS = 30_000;
/** How long a caller waits for a lock held by a live process before it gives up (throws). */
export const LOCK_WAIT_MS = 30_000;
/** A lock whose pid can't be read counts as left over by age, after this long (three requests). A live holder never loses it to age. */
export const LOCK_UNREADABLE_STALE_MS = 3 * PB_REQUEST_TIMEOUT_MS;
/** A read-modify-write that retries gives up after this long in total (two requests' worth), never writing from a late read. */
export const PB_MERGE_BUDGET_MS = 2 * PB_REQUEST_TIMEOUT_MS;
/** The options every PocketBase lock holder passes. */
export const PB_LOCK_OPTIONS = { timeoutMs: LOCK_WAIT_MS, staleMs: LOCK_UNREADABLE_STALE_MS } as const;

export interface FileLockOptions {
  /** Give up after this long (throws). */
  timeoutMs?: number;
  /** A lock whose pid can't be read this old is left over: taken over. A lock whose holder is alive never is. */
  staleMs?: number;
  /** Between tries. */
  pollMs?: number;
}

/** What `fn` gets: whether the lock is still its own (re-read: the same file and token). */
export interface HeldLock {
  stillMine(): boolean;
}

/** `fn` lost its lock (taken over) before its write: nothing was written; the caller's normal retry applies. */
export class LockLostError extends Error {
  constructor(what: string) {
    super(`${what}: the lock was lost before the write (taken over); nothing written`);
    this.name = 'LockLostError';
  }
}

/** Throw LockLostError unless the lock is still `held`'s: the check every read-modify-write makes right before its write. */
export function assertStillMine(held: HeldLock | undefined, what: string): void {
  if (held && !held.stillMine()) throw new LockLostError(what);
}

/** A lock file as one look saw it: its identity and its text. */
interface Seen {
  dev: number;
  ino: number;
  mtimeMs: number;
  text: string;
}

/** The file at `path` (one open: identity and text are the same file's), or null when there is none. */
function look(path: string): Seen | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const s = fstatSync(fd);
    return { dev: s.dev, ino: s.ino, mtimeMs: s.mtimeMs, text: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

const sameFile = (a: Seen | null, b: Pick<Seen, 'dev' | 'ino' | 'text'>): boolean => !!a && a.dev === b.dev && a.ino === b.ino && a.text === b.text;

/**
 * Left over: its holder is dead (ESRCH), never by age while the holder lives
 * (this process's own pid counts as alive). Only a lock with no readable pid
 * (garbage, or still being written) is judged by its age, `staleMs`.
 */
function isStale(seen: Seen, staleMs: number): boolean {
  let pid: number;
  try {
    pid = Number(JSON.parse(seen.text).pid);
  } catch {
    return Date.now() - seen.mtimeMs > staleMs;
  }
  if (!Number.isInteger(pid) || pid <= 0) return Date.now() - seen.mtimeMs > staleMs;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return true;
    return false; // EPERM: it exists (another user's)
  }
}

/**
 * Remove the stale lock `seen` from `path`, unless another waiter does it.
 * True: `path` no longer holds it (try to take the lock now); false: wait.
 */
function takeOver(path: string, seen: Seen, staleMs: number): boolean {
  const mark = `${path}.break-${seen.dev}-${seen.ino}-${Math.trunc(seen.mtimeMs)}`;
  try {
    linkSync(path, mark);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true; // gone meanwhile
    if (code !== 'EEXIST') throw e;
    // Another waiter is breaking it; a mark older than staleMs was left by one
    // that died doing it: removed, so the next try can break the lock again.
    try {
      if (Date.now() - statSync(mark).ctimeMs > staleMs) unlinkSync(mark);
    } catch {
      /* gone meanwhile */
    }
    return false;
  }
  try {
    // The mark is whatever `path` was at link time: a lock made after the stale one is left alone.
    if (!sameFile(look(mark), seen)) return false;
    const aside = `${path}.dead-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      renameSync(path, aside);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw e;
    }
    const moved = statSync(aside);
    if (moved.dev === seen.dev && moved.ino === seen.ino) {
      unlinkSync(aside);
      return true;
    }
    // Its holder let go and another took the lock meanwhile: put that back (never over a newer one).
    try {
      linkSync(aside, path);
    } catch {
      /* taken again meanwhile */
    }
    unlinkSync(aside);
    return false;
  } finally {
    try {
      unlinkSync(mark);
    } catch {
      /* already gone */
    }
  }
}

/** Create the lock file; what it is (to remove it only while it is ours), or null when it is held. */
function create(path: string): Pick<Seen, 'dev' | 'ino' | 'text'> | null {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  try {
    const text = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: randomBytes(8).toString('hex') });
    writeSync(fd, text);
    const s = fstatSync(fd);
    return { dev: s.dev, ino: s.ino, text };
  } finally {
    closeSync(fd);
  }
}

/** Run `fn` holding the lock file `path`; the lock is removed afterwards, whatever `fn` did. */
export async function withFileLock<T>(path: string, fn: (held: HeldLock) => Promise<T>, opts: FileLockOptions = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const staleMs = opts.staleMs ?? LOCK_UNREADABLE_STALE_MS;
  const pollMs = opts.pollMs ?? 25;
  mkdirSync(dirname(path), { recursive: true });
  const until = Date.now() + timeoutMs;
  let mine: Pick<Seen, 'dev' | 'ino' | 'text'> | null = null;
  for (;;) {
    mine = create(path);
    if (mine) break;
    const seen = look(path);
    if (!seen) continue; // let go meanwhile: try again now
    if (isStale(seen, staleMs) && takeOver(path, seen, staleMs)) continue;
    if (Date.now() >= until) throw new Error(`${path} is held by another keel-board (waited ${Math.round(timeoutMs / 1000)} s)`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
  const held: HeldLock = {
    stillMine: () => {
      try {
        return sameFile(look(path), mine!);
      } catch {
        return false;
      }
    },
  };
  try {
    return await fn(held);
  } finally {
    // Only our own: one taken over meanwhile is another's now.
    try {
      if (sameFile(look(path), mine)) unlinkSync(path);
    } catch {
      /* removed meanwhile */
    }
  }
}
