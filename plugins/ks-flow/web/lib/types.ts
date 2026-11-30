// Board-side mirror of the provider-agnostic document shapes.
// Kept in sync with src/lib/db/types.ts (the daemon-side source of truth).
// Types are erased at compile time, so this duplication carries no runtime risk.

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
  projectPath: string;
  commonDir: string;
  /** This device's CURRENT git worktrees: its cards show only when their worktreeDir is in here. */
  worktreePaths: string[];
  inboxUrl: string | null;
  inboxRunning: boolean;
  /** Its Plannotator Inbox's id and the Inboxes linked with it (src/lib/db/types.ts DeviceDoc). */
  inboxId?: string | null;
  inboxLinks?: string[];
  linearCheckedAt: string | null;
  master?: DeviceMasterStatus | null;
  forgotten?: boolean;
  /** The data format its code writes (src/lib/versioning.ts SCHEMA_VERSION). */
  schemaVersion?: number;
  /** A clone not on main, or with uncommitted changes. */
  devBuild?: boolean;
  devReason?: string | null;
  /** The releases this device announces ({ <plugin>: <version> }; its `device` topic, docs/ks-flow-links-spec.md section 4). */
  releases?: Record<string, string> | null;
  /** The store it runs on, and whether it is the choice (src/lib/store-switch.ts; never a key or a path). */
  store?: DeviceStoreState | null;
  /** Person-level rows its own store holds, and a digest of their ids and times (src/lib/person-pull.ts). */
  personRows?: number | null;
  personDigest?: string | null;
  /** The master only: the digest each device's rows had when it last pulled them. */
  pulledDigest?: Record<string, string | PulledEntry> | null;
}

/** What the master recorded for one device it pulled from (`DeviceDoc.pulledDigest`). */
export interface PulledEntry {
  /** The digest the export carried. */
  export: string;
  /** The digest the device's record showed when the pull began (null: it showed none). */
  record: string | null;
}

export type StoreKind = 'pocketbase' | 'firestore';

/**
 * A device's store, as its record publishes it: `on` (the choice, or none is
 * chosen) or `other` (not the choice). A Mac never moves by itself; an older
 * daemon may still send `switching`, `needs` or `failed`, which the board reads
 * by the kind and project alone.
 */
export interface DeviceStoreState {
  kind: StoreKind;
  project?: string | null;
  state: string;
  reason?: string | null;
}

/** The store every linked Mac runs on (board-settings.json `store`; the newer `at` wins). */
export interface StoreChoice {
  kind: StoreKind;
  project?: string;
  at: string;
}

/** This Mac's last move, from store-switch.json (no paths, no store identity). */
export interface StoreSwitchView {
  state: 'moving' | 'done' | 'failed' | 'undone';
  from: { kind: StoreKind; project?: string };
  to: { kind: StoreKind; project?: string };
  at: string;
  doneAt: string | null;
  error: string | null;
}

/** A store move's lock is there (store-move.lock): a move runs on this Mac, or stopped half way. Nothing is written meanwhile. */
export interface StoreMovingView {
  at: string | null;
  from: { kind: StoreKind; project?: string } | null;
  to: { kind: StoreKind; project?: string } | null;
  /** What the daemon says and every write answers. */
  sentence: string;
}

/** This Mac's daemon started on a store it left (store-copy.json `left`): it writes nothing there. */
export interface StoreLeftView {
  at: string;
  /** The store it was left for, in words. */
  to: string;
  /** What the daemon says (and every held write answers). */
  sentence: string;
  /** The store it started on (device.json `store` with `held: 'left'`, written before it held), when known. */
  on?: { kind: StoreKind; project?: string | null } | null;
}

/** This Mac's daemon is held because this Mac ran ks-flow 0.9 after its first-start copy (store-copy.json `recopy`). */
export interface StoreRecopyView {
  /** When this Mac's data was copied (or copied again) into its part. */
  copiedAt: string;
  /** The old layout's last 0.9 heartbeat of this Mac. */
  lastSeenAt: string;
  /** What the daemon says (and every held write answers). */
  sentence: string;
}

/**
 * The settings every linked device shares, and the master device: this
 * device's board-settings.json (lib/peerMerge.ts settingsView), which its
 * daemon keeps in step with the linked devices (the newer `sharedUpdatedAt`
 * wins for the blocks, the newer `masterAt` for the master). No version
 * numbers here any more: each device's record carries its own.
 */
export interface SettingsDoc {
  briefing?: Record<string, unknown>;
  notes?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  gcsArchive?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  masterDeviceId: string;
  /** When the master device was last chosen (the newest choice wins across devices). */
  masterAt?: string | null;
  sharedUpdatedAt?: string | null;
  /** The store every linked Mac runs on (src/lib/store-choice.ts), when one was chosen. */
  store?: StoreChoice | null;
  /** This Mac's last store move (the feed adds it). */
  storeHere?: StoreSwitchView | null;
  /** This Mac's daemon is held on a store it left (the feed adds it). */
  storeLeft?: StoreLeftView | null;
  /** A store move runs on this Mac, or stopped half way (its lock; the feed adds it). */
  storeMoving?: StoreMovingView | null;
  /** This Mac's daemon is held because this Mac ran ks-flow 0.9 after its copy (the feed adds it). */
  storeRecopy?: StoreRecopyView | null;
  /** This device taking over the notes and Briefing as the new master (src/lib/master-takeover.ts; the feed adds it). */
  takeover?: {
    master: string;
    state: 'taking' | 'done' | 'none';
    from: string | null;
    fromName: string | null;
    error: string | null;
    note: string | null;
  } | null;
}

/** `ks-flow update`'s record (<dataDir>/update-state.json). */
export interface UpdateState {
  /** busy: another update held ks-setup's lock, nothing was done (the daemon retries). */
  state: 'running' | 'ok' | 'failed' | 'refused' | 'busy';
  startedAt: string;
  endedAt?: string | null;
  from?: string | null;
  to?: string | null;
  reason?: string | null;
  pid?: number | null;
  by?: 'auto' | 'manual';
}

/** The daemon's release check (src/lib/versioning.ts ReleaseStatus; `ks-setup update --check`). */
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
  mode: 'marketplace' | 'clone' | 'unknown';
  storeVersion: string | null;
  storeSchemaVersion: number;
  versionBehind: boolean;
  schemaBehind: boolean;
  /** No store writes from this device: the board answers 409 to every store write. */
  readOnly: boolean;
  update: UpdateState | null;
  /** The daemon's last release check; null: none, out of date, or a dev build (absent from an older daemon). */
  release?: ReleaseStatus | null;
  notified?: string | null;
  updatedAt: string;
}

/**
 * A request another device's board sends to the master device: the body of the
 * `master.request` call on its door (`{ uid, trigger, from, createdAt }`; it
 * waits up to 15 minutes while that device is away). Not a store document any
 * more; the master's daemon carries it out once per uid.
 */
export interface MasterRequestDoc {
  uid: string;
  trigger: 'start' | 'button' | 'restart';
  from: string;
  createdAt: string;
}

/** RETIRED (meta/project): legacy daemons still write it until the device backfill. */
export interface ProjectDoc {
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
  /** The device that owns the card (only its daemon writes it). */
  deviceId?: string;
  type: 'ticket' | 'project';
  identifier: string;
  title: string;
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
  currentPhase: PhaseRef | null;
  pr: PrRef | null;
  waiting: WaitingState | null;
  sessionIds: string[];
  lastActivity: string | null;
  /** The phases from state.yaml (the board derives its columns from every card's). */
  phases?: Array<PhaseRef & { status?: string }>;
  /** The card's Plannotator Inbox threads; null/absent when none has anything for the person. */
  inbox?: InboxCardState | null;
  /** Claude Code processes running in this unit's worktree right now, newest first. */
  liveSessions?: LiveSession[];
  /** The newest of liveSessions. */
  activeSession?: LiveSession | null;
  /** The entire parsed state.yaml, verbatim (for surfacing any field). */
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
  deviceId?: string;
  unitId: string | null;
  title: string | null;
  cwd: string | null;
  gitBranch: string | null;
  worktreePath: string | null;
  lastActivity: string | null;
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
  /** ISO — the largest of `fieldAt`'s times (see src/lib/db/types.ts). Never set by firing. */
  updatedAt?: string;
  /** The time (ISO) each field was last set (lib/personRows.ts, "a time per field"). */
  fieldAt?: Record<string, string>;
  /** ISO — a person deleted it: a tombstone (lib/tombstone.ts), which every reader skips. */
  deletedAt?: string;
}

/** Client-SDK config for the browser (cloud mode). projectId is shared with
 * the daemon; authDomain/storageBucket derive from it unless overridden. */
export interface BoardConfig {
  projectId: string;
  projectPath: string;
  /** The data dir this board is reading (for diagnostics when no project is found). */
  dataDir: string;
  /** Which backend the daemon is writing to — drives how useBoard reads.
   * Resolved identically on the daemon side (see src/lib/config.ts). */
  dbProvider: 'pocketbase' | 'firestore';
  firestoreMode: 'emulator' | 'cloud';
  gcpProjectId: string;
  /** PocketBase REST/realtime base URL (pocketbase provider only). */
  pocketbaseUrl: string;
  /** This device's id (lib/device.ts: KS_DEVICE_ID, else the daemon's device.json). */
  deviceId: string;
}

// ── Briefing (docs/briefing.md, "Data") ─────────────────────────────────────
// Mirrors src/lib/db/types.ts. The master writes these through `ks-flow
// briefing`; the board alone changes due times and archives.

export type BriefingKind = 'ask' | 'promise' | 'fyi';
export type BriefingStage = 'calm' | 'warm' | 'hot' | 'overdue';
export type DueRule = 'message' | 'promise' | 'dm' | 'mention' | 'fyi' | 'manual';
export type Resolution = 'done' | 'not-mine' | 'wont-do';

/** Where the item came from in Slack. */
export interface SlackRef {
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
  source: SlackRef;
  receivedAt: string;
  clockStart: string;
  dueAt: string;
  dueRule: DueRule;
  dueSetByYou: boolean;
  dueHistory: DueChange[];
  /** Older rows only: the times the person moved dueAt later is derived from `dueHistory` now (lib/personRows.ts pushedCountOf; section 36, L2), never written. */
  pushedCount?: number;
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
  /** ISO — the largest of `fieldAt`'s times. */
  updatedAt: string;
  /** The time (ISO) each field was last set, by a person or a Briefing run (src/lib/db/types.ts). */
  fieldAt?: Record<string, string>;
  /** ISO — a tombstone (lib/tombstone.ts): every reader skips the item. */
  deletedAt?: string;
}

export interface BriefingRunDoc {
  uid: string;
  trigger: 'schedule' | 'button' | 'log-in' | 'log-off' | 'manual';
  slot: string | null;
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'ok' | 'failed';
  slackCursor: string | null;
  added: number;
  updated: number;
  summary: string | null;
  error: string | null;
  /** ISO — the largest of `fieldAt`'s times (src/lib/db/types.ts). */
  updatedAt?: string;
  fieldAt?: Record<string, string>;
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
  fieldAt?: Record<string, string>;
}

/** `deviceCommands/{uid}` (src/lib/db/types.ts DeviceCommandDoc): the message
 * board. One command for one device's daemon, from a fixed list, with its outcome. */
export interface DeviceCommandDoc {
  uid: string;
  to: string;
  from: { deviceId: string; by: string };
  command: 'ping' | 'start-ticket' | 'new-session' | 'restart-session' | 'backup';
  args: { ticket?: string; dir?: string; unit?: string };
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
  kind: 'start' | 'restart' | 'request';
  trigger?: 'schedule' | 'button' | 'restart';
  slot?: string | null;
  reason: string;
  by: 'daemon' | 'board';
  /** Absent while a start/restart command still runs. */
  result?: 'ok' | 'failed' | 'dropped';
  detail?: string;
}

/** `<dataDir>/master/session.json` (written by claude-ks-master + its mod). */
export interface MasterSessionFile {
  v: 1;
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
   * Alive = the daemon's test: a `claude` process by pid, or by session id. */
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
  briefing: { enabled: boolean; schedule: string[] };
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
