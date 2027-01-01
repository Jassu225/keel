'use client';
// useActivity — the live parts of the Activity Log that the Briefing hook does
// not already hold: `master_events` (the newest) and a change signal for
// `backup_runs`. Backup runs themselves still come from GET /api/backup-runs,
// since a run's running / interrupted status needs its process checked on the
// server (src/lib/backup-runs.ts); `backupRunsVersion` goes up on every change
// to the collection so the page re-fetches at once instead of waiting to poll.
// From the board server's live stream (app/api/store/live). Mounted once, by BoardDataProvider.
import { useCallback, useEffect, useRef, useState } from 'react';
import { openLive } from './liveStore';
import type { BoardConfig, DeviceCommandDoc, MasterEventDoc } from './types';

export interface ActivityData {
  masterEvents: MasterEventDoc[];
  /** Bumped on each change to backup_runs. */
  backupRunsVersion: number;
  /** The message board's newest commands, newest first. */
  deviceCommands: DeviceCommandDoc[];
  loaded: boolean;
  refresh: () => Promise<void>;
}

const byAtDesc = (a: MasterEventDoc, b: MasterEventDoc): number => (b.at ?? '').localeCompare(a.at ?? '');

export function useActivity(cfg: BoardConfig): ActivityData {
  const [masterEvents, setMasterEvents] = useState<MasterEventDoc[]>([]);
  const [backupRunsVersion, setVersion] = useState(0);
  const [deviceCommands, setCommands] = useState<DeviceCommandDoc[]>([]);
  const [loaded, setLoaded] = useState(false);
  const reloadRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const bump = (): void => setVersion((v) => v + 1);
    const emit = (docs: MasterEventDoc[]): void => {
      setMasterEvents(docs.filter(Boolean).sort(byAtDesc));
      setLoaded(true);
    };
    return subscribeFirestore(emit, bump, (docs) => setCommands(docs.filter(Boolean).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))), (fn) => (reloadRef.current = fn));
  }, [cfg]);

  const refresh = useCallback(() => reloadRef.current(), []);
  return { masterEvents, backupRunsVersion, deviceCommands, loaded, refresh };
}

/** Firestore: the board server's live stream (app/api/store/live). */
function subscribeFirestore(
  emit: (docs: MasterEventDoc[]) => void,
  bump: () => void,
  commands: (docs: DeviceCommandDoc[]) => void,
  register: (fn: () => Promise<void>) => void,
): () => void {
  const live = openLive('activity', {
    onSnap: (key, docs) => {
      if (key === 'masterEvents') emit(docs as MasterEventDoc[]);
      else if (key === 'backupRuns') bump();
      else if (key === 'deviceCommands') commands(docs as DeviceCommandDoc[]);
    },
  });
  register(live.reload);
  return live.close;
}
