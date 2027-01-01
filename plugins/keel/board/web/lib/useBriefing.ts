'use client';
// useBriefing — live subscription to the Briefing collections (docs/briefing.md,
// "Data"): briefing_items and briefing_runs for the Desk page (the daily logs
// are no longer read). They come from the board
// server's live stream (app/api/store/live).
//
// What it loads: every OPEN item, plus items archived within the last
// WINDOW_DAYS (by `archivedAt`, so an item archived today that fell due long
// ago still shows; enough for "archived today"
// without pulling the whole history on every change); the newest runs.
import { useEffect, useRef, useState } from 'react';
import { openLive } from './liveStore';
import type { BoardConfig, BriefingItemDoc, BriefingRunDoc } from './types';

export const WINDOW_DAYS = 60;

export interface BriefingData {
  items: BriefingItemDoc[];
  runs: BriefingRunDoc[];
  /** True once the first load came back (so pages can tell "empty" from "loading"). */
  loaded: boolean;
  refresh: () => Promise<void>;
}

export function useBriefing(cfg: BoardConfig): BriefingData {
  const [items, setItems] = useState<BriefingItemDoc[]>([]);
  const [runs, setRuns] = useState<BriefingRunDoc[]>([]);
  const [loaded, setLoaded] = useState(false);
  const reloadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const s: Setters = { setItems, setRuns, setLoaded };
    const register = (fn: () => Promise<void>): void => {
      reloadRef.current = fn;
    };
    return subscribeFirestore(s, register);
  }, [cfg]);

  return { items, runs, loaded, refresh: () => reloadRef.current() };
}

interface Setters {
  setItems: (v: BriefingItemDoc[]) => void;
  setRuns: (v: BriefingRunDoc[]) => void;
  setLoaded: (v: boolean) => void;
}

const byStartedDesc = (a: BriefingRunDoc, b: BriefingRunDoc): number =>
  (b.startedAt ?? '').localeCompare(a.startedAt ?? '');

/** Firestore: the board server's live stream (app/api/store/live). Open items
 * and those archived in the window arrive as two keys, merged by uid. */
function subscribeFirestore(
  s: Setters,
  register: (fn: () => Promise<void>) => void,
): () => void {
  let open: BriefingItemDoc[] = [];
  let recent: BriefingItemDoc[] = [];
  const emitItems = (): void => {
    const m = new Map<string, BriefingItemDoc>();
    for (const d of [...recent, ...open]) m.set(d.uid, d);
    s.setItems([...m.values()]);
    s.setLoaded(true);
  };
  const live = openLive('briefing', {
    onSnap: (key, docs) => {
      if (key === 'openItems') {
        open = docs as BriefingItemDoc[];
        emitItems();
      } else if (key === 'recentItems') {
        recent = docs as BriefingItemDoc[];
        emitItems();
      } else if (key === 'runs') s.setRuns((docs as BriefingRunDoc[]).sort(byStartedDesc));
    },
  });
  register(live.reload);
  return live.close;
}
