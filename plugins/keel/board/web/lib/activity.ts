// lib/activity.ts — the Activity Log's rows: every background run keel-board and
// the master session record, merged newest first, each with its type.
//
//   backup            backup_runs (GET /api/backup-runs: status checked server-side)
//   briefing          briefing_runs, trigger schedule / catchup / button / manual
//   log-in / log-off  briefing_runs with those triggers
//   master            master_events: the daemon starting / restarting the
//                     master, requests written or dropped for it
//   plugins           master_events of kind `plugins`: a project's plugins changed on a
//                     Mac, or its shared list failed to apply there
import type { BriefingRunDoc, MasterEventDoc } from './types';

export interface RunUpload {
  path: string;
  kind: 'session' | 'workflow' | 'time-log';
  /** Uncompressed bytes. */
  size: number;
  /** Bytes uploaded (zstd); absent on runs recorded before it was kept. */
  compressedSize?: number;
}

export interface RunUnit {
  identifier: string;
  uploads: RunUpload[];
  errors: string[];
}

/** A backup sweep as /api/backup-runs returns it (src/lib/backup-runs.ts BackupRun). */
export interface BackupRun {
  uid: string;
  /** The device the sweep ran on. */
  deviceId?: string;
  /** The project the sweep was for (a run from before projects has none: its Project cell is empty). */
  projectId?: string;
  startedAt: string;
  endedAt?: string;
  trigger: 'daily' | 'manual' | 'unit' | 'removal' | 'completed';
  scope: string;
  status: 'running' | 'interrupted' | 'ok' | 'partial' | 'failed';
  error?: string;
  unitsChecked?: number;
  unitsCurrent?: number;
  uploadedCount?: number;
  errorCount?: number;
  bytesSource?: number;
  bytesUploaded?: number;
  units?: RunUnit[];
}

export type ActivityType = 'backup' | 'briefing' | 'log-in' | 'log-off' | 'master' | 'plugins';

export type ActivityRow =
  | { type: 'backup'; key: string; at: string; run: BackupRun }
  | { type: 'briefing' | 'log-in' | 'log-off'; key: string; at: string; run: BriefingRunDoc }
  | { type: 'master'; key: string; at: string; event: MasterEventDoc }
  | { type: 'plugins'; key: string; at: string; event: MasterEventDoc };

export type BriefingRow = Extract<ActivityRow, { type: 'briefing' | 'log-in' | 'log-off' }>;

export type ActivityFilter ='all' | 'backup' | 'briefing' | 'log' | 'master' | 'plugins';

export const FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'backup', label: 'Backup' },
  { id: 'briefing', label: 'Briefing' },
  { id: 'log', label: 'Log-in/off' },
  { id: 'master', label: 'Master' },
  { id: 'plugins', label: 'Plugins' },
];

export function isFilter(v: string | null | undefined): v is ActivityFilter {
  return FILTERS.some((f) => f.id === v);
}

export function briefingType(run: Pick<BriefingRunDoc, 'trigger'>): 'briefing' | 'log-in' | 'log-off' {
  return run.trigger === 'log-in' ? 'log-in' : run.trigger === 'log-off' ? 'log-off' : 'briefing';
}

/** Every row, newest first (ties keep a stable order by key). */
export function activityRows(
  backups: BackupRun[],
  briefingRuns: BriefingRunDoc[],
  masterEvents: MasterEventDoc[],
): ActivityRow[] {
  const rows: ActivityRow[] = [
    ...backups.map((run): ActivityRow => ({ type: 'backup', key: `backup:${run.uid}`, at: run.startedAt, run })),
    ...briefingRuns.map((run): ActivityRow => ({ type: briefingType(run), key: `briefing:${run.uid}`, at: run.startedAt, run })),
    ...masterEvents.map((event): ActivityRow => ({ type: event.kind === 'plugins' ? 'plugins' : 'master', key: `master:${event.uid}`, at: event.at, event })),
  ];
  return rows.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '') || a.key.localeCompare(b.key));
}

/** The device a row ran on: Backup and Master rows carry one; Briefing and
 * Log-in/off rows (the master's own Slack passes) have none. A Backup or Master
 * record from before the device backfill has none either. */
export function rowDevice(row: ActivityRow): string | null {
  if (row.type === 'backup') return row.run.deviceId ?? null;
  if (row.type === 'master' || row.type === 'plugins') return row.event.deviceId ?? null;
  return null;
}

/**
 * The project a row is about: a Backup row's own `projectId` (a run from before
 * projects has none); a Master row's own `projectId` (one master per project;
 * an event from before that has none: `fallback`, the selected project);
 * a Briefing or Log-in / Log-off row's own `projectId`, and a run from before
 * that (it has none) belongs to the old single master's project,
 * `legacyProject` (briefingRunProject). Null: shown empty.
 */
export function rowProject(row: ActivityRow, fallback: string | null, legacyProject: string | null = null): string | null {
  if (row.type === 'backup') return row.run.projectId || null;
  if (row.type === 'master' || row.type === 'plugins') return row.event.projectId || fallback;
  return briefingRunProject(row.run, legacyProject);
}

/** The project a briefing run belongs to: its own, else (a run from before one master per project) the old master project's. */
export function briefingRunProject(run: Pick<BriefingRunDoc, 'projectId'>, legacyProject: string | null): string | null {
  return run.projectId || legacyProject || null;
}

/** The briefing runs of one project (newest first as given); with no project selected, none. */
export function briefingRunsOfProject<T extends Pick<BriefingRunDoc, 'projectId'>>(runs: readonly T[], projectId: string | null, legacyProject: string | null): T[] {
  return projectId ? runs.filter((r) => briefingRunProject(r, legacyProject) === projectId) : [];
}

/** The master events of one project: those about it, and those with no project (from before one master per project) under every project. Plugin changes of every project stay (the Project column names it). With no project selected, all. */
export function masterEventsOfProject(events: readonly MasterEventDoc[], projectId: string | null): MasterEventDoc[] {
  return projectId ? events.filter((e) => e.kind === 'plugins' || !e.projectId || e.projectId === projectId) : [...events];
}

export function matches(row: ActivityRow, f: ActivityFilter): boolean {
  switch (f) {
    case 'all':
      return true;
    case 'log':
      return row.type === 'log-in' || row.type === 'log-off';
    default:
      return row.type === f;
  }
}

/** What started a briefing run: "Scheduled 06:00", "Catch-up", "Brief me", "Manual", "Log-in", "Log-off". */
export function briefingTriggerLabel(run: Pick<BriefingRunDoc, 'trigger' | 'slot'>): string {
  switch (run.trigger) {
    case 'schedule':
      return run.slot ? `Scheduled ${run.slot}` : 'Scheduled';
    case 'button':
      return 'Brief me';
    case 'catchup':
      return 'Catch-up';
    case 'log-in':
      return 'Log-in';
    case 'log-off':
      return 'Log-off';
    default:
      return 'Manual';
  }
}

/** What a master event was: "Start", "Hard restart", "Request · Scheduled 06:00", "Request · Brief me", "Request · Restart", "Request · Catch-up", "Request · Stop". */
export function masterEventLabel(e: Pick<MasterEventDoc, 'kind' | 'trigger' | 'slot'>): string {
  if (e.kind === 'start') return 'Start';
  if (e.kind === 'restart') return 'Hard restart';
  if (e.kind === 'plugins') return 'Plugin list';
  const what =
    e.trigger === 'schedule'
      ? e.slot
        ? `Scheduled ${e.slot}`
        : 'Scheduled'
      : e.trigger === 'button'
        ? 'Brief me'
        : e.trigger === 'catchup'
          ? 'Catch-up'
          : e.trigger === 'stop'
            ? 'Stop'
            : 'Restart';
  return `Request · ${what}`;
}

/** A briefing run with no end this long after it started is shown as unfinished, not running. */
export const BRIEFING_STALE_MS = 2 * 3_600_000;
/** A start/restart with no result this long after it ran: the daemon never saw it exit. */
export const LAUNCH_STALE_MS = 15 * 60_000;

export type RowStatus = 'ok' | 'partial' | 'failed' | 'running' | 'interrupted' | 'dropped' | 'unknown';

export function rowStatus(row: ActivityRow, now: number): RowStatus {
  if (row.type === 'backup') return row.run.status;
  if (row.type === 'master' || row.type === 'plugins') {
    const e = row.event;
    if (e.result) return e.result;
    return now - Date.parse(e.at) < LAUNCH_STALE_MS ? 'running' : 'unknown';
  }
  const r = row.run;
  if (r.status !== 'running') return r.status;
  return now - Date.parse(r.startedAt) < BRIEFING_STALE_MS ? 'running' : 'interrupted';
}
