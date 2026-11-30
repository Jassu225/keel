// lib/port-store.ts — `ks-flow port-store export | import | unmark`: move the
// rows of a store into another store, as a folder of JSON files (the "bundle").
// docs/ks-flow-links-spec.md sections 10, 13 and 14.
//
// On Firestore each device works in its own part of the database
// (`ksFlowDevices/<deviceId>/…`, lib/db/rooted.ts). `export` without --own
// reads the flat layout at the database root (the shared data ks-flow 0.9
// wrote); `export --own` reads this device's part; `import` writes this
// device's part. The first start of a daemon on Firestore runs the same two
// steps in memory (lib/first-copy.ts). `unmark` lowers the flat layout's data
// format back to 1, the way back for a Mac still on 0.9.
//
//   export  reads a store (the whole of it, or with --own only this device's
//           rows and, on the master device, the person-level rows) and writes
//           the bundle. It never changes the store it reads.
//   import  takes this device's file (and the person-level file on the master
//           device, and the Slack names) out of a bundle and writes the rows into
//           the store this device is set up to use, through the provider's own
//           interfaces, so PocketBase and Firestore both work. It is a dry run
//           unless --write.
//
// The bundle (every file `{ v: 1, … }`, written with mode 0600 in a 0700 folder
// because it holds the person's notes and Briefing texts):
//   manifest.json            what is in it, counts per file, where it came from
//   device-<deviceId>.json   that device's record and rows
//   person.json              reminders, briefingItems, briefingRuns, dailyLogs
//   settings.json            the five shared blocks, sharedUpdatedAt, master device
//   slack_names.json         the Slack id → name cache
// Rows are sorted by id and keys by name, so two exports of the same store are
// byte-equal apart from `exportedAt` in the manifest.
//
// The logic is pure over a DbProvider (the tests run it on the memory
// provider); src/port-store.ts opens the real store and the real folders.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DbProvider, DeviceCommandDoc, DeviceDoc, SettingsDoc } from './db/types.js';
import { readBoardSettings, SHARED_BLOCKS, settingsTopicDoc, writeBoardSettings } from './sharedsettings.js';
import type { CliResult } from './link-cli.js';
import { writeJsonAtomic } from './peer/layout.js';
import { markFlatNow, PORT_PATH, readPort, unmarkFlat } from './first-copy.js';
import { aheadOfClock, countWithDeleted, isDeleted, mergeRow, mergeWins, pendingRow, withPending, type PersonRow } from './person-rows.js';
import { withPersonLock } from './person-lock.js';

type Json = Record<string, unknown>;
type Row = Record<string, unknown>;

export const BUNDLE_VERSION = 1;
export const MANIFEST_FILE = 'manifest.json';
export const PERSON_FILE = 'person.json';
export const SETTINGS_FILE = 'settings.json';
export const SLACK_FILE = 'slack_names.json';

/** The collections whose rows belong to one device (each row names its device: `deviceId`, for commands `to`). */
export const DEVICE_COLLECTIONS = ['workUnits', 'sessions', 'backupUnits', 'backupRuns', 'masterEvents', 'deviceCommands'] as const;
/** The collections that belong to the person: the master device holds them. */
export const PERSON_COLLECTIONS = ['reminders', 'briefingItems', 'briefingRuns', 'dailyLogs'] as const;
export type DeviceColl = (typeof DEVICE_COLLECTIONS)[number];
export type PersonColl = (typeof PERSON_COLLECTIONS)[number];
type Coll = DeviceColl | PersonColl;

const ID_FIELD: Record<Coll, string> = {
  workUnits: 'unitId',
  sessions: 'sessionId',
  backupUnits: 'uid',
  backupRuns: 'uid',
  masterEvents: 'uid',
  deviceCommands: 'uid',
  reminders: 'uid',
  briefingItems: 'uid',
  briefingRuns: 'uid',
  dailyLogs: 'uid',
};

/** Words for a person, in the printed lines. */
const LABEL: Record<Coll | 'slack', string> = {
  workUnits: 'cards',
  sessions: 'sessions',
  backupUnits: 'backup units',
  backupRuns: 'backup runs',
  masterEvents: 'master events',
  deviceCommands: 'commands',
  reminders: 'reminders and notes',
  briefingItems: 'briefing items',
  briefingRuns: 'briefing runs',
  dailyLogs: 'daily logs',
  slack: 'Slack names',
};

/** Singular words, for "1 card". */
const ONE: Record<Coll | 'slack', string> = {
  workUnits: 'card',
  sessions: 'session',
  backupUnits: 'backup unit',
  backupRuns: 'backup run',
  masterEvents: 'master event',
  deviceCommands: 'command',
  reminders: 'reminder or note',
  briefingItems: 'briefing item',
  briefingRuns: 'briefing run',
  dailyLogs: 'daily log',
  slack: 'Slack name',
};

const rowId = (c: Coll, r: Row): string => String(r[ID_FIELD[c]]);
/** The field that says which device a row belongs to. */
const ownerField = (c: DeviceColl): string => (c === 'deviceCommands' ? 'to' : 'deviceId');
const ownerOf = (c: DeviceColl, r: Row): string | null => {
  const v = r[ownerField(c)];
  return typeof v === 'string' && v ? v : null;
};

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A stored time as a time (ms), or null when it is none or cannot be read.
 * Times are compared as times, never as text: `2026-11-30T10:00:00+05:30` is
 * before `2026-11-30T05:00:00Z`.
 */
export function timeMs(v: unknown): number | null {
  if (typeof v !== 'string' || !v) return null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

/** `a` is a later time than `b` (both must be readable times). */
const laterThan = (a: unknown, b: unknown): boolean => {
  const x = timeMs(a);
  const y = timeMs(b);
  return x !== null && y !== null && x > y;
};

// ── stable JSON ─────────────────────────────────────────────────────────────

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (isObj(v)) {
    const out: Json = {};
    for (const k of Object.keys(v).sort(cmp)) if (v[k] !== undefined) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

/** JSON with keys sorted at every level, two-space indent, a final newline: the same value always gives the same bytes. */
export function stableJson(v: unknown): string {
  return `${JSON.stringify(sortKeys(v), null, 2)}\n`;
}

/** A row as the store would hand it back: no undefined fields, keys sorted. */
function norm(r: Row): Row {
  return JSON.parse(stableJson(r)) as Row;
}

// ── which store ─────────────────────────────────────────────────────────────

/**
 * What identifies a store, recorded in the manifest (`from`) and compared on
 * import so a bundle is never written back into the store it came from.
 *   firestore   project, mode and the path prefix (`root`): '' for the flat
 *               layout at the database root, `<firestore_root>/<deviceId>` for
 *               a device's part
 *   pocketbase  server URL, data folder, the Mac (two Macs have the same URL and
 *               folder names, and are two stores) and the project key
 *   memory      an id (tests)
 */
export type StoreIdentity = { provider: string } & Record<string, string | null | undefined>;

export function storeIdentity(
  cfg: { dbProvider: string; firestoreMode?: string; gcpProjectId?: string; pocketbaseUrl?: string; firestoreRoot?: string },
  o: { deviceId: string; projectId: string | null; pocketbaseDir?: string; root?: string; emulatorHost?: string; layout?: 'part' | 'flat' },
): StoreIdentity {
  if (cfg.dbProvider === 'firestore') {
    const cloud = cfg.firestoreMode === 'cloud';
    const root = o.root ?? (o.layout === 'flat' || !cfg.firestoreRoot ? '' : `${cfg.firestoreRoot}/${o.deviceId}`);
    return {
      provider: 'firestore',
      project: cfg.gcpProjectId ?? null,
      mode: cloud ? 'cloud' : 'emulator',
      root,
      ...(cloud ? {} : { host: o.emulatorHost ?? '127.0.0.1:8080' }),
    };
  }
  if (cfg.dbProvider === 'pocketbase') {
    return { provider: 'pocketbase', url: cfg.pocketbaseUrl ?? null, dataDir: o.pocketbaseDir ?? null, device: o.deviceId, project: o.projectId };
  }
  return { provider: cfg.dbProvider };
}

export function sameStore(a: StoreIdentity, b: StoreIdentity): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? null) !== (b[k] ?? null)) return false;
  return true;
}

/** A store in words: "firestore, project ks-flow" / "pocketbase at http://…". */
export function describeStore(i: StoreIdentity): string {
  if (i.provider === 'firestore') return `firestore, project ${i.project ?? '?'}${i.mode === 'emulator' ? ' (emulator)' : ''}${i.root ? `, part ${i.root}` : ', the flat layout'}`;
  if (i.provider === 'pocketbase') return `pocketbase at ${i.url ?? '?'}`;
  return i.provider;
}

// ── the bundle ──────────────────────────────────────────────────────────────

export type Counts = Record<string, number>;

export interface Manifest {
  v: 1;
  exportedAt: string;
  /** The device that ran the export. */
  exportedBy: string;
  /** Only this device's rows (and, on the master device, the person-level rows). */
  own: boolean;
  from: StoreIdentity;
  schemaVersion: number;
  masterDeviceId: string | null;
  devices: Array<{ deviceId: string; name: string | null; label: string | null; file: string; counts: Counts }>;
  /** Rows that had no device: they went into the file of `to`; `left` counts those left out (an own export by a device that does not take them). */
  orphans: { to: string; counts: Counts; left?: Counts };
  /** Counts of what each file holds. */
  files: Record<string, Counts>;
  /** Counts over the whole bundle (every row of a collection, a person's deleted one — a tombstone — included). */
  counts: Counts;
  /** The person-level tombstones among `files['person.json']`, per collection (a part of its counts: the live rows are the rest). Absent in a bundle made before it, and in one with no person file. */
  deleted?: Counts;
}

export interface Bundle {
  manifest: Manifest;
  /** File name → its content (a JSON value). The manifest is not in here. */
  files: Record<string, unknown>;
}

/** The file name of a device's file: safe whatever the id holds. */
export function deviceFileName(deviceId: string): string {
  return `device-${deviceId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

export interface ExportOptions {
  provider: DbProvider;
  projectId: string;
  /** This device's id. */
  self: string;
  /** Only this device's rows (and the person-level rows when it is the master). */
  own: boolean;
  /** Where rows with no device go (default: this device). */
  orphansTo?: string;
  /**
   * With `own`: whether rows with no device are taken (default true: a store
   * that was always this device's, like a PocketBase store). The first copy
   * from the flat layout takes them on the master device only.
   */
  takeOrphans?: boolean;
  /** This device's board-settings.json, parsed: the live shared settings and master device. */
  boardSettings: Json;
  from: StoreIdentity;
  schemaVersion: number;
  now?: Date;
}

const zeroCounts = (): Counts => Object.fromEntries([...DEVICE_COLLECTIONS, 'record'].map((c) => [c, 0]));
const sumInto = (into: Counts, from: Counts): void => {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v;
};

/** The shared settings as the bundle keeps them: the newer save of this device's file and the store's meta/settings, the master device from the file first. */
export function bundleSettings(file: Json, store: SettingsDoc | null): Json {
  const fileAt = typeof file.sharedUpdatedAt === 'string' ? file.sharedUpdatedAt : '';
  const storeAt = typeof store?.sharedUpdatedAt === 'string' ? store.sharedUpdatedAt : '';
  const useStore = !!store && timeMs(storeAt) !== null && (timeMs(fileAt) === null || laterThan(storeAt, fileAt));
  const blocks: Json = useStore ? { ...(store as unknown as Json) } : { ...file };
  const fileMaster = typeof file.masterDeviceId === 'string' && file.masterDeviceId ? file.masterDeviceId : null;
  const out: Json = { ...blocks };
  out.sharedUpdatedAt = useStore ? storeAt : fileAt;
  // The file is the live truth since the links (the store's copy is only what was there before); the store's is the fallback.
  out.masterDeviceId = fileMaster ?? (typeof store?.masterDeviceId === 'string' && store.masterDeviceId ? store.masterDeviceId : null);
  out.masterAt = fileMaster && typeof file.masterAt === 'string' ? file.masterAt : null;
  return settingsTopicDoc(out) as unknown as Json;
}

/** Every row of the four person-level collections a store holds (all of them, whatever their age). */
export async function readPersonRows(p: DbProvider, projectId: string): Promise<Record<PersonColl, Row[]>> {
  const br = p.briefing();
  return {
    reminders: (await p.writer().getReminders(projectId)) as unknown as Row[],
    briefingItems: (await br.getBriefingItems(projectId)) as unknown as Row[],
    briefingRuns: (await br.getBriefingRuns(projectId)) as unknown as Row[],
    dailyLogs: (await br.getDailyLogs(projectId)) as unknown as Row[],
  };
}

/** The bundle's person.json from the rows: sorted by id, and its counts. */
export function personFile(all: Record<PersonColl, Row[]>): { file: Json; counts: Counts; deleted: Counts } {
  const file: Json = { v: BUNDLE_VERSION };
  const counts: Counts = {};
  const deleted: Counts = {};
  for (const c of PERSON_COLLECTIONS) {
    const rows = all[c] ?? [];
    file[c] = rows.map(norm).sort((x, y) => cmp(rowId(c, x), rowId(c, y)));
    counts[c] = rows.length;
    deleted[c] = rows.filter(isDeleted).length;
  }
  return { file, counts, deleted };
}

export async function exportStore(o: ExportOptions): Promise<Bundle> {
  const P = o.projectId;
  const p = o.provider;
  const filter = o.own ? o.self : undefined;
  const devs = p.devices();
  const src = p.source();
  const bk = p.backups();
  const br = p.briefing();

  const rows: Record<DeviceColl, Row[]> = {
    workUnits: (await src.getWorkUnits(P, filter)) as unknown as Row[],
    // The daemon writes only sessions that are in the project, so this read is every row it ever wrote.
    sessions: (await src.getSessions(P, filter)) as unknown as Row[],
    backupUnits: (await bk.getBackupUnits(P, filter)) as unknown as Row[],
    backupRuns: (await bk.getBackupRuns(P, filter)) as unknown as Row[],
    masterEvents: (await br.getAllMasterEvents(P, filter)) as unknown as Row[],
    deviceCommands: (o.own ? await devs.getDeviceCommands(o.self) : await devs.getAllDeviceCommands()) as unknown as Row[],
  };
  const takeOrphans = !o.own || o.takeOrphans !== false;
  // An own read finds a command by `to`; one with no `to` at all is an orphan like any other.
  if (o.own && takeOrphans) rows.deviceCommands.push(...((await devs.getAllDeviceCommands()).filter((c) => !c.to) as unknown as Row[]));
  const records: DeviceDoc[] = o.own ? ([await devs.getDevice(o.self)].filter(Boolean) as DeviceDoc[]) : await devs.getDevices();
  const settingsDoc = bundleSettings(o.boardSettings, await devs.getSettings());
  const masterDeviceId = typeof settingsDoc.masterDeviceId === 'string' ? settingsDoc.masterDeviceId : null;
  const withPerson = !o.own || masterDeviceId === o.self;

  // One bucket per device: rows by owner; a row with no owner goes to `orphansTo`.
  const orphansTo = o.orphansTo ?? o.self;
  type Bucket = { record: DeviceDoc | null; rows: Record<DeviceColl, Row[]> };
  const empty = (): Record<DeviceColl, Row[]> => Object.fromEntries(DEVICE_COLLECTIONS.map((c) => [c, [] as Row[]])) as Record<DeviceColl, Row[]>;
  const buckets = new Map<string, Bucket>();
  const bucket = (id: string): Bucket => {
    let b = buckets.get(id);
    if (!b) buckets.set(id, (b = { record: null, rows: empty() }));
    return b;
  };
  for (const r of records) bucket(r.deviceId).record = r;
  if (o.own) bucket(o.self);
  const orphanCounts = zeroCounts();
  const orphansLeft = zeroCounts();
  for (const c of DEVICE_COLLECTIONS) {
    for (const r of rows[c]) {
      const owner = ownerOf(c, r);
      if (!owner && !takeOrphans) {
        orphansLeft[c]++;
        continue;
      }
      if (!owner) orphanCounts[c]++;
      bucket(owner ?? orphansTo).rows[c].push(r);
    }
  }

  const files: Record<string, unknown> = {};
  const fileCounts: Record<string, Counts> = {};
  const total = zeroCounts();
  const devices: Manifest['devices'] = [];
  for (const id of [...buckets.keys()].sort(cmp)) {
    const b = buckets.get(id)!;
    const file: Json = { v: BUNDLE_VERSION, deviceId: id, record: b.record ? norm(b.record as unknown as Row) : null };
    const counts = zeroCounts();
    counts.record = b.record ? 1 : 0;
    for (const c of DEVICE_COLLECTIONS) {
      file[c] = b.rows[c].map(norm).sort((x, y) => cmp(rowId(c, x), rowId(c, y)));
      counts[c] = b.rows[c].length;
    }
    const name = deviceFileName(id);
    files[name] = file;
    fileCounts[name] = counts;
    sumInto(total, counts);
    devices.push({ deviceId: id, name: b.record?.name ?? b.record?.defaultName ?? null, label: b.record?.label ?? null, file: name, counts });
  }

  let personDeleted: Counts | undefined;
  if (withPerson) {
    const { file, counts, deleted } = personFile(await readPersonRows(p, P));
    files[PERSON_FILE] = file;
    fileCounts[PERSON_FILE] = counts;
    personDeleted = deleted;
    sumInto(total, counts);
  }

  files[SETTINGS_FILE] = { v: BUNDLE_VERSION, ...settingsDoc };
  fileCounts[SETTINGS_FILE] = { blocks: SHARED_BLOCKS.filter((k) => isObj(settingsDoc[k])).length };
  const names = await p.slackNames().getSlackNames();
  files[SLACK_FILE] = { v: BUNDLE_VERSION, names: Object.fromEntries(Object.entries(names).sort(([a], [b]) => cmp(a, b))) };
  fileCounts[SLACK_FILE] = { names: Object.keys(names).length };
  total.slackNames = Object.keys(names).length;

  const manifest: Manifest = {
    v: BUNDLE_VERSION,
    exportedAt: (o.now ?? new Date()).toISOString(),
    exportedBy: o.self,
    own: o.own,
    from: o.from,
    schemaVersion: o.schemaVersion,
    masterDeviceId,
    devices,
    orphans: { to: orphansTo, counts: orphanCounts, ...(takeOrphans ? {} : { left: orphansLeft }) },
    files: fileCounts,
    counts: total,
    ...(personDeleted ? { deleted: personDeleted } : {}),
  };
  return { manifest, files };
}

/**
 * Write the bundle into a new folder (mode 0700, files 0600). The manifest goes
 * last: a folder with a manifest is a complete bundle. Refuses a folder that
 * already holds something. Returns the file names, manifest last.
 */
export function writeBundle(dir: string, b: Bundle): string[] {
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`the folder ${dir} is not empty: name a new folder with --out`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const put = (name: string, v: unknown): void => {
    const path = join(dir, name);
    writeFileSync(path, stableJson(v), { mode: 0o600 });
    chmodSync(path, 0o600);
  };
  const names = Object.keys(b.files).sort(cmp);
  for (const n of names) put(n, b.files[n]);
  put(MANIFEST_FILE, b.manifest);
  return [...names, MANIFEST_FILE];
}

/** A bundle in memory, read the way `readBundle` reads a folder (only the files the manifest names). */
export function bundleReader(b: Bundle): { manifest: Manifest; read: (file: string) => Json | null } {
  const known = new Set(Object.keys(b.manifest.files ?? {}));
  return {
    manifest: b.manifest,
    read: (file) => {
      if (!known.has(file)) return null;
      const v = b.files[file];
      return isObj(v) ? (JSON.parse(JSON.stringify(v)) as Json) : null;
    },
  };
}

/** A bundle folder read back: the manifest and a reader for each file. Throws a sentence when it is not a bundle. */
export function readBundle(dir: string): { manifest: Manifest; read: (file: string) => Json | null } {
  const mpath = join(dir, MANIFEST_FILE);
  if (!existsSync(mpath)) throw new Error(`${dir} is not a bundle: there is no ${MANIFEST_FILE} in it (an export that did not finish has none)`);
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(mpath, 'utf8')) as Manifest;
  } catch {
    throw new Error(`${mpath} is not valid JSON`);
  }
  if (!isObj(manifest) || manifest.v !== BUNDLE_VERSION) throw new Error(`this bundle is version ${String((manifest as unknown as Json)?.v)}; this ks-flow reads version ${BUNDLE_VERSION}. Update ks-flow (ks-setup update).`);
  const known = new Set(Object.keys(manifest.files ?? {}));
  const read = (file: string): Json | null => {
    // Only the files the manifest names: never a path built from other input.
    if (!known.has(file)) return null;
    try {
      const j = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      return isObj(j) ? j : null;
    } catch {
      throw new Error(`${join(dir, file)} is missing or not valid JSON`);
    }
  };
  return { manifest, read };
}

// ── export: text ────────────────────────────────────────────────────────────

/** "3 reminders or notes"; with tombstones among them (a person's deleted rows): "3 (1 live, 2 deleted) reminders or notes". */
const plural = (n: number, c: Coll | 'slack', deleted = 0): string => `${countWithDeleted(n, deleted)} ${n === 1 ? ONE[c] : LABEL[c]}`;
const countText = (counts: Counts, colls: ReadonlyArray<Coll>, deleted?: Counts): string => colls.map((c) => plural(counts[c] ?? 0, c, deleted?.[c] ?? 0)).join(', ');

export function exportLines(b: Bundle, dir: string, from: StoreIdentity, flat = false): string[] {
  const m = b.manifest;
  const out = flat
    ? [`Read the flat layout of the Firestore database: the old shared data ks-flow 0.9 wrote, not this device's part (${describeStore(from)}).`]
    : [`Exported ${m.own ? 'this device only' : 'the whole store'}: ${describeStore(from)}.`];
  for (const d of m.devices) {
    const who = `${d.name ?? 'no record'}${d.label ? ` (${d.label})` : ''}`;
    out.push(`  ${d.file}  ${who}: ${countText(d.counts, DEVICE_COLLECTIONS)}${d.counts.record ? '' : ' (no device record)'}`);
  }
  if (m.files[PERSON_FILE]) out.push(`  ${PERSON_FILE}  ${countText(m.files[PERSON_FILE], PERSON_COLLECTIONS, m.deleted)}`);
  else out.push(`  ${PERSON_FILE}  not written: this device is not the master device${m.masterDeviceId ? ` (it is ${m.masterDeviceId})` : ''}`);
  out.push(`  ${SETTINGS_FILE}  ${m.files[SETTINGS_FILE].blocks} of 5 settings blocks; master device ${m.masterDeviceId ?? 'not known'}`);
  out.push(`  ${SLACK_FILE}  ${plural(m.files[SLACK_FILE].names, 'slack')}`);
  out.push(`  ${MANIFEST_FILE}  the counts above, and where the rows came from`);
  const orphans = Object.values(m.orphans.counts).reduce((a, n) => a + n, 0);
  if (orphans) out.push(`${orphans} row(s) had no device. They went to ${m.orphans.to}.`);
  out.push(`Written to ${dir}`);
  out.push('Only you can read this folder: it holds your notes and Briefing texts. Carry it to the other Mac yourself and do not share it.');
  return out;
}

// ── import ──────────────────────────────────────────────────────────────────

export interface CollPlan {
  coll: Coll | 'slack';
  /** Rows of this collection in the bundle. */
  bundle: number;
  /** Rows in the target store now (own rows; for person-level and Slack, all). */
  held: number;
  add: Row[];
  replace: Row[];
  same: number;
  /** A target row that differs and wins by the merge rule (lib/person-rows.ts mergeWins: the incoming time is not readable, or not later): left as it is. */
  keep: number;
  /** Bundle rows that had no device and got this one. */
  stamped: number;
  /** The ids of every bundle row (the read-back after a write looks for each). */
  ids: string[];
  /** The bundle rows themselves (an exact import's read-back compares each with the store's row). */
  incoming: Row[];
  /** This collection is imported exactly (see ImportOptions.mode): the incoming set wins. */
  exact: boolean;
  /** Exact only: rows in the target that the incoming set does not hold; they are removed. */
  remove: Row[];
  /** Exact only: the target's own version of each row in `replace` (kept in the removed file before it is replaced). */
  replaced: Row[];
  /** Exact only: rows in `replace` whose target row has a readable `updatedAt` and the incoming one none (or one that cannot be read), or an earlier one. */
  newerThere: number;
  /** Exact only: the incoming set was empty, so nothing was removed from these target rows (a Mac that lost its data must not empty the last copy). */
  emptyKept: number;
  /**
   * A person-level merge only: incoming rows not taken because they carry a time more than five minutes ahead of
   * this clock (lib/person-rows.ts aheadOfClock; section 36, M1). They are not in `ids` (the read-back does not
   * look for them); the import's `skippedFuture` sums them.
   */
  skipped: number;
  /** How many of the rows counted above are a person's deleted ones (tombstones; person-level collections only, 0 elsewhere): counts are printed live and deleted apart. */
  deleted: { bundle: number; held: number; add: number; replace: number; remove: number };
}

export type RecordPlan = 'none' | 'add' | 'fill' | 'same';

export interface SettingsPlan {
  /** The five blocks and `sharedUpdatedAt` would be written. */
  blocks: boolean;
  /** The master device would be written. */
  master: boolean;
  /** The file as it would be written; null when nothing changes. */
  next: Json | null;
}

export interface ImportResult {
  refused: string | null;
  /** What this run did or, as a dry run, would do. */
  wrote: boolean;
  dryRun: boolean;
  /** Nothing in the target differs from the bundle. */
  nothingToDo: boolean;
  colls: CollPlan[];
  record: RecordPlan;
  settings: SettingsPlan;
  /** The files taken, and what was left out and why. */
  notes: string[];
  /** After a write: bundle rows (every one, not only those written) that are not in the store (yet). */
  missing: number;
  /** After an exact write: rows that differ from the incoming one, and rows left over that the incoming set does not hold (never counted under an empty incoming set). */
  mismatch: number;
  /** After a write: writes still waiting in an offline outbox (Firestore). */
  waiting: number;
  /**
   * Of `waiting`, the entries for a person-level document (reminders, Briefing items, runs, daily logs). The person
   * import (lib/master-takeover.ts importPerson) waits only for these: a session's or a card's waiting write does not
   * concern it (section 37, L6).
   */
  waitingPerson: number;
  checked: boolean;
  /**
   * Incoming person-level rows a merge did not take, because one of their times is more than five minutes ahead of
   * this clock (the sum of the plans' `skipped`; section 36, M1). A pull that skipped any does not record the
   * export's digest, so it is tried again (the clock problem says why).
   */
  skippedFuture: number;
}

export interface ImportOptions {
  provider: DbProvider;
  projectId: string;
  /** This device's id, and the id of the device whose file to take (--as). */
  self: string;
  as?: string;
  /** The bundle folder, or the bundle itself (`bundle`: the first copy, which never writes one). */
  bundleDir?: string;
  bundle?: Bundle;
  dataDir: string;
  write: boolean;
  force: boolean;
  /**
   * What of the bundle's settings goes into board-settings.json: 'all'
   * (default: the shared blocks when newer, and the master device with
   * `masterAt` = the export time), 'blocks' (the blocks only), 'none'.
   */
  settings?: 'all' | 'blocks' | 'none';
  /**
   * How a target row that differs from the incoming one is treated.
   *   merge (default; `ks-flow port-store import`, the first-start copy and
   *     every master take-over): by id, the merge rule (lib/person-rows.ts
   *     mergeWins): the incoming row replaces the target's when its `updatedAt`
   *     is readable and the target's is missing or not readable, or both are
   *     readable and the incoming one is later; an incoming row whose time is
   *     not readable (missing, unparsable, or more than five minutes ahead of
   *     this process's clock) keeps the target's. No target row is ever
   *     removed: a person's delete travels as a tombstone row. A person-level
   *     row (reminders, Briefing items, runs, daily logs) merges field by
   *     field instead (lib/person-rows.ts mergeRow), each field by its own time,
   *     onto the row read again just before it is written; one carrying a time
   *     more than five minutes ahead of this clock is skipped and counted
   *     (`skippedFuture`, section 36, M1).
   *   exact (a store move, `ks-flow store-switch --go` / `--back`, and `ks-flow
   *     port-store recopy`, lib/first-copy.ts recopyFromFlat; nothing else):
   *     for each collection the bundle brings, the
   *     target ends up holding exactly the incoming rows: a differing row is
   *     replaced whatever its `updatedAt` says, a target row the incoming set
   *     does not hold is removed. A collection the bundle does not bring is
   *     never touched, and an incoming collection that is EMPTY removes nothing.
   *     Nothing is written unless the whole bundle is in hand and its manifest
   *     counts match its files. The Slack names stay a merge.
   */
  mode?: 'merge' | 'exact';
  /** With `exact`: only these collections are imported exactly; the others merge. Default: every collection the bundle brings. */
  exactColls?: ReadonlyArray<Coll>;
  /** The store this device uses now. */
  target: StoreIdentity;
  /** A sentence saying why this device's daemon is running, or null. Asked only for --write. */
  daemonSign: () => Promise<string | null>;
  log?: (line: string) => void;
  /** The clock (the name of the file that keeps removed rows); default: now. */
  now?: () => Date;
}

const same = (a: unknown, b: unknown): boolean => stableJson(a) === stableJson(b);

/**
 * The target's row counts as newer than the incoming one (an exact import's
 * `newerThere`, which a recopy and a store move count and ask about): its
 * `updatedAt` is readable and the incoming one's is missing or cannot be read,
 * or earlier.
 */
export function newerInTarget(target: unknown, incoming: unknown): boolean {
  const y = timeMs(target);
  if (y === null) return false;
  const x = timeMs(incoming);
  return x === null || y > x;
}

/**
 * What happens to one collection: a row of the bundle against the target's row
 * with the same id. `exact`: the incoming set wins (see ImportOptions.mode);
 * otherwise a person-level row merges field by field (lib/person-rows.ts
 * mergeRow: each field by its own time, the target kept on an equal one), and
 * any other row by the merge rule (lib/person-rows.ts mergeWins) on `updatedAt`.
 */
export function planColl(coll: Coll | 'slack', incoming: Row[], held: Row[], id: (r: Row) => string, exact = false, nowMs: number = Date.now()): CollPlan {
  const heldBy = new Map(held.map((r) => [id(r), norm(r)]));
  const plan: CollPlan = { coll, bundle: incoming.length, held: held.length, add: [], replace: [], same: 0, keep: 0, stamped: 0, ids: incoming.map(id), incoming, exact, remove: [], replaced: [], newerThere: 0, emptyKept: 0, skipped: 0, deleted: { bundle: 0, held: 0, add: 0, replace: 0, remove: 0 } };
  const personMerge = !exact && (PERSON_COLLECTIONS as readonly string[]).includes(coll);
  const skippedIds = new Set<string>();
  for (const row of incoming) {
    // A person-level row with a time ahead of this clock is never stored (section 36, M1): skipped, counted.
    if (personMerge && aheadOfClock(row, nowMs)) {
      plan.skipped++;
      skippedIds.add(id(row));
      continue;
    }
    const have = heldBy.get(id(row));
    if (!have) plan.add.push(row);
    else if (same(row, have)) plan.same++;
    else if (exact) {
      plan.replace.push(row);
      plan.replaced.push(have);
      if (newerInTarget(have.updatedAt, row.updatedAt)) plan.newerThere++;
    } else if (personMerge) {
      // A person-level row merges field by field (lib/person-rows.ts mergeRow): the row to write may be neither copy.
      const merged = mergeRow(coll, row, have, nowMs);
      if (!merged) plan.keep++;
      else if (same(merged, have)) plan.same++;
      else plan.replace.push(merged);
    } else if (mergeWins(row.updatedAt, have.updatedAt, nowMs)) plan.replace.push(row);
    else plan.keep++;
  }
  if (skippedIds.size) plan.ids = plan.ids.filter((x) => !skippedIds.has(x));
  if (exact) {
    // An empty incoming set removes nothing: whatever the target holds stays.
    if (incoming.length === 0) plan.emptyKept = held.length;
    else {
      const want = new Set(plan.ids);
      plan.remove = held.filter((r) => !want.has(id(r)));
    }
  }
  plan.deleted = { bundle: incoming.filter(isDeleted).length, held: held.filter(isDeleted).length, add: plan.add.filter(isDeleted).length, replace: plan.replace.filter(isDeleted).length, remove: plan.remove.filter(isDeleted).length };
  return plan;
}

/** The sentence a plan says when guard B kept the target's rows. */
const emptyKeptText = (c: CollPlan): string => `kept ${plural(c.emptyKept, c.coll, c.deleted.held)}: the incoming set was empty`;

/** Why an exact import refuses a file whose rows do not match the counts the manifest gives for it, or null when they match. */
function wholeProblem(manifest: Manifest, file: string, content: Json, colls: ReadonlyArray<Coll>): string | null {
  const counts = manifest.files?.[file] ?? {};
  for (const c of colls) {
    const rows = content[c];
    if (!Array.isArray(rows)) continue;
    const said = counts[c] ?? 0;
    if (rows.length !== said) return `the bundle is not whole: ${file} holds ${plural(rows.length, c)}, and its manifest says ${said}.`;
  }
  return null;
}

/** The target's rows now, by the same reads a daemon uses (own rows for a device; all of the person-level rows). */
async function readTarget(p: DbProvider, P: string, self: string): Promise<{ device: Record<DeviceColl, Row[]>; person: Record<PersonColl, Row[]>; slack: Record<string, string>; record: DeviceDoc | null }> {
  const asRows = (x: unknown): Row[] => x as Row[];
  return {
    device: {
      workUnits: asRows(await p.source().getWorkUnits(P, self)),
      sessions: asRows(await p.source().getSessions(P, self)),
      backupUnits: asRows(await p.backups().getBackupUnits(P, self)),
      backupRuns: asRows(await p.backups().getBackupRuns(P, self)),
      masterEvents: asRows(await p.briefing().getAllMasterEvents(P, self)),
      deviceCommands: asRows(await p.devices().getDeviceCommands(self)),
    },
    person: {
      reminders: asRows(await p.writer().getReminders(P)),
      briefingItems: asRows(await p.briefing().getBriefingItems(P)),
      briefingRuns: asRows(await p.briefing().getBriefingRuns(P)),
      dailyLogs: asRows(await p.briefing().getDailyLogs(P)),
    },
    slack: await p.slackNames().getSlackNames(),
    record: await p.devices().getDevice(self),
  };
}

/**
 * Read every collection an import into this store reads (the same reads
 * `importBundle` makes), and nothing else: a store move's probe, so a store that
 * lacks one (a PocketBase with older migrations) fails before anything stops.
 */
export async function probeTarget(p: DbProvider, projectId: string, self: string): Promise<void> {
  await readTarget(p, projectId, self);
}

/** What the file would become: the bundle's blocks when its `sharedUpdatedAt` is newer, its master when the file has no `masterAt` or an older one. */
export function planSettings(file: Json, bundle: Json | null, exportedAt: string, masterId: string | null): SettingsPlan {
  if (!bundle) return { blocks: false, master: false, next: null };
  const next: Json = { ...file };
  let blocks = false;
  let master = false;
  const bAt = typeof bundle.sharedUpdatedAt === 'string' ? bundle.sharedUpdatedAt : '';
  const fAt = typeof file.sharedUpdatedAt === 'string' ? file.sharedUpdatedAt : '';
  if (timeMs(bAt) !== null && (timeMs(fAt) === null || laterThan(bAt, fAt))) {
    for (const k of SHARED_BLOCKS) {
      if (isObj(bundle[k])) next[k] = bundle[k];
      else delete next[k];
    }
    next.sharedUpdatedAt = bAt;
    blocks = true;
  }
  const fMasterAt = typeof file.masterAt === 'string' ? file.masterAt : '';
  if (masterId && (timeMs(fMasterAt) === null || laterThan(exportedAt, fMasterAt))) {
    next.masterDeviceId = masterId;
    next.masterAt = exportedAt;
    master = true;
  }
  return { blocks, master, next: blocks || master ? next : null };
}

/** What an exact import keeps before it changes anything: the rows it removes, and the previous version of each row it replaces, by collection. */
export interface KeptRows {
  removed: Record<string, unknown[]>;
  replaced: Record<string, unknown[]>;
}

/**
 * The rows an exact import is about to remove, and the target's version of
 * every row it is about to replace, kept as `<dataDir>/port/removed-<time>.json`
 * ({ removed: { collection: rows }, replaced: { collection: rows } }): the
 * folder is the user's own (0700), the file too (0600), one file per import.
 * Written before the first write of the import: when it cannot be written,
 * nothing is written at all. Returns its path. Nothing reads it.
 */
export function keepRemoved(dataDir: string, rows: KeptRows, now: Date): string {
  const dir = join(dataDir, 'port');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `removed-${now.toISOString().replace(/[:.]/g, '-')}.json`);
  writeJsonAtomic(file, rows, 0o600);
  return file;
}

/** One person-level row as the store holds it now (a tombstone too), or null: what a merge import merges onto just before it writes the row. */
async function freshPersonRow(p: DbProvider, P: string, coll: PersonColl, id: string): Promise<Row | null> {
  const b = p.briefing();
  const r: unknown =
    coll === 'reminders'
      ? await p.writer().getReminder(P, id)
      : coll === 'briefingItems'
        ? await b.getBriefingItem(P, id)
        : coll === 'briefingRuns'
          ? await b.getBriefingRun(P, id)
          : await b.getDailyLog(P, id);
  return (r as Row | null | undefined) ?? null;
}

/**
 * The row a merge import merges onto: the stored row with this device's own pending store-outbox entries for it laid
 * over (`pendingRow` / `withPending`, as the door's `person.write` reads it: lib/peer/ops.ts). A change the master made
 * while the store was away waits in the outbox; the stored row does not hold it yet, and a copy written from the
 * stored row alone would be flushed after it and undo it (section 37, M1). Without an outbox (PocketBase) the stored row.
 */
async function personBase(p: DbProvider, P: string, coll: PersonColl, id: string, nowMs: number): Promise<Row | null> {
  const stored = await freshPersonRow(p, P, coll, id);
  const ob = p.outbox?.();
  if (!ob || ob.pending() === 0) return stored;
  const entries = ob.entries().map((e) => e.entry);
  const pending = pendingRow(entries, coll, id, stored as PersonRow | null);
  return withPending(coll, stored as PersonRow | null, pending, nowMs) as Row | null;
}

/**
 * Import a bundle (see ImportOptions). A merge of person-level rows takes the person lock (lib/person-lock.ts) per
 * row, never across the whole import (section 37, M4): each row is read again, merged onto that copy (with this
 * device's own pending outbox entry laid over it, M1) and written under the lock, so the door's `person.write` and the
 * daemon's own writes run between two rows. The lock is not reentrant: no caller may hold it while calling this.
 */
export async function importBundle(o: ImportOptions): Promise<ImportResult> {
  const P = o.projectId;
  const p = o.provider;
  const log = o.log ?? (() => {});
  const result: ImportResult = {
    refused: null,
    wrote: false,
    dryRun: !o.write,
    nothingToDo: false,
    colls: [],
    record: 'none',
    settings: { blocks: false, master: false, next: null },
    notes: [],
    missing: 0,
    mismatch: 0,
    waiting: 0,
    waitingPerson: 0,
    checked: false,
    skippedFuture: 0,
  };
  const exactMode = o.mode === 'exact';
  /** This process's clock, for the merge: a time more than five minutes ahead of it does not win. */
  const clockMs = (o.now?.() ?? new Date()).getTime();
  /** This collection is imported exactly: the mode says so, the bundle brings it, and the caller did not leave it out. */
  const exactFor = (c: Coll, brought: boolean): boolean => exactMode && brought && (!o.exactColls || o.exactColls.includes(c));
  const refuse = (why: string): ImportResult => ({ ...result, refused: why });

  const { manifest, read } = o.bundle ? bundleReader(o.bundle) : readBundle(o.bundleDir ?? '');
  // The same store: the rows would be written onto themselves.
  if (sameStore(manifest.from, o.target)) {
    return refuse(`this bundle was exported from the store this device uses now (${describeStore(o.target)}). Point .env at the new store first, then import.`);
  }
  if (o.write) {
    const sign = await o.daemonSign();
    if (sign) return refuse(`the ks-flow daemon is running (${sign}). Run "ks-flow stop" first, then import again.`);
    // The copy gate holds every process but the daemon until this device's first-start copy is done (lib/copy-gate.ts):
    // the import is such a process (it needs the daemon stopped), so it can only run once the copy was finished.
    // (A store with no outbox, PocketBase, is gated at its first write, which throws the same sentence.)
    const ob = p.outbox?.();
    const held = ob ? await ob.copyHold() : null;
    if (held) return refuse(`this device may not write to the store now: ${held} The import writes this Mac's part, which the copy has not finished filling. Start ks-flow (ks-flow start), wait until the copy is done, stop it (ks-flow stop), then import again.`);
    // A write block left by an older daemon's status file (0.10 never sets one): the daemon rewrites it at its next start.
    const block = ob?.writeBlock();
    if (block) return refuse(`this device may not write to the store now (${block}). Start ks-flow once (ks-flow start) so it refreshes its status, stop it (ks-flow stop), then import again.`);
  }

  const asId = o.as ?? o.self;
  const dev = manifest.devices.find((d) => d.deviceId === asId);
  if (!dev) {
    const have = manifest.devices.map((d) => `${d.deviceId}${d.name ? ` (${d.name})` : ''}`).join(', ') || 'none';
    return refuse(`this bundle has no file for device ${asId}. It has files for: ${have}. If this Mac's id changed, name the right one with --as <deviceId>.`);
  }
  const devFile = read(dev.file);
  if (!devFile) return refuse(`the file ${dev.file} named in the manifest is missing.`);
  result.notes.push(`taking ${dev.file}${asId !== o.self ? ` (as ${o.self})` : ''}`);

  const isMaster = manifest.masterDeviceId === asId;
  const personFile = isMaster ? read(PERSON_FILE) : null;
  if (isMaster && personFile) result.notes.push(`taking ${PERSON_FILE} (this is the master device)`);
  else if (isMaster) result.notes.push(`${PERSON_FILE}: this device is the master, but the bundle has none (it was made on another device)`);
  else result.notes.push(`${PERSON_FILE}: left out, the master device is ${manifest.masterDeviceId ?? 'not known'}`);
  const slackFile = read(SLACK_FILE);
  const settingsFile = read(SETTINGS_FILE);

  // Exact: nothing is planned, let alone written, from a bundle that is not whole.
  if (exactMode) {
    const exactIn = (cs: ReadonlyArray<Coll>): Coll[] => cs.filter((c) => !o.exactColls || o.exactColls.includes(c));
    const bad = wholeProblem(manifest, dev.file, devFile, exactIn(DEVICE_COLLECTIONS)) ?? (personFile ? wholeProblem(manifest, PERSON_FILE, personFile, exactIn(PERSON_COLLECTIONS)) : null);
    if (bad) return refuse(bad);
    if (isMaster && !personFile && manifest.files?.[PERSON_FILE] && exactIn(PERSON_COLLECTIONS).length) return refuse(`the file ${PERSON_FILE} named in the manifest is missing.`);
  }

  const target = await readTarget(p, P, o.self);

  // The rows, each stamped with this device.
  for (const c of DEVICE_COLLECTIONS) {
    const incoming = ((devFile[c] as Row[] | undefined) ?? []).map((r) => ({ ...r }));
    let stamped = 0;
    for (const r of incoming) {
      if (!ownerOf(c, r)) stamped++;
      r[ownerField(c)] = o.self;
    }
    const plan = planColl(c, incoming, target.device[c], (r) => rowId(c, r), exactFor(c, Array.isArray(devFile[c])), clockMs);
    plan.stamped = stamped;
    result.colls.push(plan);
  }
  if (personFile) {
    for (const c of PERSON_COLLECTIONS) {
      const incoming = (personFile[c] as Row[] | undefined) ?? [];
      result.colls.push(planColl(c, incoming, target.person[c], (r) => rowId(c, r), exactFor(c, Array.isArray(personFile[c])), clockMs));
    }
  }
  const names = isObj(slackFile?.names) ? (slackFile!.names as Record<string, string>) : {};
  result.colls.push(
    planColl(
      'slack',
      Object.entries(names).map(([uid, name]) => ({ uid, name })),
      Object.entries(target.slack).map(([uid, name]) => ({ uid, name })),
      (r) => String(r.uid),
    ),
  );

  // The device record: written whole when there is none; otherwise only a name or label the target lacks.
  let recordPatch: Partial<DeviceDoc> | null = null;
  const rec = isObj(devFile.record) ? (devFile.record as unknown as DeviceDoc) : null;
  if (rec) {
    if (!target.record) {
      result.record = 'add';
      recordPatch = { ...rec, deviceId: o.self };
    } else {
      const fill: Partial<DeviceDoc> = {};
      if (rec.name && !target.record.name) fill.name = rec.name;
      if (rec.label && !target.record.label) fill.label = rec.label;
      if (Object.keys(fill).length) {
        result.record = 'fill';
        recordPatch = fill;
      } else result.record = 'same';
    }
  }

  const file = readBoardSettings(o.dataDir);
  // The master device in this device's terms: when the bundle's master is the device whose file we took, it is this device.
  const masterHere = manifest.masterDeviceId === asId ? o.self : manifest.masterDeviceId;
  const take = o.settings ?? 'all';
  result.settings =
    take === 'none'
      ? { blocks: false, master: false, next: null }
      : planSettings(file, settingsFile, manifest.exportedAt, take === 'all' ? masterHere : null);

  result.skippedFuture = result.colls.reduce((n, c) => n + c.skipped, 0);
  for (const c of result.colls) if (c.skipped) log(`  skipped ${plural(c.skipped, c.coll)}: a time more than five minutes ahead of this Mac's clock`);
  const changes = result.colls.reduce((n, c) => n + c.add.length + c.replace.length + c.remove.length, 0);
  result.nothingToDo = changes === 0 && result.record !== 'add' && result.record !== 'fill' && !result.settings.next;

  // Rows already in the target: refuse unless forced (Slack names are a cache and never count).
  const held = result.colls.filter((c) => c.coll !== 'slack' && c.bundle > 0 && c.held > 0);
  if (!result.nothingToDo && held.length > 0 && !o.force) {
    return {
      ...result,
      refused: `the store already holds rows of what this would write (${held.map((c) => plural(c.held, c.coll, c.deleted.held)).join(', ')}). With --force they are merged by id and a row in the store that is newer is kept.`,
    };
  }
  if (!o.write || result.nothingToDo) return result;

  // ── write ────────────────────────────────────────────────────────────────
  // Exact: before anything is written, the rows it will remove and the target's version of every row it will
  // replace are kept in <dataDir>/port/removed-<time>.json, for the day someone asks where a row went (nothing
  // reads it). When the file cannot be written, nothing is written.
  const doomed = result.colls.filter((c) => c.exact && c.coll !== 'slack' && (c.remove.length > 0 || c.replaced.length > 0));
  if (doomed.length > 0) {
    try {
      keepRemoved(
        o.dataDir,
        {
          removed: Object.fromEntries(doomed.filter((c) => c.remove.length).map((c) => [c.coll, c.remove])),
          replaced: Object.fromEntries(doomed.filter((c) => c.replaced.length).map((c) => [c.coll, c.replaced])),
        },
        o.now?.() ?? new Date(),
      );
    } catch (e) {
      throw new Error(`the rows that would be replaced or removed could not be kept first (${(e as Error).message}); nothing was written`);
    }
  }
  const w = p.writer();
  const addAll = (c: CollPlan): Row[] => [...c.add, ...c.replace];
  for (const c of result.colls) {
    const rows = addAll(c);
    if (!rows.length) continue;
    log(`  writing ${plural(rows.length, c.coll, c.deleted.add + c.deleted.replace)}`);
    if (!c.exact && (PERSON_COLLECTIONS as readonly string[]).includes(c.coll)) {
      // A person-level merge (section 36, M2): each row is read again just before it is written and the incoming row
      // is merged onto that copy field by field, so a change that landed since the plan's read (another process: the
      // board, `ks-flow briefing`) is kept. Nothing of the incoming row wins: nothing is written.
      const coll = c.coll as PersonColl;
      const inById = new Map(c.incoming.map((r) => [rowId(coll, r), r]));
      for (const planned of rows) {
        const id = rowId(coll, planned);
        const incoming = inById.get(id) ?? planned;
        // Per row, under the person lock: the re-read, the merge and the write are one step for every other writer of the daemon.
        await withPersonLock(async () => {
          const base = await personBase(p, P, coll, id, clockMs);
          const row = base ? mergeRow(coll, incoming, base, clockMs) : incoming;
          if (!row) return;
          if (coll === 'reminders') await w.upsertReminder(P, row as never);
          else if (coll === 'briefingItems') await p.briefing().upsertBriefingItem(P, row as never);
          else if (coll === 'briefingRuns') await p.briefing().upsertBriefingRun(P, row as never);
          else await p.briefing().upsertDailyLog(P, row as never);
        });
      }
      continue;
    }
    switch (c.coll) {
      case 'workUnits':
        for (const r of rows) await w.upsertWorkUnit(P, r as never);
        break;
      case 'sessions':
        await w.upsertMany(P, rows as never);
        break;
      case 'backupUnits':
        for (const r of rows) await p.backups().upsertBackupUnit(P, r as never);
        break;
      case 'backupRuns':
        for (const r of rows) await p.backups().upsertBackupRun(P, r as never);
        break;
      case 'masterEvents':
        for (const r of rows) await p.briefing().upsertMasterEvent(P, r as never);
        break;
      case 'deviceCommands':
        for (const r of c.add) await p.devices().addDeviceCommandOnce(r as unknown as DeviceCommandDoc);
        for (const r of c.replace) await p.devices().updateDeviceCommand(String(r.uid), r as unknown as Partial<DeviceCommandDoc>);
        break;
      case 'reminders':
        for (const r of rows) await w.upsertReminder(P, r as never);
        break;
      case 'briefingItems':
        for (const r of rows) await p.briefing().upsertBriefingItem(P, r as never);
        break;
      case 'briefingRuns':
        for (const r of rows) await p.briefing().upsertBriefingRun(P, r as never);
        break;
      case 'dailyLogs':
        for (const r of rows) await p.briefing().upsertDailyLog(P, r as never);
        break;
      case 'slack':
        await p.slackNames().putSlackNames(Object.fromEntries(rows.map((r) => [String(r.uid), String(r.name)])));
        break;
    }
  }
  // Exact: the rows the incoming set does not hold go last, after every incoming row is in (a cut-off run then never leaves less than before).
  for (const c of result.colls) {
    if (c.emptyKept) log(`  ${emptyKeptText(c)}`);
    if (!c.remove.length) continue;
    log(`  removing ${plural(c.remove.length, c.coll, c.deleted.remove)} the incoming set does not hold`);
    for (const r of c.remove) {
      const id = rowId(c.coll as Coll, r);
      switch (c.coll) {
        case 'workUnits':
          await p.devices().deleteWorkUnit(id);
          break;
        case 'sessions':
          await w.deleteSession(P, id);
          break;
        case 'backupUnits':
          await p.backups().deleteBackupUnit(P, id);
          break;
        case 'backupRuns':
          await p.backups().deleteBackupRun(P, id);
          break;
        case 'masterEvents':
          await p.briefing().deleteMasterEvent(P, id);
          break;
        case 'deviceCommands':
          await p.devices().deleteDeviceCommand(id);
          break;
        case 'reminders':
          await w.deleteReminder(P, id);
          break;
        case 'briefingItems':
          await p.briefing().deleteBriefingItem(P, id);
          break;
        case 'briefingRuns':
          await p.briefing().deleteBriefingRun(P, id);
          break;
        case 'dailyLogs':
          await p.briefing().deleteDailyLog(P, id);
          break;
        case 'slack':
          break;
      }
    }
  }
  if (recordPatch) {
    log('  writing the device record');
    await p.devices().mergeDevice(o.self, recordPatch);
  }

  // Read back what was written. A store that cannot be read now (offline) says so; the outbox may hold the rest.
  try {
    const after = await readTarget(p, P, o.self);
    const rowsOf = (c: Coll): Row[] => ((DEVICE_COLLECTIONS as readonly string[]).includes(c) ? after.device[c as DeviceColl] : after.person[c as PersonColl]);
    const idsOf = (c: Coll | 'slack'): Set<string> => {
      if (c === 'slack') return new Set(Object.keys(after.slack));
      return new Set(rowsOf(c).map((r) => rowId(c, r)));
    };
    for (const c of result.colls) {
      const ids = idsOf(c.coll);
      for (const id of c.ids) if (!ids.has(id)) result.missing++;
      if (!c.exact || c.coll === 'slack') continue;
      // Both directions: every incoming row is there and equal, and no row is left that the incoming set does not hold.
      const held = new Map(rowsOf(c.coll).map((r) => [rowId(c.coll as Coll, r), r]));
      for (const row of c.incoming) {
        const have = held.get(rowId(c.coll as Coll, row));
        if (have && !same(row, have)) result.mismatch++;
      }
      // An empty incoming set removed nothing, on purpose.
      const want = new Set(c.ids);
      if (c.incoming.length > 0) for (const id of held.keys()) if (!want.has(id)) result.mismatch++;
    }
    result.checked = true;
  } catch {
    result.checked = false;
  }
  const ob = p.outbox?.();
  result.waiting = ob?.pending() ?? 0;
  result.waitingPerson = result.waiting === 0 ? 0 : typeof ob?.pendingPerson === 'function' ? ob.pendingPerson() : result.waiting;

  // The settings file last: it is this device's own file, and only a complete store write should change it.
  if (result.settings.next) writeBoardSettings(o.dataDir, result.settings.next);
  result.wrote = true;
  return result;
}

// ── import: text ────────────────────────────────────────────────────────────

export function importLines(r: ImportResult, m: Manifest, bundleDir: string): { body: string[]; last: string[] } {
  const body = [`Bundle ${bundleDir}: exported ${m.exportedAt} from ${describeStore(m.from)}${m.own ? ', this device only' : ', the whole store'}.`];
  for (const n of r.notes) body.push(`  ${n}`);
  for (const c of r.colls) {
    if (c.bundle === 0 && c.held === 0) continue;
    const parts = [`${countWithDeleted(c.add.length, c.deleted.add)} to add`, `${c.same} already there`];
    if (c.replace.length) parts.push(`${countWithDeleted(c.replace.length, c.deleted.replace)} to replace`);
    if (c.remove.length) parts.push(`${countWithDeleted(c.remove.length, c.deleted.remove)} to remove`);
    if (c.emptyKept) parts.push(emptyKeptText(c));
    if (c.keep) parts.push(`${c.keep} kept (the store's own is newer or cannot be compared)`);
    if (c.skipped) parts.push(`${c.skipped} skipped (a time more than five minutes ahead of this Mac's clock)`);
    if (c.stamped) parts.push(`${c.stamped} had no device and get this one`);
    body.push(`  ${LABEL[c.coll].padEnd(20)} ${countWithDeleted(c.bundle, c.deleted.bundle)} in the bundle: ${parts.join(', ')}`);
  }
  body.push(`  ${'device record'.padEnd(20)} ${{ none: 'none in the bundle', add: 'to add', fill: 'the name or label to fill in', same: 'already there' }[r.record]}`);
  const s = r.settings;
  body.push(
    `  ${'settings'.padEnd(20)} ${s.next ? `${[s.blocks ? 'shared blocks' : '', s.master ? 'master device' : ''].filter(Boolean).join(' and ')} go into board-settings.json` : 'board-settings.json is as new or newer: left as it is'}`,
  );
  const last: string[] = [];
  if (r.refused) {
    last.push(`Refused: ${r.refused}`, 'Nothing was written.');
  } else if (r.nothingToDo) {
    last.push('Nothing to do: the store already holds everything in this bundle. Nothing was written.');
  } else if (r.dryRun) {
    last.push('Dry run: nothing was written. Run again with --write.');
  } else if (r.checked && r.missing === 0 && r.waiting === 0) {
    last.push('Written. Checked: every row is in the store.');
  } else {
    last.push('Written, but not everything could be checked.');
    if (!r.checked) last.push('  The store could not be read back now.');
    if (r.missing) last.push(`  ${r.missing} row(s) are not in the store yet.`);
    if (r.waiting) last.push(`  ${r.waiting} write(s) wait in the offline outbox. The daemon sends them when it starts ("ks-flow start").`);
  }
  return { body, last };
}

// ── the command ─────────────────────────────────────────────────────────────

export const USAGE = [
  'usage: ks-flow port-store export [--own] [--out <dir>] [--orphans <deviceId>]',
  '       ks-flow port-store import <bundle> [--write] [--force] [--as <deviceId>]',
  '       ks-flow port-store unmark [--yes]',
  '       ks-flow port-store mark [--yes]',
  '       ks-flow port-store recopy [--yes | --keep-part]',
];

export interface PortDeps {
  dataDir: string;
  /** This device's id. */
  self: string;
  projectId: string;
  provider: DbProvider;
  /** The store the provider opens, as the manifest records it and an import compares it. */
  identity: StoreIdentity;
  /**
   * Firestore only: the flat layout at the database root (what 0.9 wrote) and
   * its identity. `export` without --own reads it; `unmark` changes its
   * meta/settings. Absent on PocketBase.
   */
  flat?: { provider: DbProvider; identity: StoreIdentity };
  /** This build's release (plugin.json version): what `mark` writes into the flat layout. */
  version?: string;
  /** A person is at a terminal (unmark and mark refuse without one, unless --yes). */
  isTTY?: boolean;
  /** Asks the person a y/N question (unmark and mark, unless --yes); true = yes. */
  confirm?: (question: string) => Promise<boolean>;
  schemaVersion: number;
  daemonSign: () => Promise<string | null>;
  now?: () => Date;
  log?: (line: string) => void;
}

/** The value after `--flag`, or undefined; throws when the flag is last. */
function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value`);
  return v;
}

const KNOWN: Record<string, string[]> = {
  export: ['--own', '--out', '--orphans'],
  import: ['--write', '--force', '--as'],
  unmark: ['--yes'],
  mark: ['--yes'],
};
const WITH_VALUE = new Set(['--out', '--orphans', '--as']);

/** `ks-flow port-store <export|import> …`: the command over injected dependencies. */
export async function runPortStore(argv: string[], d: PortDeps): Promise<CliResult> {
  const fail = (code: number, ...err: string[]): CliResult => ({ code, out: [], err });
  const [verb, ...rest] = argv;
  if (verb !== 'export' && verb !== 'import' && verb !== 'unmark' && verb !== 'mark') return fail(2, ...USAGE);
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      if (!KNOWN[verb].includes(a)) return fail(2, `unknown option ${a} for port-store ${verb}`, ...USAGE);
      if (WITH_VALUE.has(a)) i++;
    } else positional.push(a);
  }
  let out: string | undefined;
  let orphans: string | undefined;
  let as: string | undefined;
  try {
    out = flagValue(rest, '--out');
    orphans = flagValue(rest, '--orphans');
    as = flagValue(rest, '--as');
  } catch (e) {
    return fail(2, (e as Error).message, ...USAGE);
  }
  const now = d.now?.() ?? new Date();

  if (verb === 'unmark' || verb === 'mark') {
    if (positional.length) return fail(2, ...USAGE);
    return verb === 'unmark' ? runUnmark(d, rest.includes('--yes'), now) : runMark(d, rest.includes('--yes'), now);
  }

  if (verb === 'export') {
    if (positional.length) return fail(2, ...USAGE);
    const own = rest.includes('--own');
    // On Firestore the whole store is the flat layout 0.9 wrote; this device's part holds its own rows only.
    const src = !own && d.flat ? d.flat : { provider: d.provider, identity: d.identity };
    const dir = out ?? join(d.dataDir, 'port', now.toISOString().replace(/[:.]/g, '-'));
    const bundle = await exportStore({
      provider: src.provider,
      projectId: d.projectId,
      self: d.self,
      own,
      orphansTo: orphans,
      boardSettings: readBoardSettings(d.dataDir),
      from: src.identity,
      schemaVersion: d.schemaVersion,
      now,
    });
    try {
      writeBundle(dir, bundle);
    } catch (e) {
      return fail(1, (e as Error).message);
    }
    return { code: 0, out: exportLines(bundle, dir, src.identity, !own && !!d.flat), err: [] };
  }

  if (positional.length !== 1) return fail(2, ...USAGE);
  const bundleDir = positional[0];
  let manifest: Manifest;
  try {
    manifest = readBundle(bundleDir).manifest;
  } catch (e) {
    return fail(1, (e as Error).message);
  }
  const r = await importBundle({
    provider: d.provider,
    projectId: d.projectId,
    self: d.self,
    as,
    bundleDir,
    dataDir: d.dataDir,
    write: rest.includes('--write'),
    force: rest.includes('--force'),
    target: d.identity,
    daemonSign: d.daemonSign,
    log: d.log,
  });
  const { body, last } = importLines(r, manifest, bundleDir);
  if (r.dryRun && !r.refused) {
    // A dry run says what the daemon check would find, so the person stops it before --write.
    const sign = await d.daemonSign();
    if (sign) body.push(`Before --write, run "ks-flow stop": the ks-flow daemon is running (${sign}).`);
  }
  if (r.refused) return { code: 1, out: body, err: last };
  return { code: r.missing > 0 ? 1 : 0, out: [...body, ...last], err: [] };
}

/**
 * `ks-flow port-store unmark`: the flat layout gets both numbers back that the
 * mark replaced (data format and version), and says a person did it, so no
 * daemon marks it again (lib/first-copy.ts unmarkFlat).
 */
async function runUnmark(d: PortDeps, yes: boolean, now: Date): Promise<CliResult> {
  const fail = (code: number, ...err: string[]): CliResult => ({ code, out: [], err });
  if (!d.flat) return fail(1, 'unmark is for a Firestore store. This device uses another store, which has no flat layout to unmark.');
  if (!yes && !d.isTTY) return fail(1, 'this lets a Mac on ks-flow 0.9 write to the old layout again, and a person decides that. Run it in a terminal, or pass --yes after the person agreed.');
  if (!yes) {
    const ok = d.confirm ? await d.confirm('Put the flat layout back as it was before the mark, so a Mac on ks-flow 0.9 writes there again? [y/N] ') : false;
    if (!ok) return fail(1, 'Nothing was changed.');
  }
  // What this device's mark replaced; a device that never marked has none, and the flat layout's own record is used.
  const own = await readPort(d.provider).then((p) => p?.markedFrom ?? null, () => null);
  const r = await unmarkFlat(d.flat.provider, d.self, now.toISOString(), own);
  if (!r.ok) return fail(1, `Refused: ${r.why}.`);
  const shown = (v: string | number | null): string => (v === null ? 'not set' : String(v));
  const lines = [
    `The flat layout is back: data format ${r.after.schemaVersion} (it was ${shown(r.before)}), version ${shown(r.after.version)} (it was ${shown(r.beforeVersion)}): ${describeStore(d.flat.identity)}.`,
  ];
  if (r.restoredFrom === 'nothing recorded') lines.push('No record says what the mark replaced, so the data format is 1 and the version stays as it is. A Mac on 0.9 may still start its update.');
  lines.push(
    'A Mac on ks-flow 0.9 on this database now writes to the old layout again, as it did before the copy.',
    'What it writes there does not reach any 0.10 Mac: each of them works in its own part.',
    'That Mac no longer starts its update because of this database.',
    'No 0.10 Mac marks this layout again, also one that copies for the first time. To mark it again, run "ks-flow port-store mark".',
  );
  return { code: 0, out: lines, err: [] };
}

/**
 * `ks-flow port-store mark`: the mark by hand (what the daemon does once after
 * the copy), after an `unmark`: it clears `unmarkedAt`. Refuses on PocketBase,
 * when the flat layout has no meta/settings, and when this device's copy into
 * its own part is not done.
 */
async function runMark(d: PortDeps, yes: boolean, now: Date): Promise<CliResult> {
  const fail = (code: number, ...err: string[]): CliResult => ({ code, out: [], err });
  if (!d.flat) return fail(1, 'mark is for a Firestore store. This device uses another store, which has no flat layout to mark.');
  if (!yes && !d.isTTY) return fail(1, 'this makes a Mac on ks-flow 0.9 stop writing to the old layout and update, and a person decides that. Run it in a terminal, or pass --yes after the person agreed.');
  if (!d.version) return fail(1, 'this build does not know its own version, so it cannot mark.');
  let settings: SettingsDoc | null;
  try {
    settings = await d.flat.provider.devices().getSettings();
  } catch (e) {
    return fail(1, `Refused: the flat layout could not be read (${(e as Error).message}).`);
  }
  if (!settings) return fail(1, 'Refused: the flat layout has no meta/settings: there is nothing to mark.');
  const port = await readPort(d.provider).catch(() => null);
  if (!port) return fail(1, "Refused: this Mac's copy into its own part of the store is not done. Start ks-flow (ks-flow start), wait until it says the copy is done, then run this again.");
  if (port.from === 'switch') return fail(1, "Refused: this Mac's part was filled by a store move. The flat layout was not this Mac's old home, so it is not marked from here.");
  if (!yes) {
    const ok = d.confirm ? await d.confirm('Mark the flat layout, so a Mac on ks-flow 0.9 on this database stops writing there and updates? [y/N] ') : false;
    if (!ok) return fail(1, 'Nothing was changed.');
  }
  const at = now.toISOString();
  const r = await markFlatNow(d.flat.provider, { version: d.version, schemaVersion: d.schemaVersion, dev: false, devReason: null }, d.self, at, { byHand: true });
  if (!r.marked) return { code: 0, out: ['Nothing to do: the flat layout is already marked with this data format and version.'], err: [] };
  const db = d.provider.docDb?.();
  if (db) await db.write([{ op: 'merge', path: PORT_PATH, data: { markedAt: at, ...(r.markedFrom ? { markedFrom: r.markedFrom } : {}) } }]);
  return {
    code: 0,
    out: [
      `The flat layout is marked: data format ${r.marked.schemaVersion ?? '?'}, version ${r.marked.version ?? '?'}: ${describeStore(d.flat.identity)}.`,
      'A Mac on ks-flow 0.9 on this database stops writing to the old layout and updates.',
    ],
    err: [],
  };
}

// ── is the daemon running ───────────────────────────────────────────────────

/** The launchd label of the daemon's agent (bin/ks-flow, scripts/bootstrap.sh). */
export const DAEMON_LABEL = 'com.ksflow.ingester';

/** Words about the daemon from `launchctl print gui/<uid>/<label>` output ("state = running", "pid = 123"). */
export function launchdSign(out: string | null): string | null {
  if (out === null) return null;
  const state = /^\s*state = (\S+)/m.exec(out)?.[1];
  const pid = /^\s*pid = (\d+)/m.exec(out)?.[1];
  return `the launchd agent ${DAEMON_LABEL} is loaded${state ? `, ${state}` : ''}${pid ? `, pid ${pid}` : ''}`;
}

/**
 * Whether this device's daemon is up, by the two cheapest signs: its launchd
 * agent is loaded (`ks-flow stop` unloads it), or something answers on its
 * door's local port (a daemon started by hand with `ks-flow daemon` has no
 * agent). Returns a sentence about the sign, or null when neither shows.
 */
export async function daemonSign(d: { launchctl: () => string | null; doorPort: number; listening: (port: number) => Promise<boolean> }): Promise<string | null> {
  const l = launchdSign(d.launchctl());
  if (l) return l;
  if (await d.listening(d.doorPort)) return `something answers on its door port ${d.doorPort}`;
  return null;
}
