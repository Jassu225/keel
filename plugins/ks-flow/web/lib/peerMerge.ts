// lib/peerMerge.ts — how the board puts its own store and the linked devices
// together (docs/ks-flow-links-spec.md sections 2 and 8). Pure: the hooks run
// it in the browser, the server routes and the tests call it directly.
//
// Three rules shape what comes from where:
//   1. From its own store a device takes only its own rows: its cards, its
//      sessions, its own device record, its master events, the commands sent
//      to it. A row with no `deviceId` counts as its own.
//   2. The person-level lists (reminders and notes, Briefing items and runs,
//      daily logs) come from the store only on the master device. On every
//      other device they are the master's topics, from the link, with the
//      calls still waiting for the master laid over them.
//   3. Everything about another device comes from the link: its record, its
//      cards and sessions, its commands, its master events and backup runs.
// Components keep the lists they always had (`devices`, `workUnits`, …): the
// hooks call the merge functions below and hand on the result.
import type {
  BriefingItemDoc,
  BriefingRunDoc,
  DailyLogDoc,
  DeviceCommandDoc,
  DeviceDoc,
  DeviceStoreState,
  MasterEventDoc,
  ReminderDoc,
  SessionDoc,
  SettingsDoc,
  StoreChoice,
  StoreKind,
  StoreLeftView,
  StoreRecopyView,
  StoreMovingView,
  StoreSwitchView,
  WorkUnitDoc,
} from './types';
import { overlayQueued } from './personRows';
import { liveRows } from './tombstone';

/** The blocks of board-settings.json every linked device shares (src/lib/sharedsettings.ts). */
export const SHARED_BLOCKS = ['briefing', 'notes', 'reminders', 'gcsArchive', 'transcriptBackup'] as const;

/** The master device's topics that hold person-level data. */
export const PERSON_TOPICS = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'] as const;
export type PersonTopic = (typeof PERSON_TOPICS)[number];

/** Briefing: items archived within this many days still show (lib/useBriefing.ts WINDOW_DAYS). */
export const BRIEFING_WINDOW_DAYS = 60;

type Doc = Record<string, unknown>;

/** A linked device as Settings → Devices shows it (no token, no address secret). */
export interface PeerStateView {
  deviceId: string;
  name: string;
  /** Its door's address (where this device reaches it). */
  address: string;
  /** In links.json now (false: forgotten, or only a folder left). */
  linked: boolean;
  /** Its daemon answers, believed only while its last sign of life is recent. */
  online: boolean;
  /** Why it is not online, in a few words. */
  error: string | null;
  /** That device answered that this one is not linked there any more. */
  unlinked: boolean;
  /** When this device last heard from it. */
  seenAt: string | null;
  /** Forgotten here: its last copy is kept and its cards are removed cards. */
  forgotten: boolean;
  /** Its ks-flow release and data format (its device record, else its hello). */
  version: string | null;
  schemaVersion: number | null;
  /** 'them': it is on an older data format than this device; 'us': this device is. */
  needsUpdate: 'them' | 'us' | null;
  /** Calls waiting for it in this device's queue. */
  queued: number;
}

/** This device's door, from door.json. */
export interface DoorView {
  port: number;
  tailnetPort: number;
  address: string | null;
  published: boolean;
  error: string | null;
  updatedAt: string;
  /**
   * The daemon is running (its version-status.json is fresh) but door.json is
   * missing or has not been rewritten for a long while: it is an older ks-flow
   * than this board, and a restart brings the new one (lib/peersFeed.ts).
   */
  restart?: boolean;
}

/** Which line Settings → Devices shows about this Mac's door. */
export type DoorLineKind =
  /** The daemon runs an older ks-flow than this board (door.json missing or long unwritten): restart it. */
  | 'restart'
  /** No door.json and no sign of the daemon, and a Mac is linked: the daemon is not running. */
  | 'daemon'
  /** No Mac is linked: nothing to reach this Mac, so nothing is wrong (neutral), with or without a door.json yet. */
  | 'no-link'
  /** Linked, and other Macs reach this one at its address. */
  | 'reachable'
  /** Linked, but the address is not published on the tailnet yet (amber). */
  | 'unpublished'
  /** Linked, and the door has no address or did not open (amber). */
  | 'no-address';

/** The line for this Mac's door: amber only when a Mac IS linked and the door has a problem (or an older daemon needs a restart). */
export function doorLineKind(door: DoorView | null, linked: boolean): DoorLineKind {
  if (door?.restart) return 'restart';
  // With no link nothing needs the door, so a missing door.json (the daemon has not written it yet) is no reason to worry.
  if (!linked) return 'no-link';
  if (!door) return 'daemon';
  if (door.address && door.published) return 'reachable';
  return door.address ? 'unpublished' : 'no-address';
}

/** The sentence every place ends with that tells a person the master is neither this Mac nor linked (src/lib/master-device.ts). */
// ── the store chosen for every Mac (src/lib/store-choice.ts twins) ─────────────

/** A Google Cloud project id: 6 to 30 lower-case letters, digits and hyphens, starting with a letter. */
export const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** The shared store choice as a value, or null when it is not one. */
export function parseStoreChoice(v: unknown): StoreChoice | null {
  if (!isObj(v) || (v.kind !== 'pocketbase' && v.kind !== 'firestore') || typeof v.at !== 'string' || !v.at) return null;
  if (v.kind === 'firestore') {
    if (typeof v.project !== 'string' || !PROJECT_ID.test(v.project)) return null;
    return { kind: 'firestore', project: v.project, at: v.at };
  }
  return { kind: 'pocketbase', at: v.at };
}

export function storePlaceText(p: { kind: StoreKind; project?: string | null }): string {
  return p.kind === 'firestore' ? `Firestore${p.project ? ` (project ${p.project})` : ''}` : 'PocketBase';
}

/** The same store: the same kind and, on Firestore, the same project. */
function samePlace(a: { kind: StoreKind; project?: string | null }, b: { kind: StoreKind; project?: string | null }): boolean {
  return a.kind === b.kind && (a.kind === 'pocketbase' || (a.project ?? null) === (b.project ?? null));
}

const dayOf = (iso: string): string => (iso.length >= 10 ? iso.slice(0, 10) : iso);

/** One line under the Store control: what to show and whether it needs the person. */
export interface StoreLine {
  text: string;
  /** The Mac is not on the choice, its last move failed, or it is held on a store it left. */
  warn: boolean;
}

/**
 * One Mac's lines under the Store control. A Mac never moves by itself: when
 * its store is not the choice, the line says which command to run on it. For
 * this Mac also its last move (store-switch.json) and, when its daemon is held
 * on a store it left, that sentence. The record's `state` is not trusted (an
 * older daemon may send `switching` and the like): the kind and the project are
 * compared with the choice here.
 */
export function storeLines(o: {
  state: DeviceStoreState | null | undefined;
  choice: StoreChoice | null | undefined;
  here?: StoreSwitchView | null;
  left?: StoreLeftView | null;
  recopy?: StoreRecopyView | null;
  moving?: StoreMovingView | null;
}): StoreLine[] {
  const out: StoreLine[] = [];
  const s = o.state;
  // A store move's lock is there: that comes first, and nothing else is offered (it would be refused).
  if (o.moving) {
    const what = o.moving.from && o.moving.to ? ` from ${storePlaceText(o.moving.from)} to ${storePlaceText(o.moving.to)}` : '';
    out.push({ text: `a store move${what}${o.moving.at ? ` (started ${dayOf(o.moving.at)})` : ''}`, warn: true });
    out.push({ text: o.moving.sentence, warn: true });
    return out;
  }
  // Held on a store this Mac left: the store it started on (device.json, else its record), never "run --go"
  // (that is refused there; the left sentence below says the two ways out).
  const on = o.left ? (o.left.on ?? s ?? null) : null;
  if (o.left) out.push({ text: on ? `on ${storePlaceText(on)}, a store this Mac left on ${dayOf(o.left.at)}` : `on a store this Mac left on ${dayOf(o.left.at)}`, warn: true });
  else if (!s) out.push({ text: 'not known yet', warn: false });
  else if (!o.choice || samePlace(o.choice, s)) out.push({ text: `on ${storePlaceText(s)}`, warn: false });
  else out.push({ text: `on ${storePlaceText(s)}; the choice is ${storePlaceText(o.choice)}. Run on that Mac: ks-flow store-switch --go`, warn: true });
  if (o.left) out.push({ text: o.left.sentence || `This Mac started on a store it left on ${dayOf(o.left.at)}. Nothing is written.`, warn: true });
  if (o.recopy) out.push({ text: o.recopy.sentence || 'This Mac ran ks-flow 0.9 after its data was copied. Run: ks-flow port-store recopy', warn: true });
  const h = o.here;
  if (h?.state === 'done') out.push({ text: `last move: to ${storePlaceText(h.to)}, moved on ${dayOf(h.doneAt ?? h.at)}`, warn: false });
  else if (h?.state === 'failed') out.push({ text: `last move to ${storePlaceText(h.to)} failed and was undone: ${h.error ?? 'no reason recorded'}`, warn: true });
  else if (h?.state === 'undone') out.push({ text: `last move to ${storePlaceText(h.to)} was undone${h.error ? `: ${h.error}` : ''}`, warn: false });
  else if (h?.state === 'moving') out.push({ text: `a move to ${storePlaceText(h.to)} stopped half way. Run on this Mac, in a terminal: ks-flow store-switch --back`, warn: true });
  return out;
}

/** What the person-level pages show, and their writes answer, while this Mac takes the rows over as the new master (src/lib/master-takeover.ts twin). */
export function takingOverSentence(name: string): string {
  return `Taking over the notes and Briefing from ${name}…`;
}

export const MASTER_UNREACHABLE_HINT = 'Choose this Mac as the master in Settings → Devices, or link the two Macs (ks-flow link --offer).';

/**
 * The shared settings name a master device that is neither this one nor linked
 * with it (a forgotten device is still known): `states` has one entry per
 * linked or forgotten device (src/lib/master-device.ts masterUnreachable).
 */
export function masterUnreachable(master: string | null | undefined, self: string, states: readonly Pick<PeerStateView, 'deviceId'>[]): boolean {
  if (!master || master === self) return false;
  return !states.some((s) => s.deviceId === master);
}

/** What GET /api/peers/live sends, as the hooks keep it. */
export interface PeersData {
  /** True once the feed sent everything once. */
  ready: boolean;
  states: PeerStateView[];
  devices: DeviceDoc[];
  cards: WorkUnitDoc[];
  sessions: SessionDoc[];
  commands: DeviceCommandDoc[];
  masterEvents: MasterEventDoc[];
  backupRuns: Doc[];
  reminders: ReminderDoc[];
  briefingItems: BriefingItemDoc[];
  briefingRuns: BriefingRunDoc[];
  dailyLogs: DailyLogDoc[];
  /** board-settings.json's view: the shared blocks and the master device. Null until the feed sent it. */
  settings: SettingsDoc | null;
  door: DoorView | null;
}

export const EMPTY_PEERS: PeersData = {
  ready: false,
  states: [],
  devices: [],
  cards: [],
  sessions: [],
  commands: [],
  masterEvents: [],
  backupRuns: [],
  reminders: [],
  briefingItems: [],
  briefingRuns: [],
  dailyLogs: [],
  settings: null,
  door: null,
};

// ── the feed, as the hook keeps it ──────────────────────────────────────────

/** Feed key → PeersData field (the one-doc keys are handled apart). */
const LISTS: Record<string, keyof PeersData> = {
  states: 'states',
  device: 'devices',
  cards: 'cards',
  sessions: 'sessions',
  commands: 'commands',
  masterEvents: 'masterEvents',
  backupRuns: 'backupRuns',
  reminders: 'reminders',
  briefingItems: 'briefingItems',
  briefingRuns: 'briefingRuns',
  dailyLogs: 'dailyLogs',
};

/** One feed event applied to what lib/usePeers.ts holds. */
export function applyPeersSnap(prev: PeersData, key: string, docs: unknown[]): PeersData {
  if (key === 'settings') return { ...prev, settings: (docs[0] as SettingsDoc | undefined) ?? null };
  if (key === 'door') return { ...prev, door: (docs[0] as DoorView | undefined) ?? null };
  const field = LISTS[key];
  return field ? { ...prev, [field]: docs } : prev;
}

// ── rule 1: own rows ──────────────────────────────────────────────────────────

/** A store row is this device's: its `deviceId` is this device, or it has none. */
export function isOwnRow(row: { deviceId?: unknown } | null | undefined, self: string): boolean {
  if (!row) return false;
  return row.deviceId === undefined || row.deviceId === null || row.deviceId === '' || row.deviceId === self;
}

/** Only this device's rows, each stamped with this device's id when it had none. */
export function ownRows<T extends { deviceId?: string }>(rows: T[], self: string): T[] {
  const out: T[] = [];
  for (const r of rows) {
    if (!isOwnRow(r, self)) continue;
    out.push(r.deviceId ? r : { ...r, deviceId: self });
  }
  return out;
}

/** The commands sent to this device (rule 1 for `deviceCommands`). */
export function ownCommands(rows: DeviceCommandDoc[], self: string): DeviceCommandDoc[] {
  return rows.filter((c) => !!c && c.to === self);
}

// ── the shared settings ───────────────────────────────────────────────────────

const isObj = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * board-settings.json as the board's `settings`: the five shared blocks, their
 * save time, and the master device. With no master in the file this device is
 * its own (a device alone holds its own person-level data).
 */
export function settingsView(raw: Doc, self: string): SettingsDoc {
  const out: SettingsDoc = {
    masterDeviceId: typeof raw.masterDeviceId === 'string' && raw.masterDeviceId ? raw.masterDeviceId : self,
    masterAt: typeof raw.masterAt === 'string' ? raw.masterAt : null,
    sharedUpdatedAt: typeof raw.sharedUpdatedAt === 'string' ? raw.sharedUpdatedAt : null,
  };
  const store = parseStoreChoice(raw.store);
  if (store) out.store = store;
  for (const k of SHARED_BLOCKS) if (isObj(raw[k])) out[k] = raw[k] as Record<string, unknown>;
  return out;
}

/** Is this device the master? Null while the settings are not known yet. */
export function isSelfMaster(settings: Pick<SettingsDoc, 'masterDeviceId'> | null | undefined, self: string): boolean | null {
  if (!settings) return null;
  return !settings.masterDeviceId || settings.masterDeviceId === self;
}

// ── the queue overlay ─────────────────────────────────────────────────────────

/** A call waiting in peer-outbox/<device>/ (lib/peers.ts QueuedCall, as the feed passes it). */
export interface QueuedCallView {
  op: string;
  args: Doc;
  createdAt: string;
}

/**
 * Lay the `person.write` calls still waiting for the master over its last copy
 * of one topic, in queue order, each by the rule the master applies (lib/personRows.ts
 * applyWrite: field by field, each field by its time; a call with no times at the
 * time its queue entry was made): a write the master would drop changes nothing here
 * either. `keep` re-checks the topic's filter (an archived item may fall out of the
 * Briefing window). What the person changed while the master Mac sleeps shows
 * at once on the Mac that made the change.
 */
export function overlayPersonWrites<T extends Doc>(
  docs: T[],
  queue: QueuedCallView[],
  coll: string,
  idField = 'uid',
  keep: (d: T) => boolean = () => true,
  nowMs: number = Date.now(),
): T[] {
  const relevant = queue.filter((q) => q.op === 'person.write' && q.args?.coll === coll && typeof q.args.id === 'string');
  // A hidden row (deleted, or not created yet: lib/tombstone.ts) is never shown, nor a field that is not valid; with none and nothing waiting, the same list.
  if (relevant.length === 0) {
    const live = liveRows(docs);
    return live.length === docs.length && live.every((d, i) => d === docs[i]) ? docs : live;
  }
  if (coll !== 'reminders' && coll !== 'briefingItems') return liveRows(docs).filter(keep);
  return overlayQueued(docs, relevant, coll, idField, nowMs).filter(keep);
}

/** The commands this device posted to a device that is away: shown as waiting. */
export function queuedCommands(queue: QueuedCallView[]): DeviceCommandDoc[] {
  const out: DeviceCommandDoc[] = [];
  for (const q of queue) {
    if (q.op !== 'command.post' || !isObj(q.args.doc)) continue;
    const doc = q.args.doc as unknown as DeviceCommandDoc;
    if (typeof doc.uid !== 'string') continue;
    out.push({ ...doc, status: 'queued', message: doc.message ?? 'waiting until that device is back' });
  }
  return out;
}

/** The Briefing window's filter: open items, and those archived in the last 60 days. */
export function briefingKeep(now: number = Date.now()): (d: BriefingItemDoc) => boolean {
  const since = new Date(now - BRIEFING_WINDOW_DAYS * 86_400_000).toISOString();
  return (d) => d.status === 'open' || (typeof d.archivedAt === 'string' && d.archivedAt >= since);
}

// ── merges ────────────────────────────────────────────────────────────────────

/** `own` first, then those of `other` whose id is not in `own`. */
function union<T>(own: T[], other: T[], idOf: (d: T) => string): T[] {
  const seen = new Set(own.map(idOf));
  const out = [...own];
  for (const d of other) {
    const id = idOf(d);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(d);
  }
  return out;
}

/** This device's own record, then every linked device's (forgotten ones included). */
export function mergeDevices(own: DeviceDoc[], peers: DeviceDoc[], self: string): DeviceDoc[] {
  const mine = own.filter((d) => d && d.deviceId === self);
  return union(mine.slice(0, 1), peers.filter((d) => d && d.deviceId !== self), (d) => d.deviceId);
}

export interface BoardParts {
  devices: DeviceDoc[];
  workUnits: WorkUnitDoc[];
  sessions: SessionDoc[];
  reminders: ReminderDoc[];
}

/**
 * The board's lists: own rows plus the linked devices' (own wins when a card
 * is in both, as while it moves between devices); the reminders are the
 * master's (own on the master device, the link's elsewhere).
 */
export function mergeBoard(own: BoardParts, peers: PeersData, self: string): BoardParts & { settings: SettingsDoc | null } {
  const master = isSelfMaster(peers.settings, self);
  return {
    devices: mergeDevices(own.devices, peers.devices, self),
    workUnits: union(ownRows(own.workUnits, self), peers.cards, (u) => u.unitId),
    sessions: union(ownRows(own.sessions, self), peers.sessions, (s) => s.sessionId),
    // Unknown master (the feed not in yet): what this device's store gave, which is empty unless it is the master.
    // A deleted reminder (a tombstone) is never shown.
    reminders: liveRows(master === false ? peers.reminders : own.reminders),
    settings: peers.settings,
  };
}

export interface BriefingParts {
  items: BriefingItemDoc[];
  runs: BriefingRunDoc[];
  dailyLogs: DailyLogDoc[];
}

const byStartedDesc = (a: BriefingRunDoc, b: BriefingRunDoc): number => (b.startedAt ?? '').localeCompare(a.startedAt ?? '');

/** The Briefing lists: this device's store on the master device, the master's topics elsewhere. */
export function mergeBriefing(own: BriefingParts, peers: PeersData, self: string): BriefingParts {
  // A deleted item (a tombstone) is never shown.
  if (isSelfMaster(peers.settings, self) !== false) return { ...own, items: liveRows(own.items) };
  return {
    items: liveRows(peers.briefingItems),
    runs: [...peers.briefingRuns].sort(byStartedDesc),
    dailyLogs: peers.dailyLogs,
  };
}

export interface ActivityParts {
  masterEvents: MasterEventDoc[];
  deviceCommands: DeviceCommandDoc[];
}

/** The Activity Log and Commands lists: own rows plus every linked device's, newest first. */
export function mergeActivity(own: ActivityParts, peers: PeersData, self: string): ActivityParts {
  const masterEvents = union(ownRows(own.masterEvents, self), peers.masterEvents, (e) => e.uid).sort((a, b) =>
    (b.at ?? '').localeCompare(a.at ?? ''),
  );
  const deviceCommands = union(ownCommands(own.deviceCommands, self), peers.commands, (c) => c.uid).sort((a, b) =>
    (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
  );
  return { masterEvents, deviceCommands };
}

// ── versions ──────────────────────────────────────────────────────────────────

/** Numeric semver compare, enough to pick the newest release (lib/versioning.ts has the full rules). */
function semverLess(a: string, b: string): boolean {
  const pa = /^v?(\d+)\.(\d+)\.(\d+)/.exec(a);
  const pb = /^v?(\d+)\.(\d+)\.(\d+)/.exec(b);
  if (!pa || !pb) return !pa && !!pb;
  for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]);
  return false;
}

/**
 * The newest ks-flow release and data format among the devices (no shared
 * document holds them any more: each device's record carries its own). A dev
 * build does not count for the release, as it never raised the old shared one.
 */
export function newestVersions(devices: Pick<DeviceDoc, 'daemonVersion' | 'schemaVersion' | 'devBuild' | 'forgotten'>[]): {
  version: string | null;
  schemaVersion: number | null;
} {
  let version: string | null = null;
  let schemaVersion: number | null = null;
  for (const d of devices) {
    if (!d || d.forgotten) continue;
    if (!d.devBuild && d.daemonVersion && /^v?\d+\.\d+\.\d+/.test(d.daemonVersion) && (!version || semverLess(version, d.daemonVersion))) {
      version = d.daemonVersion;
    }
    if (typeof d.schemaVersion === 'number' && (schemaVersion === null || d.schemaVersion > schemaVersion)) schemaVersion = d.schemaVersion;
  }
  return { version, schemaVersion };
}

/** 'them' when the other device is on an older data format, 'us' when this one is. */
export function needsUpdate(theirs: number | null | undefined, ours: number | null | undefined): 'them' | 'us' | null {
  if (typeof theirs !== 'number' || typeof ours !== 'number') return null;
  return theirs < ours ? 'them' : theirs > ours ? 'us' : null;
}
