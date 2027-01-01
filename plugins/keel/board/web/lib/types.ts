// Board-side mirror of the provider-agnostic document shapes.
// Kept in sync with src/lib/db/types.ts (the daemon-side source of truth).
// Types are erased at compile time, so this duplication carries no runtime risk.

import type { TrackedProject } from './projects';

export interface PhaseRef {
  number: number;
  name: string;
}

export interface PrRef {
  number: number | null;
  url: string;
  repo: string | null;
}

export interface WaitingState {
  active: boolean;
  tool: string;
  since: string;
  sessionId: string;
}

/** One Inbox question or action item still waiting on the person. */
export interface InboxQuestionRef {
  id: string;
  messageId: string;
  kind: string; // single | multi | text | action
  prompt: string;
  stopped: string | null;
  holdsUp: string[];
  askedAt: string;
  /** The Claude session that asked it. */
  askedBy: string | null;
  /** open: unanswered; picked: answered in the Inbox but not sent yet. */
  state: 'open' | 'picked';
}

/** A Plannotator Inbox thread with something for the person. */
export interface InboxThreadRef {
  threadId: string;
  projectKey: string;
  subject: string | null;
  open: number;
  picked: number;
  actions: number;
  stopped: string | null;
  holdsUp: string[];
  unseen: number;
  since: string | null;
  lastAt: string;
  linkMessageId: string | null;
  questions: InboxQuestionRef[];
}

/** One task of a card's list (src/lib/tasks.ts). */
export interface CardTask {
  id: string;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
  /** The unfinished tasks it waits for. */
  waitsFor?: string[];
  owner?: string;
}

export interface InboxCardState {
  needsYou: boolean;
  stopped: boolean;
  since: string | null;
  threads: InboxThreadRef[];
}

/** Where the Inbox answers (its port changes on restart) and whether it does now. */
export interface InboxAddress {
  url: string | null;
  running: boolean;
}

// ── devices (one board for several devices; mirrors src/lib/db/types.ts) ─────

/** The master session's status as its device publishes it. */
export interface DeviceMasterStatus {
  state: string | null;
  heartbeatAt: string | null;
  bridgeSessionId: string | null;
  pid: number | null;
  [k: string]: unknown;
}

/** `devices/{deviceId}`: written by that device's daemon (merge), `name` by the board. Show `name ?? defaultName`. */
export interface DeviceDoc {
  deviceId: string;
  name?: string | null;
  /** Short label on the shared board (A, B, … A2; lib/device-label.ts): the daemon assigns one, Settings → Devices sets it. */
  label?: string | null;
  defaultName: string;
  platform: string;
  daemonVersion: string;
  lastSeenAt: string;
  /** Retired: one project per device. The daemon no longer writes them; see `projects`. */
  projectPath?: string;
  commonDir?: string;
  /** This device's CURRENT git worktrees: its cards show only when their worktreeDir is in here. */
  worktreePaths: string[];
  /** Every project this device follows, by project id (multi-project; optional until the daemon writes it). */
  projects?: Record<string, { path: string; commonDir: string; worktreePaths: string[] }>;
  inboxUrl: string | null;
  inboxRunning: boolean;
  /** Its Plannotator Inbox's id and the Inboxes linked with it (src/lib/db/types.ts DeviceDoc). */
  inboxId?: string | null;
  inboxLinks?: string[];
  linearCheckedAt: string | null;
  /** Retired: one status per project in `masters` (0.14 devices still write this one). */
  master?: DeviceMasterStatus | null;
  /** The status of each project's master this device runs, by project id (one master per project). */
  masters?: Record<string, DeviceMasterStatus> | null;
  /** The Keel plugins switched on in each project on this device, by project id (names): its daemon publishes them. A plugin's board page shows a tab only when its plugin is in the selected project's list on the board's own device. */
  projectPlugins?: Record<string, string[]> | null;
  /** What its apps have of each project's plugins (src/lib/plugin-status.ts): Settings → Plugins. Absent: an older device. */
  pluginStatus?: PluginStatusDoc | null;
  /** The apps it can run a master in (its daemon publishes them); absent: an older device, Claude Code only. */
  apps?: string[] | null;
  forgotten?: boolean;
  /** The data format its code writes (src/lib/versioning.ts SCHEMA_VERSION). */
  schemaVersion?: number;
  /** A clone not on main, or with uncommitted changes. */
  devBuild?: boolean;
  devReason?: string | null;
}

/** One app's side of a plugin on a device (`state`: keel's scripts/lib/plugin-status.ts; a newer keel may send others). */
export interface PluginCell {
  state: string;
  version?: string;
  why?: string;
  fix?: string;
}

export interface PluginStatusRow {
  key: string;
  claude?: PluginCell;
  codex?: PluginCell;
}
/** One that isn't Keel's; `required`: a program Keel asks for. */
export interface ExternalStatusRow extends PluginStatusRow {
  title?: string;
  required?: boolean;
  updates?: boolean;
}

/** `devices/{deviceId}.pluginStatus` (src/lib/plugin-status.ts PluginStatusDoc). */
export interface PluginStatusDoc {
  at: string;
  apps: string[];
  /** Codex is there and has no column: `not-set-up` for Keel, or `no-answer`. */
  codex?: string;
  /** The last look failed: the rest is from before it. */
  error?: string;
  projects: Record<string, { applied: boolean | null; problem?: { why: string; fix?: string; nextTryAt?: number }; plugins: PluginStatusRow[]; external?: ExternalStatusRow[] }>;
  /** Setup steps of Keel's optional plugins, done there or not, by `check`. Absent: an older keel. */
  setup?: Record<string, boolean>;
}

/** One project's master, `meta/settings.masters[projectId]` (src/lib/db/types.ts MasterSetting). */
export interface MasterSetting {
  /** The device that runs the project's master; null = the project has none. */
  deviceId: string | null;
  /** Stopped from the board: no restarts, no scheduled runs, until it is started again. */
  stopped: boolean;
  stoppedAt: string | null;
  /** The app it runs in from its next start on (src/lib/db/types.ts MasterSetting); absent: its device's default. */
  app?: string | null;
}

/** `meta/settings`: the settings every device shares, and the master of each project. */
/** One project's entry in meta/settings.projectSettings (src/lib/db/types.ts). */
export interface ProjectSettingsDoc {
  /** The project's shared list of Keel's plugins and those built on it, `<plugin>@<marketplace>`. */
  keelPlugins?: string[];
  /** The project's plugins that aren't Keel's, by `<plugin>@<marketplace>` (keel's lib/external.ts). */
  externalPlugins?: Record<string, { updates?: boolean }>;
  gcsArchive?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  /** Values the plugins keep for the project (`plugins.<plugin>.<key…>`), read-only on the board. */
  plugins?: Record<string, unknown>;
  /** Only `enabled` and `schedule`: names and halfTime stay in the top-level block. */
  briefing?: Record<string, unknown>;
  /** The project's default agent (`claude` or `codex`; web/lib/agents.ts): a plain string, optional. Older code ignores it. */
  agent?: string;
  updatedAt?: string | null;
}

export interface SettingsDoc {
  briefing?: Record<string, unknown>;
  notes?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  gcsArchive?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  /** Retired by `masters`: kept for 0.14 devices, only read while `masters` is absent. */
  masterDeviceId: string;
  /** Retired with `masterDeviceId`. */
  masterProjectId?: string | null;
  /** Each project's master: device and stop state, by project id. Absent on a store before data format 4. */
  masters?: Record<string, MasterSetting> | null;
  sharedUpdatedAt?: string | null;
  /** Each project's own settings (data format 5; web/lib/projectSettings.ts). */
  projectSettings?: Record<string, ProjectSettingsDoc> | null;
  backfill?: { by: string; startedAt: string; state: 'running' | 'done'; endedAt?: string | null } | null;
  /** The newest data format any device writes (older code goes read-only). */
  schemaVersion?: number | null;
  /** The newest release any device runs (Keel's version). */
  version?: string | null;
  versionBy?: string | null;
  versionAt?: string | null;
}

/** `keel board update`'s record (<dataDir>/update-state.json). */
export interface UpdateState {
  /** busy: another update held keel setup's lock, nothing was done (the daemon retries). */
  state: 'running' | 'ok' | 'failed' | 'refused' | 'busy';
  startedAt: string;
  endedAt?: string | null;
  from?: string | null;
  to?: string | null;
  reason?: string | null;
  pid?: number | null;
  by?: 'auto' | 'manual';
}

/** The daemon's release check (src/lib/versioning.ts ReleaseStatus; `keel update --check`). */
export interface ReleaseStatus {
  checkedAt: string;
  state: 'available' | 'current' | 'failed' | 'refused';
  plugins: { plugin: string; installed: string | null; latest: string | null }[];
  reason: string | null;
}

/** <dataDir>/version-status.json: this device's daemon's view (src/lib/versioning.ts). GET /api/version. */
export interface VersionStatus {
  deviceId: string;
  deviceName: string;
  version: string;
  schemaVersion: number;
  dev: boolean;
  devReason: string | null;
  mode: 'keel' | 'marketplace' | 'clone' | 'unknown';
  storeVersion: string | null;
  storeSchemaVersion: number;
  versionBehind: boolean;
  schemaBehind: boolean;
  /** Waiting for the one-time project move (src/lib/versioning.ts Standing); absent from an older daemon's file. */
  needsProjectMove?: boolean;
  /** No store writes from this device: the board answers 409 to every store write. */
  readOnly: boolean;
  /** Why it is read-only (absent/null when it is not). */
  readOnlyWhy?: 'schema-behind' | 'needs-project-move' | 'settings-unread' | null;
  update: UpdateState | null;
  /** The daemon's last release check; null: none, out of date, or a dev build (absent from an older daemon). */
  release?: ReleaseStatus | null;
  /** Behind on purpose: the release a person went back from (keel setup copies use). */
  heldFrom?: string | null;
  notified?: string | null;
  updatedAt: string;
}

/** `masterRequests/{uid}`: another device's board asking the master device's daemon. */
export interface MasterRequestDoc {
  uid: string;
  trigger: 'start' | 'button' | 'restart';
  from: string;
  createdAt: string;
  /** The project whose master it is for; absent = settings.masterProjectId's project (only a 0.14 board writes none). */
  projectId?: string | null;
}

/** A project's shared row, `projects/{id}` (src/lib/db/types.ts ProjectDoc). */
export interface ProjectDoc {
  uid: string;
  name: string;
  colour: string;
  remotes: string[];
  createdAt: string;
  createdBy: string;
  /** Prefix of the project's unit ids (AGW → AGW-1, AGW-2, …); set by `keel project prefix`. */
  unitPrefix?: string;
  nextUnit?: number;
  /** The profile's source names (`slack`, `linear`, …); the daemon writes them. A project "uses Slack" when this has 'slack'. */
  sources?: string[];
  /** The profile in the new shape (src/lib/db/types.ts ProjectDoc.profile), with the store's time and the device that wrote it. Optional. */
  profile?: Record<string, unknown>;
  profileUpdatedAt?: string;
  profileUpdatedBy?: string;
}

/** RETIRED (meta/project): legacy daemons still write it until the device backfill. */
export interface LegacyProjectDoc {
  projectId: string;
  projectPath: string;
  commonDir: string;
  workflowType: 'ticket' | 'project' | 'mixed';
  phaseModel: PhaseRef[];
  worktreePaths: string[];
  inboxUrl?: string | null;
  inboxRunning?: boolean;
  /** When the daemon last read the board's tickets from Linear (successfully). */
  linearCheckedAt?: string | null;
  updatedAt: string;
}

export interface WorkUnitDoc {
  unitId: string;
  /** `<projectId>~<unitId>` = the doc id (multi-project; optional until the daemon writes it). */
  uid?: string;
  /** The project this card belongs to (multi-project; optional until the daemon writes it). */
  projectId?: string;
  /** The device that owns the card (only its daemon writes it). */
  deviceId?: string;
  type: 'ticket' | 'project' | 'unit';
  identifier: string;
  title: string;
  /** Where a unit card (type 'unit') came from: state.yaml's `unit.source`; absent on other cards. */
  source?: { kind: string; ref?: string; url?: string } | null;
  linearStatus: string | null;
  /** Linear's colour for the status (hex) and its workflow type (backlog,
   * unstarted, started, completed, canceled, triage) — set once the daemon has
   * read the ticket live from Linear; absent before that. */
  linearStatusColor?: string | null;
  linearStatusType?: string | null;
  /** When the daemon last read this ticket from Linear (ISO); absent if never. */
  linearSyncedAt?: string | null;
  /** When the card's Refresh last finished (ISO), and what failed in it, if anything. */
  cardRefreshedAt?: string | null;
  cardRefreshError?: string | null;
  linearUrl: string | null;
  slackThreadUrl: string | null;
  priority: { value: number | null; name: string } | null;
  estimate: number | null;
  worktreeDir: string | null;
  /** The card's live state.yaml on its owner device (the copy the daemon ingests). */
  stateYamlPath?: string;
  currentPhase: PhaseRef | null;
  pr: PrRef | null;
  waiting: WaitingState | null;
  sessionIds: string[];
  lastActivity: string | null;
  /** The phases from state.yaml (the board derives its columns from every card's). */
  phases?: Array<PhaseRef & { status?: string }>;
  /** The card's Plannotator Inbox threads; null/absent when none has anything for the person. */
  inbox?: InboxCardState | null;
  /** Its session's task list, Claude Code's or Codex's (absent without one, and from an older daemon). */
  tasks?: CardTask[];
  /** Claude Code processes running in this unit's worktree right now, newest first. */
  liveSessions?: LiveSession[];
  /** The newest of liveSessions. */
  activeSession?: LiveSession | null;
  /** Codex processes running in this unit's worktree right now, newest first (absent from an older daemon). */
  codexSessions?: LiveSession[];
  /**
   * The entire parsed state.yaml, verbatim (for surfacing any field): `auto` (lib/auto.ts) and `app`, the
   * ticket's agent (`claude` | `codex`; absent = Claude Code; lib/agents.ts agentOf) are read from it.
   */
  state: Record<string, unknown> | null;
}

/** A Claude Code process running in a unit's worktree (from ~/.claude/sessions/<pid>.json). */
export interface LiveSession {
  pid: number;
  sessionId: string;
  cwd: string;
  procStart: string;
  startedAt: string;
  tmuxPane: string | null;
  name: string | null;
}

export interface SessionDoc {
  sessionId: string;
  /** The app it ran in; absent: Claude Code. */
  app?: 'claude' | 'codex';
  /** The project the session's folder belongs to (multi-project; optional until the daemon writes it). */
  projectId?: string;
  deviceId?: string;
  unitId: string | null;
  title: string | null;
  cwd: string | null;
  gitBranch: string | null;
  worktreePath: string | null;
  lastActivity: string | null;
  /** Newest write to the session's subagent transcripts (a subagent at work while the main agent waits). */
  subagentActivity?: string | null;
  activity: 'active' | 'idle';
  waitingSince: string | null;
  waitingTool: string | null;
  pr: PrRef | null;
  inProject: boolean;
  archived: boolean;
}

/** A reminder record — a per-card custom reminder OR a session pause flag.
 * Mirrors src/lib/db/types.ts; doc id field is always `uid`. */
export interface ReminderDoc {
  uid: string;
  projectId: string;
  kind: 'custom' | 'pause' | 'note';
  unitId?: string;
  dueAt?: string;
  note?: string;
  lastFiredAt?: string | null;
  cleared?: boolean;
  sessionId?: string;
  pausedAt?: string;
  // kind: 'note' — standalone Notes-page entry.
  section?: 'generic' | 'slack' | 'linear';
  workType?: 'personal' | 'professional';
  text?: string;
  sourceDate?: string;
  sourceUrl?: string;
  done?: boolean; // note marked completed → archived (hidden, daemon skips)
  createdAt: string;
}

/** Client-SDK config for the browser (cloud mode). projectId is shared with
 * the daemon; authDomain/storageBucket derive from it unless overridden. */
export interface BoardConfig {
  /** The projects this Mac follows (<dataDir>/tracked.json, read per request): no single project any more. */
  tracked: TrackedProject[];
  /** This Mac's KEEL_PROJECT_ROOT_PATH, `~/` expanded; null when unset. Names the master project when Settings → Devices names none. */
  projectRootPath: string | null;
  /** The data dir this board is reading (one per Mac). */
  dataDir: string;
  /** Which backend the daemon is writing to — drives how useBoard reads.
   * Resolved identically on the daemon side (see src/lib/config.ts). */
  dbProvider: 'pocketbase' | 'firestore';
  firestoreMode: 'emulator' | 'cloud';
  gcpProjectId: string;
  /** PocketBase REST/realtime base URL (pocketbase provider only). */
  pocketbaseUrl: string;
  /** This device's id (lib/device.ts: KEEL_DEVICE_ID, else the daemon's device.json). */
  deviceId: string;
}

// ── Briefing (docs/briefing.md, "Data") ─────────────────────────────────────
// Mirrors src/lib/db/types.ts. The master writes these through `keel board
// briefing`; the board alone changes due times and archives.

export type BriefingKind = 'ask' | 'promise' | 'fyi';
export type BriefingStage = 'calm' | 'warm' | 'hot' | 'overdue';
export type DueRule = 'message' | 'promise' | 'dm' | 'mention' | 'fyi' | 'manual';
export type Resolution = 'done' | 'not-mine' | 'wont-do';

/** Where the item came from: a Slack message, or (`kind: 'grain'`) an action
 * item of a Grain call (src/lib/db/types.ts says how a Grain item fills the fields). */
export interface SlackRef {
  /** Absent: Slack. */
  kind?: 'slack' | 'grain';
  channel: string;
  channelName: string | null;
  ts: string;
  threadTs: string | null;
  messageUrl: string;
  threadUrl: string | null;
  from: { id: string; name: string };
  text: string;
  sentAt: string;
}

export interface DueChange {
  at: string;
  from: string | null;
  to: string;
  by: 'master' | 'you';
  reason?: string;
}

export interface BriefingItemDoc {
  uid: string;
  key: string;
  groupKey: string;
  kind: BriefingKind;
  title: string;
  why: string;
  /** Desk references: the item's (`KS-D7.2`) and its card's (`KS-D7`); absent until the master device's daemon gives them (src/lib/briefing/refs.ts). */
  ref?: string;
  groupRef?: string;
  /** Where it came from (Slack, or a Grain call: `source.kind`); absent on a typed item (key `typed:<uuid>`, createdBy 'you', dueRule 'manual'). */
  source?: SlackRef;
  /** The project the item belongs to. An item without one (from before Desk) shows nowhere. */
  projectId: string;
  receivedAt: string;
  clockStart: string;
  dueAt: string;
  dueRule: DueRule;
  dueSetByYou: boolean;
  dueHistory: DueChange[];
  pushedCount: number;
  fyiCap: boolean;
  quick: boolean;
  unit: string | null;
  links: { label: string; url: string }[];
  evidence: { at: string; text: string; url?: string }[];
  linkedTo: string | null;
  status: 'open' | 'archived';
  archivedAt: string | null;
  resolution: Resolution | null;
  archiveNote: string | null;
  // No `notified`: the daemon keeps the notices it sent in <dataDir>/master/notices.json.
  createdBy: 'master' | 'you';
  runId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingRunDoc {
  uid: string;
  trigger: 'schedule' | 'button' | 'catchup' | 'log-in' | 'log-off' | 'manual';
  slot: string | null;
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'ok' | 'failed';
  slackCursor: string | null;
  added: number;
  updated: number;
  summary: string | null;
  error: string | null;
  /** The project whose master ran it (the CLI stamps the folder's project); a run from before has none: it is the old master project's. */
  projectId?: string | null;
}

export interface DailyLogDoc {
  uid: string;
  date: string;
  logInAt: string | null;
  logOffAt: string | null;
  logIn: Record<string, unknown> | null;
  logOff: Record<string, unknown> | null;
  sessions: {
    unit: string;
    sessionId: string | null;
    phase: string | null;
    state: string;
    lastDid: string;
    suggestion?: string;
  }[];
  updatedAt: string;
}

/** `deviceCommands/{uid}` (src/lib/db/types.ts DeviceCommandDoc): the message
 * board. One command for one device's daemon, from a fixed list, with its outcome. */
export interface DeviceCommandDoc {
  uid: string;
  to: string;
  from: { deviceId: string; by: string };
  command: 'ping' | 'start-ticket' | 'new-session' | 'restart-session' | 'backup' | 'auto' | 'sync-plugins';
  /** `project`: the registry id of the project the command is about (absent for a ping or `new-session <dir>`). `auto`: start-ticket in auto-mode; `on`: the `auto` command's switch. */
  args: { ticket?: string; dir?: string; unit?: string; project?: string; auto?: boolean; on?: boolean; app?: string; session?: string };
  note?: string | null;
  createdAt: string;
  status: 'queued' | 'running' | 'ok' | 'failed' | 'refused' | 'expired';
  startedAt?: string | null;
  endedAt?: string | null;
  message?: string | null;
  output?: string | null;
  exitCode?: number | null;
}

/** `master_events` (src/lib/db/types.ts MasterEventDoc): the daemon starting or
 * hard-restarting the master, or a request written / dropped for it. */
export interface MasterEventDoc {
  uid: string;
  /** The device whose daemon or board recorded it. */
  deviceId?: string;
  at: string;
  /** `plugins`: a project's plugins changed on this device, or its shared list failed to apply; not about the master. */
  kind: 'start' | 'restart' | 'request' | 'plugins';
  /** The project whose master it was; absent on an older event (it shows under every project). */
  projectId?: string | null;
  trigger?: 'schedule' | 'button' | 'restart' | 'catchup' | 'stop';
  slot?: string | null;
  reason: string;
  by: 'daemon' | 'board';
  /** Absent while a start/restart command still runs. */
  result?: 'ok' | 'failed' | 'dropped';
  detail?: string;
}

/** `<dataDir>/master/session.json` (written by keel master start + its mod). */
export interface MasterSessionFile {
  v: 1;
  /** The app it runs in (`claude`, `codex`); absent in a file from before keel 2.35.0: Claude Code. */
  app?: string;
  sessionId: string;
  pid: number | null;
  tmuxPane: string | null;
  cwd: string;
  startedAt: string;
  handoff: string | null;
}

/** `<dataDir>/master/heartbeat.json` (the master mod, every 30 s). */
export interface MasterHeartbeatFile {
  sessionId: string;
  at: string;
  busy: boolean;
}

/** GET /api/briefing/master. */
export interface MasterStatus {
  /** none: no session.json · starting: no pid and no process yet, session.json
   * under 3 min old · down: its process is gone · stale: alive but no heartbeat
   * (of this session) for 2 min · busy: a turn is running · live: idle and well.
   * Alive = the daemon's test, per app (lib/master-live.mjs). */
  state: 'none' | 'starting' | 'down' | 'stale' | 'busy' | 'live';
  session: MasterSessionFile | null;
  heartbeat: MasterHeartbeatFile | null;
  alive: boolean;
  heartbeatAgeMs: number | null;
  /** Remote Control session id (from ~/.claude/sessions/<pid>.json) → claude.ai/code/<id>. */
  bridgeSessionId: string | null;
  /** Requests waiting in master/requests (file names). */
  pending: string[];
  /** board-settings.json `briefing`: whether scheduled passes run, and when. */
  briefing: { enabled: boolean; schedule: string[]; /** Briefing applies to this project (on, and a source): published by the master device. */ applies?: boolean };
  /** Where the master runs (Firestore after the device backfill; lib/masterFiles.ts). */
  device?: MasterDeviceInfo;
}

/** GET /api/briefing/master `device`: the master device as the board's server sees it. */
export interface MasterDeviceInfo {
  deviceId: string;
  /** Its name (name ?? defaultName, else the id). */
  name: string;
  /** The master runs on another device than this board's. */
  remote: boolean;
  lastSeenAt: string | null;
  /** Its daemon has not been seen for over 5 min (remote only). */
  offline: boolean;
}
