// lib/move-lock.ts — the one lock of a store move (docs/ks-flow-links-spec.md
// section 26, "The designer's decisions on part 2b: the move is rebuilt around
// a lock and a journal").
//
//   <dataDir>/store-move.lock   { v: 1, pid, at, from, to, takenOverAt? }
//
// `ks-flow store-switch --go` / `--back` (lib/store-switch.ts) creates it at the
// start of step 3, before it stops ks-flow, and removes it only when the move
// ended: done, undone, or cleaned up after a kill. It is created whole or not at
// all: the content is written to a temp file and fsynced, then hard-linked to
// the lock's name, which fails when a lock is there already (an exclusive
// create, like `wx`, that never leaves a lock without its content).
//
// While it exists, everything but the move itself stops:
//   - the daemon holds at the very start (daemon.ts holdOnMoveLock): it writes
//     nothing, opens no door, raises `store:moving` with a notice, looks again
//     every 30 seconds;
//   - every write of every other process is refused with MOVING_SENTENCE (the
//     copy gate, lib/copy-gate.ts, asks `moveBlock` first, on both store kinds,
//     and the board's twin, web/lib/readonly.ts, answers 409);
//   - a second `--go` or `--back` refuses while the lock's process lives.
// Whether the lock's process still lives is never a reason to go on: a lock
// there is a hold. Only `--back` (or `--go`, which cleans up first) removes the
// lock of a process that is gone, after it undid the move (lib/move-journal.ts).
// Before its undo writes anything it takes that lock over (`takeOverLock`: the
// lock then names the clean-up's pid and `takenOverAt`), so its own writes pass
// the gate, and a second clean-up meanwhile sees a process that runs.
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fsyncDir, tempPath } from './fsync-dir.js';
import { SWITCH_FILE, type StoreKind } from './store-choice.js';

export const MOVE_LOCK_FILE = 'store-move.lock';

/** What the daemon says, and what every held write answers, while the lock is there. */
export const MOVING_SENTENCE = 'A store move is running, or stopped half way, on this Mac. If no move is running, run: ks-flow store-switch --back';

/** A store in the lock: its kind and, on Firestore, the project and mode. Never a key, never a path. */
export interface LockPlace {
  kind: StoreKind;
  project: string | null;
  mode?: 'cloud' | 'emulator';
}

export interface MoveLock {
  v: 1;
  /** The process of the move (after a take-over: the clean-up's). */
  pid: number;
  /** When the move took the lock. */
  at: string;
  from: LockPlace;
  to: LockPlace;
  /** A clean-up (`--back`, or a `--go` that found a move that stopped half way) took the lock over at this time. */
  takenOverAt?: string;
}

export const lockPath = (dataDir: string): string => join(dataDir, MOVE_LOCK_FILE);

/** The locks this process took and has not removed (by path). A process that dies takes this with it. */
const owned = new Set<string>();

const key = (dataDir: string): string => resolve(lockPath(dataDir));

const isPlace = (v: unknown): v is LockPlace => {
  const p = v as Partial<LockPlace> | null;
  return !!p && typeof p === 'object' && (p.kind === 'pocketbase' || p.kind === 'firestore');
};

/** The lock's content: null when it cannot be read (it is still a lock). */
export function parseLock(text: string): MoveLock | null {
  try {
    const j = JSON.parse(text) as Partial<MoveLock> | null;
    if (!j || j.v !== 1 || typeof j.pid !== 'number' || typeof j.at !== 'string' || !isPlace(j.from) || !isPlace(j.to)) return null;
    return { v: 1, pid: j.pid, at: j.at, from: j.from, to: j.to, ...(typeof j.takenOverAt === 'string' ? { takenOverAt: j.takenOverAt } : {}) };
  } catch {
    return null;
  }
}

export type HeldLock = { state: 'held'; lock: MoveLock | null };
export type LockRead = { state: 'none' } | HeldLock;

/** The lock file's text: undefined when there is none, null when it is there but cannot be read. */
function lockText(dataDir: string): string | null | undefined {
  try {
    return readFileSync(lockPath(dataDir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // There, but not readable now: still a lock.
    return existsSync(lockPath(dataDir)) ? null : undefined;
  }
}

/** The text each held read saw (for `takeOverLock`: the lock on disk is still the one that was judged). */
const seenText = new WeakMap<HeldLock, string | null>();

/** Is there a lock, and what does it say? */
export function readLock(dataDir: string): LockRead {
  const text = lockText(dataDir);
  if (text === undefined) return { state: 'none' };
  const r: HeldLock = { state: 'held', lock: text === null ? null : parseLock(text) };
  seenText.set(r, text);
  return r;
}

let tmpSeq = 0;

/**
 * A temp name for a lock being made: pid, a sequence and a random part, so a
 * name left by a killed process is never met again (a stale one is removed by
 * lib/store-env.ts removeStaleTemps, by STALE_TMP_PATTERNS).
 */
const tmpName = (path: string): string => tempPath(path, process.pid, tmpSeq++);

/**
 * Take the lock. `{ ok: true }` when this process created it; else the lock
 * that is there (null when it cannot be read). Throws only when the data folder
 * cannot be written.
 */
export function takeLock(dataDir: string, lock: MoveLock): { ok: true } | { ok: false; other: MoveLock | null } {
  const path = lockPath(dataDir);
  const tmp = tmpName(path);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(lock, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const r = readLock(dataDir);
    return { ok: false, other: r.state === 'held' ? r.lock : null };
  } finally {
    rmSync(tmp, { force: true });
  }
  try {
    // The link is in the folder's entries only once the folder is on the disk.
    fsyncDir(dirname(path));
  } catch (e) {
    // A lock this process cannot make durable is not a lock it takes: it goes again, and the caller refuses.
    rmSync(path, { force: true });
    throw e;
  }
  owned.add(key(dataDir));
  return { ok: true };
}

/**
 * A clean-up takes over the lock of a move whose process is gone
 * (docs/ks-flow-links-spec.md section 32, item 1), so that its undo's writes pass
 * the gate. Only when the lock on disk is still exactly the one `expected` read
 * (`readLock`, judged by the caller: its process is gone; a lock that could not
 * be read counts as long as it still cannot be read the same way): it is
 * replaced, by a temp file and a rename, with a lock that carries `pid`, the
 * original `at`, `from` and `to` (`fallback` when the lock could not be read),
 * and `takenOverAt`; this process then owns it. `{ ok: false }` when the lock
 * changed in between or is gone (another clean-up has it, or ended). Throws
 * only when the data folder cannot be written. Two clean-ups that read the same
 * dead lock in the same instant can both replace it (accepted: the undo is
 * idempotent per act).
 */
export function takeOverLock(dataDir: string, expected: HeldLock, o: { pid: number; takenOverAt: string; fallback: Pick<MoveLock, 'at' | 'from' | 'to'> }): { ok: true; lock: MoveLock } | { ok: false } {
  const now = lockText(dataDir);
  if (now === undefined) return { ok: false };
  const same = seenText.has(expected) ? now === seenText.get(expected) : JSON.stringify(now === null ? null : parseLock(now)) === JSON.stringify(expected.lock);
  if (!same) return { ok: false };
  const was = expected.lock;
  const lock: MoveLock = { v: 1, pid: o.pid, at: was?.at ?? o.fallback.at, from: was?.from ?? o.fallback.from, to: was?.to ?? o.fallback.to, takenOverAt: o.takenOverAt };
  const path = lockPath(dataDir);
  const tmp = tmpName(path);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(lock, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  // The lock is this process's now, whatever the folder's fsync says (a failure of it is thrown after).
  owned.add(key(dataDir));
  fsyncDir(dirname(path));
  return { ok: true, lock };
}

/** What `releaseLock` did: removed the lock; found none; or left one that is not this process's. */
export type Released = 'removed' | 'absent' | 'kept';

/**
 * Remove the lock (the move ended), but only the one that carries this
 * process's pid (`pid`: default this process's; a move with an injected pid
 * passes it): a lock another run took over (a clean-up) or replaced is not this
 * one's to remove, and neither is one that cannot be read. It is left, and the
 * answer says so (`kept`); callers say it in their words (docs/ks-flow-links-spec.md
 * section 32, item 8). Nothing happens when there is none (`absent`). Either
 * way this process no longer counts as the lock's owner.
 */
export function releaseLock(dataDir: string, pid: number = process.pid): Released {
  owned.delete(key(dataDir));
  const text = lockText(dataDir);
  if (text === undefined) return 'absent';
  if ((text === null ? null : parseLock(text))?.pid !== pid) return 'kept';
  try {
    unlinkSync(lockPath(dataDir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw e;
  }
  return 'removed';
}

/** This process took the lock of this data folder (the move's own writes pass the gate). */
export function lockOwnedHere(dataDir: string): boolean {
  return owned.has(key(dataDir));
}

/** Tests: this process forgets the locks it took, as a process that was killed would. */
export function forgetOwnLocks(): void {
  owned.clear();
}

/**
 * Why a write of this process is held by a store move, or null: a lock is
 * there and this process did not take it. Asked at every write (one stat).
 */
export function moveBlock(dataDir: string): string | null {
  if (!existsSync(lockPath(dataDir))) return null;
  return owned.has(key(dataDir)) ? null : MOVING_SENTENCE;
}

/** What `processAlive` asks the system with (tests give their own). */
export interface AliveIo {
  /** `kill(pid, 0)`: throws ESRCH (gone) or EPERM (there, not ours to signal). */
  kill(pid: number): void;
  /** The command line of a process (`ps -p <pid> -o command=`). Throws when `ps` fails: `status` 1 = no such process. */
  ps(pid: number): string;
}

const REAL_ALIVE: AliveIo = {
  kill: (pid) => void process.kill(pid, 0),
  ps: (pid) => execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }),
};

/** A process's command line is ks-flow's `store-switch` (a pid can be used again by any other program). */
export const isMoveCommand = (command: string): boolean => /store-switch/.test(command);

/**
 * Is a move's process still there? Its own pid is; a pid the system does not
 * know is not. A pid that is there counts only when its command is a
 * `store-switch` (a pid can be used again by another program), whether this
 * process may signal it or not (EPERM: asked with `ps` all the same).
 */
export function processAlive(pid: number, io: Partial<AliveIo> = {}): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  const kill = io.kill ?? REAL_ALIVE.kill;
  const ps = io.ps ?? REAL_ALIVE.ps;
  try {
    kill(pid);
  } catch (e) {
    // EPERM: there, but not ours to signal: its command decides below.
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  try {
    return isMoveCommand(ps(pid));
  } catch (e) {
    // `ps` says there is no such process: gone between the two calls. Any other failure: it is there, and not known to be another program.
    return (e as { status?: number }).status !== 1;
  }
}

/** When, in words (UTC). */
export function whenText(iso: string): string {
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

/**
 * The daemon's sentence while the lock is there: MOVING_SENTENCE, and whether
 * the move's process still runs (information only: the daemon holds either way).
 */
export function movingProblemText(lock: MoveLock | null, alive: boolean | null): string {
  if (!lock) return MOVING_SENTENCE;
  const state = alive === null ? '' : alive ? ` Its process (${lock.pid}) is still running.` : ` Its process (${lock.pid}) is not running any more.`;
  return `${MOVING_SENTENCE} (The move started ${whenText(lock.at)}.${state})`;
}

/**
 * The daemon's start check: a lock there = held, with the sentence for the
 * problem entry. `alive` is asked only for the words.
 */
export function moveLockCheck(dataDir: string, alive: (pid: number) => boolean = processAlive): { state: 'clear' } | { state: 'held'; lock: MoveLock | null; sentence: string } {
  const r = readLock(dataDir);
  if (r.state === 'none') return { state: 'clear' };
  let live: boolean | null = null;
  try {
    live = r.lock ? alive(r.lock.pid) : null;
  } catch {
    live = null;
  }
  return { state: 'held', lock: r.lock, sentence: movingProblemText(r.lock, live) };
}

/** When the last store move started (store-switch.json `at`), or null when no move is recorded. For the outbox's old entries. */
export function lastMoveAt(dataDir: string): string | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, SWITCH_FILE), 'utf8')) as { at?: unknown } | null;
    return typeof j?.at === 'string' && j.at ? j.at : null;
  } catch (e) {
    // A record that is there but not readable: a move happened at a time not known.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'unknown';
  }
}
