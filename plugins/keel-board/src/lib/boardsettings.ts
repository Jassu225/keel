// lib/boardsettings.ts — read the board's settings on the daemon side, per project.
//
// Reminders, Briefing and the transcript backup live in
// $CLAUDE_PLUGIN_DATA/board-settings.json (UI-editable, mirrored from
// meta/settings; the reminder DATA lives in the DB). mtime-gated so the daemon
// picks up Settings changes without a restart, without re-reading the file every tick.
import { readFileSync, statSync } from 'node:fs';
import { dataDir } from './config.js';
import { projectBlock } from './projectsettings.js';
import { parseReadFrom, type BriefingSource } from './briefing/sources.js';
import { boardFiles } from './keel-home.mjs';

// board-settings.json, parsed once per change (mtime-gated). Each getter takes
// the project whose settings it wants (lib/projectsettings.ts: its own entry,
// else the top-level block); no project = the top-level block.
let fileCache: Record<string, unknown> | null = null;
let fileMtime = -1;
function settingsFile(): Record<string, unknown> | null {
  const path = boardFiles(dataDir()).settings;
  let mtime: number;
  try {
    mtime = statSync(path).mtimeMs;
  } catch {
    fileCache = null;
    fileMtime = -1;
    return null;
  }
  if (mtime === fileMtime) return fileCache;
  fileMtime = mtime;
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    fileCache = s && typeof s === 'object' && !Array.isArray(s) ? s : null;
  } catch {
    fileCache = null;
  }
  return fileCache;
}

export interface ReminderSettings {
  enabled: boolean;
  stopIntervalMin: number;
  capCount: number;
  // Seconds of true quiet (no main-agent AND no teammate/subagent transcript
  // activity) before the FIRST stop notice fires. Debounces the misfire where a
  // Stop hits at a main-turn boundary while teammates are still churning.
  debounceSec: number;
}

const DEFAULTS: ReminderSettings = {
  enabled: true,
  stopIntervalMin: 5,
  capCount: 12,
  debounceSec: 60,
};

export function reminderSettings(projectId?: string | null): ReminderSettings {
  const s = settingsFile();
  if (!s) return DEFAULTS; // no settings file → defaults (enabled)
  const r = (projectBlock(s, projectId, 'reminders') ?? {}) as Partial<ReminderSettings>;
  return {
    enabled: r.enabled !== false, // default ON
    stopIntervalMin:
      typeof r.stopIntervalMin === 'number' && r.stopIntervalMin > 0 ? r.stopIntervalMin : DEFAULTS.stopIntervalMin,
    capCount: typeof r.capCount === 'number' && r.capCount > 0 ? r.capCount : DEFAULTS.capCount,
    debounceSec: typeof r.debounceSec === 'number' && r.debounceSec >= 0 ? r.debounceSec : DEFAULTS.debounceSec,
  };
}

// ── briefing (the master session's passes over its sources) ─────────────────────────────
export interface BriefingSettings {
  /** Master switch: the daemon writes scheduled requests only when on. */
  enabled: boolean;
  /** Local times of day ('HH:MM') for a scheduled pass. */
  schedule: string[];
  /** Names that count as the person being written to (the user's name, anywhere). */
  names: string[];
  /** Slack user ids whose asks get half the usual window. */
  halfTime: string[];
  /** Settings → Briefing → "Read from" (per project; lib/briefing/sources.ts); null: never saved. */
  sources: BriefingSource[] | null;
}

const BRIEFING_DEFAULTS: BriefingSettings = {
  enabled: false,
  schedule: ['00:00', '06:00', '12:00', '18:00'],
  names: ['Jaswanth'],
  halfTime: [],
  sources: null,
};

/** The `briefing` settings of a project (its enabled and schedule; names and
 * halfTime are global). Off until the person turns it on: on, the daemon
 * schedules passes of the project's long-running master session. */
export function briefingSettings(projectId?: string | null): BriefingSettings {
  const s = settingsFile();
  if (!s) return BRIEFING_DEFAULTS;
  const b = (projectBlock(s, projectId, 'briefing') ?? {}) as Partial<Record<keyof BriefingSettings, unknown>>;
  const strings = (v: unknown, dflt: string[], ok: (x: string) => boolean = () => true): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && ok(x)) : dflt;
  const slot = (x: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
  return {
    enabled: b.enabled === true,
    schedule: [...new Set(strings(b.schedule, BRIEFING_DEFAULTS.schedule, slot))].sort(),
    names: strings(b.names, BRIEFING_DEFAULTS.names, (x) => x.trim() !== ''),
    halfTime: strings(b.halfTime, BRIEFING_DEFAULTS.halfTime),
    sources: parseReadFrom(b.sources),
  };
}

// ── transcript backup (end-of-day sweep) ─────────────────────────────────────
export interface BackupSettings {
  /** Master switch for the daily sweep. Still requires gcsArchive.enabled. */
  enabled: boolean;
  /** Local time of day to run, 24h. */
  hour: number;
  minute: number;
  /** Narrows only the TRIGGER ("did anything happen lately"), never which files
   * are uploaded. 0 = no window: visit every unit and upload whatever is missing
   * from the bucket, which is what keeps old sessions from being lost. */
  sinceHours: number;
}

const BACKUP_DEFAULTS: BackupSettings = {
  enabled: true,
  hour: 23,
  minute: 45,
  sinceHours: 0,
};

/** A project's `transcriptBackup` settings. Defaults ON: the feature is already
 * gated by the opt-in `gcsArchive.enabled`, so a user who turned archiving on
 * wants their transcripts kept. */
export function backupSettings(projectId?: string | null): BackupSettings {
  const s = settingsFile();
  if (!s) return BACKUP_DEFAULTS;
  const b = (projectBlock(s, projectId, 'transcriptBackup') ?? {}) as Partial<BackupSettings>;
  const int = (v: unknown, dflt: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : dflt;
  return {
    enabled: b.enabled !== false,
    hour: int(b.hour, BACKUP_DEFAULTS.hour, 0, 23),
    minute: int(b.minute, BACKUP_DEFAULTS.minute, 0, 59),
    sinceHours: int(b.sinceHours, BACKUP_DEFAULTS.sinceHours, 0, 24 * 30),
  };
}
