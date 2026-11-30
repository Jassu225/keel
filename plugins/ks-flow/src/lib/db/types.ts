// lib/db/types.ts — the stable seam.
//
// No provider imports may appear in this file. It defines the
// provider-agnostic document shapes and the role-split contract
// (SessionWriter on the daemon side, SessionSource on the board side).
// The daemon imports only SessionWriter; the board imports only
// SessionSource; derive.ts / jsonl.ts / hooks import neither.
import type { Outbox, StoreOp } from './outbox.js';

export type PhaseStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'SKIPPED'
  | 'REVISITING'
  | 'INVALIDATED';

export interface PhaseRef {
  number: number;
  name: string;
}

export interface PhaseEntry extends PhaseRef {
  status: PhaseStatus;
  startedAt: string | null;
  endedAt: string | null;
  iterations?: Array<{ startedAt: string | null; endedAt: string | null }>;
}

export interface PrRef {
  number: number | null;
  url: string;
  repo: string | null;
}

export interface WaitingState {
  active: boolean;
  /** AskUserQuestion | ExitPlanMode | PermissionRequest | Elicitation | Inbox */
  tool: string;
  since: string;
  sessionId: string;
}

/** One Inbox question or action item still waiting on the person. */
export interface InboxQuestionRef {
  id: string; // `<message id>/<key>`
  messageId: string;
  kind: string; // single | multi | text | action
  prompt: string; // clipped
  stopped: string | null; // the agent can't go on until it's answered: why
  holdsUp: string[];
  askedAt: string;
  /** The Claude session that asked it. */
  askedBy: string | null;
  /** open: unanswered; picked: answered in the Inbox but not sent yet. */
  state: 'open' | 'picked';
}

/** A Plannotator Inbox thread with something for the person (lib/inbox). */
export interface InboxThreadRef {
  threadId: string; // the root message id: the Inbox links it as #thread=<id>
  projectKey: string;
  subject: string | null;
  open: number;
  picked: number;
  actions: number; // of the open + picked, how many are action items
  stopped: string | null;
  holdsUp: string[];
  unseen: number; // agent messages the person hasn't looked at
  since: string | null; // when the oldest waiting question was asked
  lastAt: string;
  /** The message the link lands on (`&msg=`): the first one waiting, else the first unseen. */
  linkMessageId: string | null;
  questions: InboxQuestionRef[];
}

/** A card's Inbox threads. needsYou: a question, action item or unsent answer waits. */
export interface InboxCardState {
  needsYou: boolean;
  stopped: boolean;
  since: string | null;
  threads: InboxThreadRef[];
}

// ── devices (one board for several devices) ─────────────────────────────────
// Every device-local record carries the `deviceId` of the device that wrote it
// (lib/device.ts). `devices/{deviceId}` holds each device's facts; the board
// shows a card as live when its owner lists its worktree.

/** The master session's status as its device publishes it (written whole, nulls included). */
export interface DeviceMasterStatus {
  state: string | null;
  heartbeatAt: string | null;
  bridgeSessionId: string | null;
  pid: number | null;
  [k: string]: unknown;
}

/** What the master recorded for one device it pulled from (`DeviceDoc.pulledDigest`). */
export interface PulledEntry {
  /** The digest the export carried. */
  export: string;
  /** The digest the device's record showed when the pull began (null: it showed none). */
  record: string | null;
}

/**
 * `devices/{deviceId}`. Written with merge ops only: the device's own daemon
 * writes everything but `name` (the board writes `name` alone, and later
 * `forgotten`). Show `name ?? defaultName`.
 */
export interface DeviceDoc {
  deviceId: string; // = doc id (kept in the doc for the board's live deltas)
  name?: string | null;
  /** Short label on the shared board (A, B, … A2; lib/device-label.ts): the daemon assigns one, Settings → Devices sets it. */
  label?: string | null;
  /** This device's running Claude sessions, for `ks-flow peers` (lib/peers.ts): written by its daemon when they change (checked every 15 s). */
  sessions?: PeerSession[];
  /** Retired (replaced by `sessions`): the daemon clears it to null. */
  liveSessionNames?: string[] | null;
  defaultName: string;
  platform: string;
  daemonVersion: string;
  lastSeenAt: string;
  projectPath: string;
  commonDir: string;
  /** This device's CURRENT git worktrees: the board shows a card of this device only if its worktreeDir is in here. */
  worktreePaths: string[];
  /** This device's Plannotator Inbox (a localhost address) and whether it answers. */
  inboxUrl: string | null;
  inboxRunning: boolean;
  /**
   * Its Inbox's id (`ibx_…`) and the Inboxes linked with it (Plannotator's
   * linked machines). Two devices whose Inboxes are linked each show the
   * other's threads, so a card of one opens the viewing device's own Inbox.
   */
  inboxId?: string | null;
  inboxLinks?: string[];
  /** When this device's daemon last read its tickets from Linear (successfully). */
  linearCheckedAt: string | null;
  /** Published only by the master device (phase 5). */
  master?: DeviceMasterStatus | null;
  /** Set by Settings → Devices' Forget: its cards show as removed cards. */
  forgotten?: boolean;
  /**
   * The shared memory repo's HEAD after this device's last sync (lib/memory-sync.ts):
   * another device that lacks it pulls.
   */
  memoryHead?: string | null;
  memoryAt?: string | null;
  /** The data format this device's code writes (lib/versioning.ts SCHEMA_VERSION). */
  schemaVersion?: number;
  /** A clone not on main, or with uncommitted changes (lib/build-info.ts). */
  devBuild?: boolean;
  devReason?: string | null;
  /**
   * The newest pushed version of each KS plugin this device announces
   * (lib/release-announce.ts): set only by a daemon running from a clean clone
   * on `main` that is level with its upstream. A linked device behind on one
   * runs its release check at once.
   */
  releases?: Record<string, string> | null;
  /**
   * The store this device runs on (never a key or a path): `on` when it is the
   * store chosen for every Mac (or none is chosen), `other` when it is not; a
   * person moves the Mac with `ks-flow store-switch --go` (lib/store-switch.ts).
   * A Mac never moves by itself.
   */
  store?: { kind: 'pocketbase' | 'firestore'; project?: string | null; state: 'on' | 'other'; reason?: string | null } | null;
  /**
   * How many person-level rows (reminders and notes, Briefing items, runs,
   * daily logs; tombstones included) this device's own store holds, as last
   * counted (lib/person-pull.ts), for display.
   */
  personRows?: number | null;
  /**
   * A hash of those rows' ids and times (lib/person-digest.ts), '' for none,
   * computed when `personRows` is counted. The master pulls from a device whose
   * digest is not empty and differs from the one it last pulled; no clock is read.
   */
  personDigest?: string | null;
  /**
   * The master only, per device it pulled from: the digest its export carried (`export`) and the digest its record
   * showed when that pull began (`record`; null when it showed none). A device is pulled again only when its record's
   * digest differs from both (section 36, H1/H2 b). A plain string is the older shape and reads as `{ export }` with
   * no record digest.
   */
  pulledDigest?: Record<string, string | PulledEntry> | null;
}

/** `meta/settings`: the board settings every device shares (formerly each device's board-settings.json). */
export interface SettingsDoc {
  briefing?: Record<string, unknown>;
  notes?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  gcsArchive?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  /** The one device that runs the master session and the Briefing schedule. */
  masterDeviceId: string;
  /** When the shared blocks were last saved (stops an older store copy overwriting a newer local save). */
  sharedUpdatedAt?: string | null;
  /** The device backfill's claim (scripts/one-off/backfill-devices.ts). */
  backfill?: { by: string; startedAt: string; state: 'running' | 'done'; endedAt?: string | null } | null;
  /** The newest data format any device writes; older code stops writing (lib/versioning.ts). */
  schemaVersion?: number | null;
  /** The newest release any device runs (ks-flow plugin.json version); older ones update. */
  version?: string | null;
  /** The device that last raised them, and when. */
  versionBy?: string | null;
  versionAt?: string | null;
  /** The newest pushed version of each KS plugin (lib/release-announce.ts): a device
   * behind on one runs its release check at once. Raised only upward, by a pushed clone. */
  releases?: Record<string, string> | null;
  releasesBy?: string | null;
  releasesAt?: string | null;
  /** The flat layout's numbers before the first 0.10 mark (lib/first-copy.ts): what `unmark` puts back. */
  markedFrom?: { schemaVersion: number | null; version: string | null } | null;
  /** A person took the mark back (`ks-flow port-store unmark`): no daemon marks this layout again until `port-store mark`. */
  unmarkedAt?: string | null;
  unmarkedBy?: string | null;
}

/** A board on another device asking the master device's daemon for a pass: the body of the `master.request` call on its door (no longer a `masterRequests/{uid}` store document). */
export interface MasterRequestDoc {
  uid: string;
  trigger: 'start' | 'button' | 'restart';
  from: string; // the asking device's id
  createdAt: string;
}

/** What a device's daemon can be asked to run (lib/device-commands.ts). A fixed list: never a shell command. */
export type DeviceCommandName = 'ping' | 'start-ticket' | 'new-session' | 'restart-session' | 'backup';

/** queued → running → ok | failed; refused (bad arguments, unknown command); expired (queued over 15 min). */
export type DeviceCommandStatus = 'queued' | 'running' | 'ok' | 'failed' | 'refused' | 'expired';

/**
 * `deviceCommands/{uid}`: the message board. Something (the master, an agent,
 * the CLI) asks a device's daemon to run one command; that daemon runs it and
 * writes the outcome back onto the same doc. Kept 30 days (the board's
 * Commands page lists them), then deleted by the device that ran them.
 */
export interface DeviceCommandDoc {
  uid: string;
  /** The device that runs it. */
  to: string;
  /** Who asked: the asking device, and the session or tool (`ks-master`, `KAR-123`, `cli`). */
  from: { deviceId: string; by: string };
  command: DeviceCommandName;
  /**
   * The command's arguments (lib/device-commands.ts checks them before running).
   * No free text on purpose: whoever can write the store must not be able to
   * hand a Claude session its first message. A session starts with the fixed
   * project-manager prompt ks-start-ticket prints, or none.
   */
  args: { ticket?: string; dir?: string; unit?: string };
  /** Why, in a few words (shown on the Commands page). */
  note?: string | null;
  createdAt: string;
  status: DeviceCommandStatus;
  startedAt?: string | null;
  endedAt?: string | null;
  /** One line: what happened. */
  message?: string | null;
  /** The end of the command's output (at most 8000 characters). */
  output?: string | null;
  exitCode?: number | null;
}

/** The collections whose docs belong to one device (each carries `deviceId`). */
export const OWNED_COLLECTIONS = ['workUnits', 'sessions', 'backupRuns', 'backupUnits', 'masterEvents'] as const;
export type OwnedCollection = (typeof OWNED_COLLECTIONS)[number];

/**
 * The device side of the store (lib/db/devicestore.ts for Firestore and the
 * in-memory fake, providers/pocketbase.ts). It holds this device's own rows and
 * nothing is passed through it to another device: no listener on another
 * device's rows, no command, no request (docs/ks-flow-links-spec.md).
 */
/** The store's own records of a move (DeviceStore.getMeta). */
export type StoreMetaKey = 'port' | 'left';

export interface DeviceStore {
  /**
   * Every device row in the store. Kept for the port tool of the next phase
   * (`ks-flow port-store`, which reads a whole shared database); nothing else
   * uses it: a device learns of the others through its links.
   */
  getDevices(): Promise<DeviceDoc[]>;
  getDevice(deviceId: string): Promise<DeviceDoc | null>;
  /** A merge: only the given fields change. Never a whole-doc set. */
  mergeDevice(deviceId: string, patch: Partial<DeviceDoc>): Promise<void>;
  getSettings(): Promise<SettingsDoc | null>;
  /** Create meta/settings unless it exists (atomic, not queued): false when it already did. */
  createSettings(doc: SettingsDoc): Promise<boolean>;
  /**
   * Merge fields into meta/settings (it is created when missing): only the
   * given fields change. A `null` clears a shared block. Where the store is
   * offline (Firestore) the write waits in the outbox. The daemon keeps this
   * device's copy of the shared blocks here (lib/settings-store.ts).
   */
  mergeSettings(patch: Partial<Record<keyof SettingsDoc, unknown>>): Promise<void>;
  /** One card (the ownership check), or null when there is none. */
  getWorkUnit(unitId: string): Promise<WorkUnitDoc | null>;
  /** The commands for this device (`to == self`), oldest first. Every provider has it (rule 1: nothing of another device's). */
  getDeviceCommands(self: string): Promise<DeviceCommandDoc[]>;
  /**
   * One command of this device by its uid: one document read (never a query),
   * or null when there is none, or when it is for another device (rule 1).
   * What `ks-flow device-run self --wait` follows.
   */
  getDeviceCommand(self: string, uid: string): Promise<DeviceCommandDoc | null>;
  /**
   * Every command in the store, whatever device it is for, oldest first. Read
   * only, for the port tool (`ks-flow port-store export`, which reads a whole
   * shared database); nothing else uses it (rule 1).
   */
  getAllDeviceCommands(): Promise<DeviceCommandDoc[]>;
  /**
   * Add a command unless that uid exists already: true when it was added, false
   * when a doc with the uid was there (left as it was). For a command that
   * arrives through a door call (which can arrive twice) and for `ks-flow
   * device-run` to this device. Direct, never queued: it needs the store.
   */
  addDeviceCommandOnce(doc: DeviceCommandDoc): Promise<boolean>;
  /** Merge an outcome into a command (the running device only). */
  updateDeviceCommand(uid: string, patch: Partial<DeviceCommandDoc>): Promise<void>;
  /** Take a queued command (queued → running, atomically where the store can): false when it was not queued any more. */
  claimDeviceCommand(uid: string, startedAt: string): Promise<boolean>;
  deleteDeviceCommand(uid: string): Promise<void>;
  /** Remove a card's row (`card.release`: its owner forgets it). Nothing happens when there is none. */
  deleteWorkUnit(unitId: string): Promise<void>;
  /**
   * The store's own record of a move (lib/store-switch.ts): `meta/port` (when
   * and from where it was filled) and `meta/left` (this Mac left it, and for
   * which store). Firestore: documents in this device's part; PocketBase: rows
   * of its `meta` collection. A set writes the whole document.
   */
  getMeta(key: StoreMetaKey): Promise<Record<string, unknown> | null>;
  setMeta(key: StoreMetaKey, doc: Record<string, unknown>): Promise<void>;
  /** Nothing happens when there is none. */
  deleteMeta(key: StoreMetaKey): Promise<void>;
  /**
   * Read meta/settings and merge `patch(current)` into it in one transaction
   * (never creates it: `patch` gets null then). Resolves to the doc as written,
   * or null when `patch` returned null. Not queued: it needs the store. Used
   * only on the flat layout of a Firestore database (lib/first-copy.ts: the
   * mark, and `ks-flow port-store unmark`), never on a device's own part.
   */
  raiseVersion?(patch: (current: SettingsDoc | null) => Partial<SettingsDoc> | null): Promise<SettingsDoc | null>;
}

/** A work-unit = a card. Its column is currentPhase. */
export interface WorkUnitDoc {
  unitId: string; // ticket identifier (KAR-####) or project slug
  /** The device that owns the card: only its daemon writes it (lib/ownership.ts). */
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
  linearUrl: string | null; // entity.url from state.yaml
  slackThreadUrl: string | null; // slack.project_thread permalink (source thread)
  priority: { value: number | null; name: string } | null;
  estimate: number | null;
  worktreeDir: string | null;
  stateYamlPath: string;
  phases: PhaseEntry[];
  currentPhase: PhaseRef | null; // derived → which column the card sits in
  pr: PrRef | null;
  slack: unknown | null;
  waiting: WaitingState | null; // aggregated from joined sessions
  sessionIds: string[];
  lastActivity: string | null;
  /** Claude Code processes running in this unit's worktree right now, newest
   * first — from Claude's own ~/.claude/sessions/<pid>.json, matched by cwd. */
  liveSessions?: LiveSession[];
  /** The newest of liveSessions: the one `ks-flow session` hands to scripts. */
  activeSession?: LiveSession | null;
  /** The card's Plannotator Inbox threads; null when none has anything for the person. */
  inbox?: InboxCardState | null;
  /** The entire parsed state.yaml, verbatim — so the board can surface any
   * field without new plumbing. The typed fields above are extracted from it
   * for convenient rendering. */
  state: Record<string, unknown> | null;
  updatedAt: string;
}

/**
 * One running Claude session as its device publishes it (`devices/{id}.sessions`,
 * lib/peers.ts). No prompt, no transcript, no full path: the folder's name only.
 */
export interface PeerSession {
  /** The peer name (`B:KAR-123`, `ks-master`); null when the session has none. */
  name: string | null;
  sessionId: string;
  /** Remote Control's id: message it as `bridge:<id>`. Null without Remote Control. */
  bridgeSessionId: string | null;
  pid: number;
  /** The card it works on (ticket id or project slug) and the card's title; null off any card. */
  unitId: string | null;
  title: string | null;
  /** The folder's name (not the path). */
  folder: string;
  tmuxPane: string | null;
  startedAt: string;
  /** Claude's own status (busy, idle, …) and since when. */
  status: string | null;
  statusAt: string | null;
  /** Waiting on the person (an ask, a plan, a permission): the tool and since when. */
  waiting: { tool: string; since: string } | null;
}

/** A live interactive Claude Code process. Only the fields that stay fixed for
 * the process's life are kept, so its busy/idle flips don't rewrite the card. */
export interface LiveSession {
  pid: number;
  sessionId: string;
  cwd: string;
  /** Process start time (`ps lstart` format, UTC) — tells it apart from a later process reusing the pid. */
  procStart: string;
  startedAt: string; // ISO
  /** tmux pane id (`%42`) the session runs in, if it runs in tmux. */
  tmuxPane: string | null;
  name: string | null;
}

export interface OpenAsk {
  toolUseId: string;
  tool: string; // AskUserQuestion | ExitPlanMode
  since: string;
}

export interface OverlayWait {
  overlayId: string;
  kind: string; // PermissionRequest | Elicitation
  since: string;
  cleared: boolean;
}

/** JSONL-derived session activity, joined to a unit by worktree. */
export interface SessionDoc {
  sessionId: string;
  /** The device whose ~/.claude/projects holds the transcript. */
  deviceId?: string;
  unitId: string | null;
  title: string | null;
  cwd: string | null;
  gitBranch: string | null;
  worktreePath: string | null;
  projectDir: string; // ~/.claude/projects/<encoded>
  filePath: string;
  firstActivity: string | null;
  lastActivity: string | null; // last line WITH a timestamp
  userMsgs: number;
  assistantMsgs: number;
  version: string | null;
  entrypoint: string | null;
  activity: 'active' | 'idle'; // recency only — NOT a column
  waitingSince: string | null;
  waitingTool: string | null;
  pr: PrRef | null;
  openAsks: OpenAsk[]; // JSONL-derived waits
  overlayWaits: OverlayWait[]; // permission/elicitation overlay
  inProject: boolean;
  archived: boolean;
  updatedAt: string;
}

export type Unsubscribe = () => void;

/**
 * A reminder record (stop-nudge pause flag OR a per-card custom reminder).
 * Lives in the `reminders` collection; the board's server writes it, the daemon
 * polls + writes back. The document id field is ALWAYS `uid` (PB + Firestore).
 */
export interface ReminderDoc {
  uid: string; // doc id — PB `uid` field / Firestore doc id
  projectId: string;
  kind: 'custom' | 'pause' | 'note';
  // kind: 'custom'
  unitId?: string; // the card
  dueAt?: string; // ISO — resolved from relative/absolute at set-time
  note?: string;
  lastFiredAt?: string | null;
  cleared?: boolean;
  // kind: 'pause'
  sessionId?: string; // paused session (its card shows the Paused badge)
  pausedAt?: string;
  // kind: 'note' — a standalone Notes-page entry (not tied to a card). May carry
  // an optional reminder (dueAt) that re-nags daily once lapsed, like 'custom'.
  section?: 'generic' | 'slack' | 'linear'; // which Notes section it belongs to
  workType?: 'personal' | 'professional'; // which Notes column (default professional)
  text?: string; // the note / saved-message body
  sourceDate?: string; // ISO — original date of the source (e.g. the Slack message)
  sourceUrl?: string; // permalink to the source (e.g. the Slack message)
  done?: boolean; // note marked completed → archived (hidden from board, daemon skips)
  createdAt: string;
  /**
   * ISO — the largest of `fieldAt`'s times: when a person last changed this reminder (create, edit,
   * done, snooze…). Kept for display; the merges compare `fieldAt`. Absent on rows written before it existed.
   */
  updatedAt?: string;
  /**
   * The time (ISO) each field was last set, by field (lib/person-rows.ts, "a time per field"): a write
   * and a merge go field by field. Absent on rows copied from 0.9 (every field then takes `updatedAt`).
   */
  fieldAt?: Record<string, string>;
  /**
   * ISO — set when a person deleted it: the row stays as a tombstone (content cleared), so a merge
   * carries the delete to every copy (lib/person-rows.ts). Every reader skips it; never purged.
   */
  deletedAt?: string;
}

// ── transcript backups ──────────────────────────────────────────────────────
// What the GCS backup has uploaded (one doc per unit) and the history of its
// sweeps (one doc per run). Written and read by the backup CLI
// (transcript-backup.ts), which the daemon, the board and the removal hook all
// run. Ids are `uid`, like reminders.

/** One uploaded session JSONL (or the time log), keyed in `sessions` by its
 * path relative to the transcript dir. */
export interface ArchivedSession {
  size: number;
  mtimeMs: number;
  /** Bytes stored in the bucket (zstd); absent on records written before it was kept. */
  compressedSize?: number;
  object: string; // gs:// URI, for the UI and for restore
  uploadedAt: string;
}

/** Everything the bucket holds for one unit, as the sweep last left it. A
 * CACHE of the bucket: each sweep reconciles it against a listing, and
 * `--reindex` rebuilds it from one. */
export interface BackupUnitDoc {
  uid: string; // object-name-safe identifier (safeId) — doc id
  /** The device that last backed the unit up. */
  deviceId?: string;
  identifier: string;
  worktreePath: string;
  transcriptDir: string;
  sessions: Record<string, ArchivedSession>;
  /** Refreshed whenever this unit had a session upload — the two always travel
   * together, so a restore gets the workflow state that matches the transcript. */
  workflow: { object: string; size: number; uploadedAt: string } | null;
  /** The unit's time log (the ks plugin's ~/.claude/ks-time/<identifier>.jsonl). */
  timeLog?: ArchivedSession | null;
  lastArchivedAt: string;
}

/** What started a sweep. */
export type BackupTrigger = 'daily' | 'manual' | 'unit' | 'removal' | 'completed';

/** One object a run put in the bucket. */
export interface RunUpload {
  /** `transcript/<id>.jsonl`, `workflow.tar.zst` or `time-log.jsonl.zst`, under the unit. */
  path: string;
  kind: 'session' | 'workflow' | 'time-log';
  /** Uncompressed bytes: the source file, or a workflow folder's files together. */
  size: number;
  /** Bytes uploaded (zstd). Absent on runs recorded before it was kept. */
  compressedSize?: number;
}

/** A unit a run did something for: uploaded or failed. Units already current are only counted. */
export interface RunUnit {
  identifier: string;
  uploads: RunUpload[];
  errors: string[];
}

/** One sweep. Written as it starts; the end fields arrive when it finishes. */
export interface BackupRunDoc {
  uid: string; // run id — doc id
  /** The device the sweep ran on (its `pid` means something only there). */
  deviceId?: string;
  startedAt: string;
  trigger: BackupTrigger;
  /** What the run was pointed at: `all live worktrees`, a unit id, a worktree path, `completed units`. */
  scope: string;
  /** The sweep's process, to tell a run still going from one that died. */
  pid: number;
  endedAt?: string;
  /** ok: nothing failed; partial: some uploads failed; failed: it could not do its job. */
  outcome?: 'ok' | 'partial' | 'failed';
  error?: string;
  /** Units the run looked at: one per target worktree. */
  unitsChecked?: number;
  /** Of those, units with nothing to upload (and no errors): already backed up. */
  unitsCurrent?: number;
  uploadedCount?: number;
  errorCount?: number;
  /** Uncompressed bytes of everything uploaded. */
  bytesSource?: number;
  /** Compressed bytes actually uploaded. */
  bytesUploaded?: number;
  units?: RunUnit[];
}

/** The backup CLI's side. */
export interface BackupStore {
  /** `deviceId` given: only that device's rows and rows with no `deviceId` (lib/db/own.ts). */
  getBackupUnits(projectId: string, deviceId?: string): Promise<BackupUnitDoc[]>;
  upsertBackupUnit(projectId: string, doc: BackupUnitDoc): Promise<void>;
  /** Newest first. `deviceId` as for getBackupUnits. */
  getBackupRuns(projectId: string, deviceId?: string): Promise<BackupRunDoc[]>;
  upsertBackupRun(projectId: string, doc: BackupRunDoc): Promise<void>;
  /**
   * Remove one row; nothing happens when there is none. Only the exact import
   * of a store move or a recopy uses these (lib/port-store.ts, mode
   * 'exact'): the daemon never deletes a backup row.
   */
  deleteBackupUnit(projectId: string, uid: string): Promise<void>;
  deleteBackupRun(projectId: string, uid: string): Promise<void>;
}

// ── briefing ────────────────────────────────────────────────────────────────
// What the master session found in Slack for the person (docs/briefing.md).
// The master writes items and runs only through `ks-flow briefing` (the CLI);
// the board archives and moves due times; the daemon records the notices it
// sent. Nothing archives an item but the person. Ids are `uid`, like reminders.
// master_events (MasterEventDoc) is the daemon's and the board's log of what
// they did to the master.
// The kind/stage/rule unions match lib/briefing/escalation.ts, which can't
// import them (the board keeps a verbatim copy of it).

export type BriefingKind = 'ask' | 'promise' | 'fyi';
export type BriefingStage = 'calm' | 'warm' | 'hot' | 'overdue';
export type DueRule = 'message' | 'promise' | 'dm' | 'mention' | 'fyi' | 'manual';
export type Resolution = 'done' | 'not-mine' | 'wont-do';

/** Where the item came from in Slack. Both links are always stored so items
 * can be grouped and found by either. */
export interface SlackRef {
  channel: string; // C…/D…/G… id
  channelName: string | null; // "#ai", "DM", "group DM"
  ts: string; // this message's ts
  threadTs: string | null; // the thread root's ts when this message is a reply; null for a root message
  messageUrl: string; // permalink to THIS exact message
  threadUrl: string | null; // permalink to the thread's ROOT message; null when this message is the root
  from: { id: string; name: string };
  text: string; // the exact message text
  sentAt: string; // ISO
}

export interface DueChange {
  at: string; // ISO, when the change was made
  from: string | null; // previous dueAt (null on first set)
  to: string;
  by: 'master' | 'you';
  reason?: string;
}

export interface BriefingItemDoc {
  uid: string; // itemUid(key) — doc id
  key: string; // `slack:<channel>:<ts>` — one item per Slack message
  groupKey: string; // `slack:<channel>:<threadTs ?? ts>` — one card per thread
  kind: BriefingKind;
  title: string; // one line, what is asked or promised
  why: string; // one line: why it is on the list / why this due time
  source: SlackRef;
  receivedAt: string; // ISO (= source.sentAt)
  clockStart: string; // ISO: receivedAt, or the next Monday 09:00 when received on a weekend
  dueAt: string; // ISO
  dueRule: DueRule;
  dueSetByYou: boolean; // true once the person sets a due time; the master never changes it after
  dueHistory: DueChange[];
  /** Older rows only: the times the person moved dueAt later is derived from `dueHistory` now (lib/person-rows.ts pushedCountOf; section 36, L2), never written. */
  pushedCount?: number;
  fyiCap: boolean; // kind 'fyi': the stage never passes 'warm'
  quick: boolean; // a small ask (≈ under 5 min): eligible for the Quick replies batch
  unit: string | null; // KAR-… when linked to a ticket
  links: { label: string; url: string }[];
  evidence: { at: string; text: string; url?: string }[]; // "looks done" hints; never closes anything
  linkedTo: string | null; // uid of an archived item this one follows up
  status: 'open' | 'archived';
  archivedAt: string | null;
  resolution: Resolution | null;
  archiveNote: string | null;
  // No `notified`: the notices the daemon sent live in its own
  // <dataDir>/master/notices.json, so the daemon never writes an item.
  createdBy: 'master' | 'you';
  runId: string | null;
  createdAt: string;
  /** ISO — the largest of `fieldAt`'s times (kept for display; the merges compare `fieldAt`). */
  updatedAt: string;
  /**
   * The time (ISO) each field was last set, by field (lib/person-rows.ts, "a time per field"): a person's
   * archive or pushed due time and a Briefing run's text or evidence each stamp only the fields they change,
   * so they merge by field. Absent on rows copied from 0.9 (every field then takes `updatedAt`).
   */
  fieldAt?: Record<string, string>;
  /** ISO — a tombstone (lib/person-rows.ts): every reader skips the item. Nothing deletes an item today: it is archived. */
  deletedAt?: string;
}

/** One pass of the master over Slack. Written running; finished by `run finish`. */
export interface BriefingRunDoc {
  uid: string; // uuid — doc id
  trigger: 'schedule' | 'button' | 'log-in' | 'log-off' | 'manual';
  slot: string | null; // '06:00' for a scheduled run
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'ok' | 'failed';
  slackCursor: string | null; // ISO: Slack read up to here; the next run starts from the newest ok run's
  added: number;
  updated: number;
  summary: string | null;
  error: string | null;
  /** ISO — the largest of `fieldAt`'s times. Absent on runs written before it existed. */
  updatedAt?: string;
  /** The time (ISO) each field was last set (start, finish: only the fields each changes); lib/person-rows.ts. */
  fieldAt?: Record<string, string>;
}

/** One local day's log-in / log-off record. */
export interface DailyLogDoc {
  uid: string; // 'YYYY-MM-DD' (local) — doc id
  date: string;
  logInAt: string | null;
  logOffAt: string | null;
  logIn: Record<string, unknown> | null; // what /ks-master:log-in reported (plan, counts, sessions)
  logOff: Record<string, unknown> | null; // what /ks-master:log-off reported (archived, slipped, sessions, time)
  sessions: {
    unit: string;
    sessionId: string | null;
    phase: string | null;
    state: string;
    lastDid: string;
    suggestion?: string;
  }[];
  /** ISO — the largest of `fieldAt`'s times. */
  updatedAt: string;
  /** The time (ISO) each field was last set (a log-in and a log-off stamp only their own fields); lib/person-rows.ts. */
  fieldAt?: Record<string, string>;
}

/** Something done to or for the master session in the background: the daemon
 * starting or hard-restarting it, or a request file written for it (by the
 * daemon's schedule, or the board's Brief me now / Restart master). The
 * request files and daemon-state.json keep only what is pending and the last
 * action; this is the history the board's Activity Log lists. */
export interface MasterEventDoc {
  uid: string; // uuid — doc id
  /** The device whose daemon or board recorded it. */
  deviceId?: string;
  at: string; // ISO
  kind: 'start' | 'restart' | 'request';
  /** A request's trigger. */
  trigger?: 'schedule' | 'button' | 'restart';
  /** A schedule request's slot ('06:00'). */
  slot?: string | null;
  /** Why: the supervisor's reason (`no live process for session.json`), or what asked. */
  reason: string;
  by: 'daemon' | 'board';
  /** ok: launched and exited 0 / request written · failed · dropped: one of that
   * trigger was already pending. Absent while a start/restart command still runs. */
  result?: 'ok' | 'failed' | 'dropped';
  /** The request id, the command's exit, an error. */
  detail?: string;
}

/** Read filter for briefing items; both fields optional (absent = all). */
export interface BriefingItemFilter {
  status?: 'open' | 'archived';
  groupKey?: string;
}

/** The briefing CLI's and the daemon's side. Writes replace the whole doc. */
export interface BriefingStore {
  getBriefingItems(projectId: string, filter?: BriefingItemFilter): Promise<BriefingItemDoc[]>;
  getBriefingItem(projectId: string, uid: string): Promise<BriefingItemDoc | null>;
  upsertBriefingItem(projectId: string, doc: BriefingItemDoc): Promise<void>;
  /** Newest first. */
  getBriefingRuns(projectId: string): Promise<BriefingRunDoc[]>;
  getBriefingRun(projectId: string, uid: string): Promise<BriefingRunDoc | null>;
  upsertBriefingRun(projectId: string, doc: BriefingRunDoc): Promise<void>;
  getDailyLog(projectId: string, date: string): Promise<DailyLogDoc | null>;
  /** Newest first. */
  getDailyLogs(projectId: string): Promise<DailyLogDoc[]>;
  upsertDailyLog(projectId: string, doc: DailyLogDoc): Promise<void>;
  /** Newest first, at most `limit` (default 200). `deviceId` given: only that device's events and events with no `deviceId` (lib/db/own.ts), the limit applied after. */
  getMasterEvents(projectId: string, limit?: number, deviceId?: string): Promise<MasterEventDoc[]>;
  upsertMasterEvent(projectId: string, doc: MasterEventDoc): Promise<void>;
  /**
   * Every master event, newest first, with no limit (`getMasterEvents` has one,
   * and PocketBase caps a page). `deviceId` given: as for getMasterEvents. For
   * the port tool, which must not leave rows behind.
   */
  getAllMasterEvents(projectId: string, deviceId?: string): Promise<MasterEventDoc[]>;
  /**
   * Remove one row; nothing happens when there is none. Only the exact import
   * of a store move or a recopy (lib/port-store.ts, mode 'exact') uses these:
   * an item is archived, never deleted, and tombstones are never purged.
   */
  deleteBriefingItem(projectId: string, uid: string): Promise<void>;
  deleteBriefingRun(projectId: string, uid: string): Promise<void>;
  deleteDailyLog(projectId: string, uid: string): Promise<void>;
  deleteMasterEvent(projectId: string, uid: string): Promise<void>;
}

/**
 * The Slack id → name cache (`slack_names`): a workspace-global cache the
 * board's server fills (web/lib/serverdb.ts). Not rows of any device. The port
 * tool reads it whole and writes it back whole; nothing in the daemon uses it.
 */
export interface SlackNamesStore {
  getSlackNames(): Promise<Record<string, string>>;
  /** Upsert these names (an id already there gets the new name). */
  putSlackNames(names: Record<string, string>): Promise<void>;
}

/** Daemon (Node) side. */
export interface SessionWriter {
  upsertSession(projectId: string, doc: SessionDoc): Promise<void>;
  upsertMany(projectId: string, docs: SessionDoc[]): Promise<void>; // batched (backfill)
  upsertWorkUnit(projectId: string, doc: WorkUnitDoc): Promise<void>;
  markArchived(projectId: string, id: string): Promise<void>;
  /** Remove one session's row; nothing happens when there is none. Only the exact import (lib/port-store.ts) uses it. */
  deleteSession(projectId: string, sessionId: string): Promise<void>;
  // reminders: the daemon polls (getReminders) + writes back (upsert). Every row, tombstones
  // included (lib/person-rows.ts: readers skip them). A person's delete is a tombstone upsert:
  // deleteReminder is a real removal, only for an exact import;
  // it throws when the removal fails (a row already gone is not a failure).
  getReminders(projectId: string): Promise<ReminderDoc[]>;
  /** One reminder by its uid, tombstones included; null when there is none (one document read, not the collection). */
  getReminder(projectId: string, uid: string): Promise<ReminderDoc | null>;
  upsertReminder(projectId: string, doc: ReminderDoc): Promise<void>;
  deleteReminder(projectId: string, uid: string): Promise<void>;
  close?(): Promise<void>;
}

/** Board (UI) side. */
export interface SessionSource {
  /** `deviceId` given: only that device's rows and rows with no `deviceId` (lib/db/own.ts). */
  getWorkUnits(projectId: string, deviceId?: string): Promise<WorkUnitDoc[]>;
  getSessions(projectId: string, deviceId?: string): Promise<SessionDoc[]>;
  getReminders(projectId: string): Promise<ReminderDoc[]>;
  subscribeWorkUnits(
    projectId: string,
    onChange: (docs: WorkUnitDoc[]) => void,
  ): Unsubscribe;
  subscribeSessions(
    projectId: string,
    onChange: (docs: SessionDoc[]) => void,
  ): Unsubscribe;
  subscribeReminders(
    projectId: string,
    onChange: (docs: ReminderDoc[]) => void,
  ): Unsubscribe;
}

export interface DbProvider {
  name: string;
  writer(): SessionWriter;
  source(): SessionSource;
  backups(): BackupStore;
  briefing(): BriefingStore;
  /** Devices, meta/settings, masterRequests, card owners. */
  devices(): DeviceStore;
  /** The Slack name cache (the port tool). */
  slackNames(): SlackNamesStore;
  /** Path-level access (the listeners, the first copy). Firestore and the in-memory fake only. */
  docDb?(): DocDb;
  /**
   * Where this provider's documents live inside its database: '' for the
   * whole database (PocketBase, the flat layout of a Firestore database), else
   * the path of this device's part (`ksFlowDevices/<deviceId>`, lib/db/rooted.ts).
   */
  prefix?: string;
  /** Offline mode (lib/db/outbox.ts): the write queue. Firestore only; the
   * daemon flushes it. */
  outbox?(): Outbox;
}

/** A document store by path (`workUnits/KAR-1`, `meta/settings`): what the
 * device store and the backfill are written against, so the in-memory fake
 * (lib/db/docdb.ts) runs the same code as Firestore. */
export interface DocDb {
  get(path: string): Promise<Record<string, unknown> | null>;
  /**
   * A collection's docs; `fields` limits what is read (Firestore select);
   * `where` keeps the docs matching every filter (single-field, so no composite
   * index), with the semantics of a live query: a doc without the field never
   * matches `!=` or `>=`.
   */
  list(coll: string, fields?: string[], where?: WatchWhere[], order?: ListOrder): Promise<Array<{ id: string; data: Record<string, unknown> }>>;
  /** Create unless it exists, directly (never queued): false when it did. */
  create(path: string, data: Record<string, unknown>): Promise<boolean>;
  /** Through the offline outbox where there is one; ≤ 500 ops form one batch. */
  write(ops: StoreOp[]): Promise<void>;
  /**
   * Live doc changes of a collection, optionally filtered (`where`): ids + the
   * named fields (none named = whole docs; Firestore can't project a live query,
   * so it reads whole docs and keeps the fields in memory). `onError` once when
   * the listener stops for good (lib/live-mirror.ts attaches it again).
   */
  watch?(
    coll: string,
    fields: string[],
    onChange: (docs: Array<{ id: string; data: Record<string, unknown> }>) => void,
    onError?: (e: Error) => void,
    query?: WatchQuery,
  ): Unsubscribe;
  /** Read one doc and merge `fn(current)` into it atomically (no write when fn returns null).
   * Resolves to the merged doc, or null when nothing was written. Direct, never queued. */
  transact?(path: string, fn: (current: Record<string, unknown> | null) => Record<string, unknown> | null): Promise<Record<string, unknown> | null>;
  /** Live changes of one doc (null while it does not exist); `onError` as for watch. */
  watchDoc?(path: string, onChange: (data: Record<string, unknown> | null) => void, onError?: (e: Error) => void): Unsubscribe;
}

/**
 * One ordering of a read, with an optional limit. Like Firestore, a doc
 * without the field is left out. Never combined with a `where` on another
 * field (that would need a composite index).
 */
export interface ListOrder {
  orderBy: string;
  desc?: boolean;
  limit?: number;
}

/** One filter of a live query: single-field only (no composite index needed). */
export interface WatchWhere {
  field: string;
  op: '==' | '!=' | '>=';
  value: string | number | boolean;
}

/** A live query's filters, or one ordering with a limit (single-field: no composite index). */
export interface WatchQuery {
  where?: WatchWhere[];
  orderBy?: string;
  desc?: boolean;
  limit?: number;
}
