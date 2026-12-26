// /api/settings — read/write the board's settings (NOT project.conf, which the
// bootstrap rewrites; sensitive creds live in $CLAUDE_PLUGIN_DATA/.env, never here).
//
// Per project (data format 5, lib/projectSettings.ts): the GCS archive, the
// transcript backup, reminders and Briefing's on/off and schedule live in
// meta/settings.projectSettings[<projectId>] (each project's own `updatedAt`), and so does
// the project's default `agent` (a plain string beside the blocks, an id of lib/agents.ts);
// the worktree removal command is this device's own, per project, in
// board-settings.json `removeCommands` (it runs through a shell: never from the
// store). Global: Briefing's names and halfTime (the top-level `briefing`
// block, stamped with `sharedUpdatedAt`).
//
// GET  ?project=<id> → { projectId, removeCommand, agent, agentsInstalled, gcsArchive, reminders, transcriptBackup, briefing, … }
//      (no project: the top-level blocks, the fallback of a project without its own)
// POST { projectId, removeCommand?, agent?, gcsArchive?, reminders?, transcriptBackup?, briefing? } → persist
//      (briefing names/halfTime need no project; everything else does: 400 without one)
// POST { action: 'masterDevice', projectId, deviceId: string | null }   → meta/settings.masters[projectId].deviceId
// POST { action: 'masterApp', projectId, app: 'claude' | 'codex' }      → .app, from the master's next start on
// POST { action: 'masterStop', projectId, stopped: boolean }            → .stopped, and .stoppedAt (now, or null)
//   Settings → Masters and the Desk master card; store-only, one action per request
//   (the same code as /api/devices' changes: lib/devicesdb.ts). 409 before the device backfill.
//
// Several devices (src/lib/sharedsettings.ts): board-settings.json is the local
// mirror every synchronous reader keeps using, so a save writes BOTH: the file
// (now) and meta/settings (queued in the outbox when offline). The daemon
// mirrors other devices' saves into the file and never lets an older store
// copy overwrite a newer local save. A read takes the store's copy when it is
// at least as new as the file's. Before the device backfill (no meta/settings)
// and on PocketBase (one device; its daemon pushes the file into its store)
// only the file is written, as always.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NextResponse } from 'next/server';
import { applyDevicesChanges, DevicesError, parseChanges } from '@/lib/devicesdb';
import { loadDataEnv } from '@/lib/envfile';
import { getSettingsDoc, mergeSettingsDoc, serverConfig, SHARED_SETTINGS_BLOCKS, queuedWriteRefusal } from '@/lib/serverdb';
import type { SettingsDoc } from '@/lib/types';
import { boardDataDir as dataDir } from '@/lib/tryMode';
import { isProjectId } from '@/lib/projects';
import { parseReadFrom, type BriefingSource } from '@/lib/desk';
import { deskProjectOf } from '@/lib/deskProject';
import { PROJECT_BRIEFING_KEYS, projectAgent, projectBlock, projectEntry, removeCommandFor } from '@/lib/projectSettings';
import { AGENTS } from '@/lib/agents';
import { installedAgents } from '@/lib/agentsServer';
import { boardFiles } from '@/lib/keel-home.mjs';

export const dynamic = 'force-dynamic';

const settingsPath = (): string => boardFiles(dataDir()).settings;

// Pull $dataDir/.env into process.env (real env wins) so we can tell whether
// GCS_BUCKET is configured via env — the bucket is env-aware in the UI.
interface GcsArchive {
  enabled: boolean;
  bucket: string;
  prefix: string;
}
interface Reminders {
  enabled: boolean;
  stopIntervalMin: number;
  capCount: number;
  debounceSec: number;
}
// Notes page: master `enabled` (generic section shows whenever on), plus
// per-source toggles. A source section only renders when its toggle is on AND
// the matching token is present in $CLAUDE_PLUGIN_DATA/.env (reported by GET).
interface Notes {
  enabled: boolean;
  slack: boolean;
  linear: boolean;
}
// Briefing (docs/briefing.md): the master session's scheduled Slack passes.
// Defaults and validation mirror src/lib/boardsettings.ts briefingSettings().
interface Briefing {
  enabled: boolean;
  schedule: string[];
  names: string[];
  halfTime: string[];
  /** "Read from" (per project; lib/desk.ts briefingReads); null: never saved (Slack). */
  sources: BriefingSource[] | null;
}
interface TranscriptBackup {
  enabled: boolean;
  hour: number;
  minute: number;
  sinceHours: number;
}
interface Settings {
  /** The project these are for (null: the top-level blocks, read before a project is picked). */
  projectId: string | null;
  /** This device's removal command for the project. */
  removeCommand: string;
  /** The project's default agent ('' = none chosen: Claude Code). */
  agent: string;
  gcsArchive: GcsArchive;
  reminders: Reminders;
  transcriptBackup: TranscriptBackup;
  notes: Notes;
  /** enabled and schedule: the project's; names and halfTime: global. */
  briefing: Briefing;
}

const DEFAULT_BRIEFING: Briefing = {
  enabled: false,
  schedule: ['00:00', '06:00', '12:00', '18:00'],
  names: ['Jaswanth'],
  halfTime: [],
  sources: null,
};
const SLOT = /^([01]\d|2[0-3]):[0-5]\d$/;

function strings(v: unknown, dflt: string[], ok: (x: string) => boolean = () => true): string[] {
  return Array.isArray(v)
    ? [...new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(ok))]
    : [...dflt];
}

/** A `briefing` block as briefingSettings() reads it; missing fields from `base`. */
function parseBriefing(b: Record<string, unknown>, base: Briefing): Briefing {
  return {
    enabled: typeof b.enabled === 'boolean' ? b.enabled : base.enabled,
    schedule: strings(b.schedule, base.schedule, (x) => SLOT.test(x)).sort(),
    names: strings(b.names, base.names, (x) => x !== ''),
    halfTime: strings(b.halfTime, base.halfTime, (x) => x !== ''),
    sources: 'sources' in b ? parseReadFrom(b.sources) : base.sources,
  };
}

/** A project's own Briefing keys, as stored in its entry ("Read from" only once saved). */
const projectBriefing = (p: Briefing): Raw => ({ enabled: p.enabled, schedule: p.schedule, ...(p.sources ? { sources: p.sources } : {}) });

/** The whole file as stored, so a save keeps blocks this route does not edit
 * (e.g. transcriptBackup, read by the daemon's backupSettings()). */
function readRaw(): Record<string, unknown> {
  try {
    const s = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
}

const DEFAULT_REMINDERS: Reminders = {
  enabled: true,
  stopIntervalMin: 5,
  capCount: 12,
  debounceSec: 60,
};
const DEFAULT_BACKUP: TranscriptBackup = { enabled: true, hour: 23, minute: 45, sinceHours: 0 };

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const stampOf = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The file with the store's shared blocks laid over it when the store's copy is at least as new. */
function withStore(raw: Raw, doc: SettingsDoc | null | undefined): Raw {
  if (!doc) return raw;
  const out: Raw = { ...raw };
  if (stampOf(doc.sharedUpdatedAt) >= stampOf(raw.sharedUpdatedAt)) {
    for (const k of SHARED_SETTINGS_BLOCKS) {
      const v = (doc as unknown as Raw)[k];
      if (isObj(v)) out[k] = v;
      else delete out[k];
    }
    if (doc.sharedUpdatedAt) out.sharedUpdatedAt = doc.sharedUpdatedAt;
  }
  if (doc.masterDeviceId) out.masterDeviceId = doc.masterDeviceId;
  // The retired master project, and each project's master (Settings → Masters).
  if (doc.masterProjectId) out.masterProjectId = doc.masterProjectId;
  else delete out.masterProjectId;
  if (isObj(doc.masters)) out.masters = doc.masters;
  else delete out.masters;
  // Each project's own settings, per project, when the store's entry is at least as new.
  if (isObj(doc.projectSettings)) {
    const mine = isObj(raw.projectSettings) ? raw.projectSettings : {};
    const merged: Raw = { ...mine };
    for (const [id, e] of Object.entries(doc.projectSettings)) {
      if (!isObj(e)) continue;
      const f = isObj(mine[id]) ? (mine[id] as Raw) : null;
      if (!f || stampOf(e.updatedAt) >= stampOf(f.updatedAt)) merged[id] = e;
    }
    out.projectSettings = merged;
  }
  return out;
}

/** The settings as stored: the file, with the store's newer shared blocks (Firestore). */
async function readEffective(): Promise<{ raw: Raw; doc: SettingsDoc | null | undefined }> {
  const raw = readRaw();
  if (serverConfig().dbProvider !== 'firestore') return { raw, doc: undefined };
  const doc = await getSettingsDoc();
  return { raw: withStore(raw, doc), doc };
}

function parseGcs(g: Raw | undefined): GcsArchive {
  const v = g ?? {};
  return {
    enabled: v.enabled === true,
    bucket: typeof v.bucket === 'string' ? v.bucket : '',
    prefix: typeof v.prefix === 'string' ? v.prefix : '',
  };
}
function parseReminders(r: Raw | undefined): Reminders {
  const v = r ?? {};
  return {
    enabled: v.enabled !== false,
    stopIntervalMin:
      typeof v.stopIntervalMin === 'number' && v.stopIntervalMin > 0 ? v.stopIntervalMin : DEFAULT_REMINDERS.stopIntervalMin,
    capCount: typeof v.capCount === 'number' && v.capCount > 0 ? v.capCount : DEFAULT_REMINDERS.capCount,
    debounceSec: typeof v.debounceSec === 'number' && v.debounceSec >= 0 ? v.debounceSec : DEFAULT_REMINDERS.debounceSec,
  };
}
const int = (v: unknown, dflt: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.floor(v) : dflt;
/** Defaults and limits mirror src/lib/boardsettings.ts backupSettings(). */
function parseBackup(b: Raw | undefined): TranscriptBackup {
  const v = b ?? {};
  return {
    enabled: v.enabled !== false,
    hour: int(v.hour, DEFAULT_BACKUP.hour, 0, 23),
    minute: int(v.minute, DEFAULT_BACKUP.minute, 0, 59),
    sinceHours: int(v.sinceHours, DEFAULT_BACKUP.sinceHours, 0, 24 * 30),
  };
}

/** One project's settings as the board shows them (no project: the top-level blocks). */
function read(raw: Raw, projectId: string | null): Settings {
  const n = isObj(raw.notes) ? raw.notes : {};
  return {
    projectId,
    removeCommand: removeCommandFor(raw, projectId),
    agent: projectAgent(raw, projectId) ?? '',
    gcsArchive: parseGcs(projectBlock(raw, projectId, 'gcsArchive')),
    reminders: parseReminders(projectBlock(raw, projectId, 'reminders')),
    transcriptBackup: parseBackup(projectBlock(raw, projectId, 'transcriptBackup')),
    notes: { enabled: n.enabled === true, slack: n.slack === true, linear: n.linear === true },
    briefing: parseBriefing(projectBlock(raw, projectId, 'briefing') ?? {}, DEFAULT_BRIEFING),
  };
}

const projectParam = (v: unknown): string | null => (typeof v === 'string' && isProjectId(v.trim()) ? v.trim() : null);

export async function GET(req: Request): Promise<NextResponse> {
  loadDataEnv(boardFiles(dataDir()).env);
  // When GCS_BUCKET is set in .env it WINS over the stored value (see
  // archive-core.ts resolveGcsConfig); the UI shows it read-only in that case.
  const gcsBucketEnv = (process.env.GCS_BUCKET ?? '').trim();
  // Notes source sections gate on their token's presence (Slack fetches a message
  // by permalink; Linear uses its key). Only booleans leave the server.
  const slackTokenPresent = !!(process.env.SLACK_TOKEN ?? '').trim();
  const linearKeyPresent = !!(process.env.LINEAR_API_KEY ?? '').trim();
  const { raw } = await readEffective();
  const projectId = projectParam(new URL(req.url).searchParams.get('project'));
  // Which agents this Mac has (the Settings page says so next to the choice; it never blocks it).
  return NextResponse.json({ ...read(raw, projectId), gcsBucketEnv, slackTokenPresent, linearKeyPresent, agentsInstalled: installedAgents() });
}

export async function POST(req: Request): Promise<NextResponse> {
  let body: {
    action?: string;
    projectId?: string;
    removeCommand?: string;
    agent?: string;
    gcsArchive?: Partial<GcsArchive>;
    reminders?: Partial<Reminders>;
    transcriptBackup?: Partial<TranscriptBackup>;
    notes?: Partial<Notes>;
    briefing?: Partial<Briefing>;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }
  // A master action (Settings → Masters, the Desk master card): store-only, not a settings block.
  const action = (body as { action?: unknown }).action;
  if (action === 'masterDevice' || action === 'masterStop' || action === 'masterApp') {
    const readOnly = queuedWriteRefusal();
    if (readOnly) return readOnly;
    try {
      await applyDevicesChanges(parseChanges({ changes: [body] }));
      return NextResponse.json({ ok: true });
    } catch (e) {
      if (e instanceof DevicesError) return NextResponse.json({ error: e.message }, { status: e.status });
      return NextResponse.json({ error: (e as Error)?.message ?? 'store error' }, { status: 500 });
    }
  }
  const projectId = projectParam(body.projectId);
  const b = body as Raw;
  // Everything but Briefing's names and halfTime is a project's own: it needs a project.
  const projectKeys = ['removeCommand', 'agent', 'gcsArchive', 'reminders', 'transcriptBackup'].filter((k) => b[k] !== undefined);
  const briefingProject = isObj(b.briefing) && PROJECT_BRIEFING_KEYS.some((k) => k in (b.briefing as Raw));
  if ((projectKeys.length || briefingProject) && !projectId) {
    return NextResponse.json({ error: 'projectId is required: these settings are per project' }, { status: 400 });
  }
  // The default agent is one of the list's (an unknown id would only count as Claude Code, but is never saved).
  if (b.agent !== undefined && !AGENTS.some((a) => a.id === b.agent)) {
    return NextResponse.json({ error: `agent must be one of: ${AGENTS.map((a) => a.id).join(', ')}` }, { status: 400 });
  }
  // Only a project this device follows or the store has a row for (never a stray entry in the shared settings).
  if (projectId && (projectKeys.length || briefingProject)) {
    const known = await deskProjectOf(projectId);
    if ('error' in known) return NextResponse.json({ error: known.error }, { status: 400 });
  }
  // The shared blocks go to the store: refused while this device is behind the
  // store's data format or waits for the move; queued while its daemon starts
  // (lib/serverdb.ts queuedWriteRefusal). removeCommand is this device's own.
  if (projectKeys.some((k) => k !== 'removeCommand') || isObj(b.briefing) || isObj(b.notes)) {
    const readOnly = queuedWriteRefusal();
    if (readOnly) return readOnly;
  }

  const { raw, doc } = await readEffective();
  const current = read(raw, projectId);
  const now = new Date().toISOString();
  const content: Raw = { ...raw };
  const storePatch: Raw = {};
  let globalChanged = false;

  // This device's removal command for the project (never in the store: it runs through a shell).
  if (projectId && typeof body.removeCommand === 'string') {
    content.removeCommands = { ...(isObj(raw.removeCommands) ? raw.removeCommands : {}), [projectId]: body.removeCommand.trim() };
  }

  // The project's entry: today's (or the seeded) blocks, with what this save changes. A save of the
  // default agent alone sends the agent and the stamp only: the blocks are not touched.
  const blocksSaved = projectKeys.some((k) => k !== 'removeCommand' && k !== 'agent') || briefingProject;
  if (projectId && (blocksSaved || typeof body.agent === 'string')) {
    const entry: Raw = blocksSaved
      ? {
          gcsArchive: { ...current.gcsArchive },
          reminders: { ...current.reminders },
          transcriptBackup: { ...current.transcriptBackup },
          briefing: projectBriefing(current.briefing),
        }
      : {};
    if (isObj(body.gcsArchive)) {
      const g = body.gcsArchive;
      entry.gcsArchive = {
        enabled: typeof g.enabled === 'boolean' ? g.enabled : current.gcsArchive.enabled,
        bucket: typeof g.bucket === 'string' ? g.bucket.trim() : current.gcsArchive.bucket,
        prefix: typeof g.prefix === 'string' ? g.prefix.trim() : current.gcsArchive.prefix,
      };
    }
    if (isObj(body.reminders)) entry.reminders = parseReminders({ ...current.reminders, ...(body.reminders as Raw) });
    if (isObj(body.transcriptBackup)) entry.transcriptBackup = parseBackup({ ...current.transcriptBackup, ...(body.transcriptBackup as Raw) });
    if (briefingProject) {
      entry.briefing = projectBriefing(parseBriefing(body.briefing as Raw, current.briefing));
    }
    // The default agent goes in the store patch only when this save sets it (a merge keeps the stored one otherwise).
    if (typeof body.agent === 'string') entry.agent = body.agent;
    entry.updatedAt = now;
    // The file keeps every other key of the project's entry (`agent`, the plugins' values): this save rewrites only its own.
    content.projectSettings = { ...(isObj(raw.projectSettings) ? raw.projectSettings : {}), [projectId]: { ...projectEntry(raw, projectId), ...entry } };
    storePatch.projectSettings = { [projectId]: entry };
  }

  // Global: Briefing's names and halfTime (and the retired notes block), stamped with sharedUpdatedAt.
  if (isObj(b.briefing) && ('names' in (b.briefing as Raw) || 'halfTime' in (b.briefing as Raw))) {
    const top = parseBriefing(isObj(raw.briefing) ? raw.briefing : {}, DEFAULT_BRIEFING);
    const p = parseBriefing(b.briefing as Raw, top);
    content.briefing = { ...(isObj(raw.briefing) ? raw.briefing : {}), names: p.names, halfTime: p.halfTime };
    globalChanged = true;
  }
  if (isObj(body.notes)) {
    const n = body.notes;
    content.notes = {
      enabled: typeof n.enabled === 'boolean' ? n.enabled : current.notes.enabled,
      slack: typeof n.slack === 'boolean' ? n.slack : current.notes.slack,
      linear: typeof n.linear === 'boolean' ? n.linear : current.notes.linear,
    };
    globalChanged = true;
  }
  if (globalChanged) {
    content.sharedUpdatedAt = now;
    storePatch.sharedUpdatedAt = now;
    for (const k of SHARED_SETTINGS_BLOCKS) if (isObj(content[k])) storePatch[k] = content[k];
  }

  const dir = dirname(settingsPath());
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Temp file + rename: the daemon's mirror and the shell readers never see half a file.
  const tmp = join(dir, `.board-settings.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(content, null, 2));
  renameSync(tmp, settingsPath());

  // Device mode on Firestore: meta/settings exists (or, offline, the daemon's
  // mirror left its masterDeviceId in the file). Before the backfill the store
  // is not touched: a partial meta/settings would switch every daemon over.
  let storeWarning: string | undefined;
  const deviceMode = doc != null || (doc === undefined && typeof raw.masterDeviceId === 'string' && raw.masterDeviceId !== '');
  if (serverConfig().dbProvider === 'firestore' && deviceMode && Object.keys(storePatch).length) {
    try {
      await mergeSettingsDoc(storePatch as Partial<SettingsDoc>);
    } catch (e) {
      // The file has the save; the daemon pushes it to the store on its next pass.
      storeWarning = `saved on this device; the shared copy is updated by the daemon shortly (${(e as Error)?.message ?? e})`;
      console.error('[keel-board] settings: meta/settings write failed:', (e as Error)?.message ?? e);
    }
  }
  return NextResponse.json({ ok: true, ...read(content, projectId), ...(storeWarning ? { warning: storeWarning } : {}) });
}
