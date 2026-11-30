// lib/move-hold.ts — the daemon's decision about a store move: hold, go on, or
// exit (docs/ks-flow-links-spec.md section 32, finding 2).
//
// A daemon reads its config (`.env`, the environment) once, when it starts. A
// daemon that held on a move's lock therefore still carries the store the move
// found it with (or, started after step 5 of `--go`, the target's), and must
// not go on in the same process when the move ends: the lock is gone, but what
// this process believes about the store is not. So:
//
//   a lock is there                          hold (`store:moving`)
//   no lock, store-switch.json says `moving`  hold, the same problem and sentence
//                                             (a lock deleted by hand, or a move
//                                             killed between its journal and its lock)
//   this process held, and nothing holds now  exit: it logs and exits non-zero, and
//                                             launchd (KeepAlive true) starts a fresh
//                                             daemon that reads .env anew
//   this process never held, nothing holds    go on, as always
//
// A journal that says `done`, `undone` or `failed`, or that is not there or
// cannot be read, holds nothing. Both files are only read here
// (lib/move-lock.ts, lib/move-journal.ts).
import { readJournal } from './move-journal.js';
import { moveLockCheck, movingProblemText, processAlive } from './move-lock.js';

export type MoveHold =
  /** Something holds: say `sentence` (the problem entry's words) and look again later. */
  | { action: 'hold'; sentence: string; by: 'lock' | 'journal' }
  /** Nothing holds and this process never held: go on. */
  | { action: 'go' }
  /** Nothing holds now, but this process held before: it must not go on. */
  | { action: 'exit' };

/**
 * One look at the store move. `wasHeld`: this process held on a move earlier
 * (the daemon keeps that for the life of the process). `alive` is asked only
 * for the words of the sentence.
 */
export function moveHoldDecision(dataDir: string, wasHeld: boolean, alive: (pid: number) => boolean = processAlive): MoveHold {
  const c = moveLockCheck(dataDir, alive);
  if (c.state === 'held') return { action: 'hold', sentence: c.sentence, by: 'lock' };
  // No lock: a journal that still says `moving` is a move that did not end (the clean-up is `ks-flow store-switch --back`).
  if (readJournal(dataDir)?.state === 'moving') return { action: 'hold', sentence: movingProblemText(null, null), by: 'journal' };
  return wasHeld ? { action: 'exit' } : { action: 'go' };
}

/** What the daemon logs when it leaves after a hold. */
export const EXIT_AFTER_MOVE_HOLD = 'store: the store move that held this daemon has ended. This process read its settings before the move, so it exits and launchd starts a fresh one that reads .env anew';
