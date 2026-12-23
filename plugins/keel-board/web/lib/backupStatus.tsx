'use client';
// lib/backupStatus.tsx — transcript backup status, fetched once for the board.
//
// Every card wants to know two things: has this unit been backed up, and does
// the cloud hold sessions that local no longer does (i.e. is Restore worth
// offering). Both come from ONE GET /api/transcript-backup — a local JSON read
// on the server — so this is a single poll shared through context rather than a
// fetch per card, and rather than prop-drilling through Column.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export interface UnitBackupStatus {
  identifier: string;
  /** The unit's project (a status row from before projects has none). */
  projectId?: string;
  transcriptDir: string;
  worktreePath: string;
  worktreeExists: boolean;
  localSessions: number;
  cloudSessions: number;
  /** In the bucket, gone from disk — restorable. Set-based, not a count diff. */
  missingCount: number;
  /** How many of those are Codex's (absent from an older daemon). */
  missingCodex?: number;
  missingLocally: boolean;
  /** On disk, not yet in the bucket (new, or grown since its last upload). */
  pendingCount: number;
  /** Only a pre-migration transcript.tar.zst exists — restore reads it, but the
   * unit has no per-file objects yet. */
  legacyOnly: boolean;
  lastArchivedAt: string | null;
  workflowObject: string | null;
}

/** A status row's key: the project and the unit's identifier (two projects can both have a KAR-12). */
export const statusKey = (projectId: string | null | undefined, identifier: string): string => `${projectId ?? ''}~${identifier}`;

interface BackupState {
  byUnit: Map<string, UnitBackupStatus>;
  lastSweepAt: string | null;
  refresh: () => Promise<void>;
}

const Ctx = createContext<BackupState>({
  byUnit: new Map(),
  lastSweepAt: null,
  refresh: async () => {},
});

const POLL_MS = 60_000;

export function BackupStatusProvider({ children }: { children: React.ReactNode }) {
  const [byUnit, setByUnit] = useState<Map<string, UnitBackupStatus>>(new Map());
  const [lastSweepAt, setLastSweepAt] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch('/api/transcript-backup');
      const j = (await r.json()) as { units?: UnitBackupStatus[]; lastSweepAt?: string | null };
      setByUnit(new Map((j.units ?? []).map((u) => [statusKey(u.projectId, u.identifier), u])));
      setLastSweepAt(j.lastSweepAt ?? null);
    } catch {
      // board keeps working without backup status
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  const value = useMemo(() => ({ byUnit, lastSweepAt, refresh }), [byUnit, lastSweepAt, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The card's backup status: the row of its project and identifier (else a row with no project, from a status file written before projects). */
export function useBackupStatus(unit?: { projectId?: string; identifier: string }): {
  status: UnitBackupStatus | undefined;
  lastSweepAt: string | null;
  refresh: () => Promise<void>;
} {
  const { byUnit, lastSweepAt, refresh } = useContext(Ctx);
  const status = unit ? (byUnit.get(statusKey(unit.projectId, unit.identifier)) ?? byUnit.get(statusKey(null, unit.identifier))) : undefined;
  return { status, lastSweepAt, refresh };
}
