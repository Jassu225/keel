// lib/card-dedup.ts — one card per uid out of every state.yaml copy the daemon
// read (docs/ks-flow-multi-project-spec.md section 5).
//
// The same unit can appear in a project's main checkout AND in a worktree.
// A ticket's state.yaml lives in its worktree while in progress (the main
// checkout has only a stale stub); on completion the workflow is copied back
// to the main checkout and the worktree is deleted. So a worktree copy is
// authoritative and always overrides the main copy; the main copy only wins
// once no worktree carries that unit (after cleanup). Among several worktree
// copies (rare): a live worktree, then the more advanced one.
//
// Keyed by the card's uid (`<projectId>~<unit>`), so two projects that both
// have a KAR-12 keep two cards: the dedup is per project.
import type { PhaseRef } from './db/types.js';

export interface DedupCard {
  uid?: string;
  unitId: string;
  stateYamlPath: string;
  worktreeDir: string | null;
  currentPhase: PhaseRef | null;
  phases: readonly unknown[];
}

export interface DedupOptions<T> {
  /** The copy lives in its project's main checkout (not a worktree). */
  isMainCopy: (card: T) => boolean;
  /** The folder is one of the project's current git worktrees. */
  isLive: (worktreeDir: string | null) => boolean;
}

/** Rank tuple (higher wins): [from-worktree, worktree-live, phase#, #phases]. */
function rank<T extends DedupCard>(u: T, o: DedupOptions<T>): number[] {
  return [o.isMainCopy(u) ? 0 : 1, o.isLive(u.worktreeDir) ? 1 : 0, u.currentPhase?.number ?? -1, u.phases.length];
}

function greater(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** The best copy of each card, by uid (a card with no uid: by its bare unit), in first-seen order. */
export function dedupCards<T extends DedupCard>(cards: readonly T[], opts: DedupOptions<T>): T[] {
  const best = new Map<string, T>();
  for (const u of cards) {
    const key = u.uid || u.unitId;
    const cur = best.get(key);
    if (!cur || greater(rank(u, opts), rank(cur, opts))) best.set(key, u);
  }
  return [...best.values()];
}
