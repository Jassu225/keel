// lib/db/types.ts — the stable seam.
//
// No provider imports may appear in this file. It defines the
// provider-agnostic document shapes and the role-split contract
// (SessionWriter on the daemon side, SessionSource on the board side).
// The daemon imports only SessionWriter; the board imports only
// SessionSource; derive.ts / jsonl.ts / hooks import neither.
import type { PluginStatusDoc } from '../plugin-status.js';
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
  /** This device's running Claude sessions, for `keel board peers` (lib/peers.ts): written by its daemon when they change (checked every 15 s). */
  sessions?: PeerSession[];
  /**
   * Its running sessions in apps later than Codex (Grok Build). Apart from `sessions`: an older Keel takes an
   * app it doesn't know for Claude Code and would offer a way to message it. Absent from an older daemon.
   */
  agentSessions?: PeerSession[];
  /** Retired (replaced by `sessions`): the daemon clears it to null. */
  liveSessionNames?: string[] | null;
  defaultName: string;
  platform: string;
  daemonVersion: string;
  lastSeenAt: string;
  /** Retired (one project per device): a daemon on schema 2 no longer writes them; `projects` holds each project's. */
  projectPath?: string;
  commonDir?: string;
  /** This device's CURRENT git worktrees, every project's: the board shows a card of this device only if its worktreeDir is in here. */
  worktreePaths: string[];
  /** Every project this device follows, by project id: its first existing root (`path`), its common git dir and worktrees. */
  projects?: Record<string, { path: string; commonDir: string; worktreePaths: string[] }>;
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
  /** Retired (one master per project: `masters`): schema 3 devices wrote it, nothing writes it now. */
  master?: DeviceMasterStatus | null;
  /**
   * The status of each master this device runs, by project id (written whole by
   * its daemon: only projects whose master is here, so a project that moved
   * away drops out). Boards of other devices show it.
   */
  masters?: Record<string, DeviceMasterStatus> | null;
  /**
   * The Keel plugins switched on in each project this device follows, by project id (names, no `@marketplace`):
   * what THIS Mac's settings files switch on, written whole by its daemon when the map changed. Each Mac's own
   * view, so Macs that differ never overwrite each other. The board reads its own device's entry for the
   * plugin tabs; `keel board devices --json` carries it.
   */
  projectPlugins?: Record<string, string[]> | null;
  /**
   * What the apps on this device have of each project's plugins (lib/plugin-status.ts): written whole by its
   * daemon when it changed, shown in every board's Settings → Plugins, read by nothing else. Absent: an
   * older device.
   */
  pluginStatus?: PluginStatusDoc | null;
  /** The apps this device can run a master in (`claude`, `codex`). Absent: an older device, which starts Claude Code whatever the setting says. */
  apps?: string[] | null;
  /** Set by Settings → Devices' Forget: its cards show as removed cards. */
  forgotten?: boolean;
  /**
   * The shared memory repo's HEAD after this device's last sync (lib/memory-sync.ts):
   * another device that lacks it pulls.
   */
  memoryHead?: string | null;
  memoryAt?: string | null;
  /**
   * Signals this device's plugin jobs published (lib/plugin-jobs-runner.ts), by
   * `<plugin>/<job>/<project>`: another device's `peer` job runs when one changes.
   * Merge-written one key at a time; optional, so older devices never see it.
   */
  jobSignals?: Record<string, string> | null;
  /** The data format this device's code writes (lib/versioning.ts SCHEMA_VERSION). */
  schemaVersion?: number;
  /** A clone not on main, or with uncommitted changes (lib/build-info.ts). */
  devBuild?: boolean;
  devReason?: string | null;
}

/** `meta/settings`: the board settings every device shares (formerly each device's board-settings.json). */
/** One project's entry in meta/settings.projectSettings. */
export interface ProjectSettingsDoc {
  gcsArchive?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  /** Only `enabled` and `schedule`: names and halfTime stay in the top-level block. */
  briefing?: Record<string, unknown>;
  /** The project's default agent (`claude` or `codex`; web/lib/agents.ts): a plain string, optional. Older code ignores it. */
  agent?: string;
  /** When this project's settings were last saved (per project, so saves of two projects never undo each other). */
  updatedAt?: string | null;
}

export interface SettingsDoc {
  briefing?: Record<string, unknown>;
  notes?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  gcsArchive?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  /**
   * Retired by `masters` (schema 4): the device of the one master before projects had their
   * own. Still kept in step by schema 3 code; read only once, for the first `masters`.
   */
  masterDeviceId: string;
  /**
   * Retired by `masters`: the project that one master belonged to, null or absent = automatic
   * (the followed project whose folder is KEEL_PROJECT_ROOT_PATH, else the first followed one;
   * web/lib/projects.ts effectiveMasterProject). Read for the first `masters`, and for a
   * masterRequests doc without a projectId.
   */
  masterProjectId?: string | null;
  /**
   * Each project's master, by project id: the device that runs it (null: none) and whether it
   * is stopped (no start, restart or scheduled run until started again). Absent until the first
   * schema 4 daemon fills it in from masterDeviceId and masterProjectId.
   */
  masters?: Record<string, MasterSetting> | null;
  /** When the shared blocks were last saved (stops an older store copy overwriting a newer local save). */
  sharedUpdatedAt?: string | null;
  /**
   * Each project's own settings, by project id (schema 5): gcsArchive, reminders,
   * transcriptBackup and briefing's `enabled` and `schedule`, with the time that
   * project's settings were last saved. The top-level blocks are the fallback for a
   * project without an entry, and keep Briefing's `names` and `halfTime`, which are
   * one set for the whole board (lib/projectsettings.ts).
   */
  projectSettings?: Record<string, ProjectSettingsDoc> | null;
  /** The device backfill's claim (scripts/one-off/backfill-devices.ts). */
  backfill?: { by: string; startedAt: string; state: 'running' | 'done'; endedAt?: string | null } | null;
  /** The newest data format any device writes; older code stops writing (lib/versioning.ts). */
  schemaVersion?: number | null;
  /** The newest release any device runs (Keel's version); older ones update. */
  version?: string | null;
  /** The device that last raised them, and when. */
  versionBy?: string | null;
  versionAt?: string | null;
  /** The newest pushed version of each Keel plugin (lib/release-announce.ts): a device
   * behind on one runs its release check at once. Raised only upward, by a pushed clone. */
  releases?: Record<string, string> | null;
  releasesBy?: string | null;
  releasesAt?: string | null;
  /** `keel board migrate-projects`' claim (lib/project-move.ts): while `running`, every daemon on code past the move waits read-only. */
  projectMove?: ProjectMoveClaim | null;
}

/** meta/settings.projectMove: the one-time move of the data into the per-project format. */
export interface ProjectMoveClaim {
  /** The device that runs (or ran) the move; only it may resume a `running` one. */
  by: string;
  startedAt: string;
  state: 'running' | 'done';
  /** The project the rows were given. */
  projectId: string;
  /** When the move raised schemaVersion to 2 (the 90 s wait counts from here); null when it was already 2. */
  schemaRaisedAt?: string | null;
  doneAt?: string | null;
}

/** meta/settings.masters[projectId]: where a project's master runs and whether it is stopped. */
export interface MasterSetting {
  /** The device that runs the master; null: the project has none. */
  deviceId: string | null;
  /** Stopped on purpose (the board's Stop): nothing restarts it and no run is scheduled. */
  stopped: boolean;
  /** When it was stopped (ISO); null while not stopped. */
  stoppedAt: string | null;
  /**
   * The app it runs in (`claude`, `codex`), from its next start on. Absent, or an app its device doesn't have: the
   * one app the device has, else Claude Code. Older code leaves it as it is (every write of `masters` merges).
   */
  app?: string | null;
}

/** `masterRequests/{uid}`: a board on another device asking a project's master device's daemon for a pass. */
export interface MasterRequestDoc {
  uid: string;
  trigger: 'start' | 'button' | 'restart';
  from: string; // the asking device's id
  createdAt: string;
  /** The project whose master it is for; absent (a request from a board on schema 3): settings.masterProjectId's project. */
  projectId?: string | null;
}

/**
 * `masterHandoffs/{<projectId>__<file name>}`: a master handoff file, kept so a master moved to
 * another device starts with them (lib/master-handoffs.ts). The newest ten per project;
 */
export interface MasterHandoffDoc {
  /** = doc id (lib/master-handoffs.ts handoffDocId). */
  uid: string;
  projectId: string;
  /** The file name, `*.md`. */
  name: string;
  content: string;
  /** The device whose folder it came from. */
  deviceId: string;
  /** The file's modified time (ISO). */
  createdAt: string;
  /** Bytes of `content`. */
  size: number;
}

/** What a device's daemon can be asked to run (lib/device-commands.ts). A fixed list: never a shell command. */
export type DeviceCommandName = 'ping' | 'start-ticket' | 'new-session' | 'restart-session' | 'backup' | 'auto' | 'sync-plugins';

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
  /** Who asked: the asking device, and the session or tool (`keel-master`, `KAR-123`, `cli`). */
  from: { deviceId: string; by: string };
  command: DeviceCommandName;
  /**
   * The command's arguments (lib/device-commands.ts checks them before running).
   * No free text on purpose: whoever can write the store must not be able to
   * hand a Claude session its first message. A session starts with the fixed
   * project-manager prompt keel start prints, or none. The two booleans
   * are checked flags, not text: `auto` (start-ticket: start in auto-mode) and
   * `on` (the `auto` command: turn auto-mode on or off for `unit`).
   */
  args: { ticket?: string; dir?: string; unit?: string; project?: string; auto?: boolean; on?: boolean; app?: string; session?: string };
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

/** The device side of the store (lib/db/devicestore.ts for Firestore and the in-memory fake). */
export interface DeviceStore {
  getDevices(): Promise<DeviceDoc[]>;
  getDevice(deviceId: string): Promise<DeviceDoc | null>;
  /**
   * A merge (deep, like Firestore's `set(…, {merge: true})`): only the given
   * fields change. Never a whole-doc set. `replace`: fields written whole
   * instead (a map loses the keys it no longer has); one named but missing
   * from `patch` is deleted (lib/db/merge.ts).
   */
  mergeDevice(deviceId: string, patch: Partial<DeviceDoc>, opts?: { replace?: Array<keyof DeviceDoc & string> }): Promise<void>;
  getSettings(): Promise<SettingsDoc | null>;
  /** Merge into meta/settings (deep). `replace`: a field written whole, named by a path for a nested one (`projectSettings.<id>.briefing`: lib/db/merge.ts `pathName`), so a key the new value lacks is removed. */
  mergeSettings(patch: Partial<SettingsDoc>, opts?: { replace?: string[] }): Promise<void>;
  /** Create meta/settings unless it exists (atomic, not queued): false when it already did. */
  createSettings(doc: SettingsDoc): Promise<boolean>;
  getMasterRequests(): Promise<MasterRequestDoc[]>;
  addMasterRequest(doc: MasterRequestDoc): Promise<void>;
  deleteMasterRequest(uid: string): Promise<void>;
  /** One card by its doc id (`<projectId>~<unit>`; a bare unit before the project move), or null when there is none. */
  getWorkUnit(uid: string): Promise<WorkUnitDoc | null>;
  /** Move a card (by its doc id) to a device: a merge of `{deviceId}` (keel board card-move). */
  setWorkUnitOwner(uid: string, deviceId: string): Promise<void>;
  /** Every project row (`projects/{id}`, shared by all devices). */
  getProjects(): Promise<ProjectDoc[]>;
  /** Create `projects/{doc.uid}` unless it exists (atomic, not queued): false when it already did. */
  createProjectIfAbsent(doc: ProjectDoc): Promise<boolean>;
  /**
   * Set `projects/<id>.unitPrefix` in one transaction (docs/ks-flow-multi-project-spec.md
   * 8.10). Throws UnitPrefixTakenError when another project row has that
   * prefix (compared ignoring case), ProjectRowMissingError when there is no
   * such row, and an ordinary Error when the store can't be written (writes
   * off, offline): the caller tells these apart.
   */
  setUnitPrefix(id: string, prefix: string): Promise<void>;
  /** Merge `{sources}` into `projects/<id>` (the profile's source names, published by the daemon). Throws ProjectRowMissingError without a row. */
  setProjectSources(id: string, sources: string[]): Promise<void>;
  /**
   * The next Desk card number of a project, in one transaction: n = max(row.nextDesk
   * ?? 1, atLeast); `nextDesk` is written as n + 1 and n is returned. Throws
   * ProjectRowMissingError without a row.
   */
  nextDeskNumber(id: string, atLeast: number): Promise<number>;
  /**
   * Put `profile` on `projects/<id>` (merge-written: `profile` whole, `profileUpdatedAt` = the store's
   * time, `profileUpdatedBy` = `by`; no other field changes) and keep what it replaces: the row's
   * current profile goes to `profileVersions/<id>-<ms>` in the same write, then the project's
   * versions beyond the newest `keep` (PROFILE_KEEP) are deleted. `expectUpdatedAt`: the stamp the
   * caller based its decision on; when the row's differs now, nothing is written (`stale`).
   * `base`: the row the caller read, used when the row can't be read just now (offline: the write
   * is queued). Resolves `ok` with the stamp when the write is seen applied, `queued` when it is
   * not (offline outbox: a later snapshot shows it). Throws ProjectRowMissingError without a row.
   */
  pushProjectProfile(args: {
    id: string;
    profile: Record<string, unknown>;
    by: string;
    expectUpdatedAt: string | null;
    base?: ProjectDoc | null;
    keep?: number;
  }): Promise<PushProfileResult>;
  /** Save a version (a hand edit that was replaced) and prune the project's versions beyond the newest `keep`. */
  saveProfileVersion(doc: ProfileVersionDoc, keep?: number): Promise<void>;
  /** A project's saved profile versions, newest first. */
  getProfileVersions(projectId: string): Promise<ProfileVersionDoc[]>;
  /**
   * The next unit number of a project, in one transaction: n = max(row.nextUnit
   * ?? 1, atLeast), then past every n whose card `workUnits/<id>~<PREFIX>-<n>`
   * exists (the row's prefix; a number handed out offline is never handed out
   * again); `nextUnit` is written as n + 1 and n is returned. Throws
   * ProjectRowMissingError without a row, an ordinary Error when the store
   * can't be written.
   */
  nextUnitNumber(id: string, atLeast: number): Promise<number>;
  /**
   * Raise `projects/<id>.nextUnit` to `atLeast` when it is lower (a transaction,
   * only upward; the daemon: 1 + the highest `<PREFIX>-<n>` it sees). True when
   * it wrote. Throws ProjectRowMissingError without a row.
   */
  raiseNextUnit?(id: string, atLeast: number): Promise<boolean>;
  /** The unit ids of a project's cards (`<id>~<unit>` → `<unit>`), every device's. */
  getCardUnits?(projectId: string): Promise<string[]>;
  /** The retired meta/project (legacy daemons write it until the backfill). */
  getLegacyProject(): Promise<LegacyProjectDoc | null>;
  deleteLegacyProject(): Promise<void>;
  /**
   * The cards another device owns, live (`deviceId != self`; the first call
   * delivers them all), by doc id (`uid`). A card that leaves the list was
   * moved to this device (or deleted). Absent where the store can't listen.
   */
  watchForeignCards?(
    self: string,
    onChange: (cards: Array<{ uid: string; deviceId: string }>) => void,
    onError?: (e: Error) => void,
  ): Unsubscribe;
  /** Every device, live. Absent where the store can't listen. */
  watchDevices?(onChange: (devices: DeviceDoc[]) => void, onError?: (e: Error) => void): Unsubscribe;
  /** Post a command on the message board (deviceCommands/{uid}). */
  addDeviceCommand?(doc: DeviceCommandDoc): Promise<void>;
  /** Merge an outcome into a command (the running device only). */
  updateDeviceCommand?(uid: string, patch: Partial<DeviceCommandDoc>): Promise<void>;
  /** Take a queued command (queued → running, atomically): false when it was not queued any more. */
  claimDeviceCommand?(uid: string, startedAt: string): Promise<boolean>;
  deleteDeviceCommand?(uid: string): Promise<void>;
  /** The commands for this device (`to == self`), live. Absent where the store can't listen. */
  watchDeviceCommands?(self: string, onChange: (cmds: DeviceCommandDoc[]) => void, onError?: (e: Error) => void): Unsubscribe;
  /** One command, live (`keel board device-run --wait`). */
  watchDeviceCommand?(uid: string, onChange: (cmd: DeviceCommandDoc | null) => void, onError?: (e: Error) => void): Unsubscribe;
  /** Add a plugin's record (`pluginRecords/{uid}`, a whole new doc, through the outbox; `data` is refused over MAX_RECORD_BYTES). */
  addPluginRecord?(doc: PluginRecordDoc): Promise<void>;
  /**
   * Merge `patch` into a record's `data`: each top-level key of `patch` is written whole (a key it lacks is
   * never touched, so a field only an older writer knows stays) and `updatedAt` is set. Keys must be
   * non-empty and hold no dot. Through the outbox; the record must exist (the caller read it).
   */
  mergePluginRecord?(uid: string, patch: Record<string, unknown>, updatedAt: string): Promise<void>;
  getPluginRecord?(uid: string): Promise<PluginRecordDoc | null>;
  /** A plugin collection's records, newest first (`createdAt`); `since`: created at or after that ISO time. Equality filters in the store, order and limit in memory. */
  listPluginRecords?(filter: PluginRecordFilter): Promise<PluginRecordDoc[]>;
  /** A plugin collection's records, live (`device`: only those for that Mac); each call gets all of them, newest first. Absent where the store can't listen. */
  watchPluginRecords?(
    filter: { plugin: string; collection: string; device?: string },
    onData: (records: PluginRecordDoc[]) => void,
    onError?: (e: Error) => void,
  ): Unsubscribe;
  /**
   * Read meta/settings and merge `patch(current)` into it in one transaction
   * (never creates it: `patch` gets null then). Resolves to the doc as written,
   * or null when `patch` returned null. Not queued: it needs the store.
   */
  raiseVersion?(patch: (current: SettingsDoc | null) => Partial<SettingsDoc> | null): Promise<SettingsDoc | null>;
  /** meta/settings, live (null while it does not exist). Absent where the store can't listen. */
  watchSettings?(onChange: (settings: SettingsDoc | null) => void, onError?: (e: Error) => void): Unsubscribe;
  /** Put a master handoff in the store (a whole doc, through the outbox). */
  putMasterHandoff?(doc: MasterHandoffDoc): Promise<void>;
  deleteMasterHandoff?(uid: string): Promise<void>;
  /** The waiting masterRequests, live, oldest first. Absent where the store can't listen. */
  watchMasterRequests?(onChange: (requests: MasterRequestDoc[]) => void, onError?: (e: Error) => void): Unsubscribe;
}

/**
 * A plugin's record in the board's shared store (`pluginRecords/{uid}`),
 * written by `keel board data` for a plugin whose keel-plugin.json declares `data.collections`
 * (docs/keel-plugins.md "Data"). `data` is the plugin's own JSON object.
 */
export interface PluginRecordDoc {
  /** = doc id. */
  uid: string;
  plugin: string;
  collection: string;
  projectId: string;
  /** The Mac it is for (a device id); none = for nobody in particular. */
  device?: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  /** The device id that added it. */
  createdBy: string;
}

/** What `listPluginRecords` filters on. */
export interface PluginRecordFilter {
  plugin: string;
  collection: string;
  projectId?: string;
  device?: string;
  /** Created at or after this ISO time. */
  since?: string;
  limit?: number;
}

/** A project's shared row, `projects/{id}` (id = the `keel project` registry id, e.g. `karmasuite-k3f9x2`). */
export interface ProjectDoc {
  /** = doc id; the project's registry id. */
  uid: string;
  name: string;
  /** Hex colour of the project's dot on the board (PROJECT_COLOURS in lib/projects.ts). */
  colour: string;
  /** Git remotes that identify the project across Macs. */
  remotes: string[];
  createdAt: string;
  /** The device id that created the row. */
  createdBy: string;
  /** The prefix of this project's unit ids (`AGW` → `AGW-1`, `AGW-2`, …): 1–4 letters or digits, unique across projects. Set by `keel project`; the daemon only copies it into a new row. */
  unitPrefix?: string;
  /** The next unit number to hand out (`keel board projects next-unit`; only ever raised, in a transaction). */
  nextUnit?: number;
  /** The next Desk card number to hand out (`<unitPrefix>-D<n>`; only ever raised, in a transaction; lib/briefing/refs.ts). */
  nextDesk?: number;
  /** The names in the project's profile `sources` (`linear`, `slack`, `grain`, `vercel`), published by a daemon that follows the project. Absent or empty: the project uses none. */
  sources?: string[];
  /**
   * The project's profile in the new shape (keel's `KeelProfile`, docs/project-layers-contract.md
   * section 2): every Mac's `projects.json` entry holds a copy (lib/profile-sync.ts). Written whole,
   * never merged key by key. Optional: older code never reads or writes it.
   */
  profile?: Record<string, unknown>;
  /** The STORE's time (Firestore's server time) of the version in `profile` (lib/db/server-time.ts). */
  profileUpdatedAt?: string;
  /** The device id that wrote `profile`. */
  profileUpdatedBy?: string;
}

/**
 * `profileVersions/{<projectId>-<ms>}`: an earlier profile of a project, kept by the daemon that
 * replaced it (the newest PROFILE_KEEP per project). `<ms>` is `updatedAt`'s time, so saving the
 * same version twice writes the same doc; a `replaced` one is a hand edit a newer profile from
 * another device overwrote, keyed by the moment it was replaced.
 */
export interface ProfileVersionDoc {
  /** = the doc id. */
  uid: string;
  projectId: string;
  profile: Record<string, unknown>;
  /** The store's time of this version (`replaced`: the moment it was replaced). */
  updatedAt: string;
  /** The device that wrote this version (`replaced`: the device whose edit it was). */
  updatedBy: string;
  /** An edit that was never sent: a newer profile arrived first. */
  replaced?: boolean;
}

/** The newest versions of a project's profile that are kept. */
export const PROFILE_KEEP = 10;

/** What `pushProjectProfile` did: written and acknowledged, waiting in the offline outbox, or refused because the row changed meanwhile. */
export type PushProfileResult =
  | { status: 'ok'; updatedAt: string }
  | { status: 'queued' }
  | { status: 'stale'; row: ProjectDoc };

/** `setUnitPrefix`: another project already has this prefix. */
export class UnitPrefixTakenError extends Error {
  constructor(
    readonly prefix: string,
    readonly otherId: string,
  ) {
    super(`the prefix ${prefix} is already used by project ${otherId}`);
    this.name = 'UnitPrefixTakenError';
  }
}

/** `setUnitPrefix` / `nextUnitNumber`: the store has no `projects/<id>` row (yet). */
export class ProjectRowMissingError extends Error {
  constructor(readonly id: string) {
    super(`the store has no row for project ${id} yet`);
    this.name = 'ProjectRowMissingError';
  }
}

/** Project-level document — RETIRED as `meta/project` once the device backfill
 * ran (its facts moved to devices/{id}, its columns to the board). Legacy
 * daemons (no meta/settings yet) still write it. */
export interface LegacyProjectDoc {
  projectId: string; // stable hash of PROJECT_COMMON_DIR
  projectPath: string;
  commonDir: string;
  workflowType: 'ticket' | 'project' | 'mixed';
  phaseModel: PhaseRef[]; // ordered union of phases (the columns)
  worktreePaths: string[]; // CURRENT git worktrees — board hides cards not in this set
  /** The Plannotator Inbox's address (its port changes on restart) and whether it answers. */
  inboxUrl?: string | null;
  inboxRunning?: boolean;
  /** When the daemon last read the board's tickets from Linear (successfully). */
  linearCheckedAt?: string | null;
  updatedAt: string;
}

/** A work-unit = a card. Its column is currentPhase. */
/** One task of a card's list: what the board shows, without its description. */
export interface CardTask {
  id: string;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
  /** The unfinished tasks it waits for. */
  waitsFor?: string[];
  owner?: string;
}

export interface WorkUnitDoc {
  /** `<projectId>~<unitId>` = the doc id (lib/projects.ts cardUid). */
  uid: string;
  /** The project this card belongs to (a registry id; projects/<id>). */
  projectId: string;
  unitId: string; // ticket identifier (KAR-####), project slug, or unit id
  /** The device that owns the card: only its daemon writes it (lib/ownership.ts). */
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
  /** The newest of liveSessions: the one `keel board session` hands to scripts. */
  activeSession?: LiveSession | null;
  /** The Codex processes running in this unit's worktree right now, newest first. Apart from
   * liveSessions on purpose: scripts end the process those name as a Claude Code one. */
  codexSessions?: LiveSession[];
  /** The same for every later app (Grok Build), each with its `app`; absent from an older daemon. */
  agentSessions?: AgentSession[];
  /** The card's Plannotator Inbox threads; null when none has anything for the person. */
  inbox?: InboxCardState | null;
  /** Its session's task list (lib/tasks.ts); absent without one, and from an older daemon. */
  tasks?: CardTask[];
  /** The entire parsed state.yaml, verbatim — so the board can surface any
   * field without new plumbing. The typed fields above are extracted from it
   * for convenient rendering. `app` (the ticket's agent: `claude` | `codex`,
   * absent = Claude Code) and `auto` are read from it by the board. */
  state: Record<string, unknown> | null;
  updatedAt: string;
}

/**
 * One running Claude session as its device publishes it (`devices/{id}.sessions`,
 * lib/peers.ts). No prompt, no transcript, no full path: the folder's name only.
 */
export interface PeerSession {
  /** The peer name (`B:KAR-123`, `keel-master`); null when the session has none. */
  name: string | null;
  sessionId: string;
  /** Remote Control's id: message it as `bridge:<id>`. Null without Remote Control. */
  bridgeSessionId: string | null;
  pid: number;
  /** The card it works on (ticket id or project slug) and the card's title; null off any card. */
  unitId: string | null;
  /** The followed project its folder is in (the card's, else its folder's); null in none. Absent from older daemons. */
  projectId?: string | null;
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
  /** The app it runs in. Absent from older daemons, which publish only Claude Code's. */
  app?: PeerApp;
  /**
   * A hash of the Claude account its Mac is signed in to (lib/claude-account.ts), never the
   * account itself; null when unknown. Remote Control reaches only the same account's
   * sessions. Absent from older daemons.
   */
  account?: string | null;
  /** The plugins switched on for it (names, no `@marketplace`). Absent from older daemons. */
  plugins?: string[];
}

/** The apps a session can run in. */
export type PeerApp = 'claude' | 'codex' | 'grok';
const APP_NAMES: Record<PeerApp, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build' };
/** What an app is called; absent: Claude Code (a record from before `app`); one this version doesn't know: its id. */
export const appName = (app: string | null | undefined): string => (app ? APP_NAMES[app as PeerApp] ?? app : APP_NAMES.claude);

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

/** A running session of an app other than Claude Code and Codex. */
export interface AgentSession extends LiveSession {
  app: PeerApp;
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
  /** The app it ran in; absent: Claude Code. A Codex one (lib/codex-sessions.ts) has no message counts, and its `activity` is Keel's record of the turn. */
  app?: PeerApp;
  /** The project the session's folder belongs to (multi-project; optional until the daemon writes it). */
  projectId?: string;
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
  /** Newest write to the session's subagent transcripts (`<sessionId>/subagents/*.jsonl`): a subagent at work while the main agent waits. */
  subagentActivity?: string | null;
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
  // A note's projectId is the project selected when it was made; empty or absent (every note
  // from before) counts as the master project's. Every write of a note keeps it.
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
  /** The project the unit belongs to (multi-project; optional until the backup writes it). */
  projectId?: string;
  /** The device that last backed the unit up. */
  deviceId?: string;
  identifier: string;
  worktreePath: string;
  transcriptDir: string;
  sessions: Record<string, ArchivedSession>;
  /** The same for Codex's session files, by `codex/<YYYY>/<MM>/<DD>/rollout-….jsonl` (lib/archive-index.ts joins and splits them); absent: none. */
  codexSessions?: Record<string, ArchivedSession>;
  /** Refreshed whenever this unit had a session upload — the two always travel
   * together, so a restore gets the workflow state that matches the transcript. */
  workflow: { object: string; size: number; uploadedAt: string } | null;
  /** The unit's time log (the keel plugin's ~/.keel/time/<identifier>.jsonl). */
  timeLog?: ArchivedSession | null;
  lastArchivedAt: string;
}

/** What started a sweep. */
export type BackupTrigger = 'daily' | 'manual' | 'unit' | 'removal' | 'completed';

/** One object a run put in the bucket. */
export interface RunUpload {
  /** `transcript/<id>.jsonl`, `codex/<day>/rollout-….jsonl`, `workflow.tar.zst` or `time-log.jsonl.zst`, under the unit. */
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
  /** The project the sweep ran for (multi-project; optional until the backup writes it). */
  projectId?: string;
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
  getBackupUnits(projectId: string): Promise<BackupUnitDoc[]>;
  upsertBackupUnit(projectId: string, doc: BackupUnitDoc): Promise<void>;
  /** Newest first. */
  getBackupRuns(projectId: string): Promise<BackupRunDoc[]>;
  upsertBackupRun(projectId: string, doc: BackupRunDoc): Promise<void>;
}

// ── briefing ────────────────────────────────────────────────────────────────
// What the master session found in Slack for the person (docs/briefing.md).
// The master writes items and runs only through `keel board briefing` (the CLI);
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

/** Where the item came from: a Slack message, or (`kind: 'grain'`) an action
 * item of a Grain call. Both links are always stored so items can be grouped
 * and found by either. A Grain item fills the same fields, so a board from
 * before `kind` shows it (as Slack): `channel` is the recording id,
 * `channelName` the call's title, `ts` the action item's offset into the call
 * in ms, `threadTs` null, `messageUrl` the call at that moment, `threadUrl`
 * the call, `sentAt` the call's end. */
export interface SlackRef {
  /** Absent: Slack (every item from before Grain). */
  kind?: 'slack' | 'grain';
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
  key: string; // `slack:<channel>:<ts>` — one item per Slack message; `grain:<recording>:<offset ms>` per action item of a call; `typed:<uuid>` for a typed item
  groupKey: string; // `slack:<channel>:<threadTs ?? ts>` — one card per thread; `grain:<recording>` — one card per call
  /** The project the item belongs to (a `projects` row id). New items always set it; an old doc may lack it and is then shown nowhere until `scripts/one-off/notes-to-desk.ts` tags it. */
  projectId: string;
  kind: BriefingKind;
  title: string; // one line, what is asked or promised
  why: string; // one line: why it is on the list / why this due time
  /** The item's Desk reference, `<project prefix>-D<card>.<n>` (KS-D7.2), and its card's, `<prefix>-D<card>` (KS-D7): given once by the project's master device's daemon (lib/briefing/refs.ts), never changed. Absent until then, and on items archived before references existed. */
  ref?: string;
  groupRef?: string;
  /** Where it came from (Slack, or a Grain call: `source.kind`). Absent on a typed item (key `typed:<uuid>`, createdBy 'you', dueRule 'manual'). */
  source?: SlackRef;
  receivedAt: string; // ISO (= source.sentAt)
  clockStart: string; // ISO: receivedAt, or the next Monday 09:00 when received on a weekend
  dueAt: string; // ISO
  dueRule: DueRule;
  dueSetByYou: boolean; // true once the person sets a due time; the master never changes it after
  dueHistory: DueChange[];
  pushedCount: number; // times the person moved dueAt later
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
  updatedAt: string;
}

/** One pass of the master over Slack. Written running; finished by `run finish`. */
export interface BriefingRunDoc {
  uid: string; // uuid — doc id
  /** The project whose master made the pass. Absent on runs from before masters belonged to projects: those count as the legacy master project's (master-device.ts runProject). */
  projectId?: string | null;
  trigger: 'schedule' | 'button' | 'catchup' | 'log-in' | 'log-off' | 'manual';
  slot: string | null; // '06:00' for a scheduled run
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'ok' | 'failed';
  slackCursor: string | null; // ISO: Slack read up to here; the next run starts from the newest ok run's
  added: number;
  updated: number;
  summary: string | null;
  error: string | null;
}

/** One local day's log-in / log-off record. */
export interface DailyLogDoc {
  uid: string; // 'YYYY-MM-DD' (local) — doc id
  date: string;
  logInAt: string | null;
  logOffAt: string | null;
  logIn: Record<string, unknown> | null; // what /keel-master:log-in reported (plan, counts, sessions)
  logOff: Record<string, unknown> | null; // what /keel-master:log-off reported (archived, slipped, sessions, time)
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

/** Something done to or for the master session in the background: the daemon
 * starting or hard-restarting it, or a request file written for it (by the
 * daemon's schedule, or the board's Brief me now / Restart master). The
 * request files and daemon-state.json keep only what is pending and the last
 * action; this is the history the board's Activity Log lists. */
export interface MasterEventDoc {
  uid: string; // uuid — doc id
  /** The device whose daemon or board recorded it. */
  deviceId?: string;
  /** The project whose master it was (absent on events from before masters belonged to projects). */
  projectId?: string | null;
  at: string; // ISO
  /** `plugins` (keel 2.55.5): not the master's: a project's plugins changed on this device, or its shared list failed to apply (an older board labels it as a request). */
  kind: 'start' | 'restart' | 'request' | 'plugins';
  /** A request's trigger. */
  trigger?: 'schedule' | 'button' | 'restart' | 'catchup' | 'stop';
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

export interface DeskCardClaim {
  counterProject: string;
  prefix: string;
  atLeast: number;
  /** References this daemon gave before (lib/briefing/refs.ts RememberedRefs). */
  remembered?: Record<string, { ref: string; groupRef: string }>;
}

/** The briefing CLI's and the daemon's side. Writes replace the whole doc. */
export interface BriefingStore {
  getBriefingItems(projectId: string, filter?: BriefingItemFilter): Promise<BriefingItemDoc[]>;
  getBriefingItem(projectId: string, uid: string): Promise<BriefingItemDoc | null>;
  upsertBriefingItem(projectId: string, doc: BriefingItemDoc): Promise<void>;
  /**
   * Give an item its Desk references, in one transaction: written (only those two
   * fields) when the item exists and has none yet, so two Macs never number one
   * item; false when it already had one (or is gone). The one item write that is
   * not whole-doc, so it never undoes an archive or a due change.
   */
  claimBriefingItemRefs(projectId: string, uid: string, refs: { ref: string; groupRef: string }): Promise<boolean>;
  /**
   * Give a written item its Desk references in one transaction that reads its
   * whole card: the card's number (else the next of `projects/<counterProject>.nextDesk`,
   * never below `atLeast`) and the place after the card's highest, so two writers
   * adding to one card at once never get the same reference and a new card takes
   * one number. Null, nothing used up, when the item has one already or isn't in
   * the store (its write is still queued). Absent: the caller works them out and
   * claims in steps (tests).
   */
  claimDeskRefs?(projectId: string, uid: string, card: DeskCardClaim): Promise<{ ref: string; groupRef: string } | null>;
  /** Newest first. */
  getBriefingRuns(projectId: string): Promise<BriefingRunDoc[]>;
  getBriefingRun(projectId: string, uid: string): Promise<BriefingRunDoc | null>;
  upsertBriefingRun(projectId: string, doc: BriefingRunDoc): Promise<void>;
  getDailyLog(projectId: string, date: string): Promise<DailyLogDoc | null>;
  /** Newest first. */
  getDailyLogs(projectId: string): Promise<DailyLogDoc[]>;
  upsertDailyLog(projectId: string, doc: DailyLogDoc): Promise<void>;
  /** Newest first, at most `limit` (default 200). */
  getMasterEvents(projectId: string, limit?: number): Promise<MasterEventDoc[]>;
  upsertMasterEvent(projectId: string, doc: MasterEventDoc): Promise<void>;
}

/** Daemon (Node) side. */
export interface SessionWriter {
  upsertSession(projectId: string, doc: SessionDoc): Promise<void>;
  upsertMany(projectId: string, docs: SessionDoc[]): Promise<void>; // batched (backfill)
  upsertWorkUnit(projectId: string, doc: WorkUnitDoc): Promise<void>;
  upsertProject(doc: LegacyProjectDoc): Promise<void>;
  markArchived(projectId: string, id: string): Promise<void>;
  // reminders: the daemon polls (getReminders) + writes back (upsert/delete).
  getReminders(projectId: string): Promise<ReminderDoc[]>;
  upsertReminder(projectId: string, doc: ReminderDoc): Promise<void>;
  deleteReminder(projectId: string, uid: string): Promise<void>;
  close?(): Promise<void>;
}

/** Board (UI) side. */
export interface SessionSource {
  getProject(projectId: string): Promise<LegacyProjectDoc | null>;
  getWorkUnits(projectId: string): Promise<WorkUnitDoc[]>;
  getSessions(projectId: string): Promise<SessionDoc[]>;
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
  /** Path-level access (the device backfill). Firestore and the in-memory fake only. */
  docDb(): DocDb;
  /** Offline mode (lib/db/outbox.ts): the write queue. Firestore only; the
   * daemon flushes it. */
  outbox?(): Outbox;
}

/** A document store by path (`workUnits/KAR-1`, `meta/settings`): what the
 * device store and the backfill are written against, so the in-memory fake
 * (lib/db/docdb.ts) runs the same code as Firestore. */
export interface DocDb {
  get(path: string): Promise<Record<string, unknown> | null>;
  /** A collection's docs; `fields` limits what is read (Firestore select); `where`: equality filters only here (no composite index). */
  list(coll: string, fields?: string[], where?: WatchWhere[]): Promise<Array<{ id: string; data: Record<string, unknown> }>>;
  /** Create unless it exists, directly (never queued): false when it did. */
  create(path: string, data: Record<string, unknown>): Promise<boolean>;
  /** Through the offline outbox where there is one; ≤ 500 ops form one batch. A
   * `merge` merges deep, its `replace` fields written whole (lib/db/merge.ts). */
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
  /** Read one doc and merge `fn(current)` into it (deep) atomically (no write when fn returns null).
   * Resolves to the merged doc, or null when nothing was written. Direct, never queued.
   * `siblings: true`: `fn` also gets the other docs of the same collection, read
   * in the same transaction (a uniqueness check across docs); `fn` may throw to refuse.
   * `read`: any other doc, read inside the same transaction (Firestore: before the
   * write, so a doc that appears meanwhile retries it); `fn` may then be async. */
  transact?(
    path: string,
    fn: (
      current: Record<string, unknown> | null,
      siblings: Array<{ id: string; data: Record<string, unknown> }>,
      read: (path: string) => Promise<Record<string, unknown> | null>,
    ) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
    opts?: { siblings?: boolean },
  ): Promise<Record<string, unknown> | null>;
  /**
   * Read one doc and apply the ops `fn(current)` returns in the same transaction (any docs, `merge` with
   * its `replace`, SERVER_TIME stamped, as `write` does): a check on the doc and the writes it allows
   * can't be split by another device's write. Direct, never queued: it throws offline and resolves
   * false (fn not called) while writes are off. Also false when `fn` returns no ops. `fn` runs again on
   * contention (Firestore), so it must only decide.
   */
  transactOps?(path: string, fn: (current: Record<string, unknown> | null) => StoreOp[] | null | Promise<StoreOp[] | null>): Promise<boolean>;
  /** Live changes of one doc (null while it does not exist); `onError` as for watch. */
  watchDoc?(path: string, onChange: (data: Record<string, unknown> | null) => void, onError?: (e: Error) => void): Unsubscribe;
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
