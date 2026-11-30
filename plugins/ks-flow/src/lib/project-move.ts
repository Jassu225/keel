// lib/project-move.ts — `ks-flow migrate-projects`: the one-time move of the
// store and the bucket into the per-project format (schemaVersion 2,
// docs/ks-flow-multi-project-spec.md section 4). Typed by a person in a
// terminal on one Mac; it reports first, asks once and has no --yes.
//
//   1. report   the store, the bucket, the project the rows will be given, every
//               device record, the rows and bucket objects to move (always; this
//               is all a run without --go does)
//   2. claim    after the yes, one transaction on meta/settings: projectMove =
//               {by: this device, state: running, projectId}, and schemaVersion
//               raised to 2 in the same write. Another device's running claim
//               refuses; this device's own (same project) resumes.
//               `--take-over <device>`: that device's running claim, when it has
//               not been seen for 10 minutes, becomes this device's (same
//               transaction; start, raise and project kept), then a resume.
//   3. wait     90 s from the raise, so a write an old Mac had already sent lands
//               before the copy (a resume waits only what is left of it)
//   4. project  projects/<id> created when absent (name and remotes from the
//               registry, the first free colour)
//   5. rows     read again, then, in batches of at most 500 writes and about
//               9 MiB, DIRECT (never the outbox: it drops every write while this
//               Mac is read-only):
//                 workUnits/<unit>     → workUnits/<id>~<unit>      (uid, projectId)
//                 backupUnits/<safeId> → backupUnits/<id>~<safeId>  (uid, projectId)
//               each new doc is written unless it already exists (a new-format
//               row is never overwritten, except this move's own copy of an old
//               doc that changed since: `movedFrom`), read back, and only then is
//               the old doc deleted, and only if it is unchanged since it was
//               read (a changed one is kept and copied again by the next run);
//               sessions, reminders (kinds custom and pause) and backupRuns
//               without a project get projectId merged in (never recreating a
//               doc deleted since)
//   6. bucket   per object `<prefix>/<unit>/<unit file>` (only the files a unit
//               folder holds; anything else under the prefix is reported and
//               left alone): server-side copy to <prefix>/<id>/<unit>/…, only
//               while the new name does not exist (generation precondition 0),
//               checked by checksum, then the original deleted at the
//               generation that was copied. A new name already holding the same
//               content: only the original is deleted; holding other content:
//               the newer of the two (`updated`) wins when it is the original
//               (copied over the new name at its generation), else both are
//               kept and counted. An original that cannot be deleted is listed
//               and left for the next run; it does not hold the move open.
//               Then each backup-index doc's gs:// links follow the objects
//               that moved.
//   7. done     projectMove.state = done, doneAt (only when every row moved)
//
// Every step can be run again: a run that stopped anywhere is finished by the
// same command on the same Mac, and a later run moves only what an old Mac
// wrote late. Nothing is deleted before its copy exists. Everything it touches
// is handed in (`MoveDeps`), so the tests run it on stand-in stores.
import { createHash } from 'node:crypto';
import type { StoreOp } from './db/outbox.js';
import type { DocDb, ProjectDoc, ProjectMoveClaim, SettingsDoc } from './db/types.js';
import type { GcsConfig } from './archive-core.js';
import { cardUid, isProjectId, pickColour, resolveProjectArg, rowsSharingRemote, UID_SEPARATOR } from './projects.js';
import { isUnitTail, parseObjectName, projectRoot } from './transcript-archive.js';
import { PROJECT_MOVE_SCHEMA, SCHEMA_VERSION } from './versioning.js';

/** Ops per write batch (Firestore's limit). */
export const BATCH = 500;

/** Estimated bytes per write batch (Firestore refuses a request over 10 MiB). */
export const BATCH_BYTES = 9 * 1024 * 1024;

/** How long after the raise to schemaVersion 2 the copy waits (an old Mac's last write lands first). */
export const SETTLE_MS = 90_000;

/** `--take-over` refuses while the claiming device was seen more recently than this. */
export const TAKE_OVER_QUIET_MS = 10 * 60_000;

export const SETTINGS_PATH = 'meta/settings';

/** Collections whose old docs are renamed to `<projectId>~<old id>`. */
export const RENAMED = ['workUnits', 'backupUnits'] as const;
/** Collections whose rows get `projectId` merged in. */
export const TAGGED = ['sessions', 'reminders', 'backupRuns'] as const;
export type RenamedCollection = (typeof RENAMED)[number];
export type TaggedCollection = (typeof TAGGED)[number];
export type MoveCollection = RenamedCollection | TaggedCollection | 'devices' | 'projects';

/** What needsProject reads of a tagged row. */
const TAG_FIELDS = ['kind', 'inProject', 'projectId'];

/** Reminder kinds that are about a card (D4); `note` is about the person. */
const PROJECT_REMINDER_KINDS = new Set(['custom', 'pause']);

export interface Row {
  id: string;
  data: Record<string, unknown>;
  /** The row as read, comparable: Firestore's updateTime, else a hash of the stored record. */
  version?: string;
  /** The store's own handle for a guarded write: Firestore's updateTime, PocketBase's record id. */
  ref?: unknown;
}

/**
 * One write of the move. Besides the outbox's three ops:
 *   update   merge into a doc that exists; a missing one is skipped, never created
 *   delete with `guard`   only while the doc is unchanged since it was read
 *            (`version` from the read); a changed one is skipped, a gone one is done
 */
export type MoveOp =
  | StoreOp
  | { op: 'update'; path: string; data: Record<string, unknown> }
  | { op: 'delete'; path: string; guard: { version: string; ref?: unknown } };

/** What `apply` did not write: the paths whose condition did not hold. */
export interface ApplyResult {
  skipped: string[];
}

/** The store the move runs on: Firestore (by path) or this Mac's PocketBase. */
export interface MoveStore {
  kind: 'firestore' | 'pocketbase';
  /** For the report: `Firestore project ks-flow`, `PocketBase (this Mac)`. */
  describe: string;
  getSettings(): Promise<SettingsDoc | null>;
  /** Read meta/settings and merge `fn`'s patch into it in one transaction; the merged doc, or null when `fn` returned null (nothing written). */
  transactSettings(fn: (current: SettingsDoc | null) => Partial<SettingsDoc> | null): Promise<SettingsDoc | null>;
  /** A collection's docs, each with its version; `fields` limits what is read where the store can (Firestore select). */
  list(coll: MoveCollection, fields?: string[]): Promise<Row[]>;
  /** Create projects/<doc.uid> unless it exists: false when it did. */
  createProject(doc: ProjectDoc): Promise<boolean>;
  /** Direct writes (never an outbox), at most BATCH ops; throws on failure. */
  apply(ops: MoveOp[]): Promise<ApplyResult>;
}

export interface BucketObject {
  name: string;
  size: number;
  generation?: string;
  /** Base64 checksums as Cloud Storage reports them. */
  crc32c?: string;
  md5?: string;
  updated?: string | null;
}

/** The backup bucket: only what the move needs. Failures carry Cloud Storage's HTTP `code` (404, 412). */
export interface BucketOps {
  gcs: Pick<GcsConfig, 'bucket' | 'prefix'>;
  /** Every object under the prefix (the whole bucket when there is none). */
  list(): Promise<BucketObject[]>;
  /** An object, or null when it does not exist. */
  stat(name: string): Promise<BucketObject | null>;
  /** Server-side copy of `src` (at `srcGeneration` when given) to `dest`, only while `dest`'s generation is `ifGenerationMatch` (0: absent); else 412. */
  copy(src: string, dest: string, opts: { srcGeneration?: string; ifGenerationMatch: string | number }): Promise<void>;
  /** Delete, at that generation only when given (else 412); 404 when it is gone. */
  remove(name: string, opts?: { ifGenerationMatch?: string }): Promise<void>;
}

/** A project as the registry (`ks-project list --json`) or tracked.json knows it. */
export interface RegistryProject {
  id: string;
  name: string;
  remotes: string[];
}

export interface MoveArgs {
  /** `--project <id or name>`. */
  project?: string | null;
  go: boolean;
  /** `--take-over <device id>` (with --go): finish a move that device claimed and left. */
  takeOver?: string | null;
}

export interface MoveDeps {
  /** Is stdin a terminal? */
  isTerminal: boolean;
  selfId: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  /** Ask one question; the answer line. */
  ask: (question: string) => Promise<string>;
  store: MoveStore;
  /** The bucket, or null when none is configured (the bucket step is skipped). */
  bucket: BucketOps | null;
  /** A bucket is configured but cannot be used (e.g. missing credentials): why. */
  bucketProblem?: string | null;
  /** The projects this Mac follows (board on, root here). */
  followed: RegistryProject[];
  /** Every project of this Mac's registry, followed or not (`--project` may name one). */
  registry: RegistryProject[];
  /** For the suggested backup commands: the Firestore project id, or the PocketBase data folder. */
  backupHint?: { gcpProject?: string | null; pocketbaseDir?: string | null };
}

const msg = (e: unknown): string => (e as Error)?.message ?? String(e);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** An error's code: Cloud Storage's HTTP status, Firestore's gRPC code, PocketBase's `status`. */
const codeOf = (e: unknown): number => {
  const o = e as { code?: unknown; status?: unknown } | null;
  return typeof o?.code === 'number' ? o.code : typeof o?.status === 'number' ? o.status : Number(o?.code) || 0;
};
/** A read or transaction that gave up waiting (it may still have committed). */
export const isTimeout = (e: unknown): boolean => /timed? ?out/i.test(msg(e)) || (e as Error)?.name === 'PocketbaseTimeout';

/** JSON with sorted keys: the same doc hashes the same whatever its key order. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** A version for a store with no update time: a hash of what is stored. */
export function contentVersion(v: unknown): string {
  return createHash('sha1').update(stableJson(v)).digest('hex').slice(0, 20);
}

/** An op's estimated size in a batch request. */
function opBytes(o: MoveOp): number {
  return Buffer.byteLength(JSON.stringify({ op: o.op, path: o.path, data: 'data' in o ? o.data : undefined })) + 64;
}

/** Ops in batches of at most BATCH ops and about BATCH_BYTES each (an op bigger than that goes alone). */
export function chunkOps(ops: MoveOp[], maxOps = BATCH, maxBytes = BATCH_BYTES): MoveOp[][] {
  const out: MoveOp[][] = [];
  let cur: MoveOp[] = [];
  let bytes = 0;
  for (const o of ops) {
    const b = opBytes(o);
    if (cur.length && (cur.length >= maxOps || bytes + b > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(o);
    bytes += b;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ── what counts as old ───────────────────────────────────────────────────────

/** A card or backup-index doc of the old format: its id has no `<projectId>~` (`~` never occurs in a unit). */
export function isOldId(id: string): boolean {
  return !id.includes(UID_SEPARATOR);
}

/**
 * A row of a tagged collection that has no project yet: a reminder of kind
 * custom or pause, a session that was in the project (`inProject` not false:
 * one outside it was never the project's), any backup run; and its `projectId`
 * is not a project the store has a row for. Old reminders carry the retired
 * sha hash of the common dir there, which is never a row's id.
 */
export function needsProject(coll: TaggedCollection, data: Record<string, unknown>, known: ReadonlySet<string>): boolean {
  if (coll === 'reminders' && !PROJECT_REMINDER_KINDS.has(String(data.kind))) return false;
  if (coll === 'sessions' && data.inProject === false) return false;
  const p = data.projectId;
  return !(isProjectId(p) && known.has(p));
}

/** Top-level names in the bucket's prefix that are never a unit. */
function notAUnit(first: string): boolean {
  return first === '_legacy-backup' || first.startsWith('ks-flow-backup-');
}

/**
 * What an object under the bucket's prefix is to the move:
 *   old      `<prefix>/<unit>/<unit file>` (`rest` = `<unit>/<unit file>`): moved
 *   ours     ks-flow's but not moved: under a project the store knows (or the
 *            target), the new layout, `_legacy-backup/`, a `ks-flow-backup-*` copy
 *   foreign  anything else (a stray file, a path a unit folder never holds, a
 *            bucket with no prefix that holds other things): reported, never touched
 *   outside  not under the prefix at all
 */
export function objectKind(
  gcs: Pick<GcsConfig, 'bucket' | 'prefix'>,
  name: string,
  projectId: string | null,
  known: ReadonlySet<string>,
): { kind: 'old'; rest: string } | { kind: 'ours' | 'foreign' | 'outside' } {
  const root = gcs.prefix ? `${gcs.prefix}/` : '';
  if (!name.startsWith(root)) return { kind: 'outside' };
  const rest = name.slice(root.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return { kind: 'foreign' };
  const first = rest.slice(0, slash);
  if (notAUnit(first) || first === projectId || known.has(first)) return { kind: 'ours' };
  if (parseObjectName(gcs as GcsConfig, name)) return { kind: 'ours' };
  if (!isUnitTail(rest.slice(slash + 1))) return { kind: 'foreign' };
  return { kind: 'old', rest };
}

/**
 * Where an old-layout object goes: `<prefix>/<unit>/<unit file>` → `<prefix>/<projectId>/<unit>/<unit file>`;
 * null for every object that is not old (see objectKind).
 */
export function movedObjectName(gcs: Pick<GcsConfig, 'bucket' | 'prefix'>, name: string, projectId: string, known: ReadonlySet<string>): string | null {
  const k = objectKind(gcs, name, projectId, known);
  return k.kind === 'old' ? `${projectRoot(gcs as GcsConfig, projectId)}${k.rest}` : null;
}

/** The same bytes: crc32c (and size) when both have one, else md5; size only for a store with neither (not Cloud Storage). */
export function sameContent(a: BucketObject, b: BucketObject): boolean {
  if (a.crc32c && b.crc32c) return a.crc32c === b.crc32c && a.size === b.size;
  if (a.md5 && b.md5) return a.md5 === b.md5;
  return a.size === b.size;
}

/** `a` was written after `b` (both times known). */
function newerThan(a: BucketObject, b: BucketObject): boolean {
  const ta = a.updated ? Date.parse(a.updated) : NaN;
  const tb = b.updated ? Date.parse(b.updated) : NaN;
  return Number.isFinite(ta) && Number.isFinite(tb) && ta > tb;
}

export type ObjectAction = 'copy' | 'delete' | 'overwrite' | 'conflict';

/** What to do with an old object, given its new name's object (or null). */
export function decideObject(src: BucketObject, dest: BucketObject | null): ObjectAction {
  if (!dest) return 'copy';
  if (sameContent(src, dest)) return 'delete';
  return newerThan(src, dest) ? 'overwrite' : 'conflict';
}

/** A `gs://<bucket>/<object>` link, renamed by `rename` (null: kept as it is). */
function movedUri(bucket: string, uri: unknown, rename: (object: string) => string | null): unknown {
  if (typeof uri !== 'string') return uri;
  const head = `gs://${bucket}/`;
  if (!uri.startsWith(head)) return uri;
  const to = rename(uri.slice(head.length));
  return to ? `${head}${to}` : uri;
}

/** A backup-index doc's own object links (sessions, workflow, time log), each renamed by `rename`. */
export function moveIndexLinks(data: Record<string, unknown>, bucket: string, rename: (object: string) => string | null): Record<string, unknown> {
  const out = plain(data);
  const fix = (o: unknown) => {
    if (o && typeof o === 'object' && 'object' in o) (o as Record<string, unknown>).object = movedUri(bucket, (o as Record<string, unknown>).object, rename);
  };
  const sessions = out.sessions;
  if (sessions && typeof sessions === 'object') for (const v of Object.values(sessions as Record<string, unknown>)) fix(v);
  fix(out.workflow);
  fix(out.timeLog);
  return out;
}

// ── which project ────────────────────────────────────────────────────────────

/**
 * The project the rows go to: `--project` (an id or name among the followed
 * projects, the registry and the store's rows), else the one project this Mac
 * follows. `{error}` when there is none, several, or the choice is not a
 * project id.
 */
export function chooseProject(
  arg: string | null | undefined,
  followed: readonly RegistryProject[],
  registry: readonly RegistryProject[],
  storeRows: readonly ProjectDoc[],
): { project: RegistryProject; why: string } | { error: string } {
  const all = new Map<string, RegistryProject>();
  for (const p of [...followed, ...registry]) if (!all.has(p.id)) all.set(p.id, p);
  for (const r of storeRows) if (!all.has(r.uid)) all.set(r.uid, { id: r.uid, name: r.name, remotes: r.remotes ?? [] });
  if (arg) {
    const hit = resolveProjectArg(arg, [...all.values()]);
    if (!hit) return { error: `no project "${arg}" in this Mac's registry or the store (known: ${[...all.values()].map((p) => `${p.name} (${p.id})`).join(', ') || 'none'})` };
    if (!isProjectId(hit.id) || hit.id === LEGACY_PROJECT_KEY) return { error: `"${hit.id}" is not a project id` };
    return { project: all.get(hit.id)!, why: '--project' };
  }
  if (followed.length === 1) return { project: followed[0], why: 'the only project this Mac follows' };
  if (followed.length === 0) return { error: 'this Mac follows no project: add it with ks-project add (in its folder), or name it with --project <id or name>' };
  return { error: `this Mac follows ${followed.length} projects (${followed.map((p) => `${p.name} (${p.id})`).join(', ')}): name the one the existing data belongs to with --project <id or name>` };
}

// ── the plan: what is there to move ─────────────────────────────────────────

export interface ObjectMove {
  src: string;
  dest: string;
  /** The original as listed (its generation is the one copied and deleted). */
  from: BucketObject;
  /** The new name's object as listed, or null. */
  to: BucketObject | null;
  action: ObjectAction;
}

export interface BucketPlan {
  /** Objects to copy, to copy over an older copy, or (the same content already there) only to delete. */
  objects: ObjectMove[];
  /** Objects whose new name holds other, newer content: both are kept. */
  conflicts: ObjectMove[];
  /** Objects under the prefix that are not ks-flow's: never touched. */
  foreign: string[];
}

export interface MovePlan extends BucketPlan {
  settings: SettingsDoc | null;
  projects: ProjectDoc[];
  /** Project ids with a projects row, plus the target. */
  known: Set<string>;
  devices: Row[];
  /** Old docs to rename, per collection. */
  rename: Record<RenamedCollection, Row[]>;
  /** Of those, how many already have their new doc (only the old one is deleted). */
  renameThere: Record<RenamedCollection, number>;
  /** New-format docs in the collection (for the report). */
  renamedAlready: Record<RenamedCollection, number>;
  tag: Record<TaggedCollection, Row[]>;
  /** The bucket was not read (none configured, or it cannot be used). */
  bucketSkipped: boolean;
}

/** PocketBase's key for the retired meta/project row in its `projects` table (lib/db/providers/pocketbase.ts LEGACY_PROJECT_KEY): never a project. */
export const LEGACY_PROJECT_KEY = 'legacy-meta-project';

/** A projects row that is a project (name and colour), not the retired meta/project one, which older PocketBase code kept under a project id. */
function isProjectData(d: unknown): boolean {
  return !!d && typeof (d as { name?: unknown }).name === 'string' && typeof (d as { colour?: unknown }).colour === 'string';
}

/** Project rows only (PocketBase keeps a legacy meta/project row in the same table). */
function projectRows(rows: Row[]): ProjectDoc[] {
  return rows
    .filter((r) => r.id !== LEGACY_PROJECT_KEY && isProjectData(r.data))
    .map((r) => ({ ...(r.data as unknown as ProjectDoc), uid: r.id }))
    .filter((p) => isProjectId(p.uid));
}

/** A legacy row under the project's key, filled with the project: its own fields kept, the project's over them. */
function filledProject(cur: Record<string, unknown>, doc: ProjectDoc): Record<string, unknown> {
  return { ...cur, ...plain(doc as unknown as Record<string, unknown>) };
}

/** A collection's rows by id; where two share one (PocketBase keys backup_units by project and uid), the project's own wins and another project's is not this project's doc. */
function rowsById(rows: Row[], projectId: string): Map<string, Row> {
  const out = new Map<string, Row>();
  for (const r of rows) {
    const p = str(r.data.projectId);
    if (p && p !== projectId && !isOldId(r.id)) continue;
    const had = out.get(r.id);
    if (!had || (str(had.data.projectId) !== projectId && p === projectId)) out.set(r.id, r);
  }
  return out;
}

/** Read the bucket and sort its objects. `projectId` null: counting only (no new names). */
export async function readBucketPlan(bucket: BucketOps, projectId: string | null, known: ReadonlySet<string>): Promise<BucketPlan> {
  const all = await bucket.list();
  const byName = new Map(all.map((o) => [o.name, o]));
  const objects: ObjectMove[] = [];
  const conflicts: ObjectMove[] = [];
  const foreign: string[] = [];
  for (const o of all) {
    const k = objectKind(bucket.gcs, o.name, projectId, known);
    if (k.kind === 'foreign') foreign.push(o.name);
    if (k.kind !== 'old') continue;
    const dest = projectId ? `${projectRoot(bucket.gcs as GcsConfig, projectId)}${k.rest}` : '';
    const to = projectId ? (byName.get(dest) ?? null) : null;
    const m: ObjectMove = { src: o.name, dest, from: o, to, action: decideObject(o, to) };
    (m.action === 'conflict' ? conflicts : objects).push(m);
  }
  return { objects, conflicts, foreign };
}

/** Read everything the move looks at. `projectId` null: counting only (the doctor's count). */
export async function readPlan(store: MoveStore, bucket: BucketOps | null, projectId: string | null): Promise<MovePlan> {
  const settings = await store.getSettings();
  const projects = projectRows(await store.list('projects'));
  const known = new Set(projects.map((p) => p.uid));
  if (projectId) known.add(projectId);
  const devices = await store.list('devices');
  const rename = {} as Record<RenamedCollection, Row[]>;
  const renameThere = {} as Record<RenamedCollection, number>;
  const renamedAlready = {} as Record<RenamedCollection, number>;
  for (const coll of RENAMED) {
    const rows = await store.list(coll);
    const ids = projectId ? rowsById(rows, projectId) : new Map<string, Row>();
    rename[coll] = rows.filter((r) => isOldId(r.id));
    renamedAlready[coll] = rows.length - rename[coll].length;
    renameThere[coll] = projectId ? rename[coll].filter((r) => ids.has(cardUid(projectId, r.id))).length : 0;
  }
  const tag = {} as Record<TaggedCollection, Row[]>;
  for (const coll of TAGGED) tag[coll] = (await store.list(coll, TAG_FIELDS)).filter((r) => needsProject(coll, r.data, known));
  const b: BucketPlan = bucket && projectId ? await readBucketPlan(bucket, projectId, known) : { objects: [], conflicts: [], foreign: [] };
  return { settings, projects, known, devices, rename, renameThere, renamedAlready, tag, ...b, bucketSkipped: !bucket };
}

/** Rows and objects still to move (not counting conflicts, which a person settles, nor foreign objects). */
export function leftToMove(p: MovePlan): number {
  return RENAMED.reduce((n, c) => n + p.rename[c].length, 0) + TAGGED.reduce((n, c) => n + p.tag[c].length, 0) + p.objects.length;
}

// ── the doctor's count (--count-v1 --json) ──────────────────────────────────

export interface V1Count {
  schemaVersion: number | null;
  projectMove: ProjectMoveClaim['state'] | null;
  rows: Record<RenamedCollection | TaggedCollection, number>;
  /** Rows only (bucket objects are bucketLeft). */
  total: number;
  /** Old-layout objects still in the bucket (null: no bucket, or it could not be read). */
  bucketLeft: number | null;
  /** Objects kept in both places (new name holds other, newer content); null when unknown. */
  conflicts: number | null;
  bucketError?: string;
}

/** How many project rows are still in the old format (no project), and bucket objects left: what `ks-setup doctor`'s ks-flow:schema line shows. */
export async function countV1(store: MoveStore, bucket: BucketOps | null = null): Promise<V1Count> {
  const plan = await readPlan(store, null, null);
  const rows = {} as V1Count['rows'];
  for (const c of RENAMED) rows[c] = plan.rename[c].length;
  for (const c of TAGGED) rows[c] = plan.tag[c].length;
  const s = plan.settings;
  const out: V1Count = {
    schemaVersion: typeof s?.schemaVersion === 'number' ? s.schemaVersion : null,
    projectMove: s?.projectMove?.state ?? null,
    rows,
    total: Object.values(rows).reduce((a, b) => a + b, 0),
    bucketLeft: null,
    conflicts: null,
  };
  if (bucket) {
    // The move's project, else the store's only project; with neither, objects are counted but not compared.
    const pid = str(s?.projectMove?.projectId) ?? (plan.projects.length === 1 ? plan.projects[0].uid : null);
    const target = pid && isProjectId(pid) ? pid : null;
    try {
      const known = new Set(plan.known);
      if (target) known.add(target);
      const b = await readBucketPlan(bucket, target, known);
      out.bucketLeft = b.objects.length;
      out.conflicts = target ? b.conflicts.length : null;
    } catch (e) {
      out.bucketError = msg(e);
    }
  }
  return out;
}

// ── the run ─────────────────────────────────────────────────────────────────

function deviceLabel(devices: Row[], id: string): string {
  const d = devices.find((x) => x.id === id)?.data;
  const label = str(d?.label);
  const name = str(d?.name) ?? str(d?.defaultName);
  return [label, name].filter(Boolean).join(' · ') || id;
}

function today(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** The two backup commands to run before the move (printed, never run). */
export function backupCommands(store: MoveStore, bucket: BucketOps | null, hint: MoveDeps['backupHint'], now: Date): string[] {
  const date = today(now);
  const out: string[] = [];
  const b = bucket?.gcs.bucket;
  if (store.kind === 'firestore') {
    const where = b ? `gs://${b}/ks-flow-backup-${date}/firestore` : `gs://<a bucket of yours>/ks-flow-backup-${date}/firestore`;
    out.push(`gcloud firestore export ${where} --project ${hint?.gcpProject || '<gcp project>'}`);
  } else {
    const dir = hint?.pocketbaseDir || '<data folder>/pocketbase/pb_data';
    out.push(`cp -R '${dir}' '${dir}.backup-${date}'   (with ks-flow stopped: ks-flow stop)`);
  }
  if (b) {
    const src = bucket!.gcs.prefix ? `gs://${b}/${bucket!.gcs.prefix}` : `'gs://${b}/*'`;
    const dest = bucket!.gcs.prefix ? `gs://${b}/ks-flow-backup-${date}/objects` : `gs://<another bucket>/ks-flow-backup-${date}/objects`;
    out.push(`gcloud storage cp -r ${src} ${dest}`);
  }
  return out;
}

function listSome(say: (l: string) => void, items: string[], max = 10): void {
  for (const i of items.slice(0, max)) say(`    ${i}`);
  if (items.length > max) say(`    … and ${items.length - max} more`);
}

function report(d: MoveDeps, plan: MovePlan, project: RegistryProject, why: string): void {
  const say = d.out;
  const s = plan.settings;
  say(`Store: ${d.store.describe}`);
  say(`  data format (schemaVersion): ${typeof s?.schemaVersion === 'number' ? s.schemaVersion : 'none'}`);
  const pm = s?.projectMove;
  if (pm) {
    say(`  project move: ${pm.state} (project ${pm.projectId}, by ${deviceLabel(plan.devices, pm.by)}, started ${pm.startedAt}${pm.doneAt ? `, done ${pm.doneAt}` : ''})`);
  }
  if (d.bucket) say(`Bucket: gs://${d.bucket.gcs.bucket}/${d.bucket.gcs.prefix ? `${d.bucket.gcs.prefix}/` : ''}`);
  else if (d.bucketProblem) say(`Bucket: cannot be used (${d.bucketProblem})`);
  else say('Bucket: none configured (the bucket step is skipped)');
  say(`Project the rows go to: ${project.name} (${project.id}) — ${why}`);
  say(`  projects/${project.id}: ${plan.projects.some((p) => p.uid === project.id) ? 'already in the store' : 'to be created'}`);
  const others = plan.projects.filter((p) => p.uid !== project.id);
  if (others.length) say(`  other projects in the store: ${others.map((p) => `${p.name} (${p.uid})`).join(', ')}`);
  say('Devices:');
  if (plan.devices.length === 0) say('  (none)');
  for (const dev of plan.devices) {
    const data = dev.data;
    const projects = data.projects && typeof data.projects === 'object' ? Object.keys(data.projects as object) : [];
    say(`  ${deviceLabel(plan.devices, dev.id)} (${dev.id}) — projectPath ${str(data.projectPath) ?? '-'}${projects.length ? `; projects ${projects.join(', ')}` : ''}`);
  }
  say('To move:');
  for (const c of RENAMED) {
    const there = plan.renameThere[c];
    say(`  ${c.padEnd(12)} rename ${plan.rename[c].length}${there ? ` (${there} already have their new doc: only the old one is deleted)` : ''}; already new: ${plan.renamedAlready[c]}`);
  }
  for (const c of TAGGED) say(`  ${c.padEnd(12)} tag ${plan.tag[c].length}${c === 'reminders' ? ' (kinds custom and pause)' : ''}`);
  if (!plan.bucketSkipped) {
    const same = plan.objects.filter((o) => o.action === 'delete').length;
    const over = plan.objects.filter((o) => o.action === 'overwrite').length;
    const notes = [same ? `${same} already copied: only the original is deleted` : '', over ? `${over} newer than the copy under the new name: copied over it` : ''].filter(Boolean);
    say(`  bucket       move ${plan.objects.length} object(s)${notes.length ? ` (${notes.join('; ')})` : ''}`);
    if (plan.conflicts.length) {
      say(`  bucket       ${plan.conflicts.length} object(s) whose new name already holds other, newer content: both are kept; look at them by hand:`);
      listSome(say, plan.conflicts.map((o) => `${o.src} (${o.from.size} B, ${o.from.updated ?? '?'}) vs ${o.dest} (${o.to?.size} B, ${o.to?.updated ?? '?'})`));
    }
    if (plan.foreign.length) {
      say(`  bucket       ${plan.foreign.length} object(s) under the prefix that are not ks-flow's: left alone`);
      listSome(say, plan.foreign);
    }
  }
}

/**
 * The claim's patch, or null to refuse: a running move by another device, or
 * this device's for another project. A done move (or none) is claimed anew;
 * this device's running one for the same project is resumed (its start and
 * raise kept). schemaVersion goes to 2 in the same write.
 */
export function claimPatch(cur: SettingsDoc | null, self: string, projectId: string, now: string): Partial<SettingsDoc> | null {
  if (!cur) return null;
  const pm = cur.projectMove ?? null;
  if (pm?.state === 'running' && (pm.by !== self || pm.projectId !== projectId)) return null;
  const was = typeof cur.schemaVersion === 'number' ? cur.schemaVersion : 0;
  const raise = was < PROJECT_MOVE_SCHEMA;
  const resume = pm?.state === 'running';
  const claim: ProjectMoveClaim = {
    by: self,
    startedAt: resume ? pm.startedAt : now,
    state: 'running',
    projectId,
    schemaRaisedAt: raise ? now : (pm?.schemaRaisedAt ?? null),
    doneAt: null,
  };
  return {
    projectMove: claim,
    ...(raise ? { schemaVersion: PROJECT_MOVE_SCHEMA, versionBy: self, versionAt: now } : {}),
  };
}

/**
 * `--take-over`'s patch: `from`'s running claim for `projectId` becomes
 * `self`'s, its start, raise and project kept; null (nothing written) when the
 * claim is not running, or is another device's or another project's.
 */
export function takeOverPatch(cur: SettingsDoc | null, from: string, self: string, projectId: string): Partial<SettingsDoc> | null {
  const pm = cur?.projectMove;
  if (!pm || pm.state !== 'running' || pm.by !== from || pm.projectId !== projectId) return null;
  return { projectMove: { by: self, startedAt: pm.startedAt, state: 'running', projectId: pm.projectId, schemaRaisedAt: pm.schemaRaisedAt ?? null, doneAt: null } };
}

/** A device's last heartbeat (`devices/<id>.lastSeenAt`), or null. */
function lastSeen(devices: Row[], id: string): string | null {
  return str(devices.find((x) => x.id === id)?.data.lastSeenAt);
}

/** What the bucket step did with one object. */
type ObjectOutcome = { kind: 'moved'; copied: boolean; over: boolean } | { kind: 'conflict'; to: BucketObject } | { kind: 'left'; why: string };

/**
 * Move one object: copy (only onto an absent new name, or over the older copy
 * at its generation), check the copy by checksum, delete the original at the
 * generation that was copied. A precondition that fails means the new name
 * changed under us: look at it again (at most three times). Throws only when a
 * copy fails for another reason, or a copy is not there afterwards (the move
 * stops; nothing was deleted).
 */
async function moveObject(b: BucketOps, o: ObjectMove): Promise<ObjectOutcome> {
  const src = o.from;
  let to = o.to;
  let copied = false;
  let over = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const action = decideObject(src, to);
    if (action === 'conflict') return { kind: 'conflict', to: to! };
    if (action === 'copy' || action === 'overwrite') {
      try {
        await b.copy(src.name, o.dest, { srcGeneration: src.generation, ifGenerationMatch: action === 'copy' ? 0 : (to!.generation ?? '') });
      } catch (e) {
        const c = codeOf(e);
        if (c === 404) return { kind: 'left', why: 'not found at the listed generation (changed or gone since it was listed): the next run looks at it again' };
        if (c !== 412) throw e;
        to = await b.stat(o.dest); // the new name changed since it was read: decide again
        continue;
      }
      copied = true;
      over = over || action === 'overwrite';
      const there = await b.stat(o.dest);
      if (!there) throw new Error(`the copy ${o.dest} is not there; ${src.name} is kept`);
      if (!sameContent(there, src)) {
        to = there; // written over again since the copy: decide again
        continue;
      }
    }
    try {
      await b.remove(src.name, src.generation ? { ifGenerationMatch: src.generation } : undefined);
      return { kind: 'moved', copied, over };
    } catch (e) {
      const c = codeOf(e);
      if (c === 404) return { kind: 'moved', copied, over };
      if (c === 412) return { kind: 'left', why: 'changed since it was listed (a newer upload): the next run looks at it again' };
      return { kind: 'left', why: `not deleted (${msg(e)})` };
    }
  }
  return { kind: 'left', why: 'its new name kept changing during the move: the next run looks at it again' };
}

/** Exit code: 0 moved, nothing to move, or report only; 1 refused, declined or failed. */
export async function migrateProjects(args: MoveArgs, d: MoveDeps): Promise<number> {
  const say = d.out;
  const self = d.selfId;
  const takeOver = args.takeOver ?? null;
  if (takeOver && !args.go) {
    say('--take-over goes with --go. Nothing written.');
    return 1;
  }

  // ── 1. report (nothing is written) ────────────────────────────────────────
  let rows: ProjectDoc[];
  let settings: SettingsDoc | null;
  try {
    settings = await d.store.getSettings();
    rows = projectRows(await d.store.list('projects'));
  } catch (e) {
    say(`The store (${d.store.describe}) does not answer (${msg(e)}). Nothing written.`);
    return 1;
  }
  if (!settings) {
    say(`The store (${d.store.describe}) has no meta/settings: it is a new board (it starts on data format ${PROJECT_MOVE_SCHEMA}) or one from before devices (run the device backfill first). Nothing to move.`);
    return 0;
  }
  if (typeof settings.schemaVersion === 'number' && settings.schemaVersion > SCHEMA_VERSION) {
    say(`The store's data format (${settings.schemaVersion}) is newer than this ks-flow's (${SCHEMA_VERSION}): update ks-flow first (ks-flow update).`);
    return 1;
  }
  const chosen = chooseProject(args.project, d.followed, d.registry, rows);
  if ('error' in chosen) {
    say(`Which project the existing data belongs to: ${chosen.error}. Nothing written.`);
    return 1;
  }
  const project = chosen.project;
  // D2: a store row for the same repository under another id means this Mac's registry id is not the store's.
  const twin = rowsSharingRemote(rows, project.remotes).find((r) => r.uid !== project.id);
  if (twin) {
    say(`The store already has project ${twin.name} (${twin.uid}) with the same git remote as ${project.name} (${project.id}): the rows belong under that id. Run again with --project ${twin.uid}. Nothing written.`);
    return 1;
  }

  let plan: MovePlan;
  try {
    plan = await readPlan(d.store, d.bucket, project.id);
  } catch (e) {
    say(`Reading the store or the bucket failed (${msg(e)}). Nothing written.`);
    return 1;
  }
  report(d, plan, project, chosen.why);

  const pm = plan.settings?.projectMove ?? null;
  const schema = typeof plan.settings?.schemaVersion === 'number' ? plan.settings.schemaVersion : 0;
  const othersRunning = pm?.state === 'running' && pm.by !== self;
  const ownOtherProject = pm?.state === 'running' && pm.by === self && pm.projectId !== project.id;
  const left = leftToMove(plan);
  let resuming = pm?.state === 'running' && pm.by === self && pm.projectId === project.id;

  if (takeOver) {
    if (pm?.state !== 'running') {
      say(`There is no running move to take over${pm ? ` (the move is ${pm.state})` : ''}. Nothing written.`);
      return 1;
    }
    if (pm.by === self) {
      say('The running move is this Mac\'s own: run the command without --take-over to finish it. Nothing written.');
      return 1;
    }
    if (pm.by !== takeOver) {
      say(`The running move is ${deviceLabel(plan.devices, pm.by)}'s (${pm.by}), not ${takeOver}'s. Nothing written.`);
      return 1;
    }
    if (pm.projectId !== project.id) {
      say(`The running move is for project ${pm.projectId}: run it again with --project ${pm.projectId}. Nothing written.`);
      return 1;
    }
    const seen = lastSeen(plan.devices, pm.by);
    const at = seen ? Date.parse(seen) : NaN;
    say(`${deviceLabel(plan.devices, pm.by)} (${pm.by}) last seen: ${seen ?? 'never (no heartbeat on record)'}`);
    if (Number.isFinite(at) && d.now().getTime() - at < TAKE_OVER_QUIET_MS) {
      say(`That Mac is still running (seen in the last ${TAKE_OVER_QUIET_MS / 60_000} minutes); let it finish there. Nothing written.`);
      return 1;
    }
    resuming = true;
  } else if (othersRunning) {
    say(`A move is running on ${deviceLabel(plan.devices, pm!.by)} (started ${pm!.startedAt}): let it finish there (run the same command on that Mac to resume it).`);
    say(`If that Mac is gone or its device id changed, finish it here: ks-flow migrate-projects --go --take-over ${pm!.by} (refused while that Mac was seen in the last ${TAKE_OVER_QUIET_MS / 60_000} minutes).`);
    return args.go ? 1 : 0;
  }
  if (ownOtherProject) {
    say(`This Mac's unfinished move is for project ${pm!.projectId}: run it again with --project ${pm!.projectId} to finish it.`);
    return args.go ? 1 : 0;
  }
  if (schema >= PROJECT_MOVE_SCHEMA && !resuming && left === 0) {
    say(pm?.state === 'done' ? `Already moved (done ${pm.doneAt ?? ''} by ${deviceLabel(plan.devices, pm.by)}): nothing left to move.` : 'The data is already in the per-project format: nothing to move.');
    return 0;
  }
  if (d.bucketProblem) {
    say(`The bucket cannot be used (${d.bucketProblem}): its objects would stay in the old layout. Fix that first.${args.go ? ' Nothing written.' : ''}`);
    if (args.go) return 1;
  }
  say('');
  say('Back up first (run these yourself; this command never does):');
  for (const c of backupCommands(d.store, d.bucket, d.backupHint, d.now())) say(`  ${c}`);
  say('');
  if (takeOver) say(`Taking over: this Mac finishes the move ${deviceLabel(plan.devices, takeOver)} started at ${pm!.startedAt}.`);
  else if (resuming) say('This Mac started this move and it did not finish: running it again finishes it.');
  if (!args.go) {
    say('Nothing written. To move: ks-flow migrate-projects --go' + (args.project ? ` --project ${args.project}` : ''));
    return 0;
  }
  if (!d.isTerminal) {
    say('migrate-projects asks before it writes, so it needs a terminal: run it yourself in one (it has no --yes).');
    return 1;
  }
  say(`While it runs, every board is read-only and every daemon waits (about ${SETTLE_MS / 1000} s plus the copy).`);
  const question = takeOver
    ? `Take over the move from ${deviceLabel(plan.devices, takeOver)} (${takeOver}) and finish it here, into project ${project.name} (${project.id})? [y/N] `
    : `Move the data into project ${project.name} (${project.id})? [y/N] `;
  const answer = (await d.ask(question)).trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') {
    say('nothing written');
    return 1;
  }

  const stopped = (what: string, e: unknown): number => {
    say(`Stopped while ${what} (${msg(e)}).`);
    if (isTimeout(e)) say('It gave up waiting, so the write may have landed anyway: run the command again to see.');
    say('Nothing old was deleted before its copy existed. Run the same command again on this Mac to finish the move (every board stays read-only until then).');
    return 1;
  };

  // ── 2. claim (or take over), with schemaVersion 2 in the same write ───────
  let claimed: SettingsDoc | null;
  try {
    claimed = await d.store.transactSettings((cur) => (takeOver ? takeOverPatch(cur, takeOver, self, project.id) : claimPatch(cur, self, project.id, d.now().toISOString())));
  } catch (e) {
    if (isTimeout(e)) {
      say(`Claiming the move in meta/settings gave up waiting (${msg(e)}): the claim may have landed; run the command again to see.`);
      return 1;
    }
    return stopped('claiming the move in meta/settings', e);
  }
  const claim = claimed?.projectMove;
  if (!claimed || !claim || claim.by !== self || claim.state !== 'running' || claim.projectId !== project.id) {
    const now = await d.store.getSettings().catch(() => null);
    const other = now?.projectMove;
    say(other?.state === 'running' ? `A move is running on ${deviceLabel(plan.devices, other.by)} (started ${other.startedAt}): nothing written.` : 'meta/settings could not be claimed: nothing written.');
    return 1;
  }
  if (takeOver) say(`Took over the move started at ${claim.startedAt}: it is this Mac's now.`);
  else say(resuming ? `Resumed the move this Mac started at ${claim.startedAt}.` : `Claimed the move (meta/settings.projectMove: running; schemaVersion ${claimed.schemaVersion}).`);

  // ── 3. wait for an old Mac's last write ───────────────────────────────────
  const raisedAt = claim.schemaRaisedAt ? Date.parse(claim.schemaRaisedAt) : NaN;
  if (Number.isFinite(raisedAt)) {
    const wait = Math.max(0, Math.min(SETTLE_MS, raisedAt + SETTLE_MS - d.now().getTime()));
    if (wait > 0) {
      say(`Waiting ${Math.ceil(wait / 1000)} s so a write an old Mac had already sent lands before the copy …`);
      await d.sleep(wait);
    }
  }

  // ── 4. projects/<id> ──────────────────────────────────────────────────────
  try {
    const current = projectRows(await d.store.list('projects'));
    if (!current.some((p) => p.uid === project.id)) {
      const doc: ProjectDoc = {
        uid: project.id,
        name: project.name,
        colour: pickColour(current.map((p) => p.colour).filter((c): c is string => typeof c === 'string')),
        remotes: project.remotes,
        createdAt: d.now().toISOString(),
        createdBy: self,
      };
      const made = await d.store.createProject(plain(doc));
      say(made ? `Created projects/${project.id} (${project.name}, ${doc.colour}).` : `projects/${project.id} is already there.`);
    }
  } catch (e) {
    return stopped(`creating projects/${project.id}`, e);
  }

  // ── 5. rows, read again after the wait ────────────────────────────────────
  let fresh: MovePlan;
  try {
    fresh = await readPlan(d.store, d.bucket, project.id);
  } catch (e) {
    return stopped('reading the store again', e);
  }
  const totals: string[] = [];
  const batches = async (ops: MoveOp[]): Promise<string[]> => {
    const skipped: string[] = [];
    for (const chunk of chunkOps(ops)) skipped.push(...(await d.store.apply(chunk)).skipped);
    return skipped;
  };
  /** This move's mark on the new docs it writes: which old doc version each copy holds. */
  const moveId = claim.startedAt;
  let rowsLeft = 0;
  for (const coll of RENAMED) {
    const seen = new Set<string>();
    const old: Row[] = [];
    const twins: Row[] = [];
    for (const r of fresh.rename[coll]) {
      (seen.has(r.id) ? twins : old).push(r);
      seen.add(r.id);
    }
    if (twins.length) say(`  ${coll}: ${twins.length} more old row(s) with an id already seen (another old project key): left for a person (${twins.slice(0, 3).map((r) => r.id).join(', ')})`);
    if (old.length === 0) continue;
    try {
      const before = rowsById(await d.store.list(coll), project.id);
      const sets: MoveOp[] = [];
      let again = 0;
      for (const r of old) {
        const uid = cardUid(project.id, r.id);
        const there = before.get(uid);
        const mark = { move: moveId, version: r.version ?? '' };
        if (there) {
          // A new-format doc is never overwritten, except this move's own copy of an old doc that changed since.
          const m = there.data.movedFrom as { move?: unknown; version?: unknown } | undefined;
          if (!m || m.move !== moveId || m.version === mark.version) continue;
          again++;
        }
        const data: Record<string, unknown> = { ...plain(r.data), uid, projectId: project.id, movedFrom: mark };
        if (coll === 'workUnits' && !str(data.unitId)) data.unitId = r.id;
        sets.push({ op: 'set', path: `${coll}/${uid}`, data });
      }
      await batches(sets);
      // Read back: an old doc goes only once its new one is there.
      const after = rowsById(await d.store.list(coll), project.id);
      const missing = old.filter((r) => !after.has(cardUid(project.id, r.id)));
      if (missing.length) throw new Error(`${missing.length} new ${coll} doc(s) not found after the write (${missing.slice(0, 3).map((r) => r.id).join(', ')})`);
      // …and only while it is unchanged since it was read; a changed one stays and is copied again by the next run.
      const changed = await batches(old.map((r) => ({ op: 'delete' as const, path: `${coll}/${r.id}`, guard: { version: r.version ?? '', ref: r.ref } })));
      rowsLeft += changed.length;
      say(
        `  ${coll}: ${sets.length} written${again ? ` (${again} copied again: the old doc had changed)` : ''}, ${old.length - sets.length} already there, ${old.length - changed.length} old doc(s) deleted` +
          (changed.length ? `; ${changed.length} changed since read: kept, copied again by the next run` : ''),
      );
      totals.push(`${coll} ${old.length - changed.length}`);
    } catch (e) {
      return stopped(`moving ${coll}`, e);
    }
  }
  for (const coll of TAGGED) {
    const rowsToTag = fresh.tag[coll];
    if (rowsToTag.length === 0) continue;
    try {
      // update, never set: a row deleted since the plan stays deleted.
      const gone = await batches(rowsToTag.map((r) => ({ op: 'update' as const, path: `${coll}/${r.id}`, data: { projectId: project.id } })));
      say(`  ${coll}: ${rowsToTag.length - gone.length} given the project${gone.length ? ` (${gone.length} deleted since read: not recreated)` : ''}`);
      totals.push(`${coll} ${rowsToTag.length - gone.length}`);
    } catch (e) {
      return stopped(`tagging ${coll}`, e);
    }
  }

  // ── 6. bucket, then the backup index's links ──────────────────────────────
  const conflicts: string[] = fresh.conflicts.map((o) => o.src);
  const stragglers: string[] = [];
  if (d.bucket) {
    let copied = 0;
    let removed = 0;
    let over = 0;
    for (const o of fresh.objects) {
      let r: ObjectOutcome;
      try {
        r = await moveObject(d.bucket, o);
      } catch (e) {
        say(`  bucket: ${copied} copied, ${removed} original(s) deleted before the stop`);
        return stopped(`moving ${o.src}`, e);
      }
      if (r.kind === 'moved') {
        removed++;
        if (r.copied) copied++;
        if (r.over) over++;
      } else if (r.kind === 'conflict') conflicts.push(o.src);
      else stragglers.push(`${o.src}: ${r.why}`);
      if (removed && removed % 200 === 0) say(`  bucket: ${removed}/${fresh.objects.length}`);
    }
    if (fresh.objects.length) {
      say(`  bucket: ${copied} copied${over ? ` (${over} over an older copy)` : ''}, ${removed} original(s) deleted`);
      totals.push(`bucket objects ${removed}`);
    }
    try {
      const relinked = await relink(d.store, d.bucket, project.id, fresh.known, batches);
      if (relinked) say(`  backupUnits: ${relinked} doc(s) point at the objects' new names`);
    } catch (e) {
      return stopped('pointing the backup index at the new object names', e);
    }
  }
  if (conflicts.length) {
    say(`  bucket: ${conflicts.length} object(s) kept in both places (the new name holds other, newer content): look at them by hand`);
    listSome(say, conflicts);
  }
  if (stragglers.length) {
    say(`  bucket: ${stragglers.length} object(s) still under the old name (the move does not wait for them; run the command again to retry):`);
    listSome(say, stragglers);
  }
  if (fresh.foreign.length) say(`  bucket: ${fresh.foreign.length} object(s) under the prefix that are not ks-flow's: left alone`);

  if (rowsLeft) {
    say(`Not done: ${rowsLeft} old row(s) changed while being moved. Run the same command again on this Mac to copy them again (every board stays read-only until then).`);
    return 1;
  }

  // ── 7. done ───────────────────────────────────────────────────────────────
  try {
    const done = await d.store.transactSettings((cur) => {
      const c = cur?.projectMove;
      if (!c || c.state !== 'running' || c.by !== self) return null;
      return { projectMove: { ...c, state: 'done', doneAt: d.now().toISOString() } };
    });
    if (!done) {
      say('The claim in meta/settings is no longer this Mac\'s: the move was not marked done. Run the command again.');
      return 1;
    }
  } catch (e) {
    return stopped('marking the move done', e);
  }
  say(`Moved into ${project.name} (${project.id}): ${totals.length ? totals.join(', ') : 'nothing was left to move'}.`);
  say('Every daemon on new code writes again; a Mac on older code is read-only until it updates, which it does by itself.');
  return 0;
}

/**
 * Point each of the project's backup-index docs at the objects' new names,
 * once the bucket step moved them: a link is renamed when its new name exists
 * and the old one is gone (or holds the same content). Links to an object
 * still in the old place only (a conflict, a straggler) are kept. The number
 * of docs written.
 */
async function relink(
  store: MoveStore,
  bucket: BucketOps,
  projectId: string,
  known: ReadonlySet<string>,
  batches: (ops: MoveOp[]) => Promise<string[]>,
): Promise<number> {
  const objects = new Map((await bucket.list()).map((o) => [o.name, o]));
  const rename = (name: string): string | null => {
    const dest = movedObjectName(bucket.gcs, name, projectId, known);
    const to = dest ? objects.get(dest) : undefined;
    if (!dest || !to) return null;
    const from = objects.get(name);
    return !from || sameContent(from, to) ? dest : null;
  };
  const ops: MoveOp[] = [];
  for (const r of rowsById(await store.list('backupUnits'), projectId).values()) {
    if (isOldId(r.id) || !r.id.startsWith(`${projectId}${UID_SEPARATOR}`)) continue;
    const next = moveIndexLinks(r.data, bucket.gcs.bucket, rename);
    const patch: Record<string, unknown> = {};
    for (const k of ['sessions', 'workflow', 'timeLog']) if (k in r.data && stableJson(next[k]) !== stableJson(r.data[k])) patch[k] = next[k];
    if (Object.keys(patch).length) ops.push({ op: 'update', path: `backupUnits/${r.id}`, data: patch });
  }
  const gone = await batches(ops);
  return ops.length - gone.length;
}

// ── a MoveStore over a DocDb (the tests' in-memory one) ─────────────────────

/**
 * The move over a DocDb. A conditional op is checked with a read just before
 * the write, not atomically: right for the in-memory store the tests use. On
 * Firestore the move uses firestoreMoveStore, whose conditions are the
 * server's own preconditions.
 */
export function docDbMoveStore(db: DocDb, describe: string, kind: MoveStore['kind'] = 'firestore'): MoveStore {
  return {
    kind,
    describe,
    async getSettings() {
      return (await db.get(SETTINGS_PATH)) as SettingsDoc | null;
    },
    async transactSettings(fn) {
      if (!db.transact) throw new Error('this store has no transactions');
      return (await db.transact(SETTINGS_PATH, (cur) => {
        const p = fn(cur as SettingsDoc | null);
        return p ? plain(p as Record<string, unknown>) : null;
      })) as SettingsDoc | null;
    },
    async list(coll, fields) {
      return (await db.list(coll, fields)).map((r) => ({ ...r, version: contentVersion(r.data) }));
    },
    async createProject(doc) {
      const path = `projects/${doc.uid}`;
      if (await db.create(path, plain(doc) as unknown as Record<string, unknown>)) return true;
      // A doc there that is not a project row (no name or colour) is filled with the project.
      const cur = await db.get(path);
      if (!cur || isProjectData(cur)) return false;
      await db.write([{ op: 'set', path, data: filledProject(cur, doc) }]);
      return true;
    },
    async apply(ops) {
      if (ops.length > BATCH) throw new Error(`a batch holds at most ${BATCH} writes (got ${ops.length})`);
      const skipped: string[] = [];
      const write: StoreOp[] = [];
      for (const o of ops) {
        if (o.op === 'update') {
          if (await db.get(o.path)) write.push({ op: 'merge', path: o.path, data: o.data });
          else skipped.push(o.path);
        } else if ('guard' in o) {
          const cur = await db.get(o.path);
          if (!cur) continue; // gone already: done
          if (contentVersion(cur) === o.guard.version) write.push({ op: 'delete', path: o.path });
          else skipped.push(o.path);
        } else write.push(o);
      }
      if (write.length) await db.write(write);
      return { skipped };
    },
  };
}

// ── a MoveStore over Firestore itself (server-side preconditions) ───────────

/** The few firebase-admin Firestore calls the move makes. */
export interface FsTime {
  seconds: number;
  nanoseconds: number;
}
export interface FsSnap {
  id: string;
  exists?: boolean;
  updateTime?: FsTime;
  data(): Record<string, unknown> | undefined;
}
export interface FsBatch {
  set(ref: unknown, data: Record<string, unknown>, opts?: { merge: boolean }): unknown;
  update(ref: unknown, data: Record<string, unknown>): unknown;
  delete(ref: unknown, precondition?: { lastUpdateTime: unknown }): unknown;
  commit(): Promise<unknown>;
}
export interface FsQuery {
  get(): Promise<{ docs: FsSnap[] }>;
}
export interface FsLike {
  doc(path: string): { get(): Promise<FsSnap> };
  collection(path: string): FsQuery & { select(...fields: string[]): FsQuery };
  batch(): FsBatch;
}

/** firebase-admin's gRPC codes the conditions fail with. */
const NOT_FOUND = 5;
const FAILED_PRECONDITION = 9;

/** How long a read of the move waits (a big collection takes a while; offline, firebase-admin would wait 15 min). */
export const FS_READ_TIMEOUT_MS = 60_000;

function readTimed<T>(p: Promise<T>, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(`firestore read of ${what} timed out after ${FS_READ_TIMEOUT_MS / 1000}s`)), FS_READ_TIMEOUT_MS);
    t.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

const timeVersion = (t: FsTime | undefined): string | undefined => (t ? `${t.seconds}.${String(t.nanoseconds).padStart(9, '0')}` : undefined);

/**
 * The move on Firestore: reads, the settings transaction and project create
 * through `db` (directFirestoreDocDb: no outbox, no write gate), the rows'
 * lists and writes on `fs` itself so each row carries its updateTime and the
 * conditional ops are Firestore preconditions: `update` (the doc must exist)
 * and a delete at `lastUpdateTime`. One failing condition fails the whole
 * batch with nothing written, so that batch is then written one op at a time.
 */
export function firestoreMoveStore(db: DocDb, fs: FsLike, describe: string): MoveStore {
  const base = docDbMoveStore(db, describe, 'firestore');
  const put = (b: FsBatch, o: MoveOp): void => {
    const ref = fs.doc(o.path);
    if ('guard' in o) b.delete(ref, { lastUpdateTime: o.guard.ref });
    else if (o.op === 'update') b.update(ref, o.data);
    else if (o.op === 'delete') b.delete(ref);
    else if (o.op === 'merge') b.set(ref, o.data ?? {}, { merge: true });
    else b.set(ref, o.data ?? {});
  };
  return {
    ...base,
    async list(coll, fields) {
      const c = fs.collection(coll);
      const snap = await readTimed((fields ? c.select(...fields) : c).get(), coll);
      return snap.docs.map((d) => ({ id: d.id, data: d.data() ?? {}, version: timeVersion(d.updateTime), ref: d.updateTime }));
    },
    async apply(ops) {
      if (ops.length > BATCH) throw new Error(`a batch holds at most ${BATCH} writes (got ${ops.length})`);
      if (ops.length === 0) return { skipped: [] };
      const conditional = ops.some((o) => o.op === 'update' || 'guard' in o);
      for (const o of ops) if ('guard' in o && !o.guard.ref) throw new Error(`no update time for the guarded delete of ${o.path}`);
      try {
        const b = fs.batch();
        for (const o of ops) put(b, o);
        await b.commit();
        return { skipped: [] };
      } catch (e) {
        if (!conditional || ![NOT_FOUND, FAILED_PRECONDITION].includes(codeOf(e))) throw e;
      }
      const skipped: string[] = [];
      for (const o of ops) {
        try {
          const b = fs.batch();
          put(b, o);
          await b.commit();
        } catch (e) {
          const c = codeOf(e);
          if (o.op === 'update' && c === NOT_FOUND) skipped.push(o.path);
          else if ('guard' in o && (c === FAILED_PRECONDITION || c === NOT_FOUND)) {
            if ((await readTimed(fs.doc(o.path).get(), o.path)).exists) skipped.push(o.path); // changed; a gone one is done
          } else throw e;
        }
      }
      return { skipped };
    },
  };
}

// ── a MoveStore over this Mac's PocketBase ──────────────────────────────────

/** The few PocketBase client calls the move makes (the SDK's RecordService has them). */
export interface PbRecord {
  id: string;
  [field: string]: unknown;
}
export interface PbCollection {
  getFullList(): Promise<PbRecord[]>;
  getOne(id: string): Promise<PbRecord>;
  create(body: Record<string, unknown>): Promise<PbRecord>;
  update(id: string, body: Record<string, unknown>): Promise<PbRecord>;
  delete(id: string): Promise<unknown>;
}
export interface PbLike {
  collection(name: string): PbCollection;
}

/** Each store collection's PocketBase table, its id column and the columns mirrored out of `data`. */
const PB_TABLES: Record<MoveCollection, { table: string; idField: 'key' | 'uid'; mirror: (data: Record<string, unknown>) => Record<string, unknown> }> = {
  workUnits: { table: 'work_units', idField: 'key', mirror: (d) => ({ projectKey: str(d.projectId) ?? '' }) },
  sessions: {
    table: 'sessions',
    idField: 'key',
    mirror: (d) => ({ projectKey: str(d.projectId) ?? '', inProject: d.inProject === true, archived: d.archived === true }),
  },
  reminders: { table: 'reminders', idField: 'uid', mirror: (d) => ({ projectKey: str(d.projectId) ?? '', unitKey: str(d.unitId) ?? '' }) },
  backupUnits: { table: 'backup_units', idField: 'uid', mirror: (d) => ({ projectKey: str(d.projectId) ?? '' }) },
  backupRuns: { table: 'backup_runs', idField: 'uid', mirror: (d) => ({ projectKey: str(d.projectId) ?? '', startedAt: str(d.startedAt) ?? '' }) },
  devices: { table: 'devices', idField: 'key', mirror: () => ({}) },
  projects: { table: 'projects', idField: 'key', mirror: () => ({}) },
};

/** backup_units is unique on (projectKey, uid): a uid alone does not name one record there. */
const COMPOSITE: ReadonlySet<MoveCollection> = new Set(['backupUnits']);

const statusOf = (e: unknown): number => (e as { status?: number } | null)?.status ?? 0;

/** A record's version: its `updated` time when the table has one (ks-flow's have none), else a hash of the record. */
function pbVersion(r: PbRecord): string {
  if (typeof r.updated === 'string' && r.updated) return r.updated;
  const { id: _id, collectionId: _c, collectionName: _n, expand: _e, ...rest } = r;
  return contentVersion(rest);
}

/**
 * The move on PocketBase (one Mac's own store). The client is the move's own
 * (migrate-projects.ts builds it), never the daemon's provider, so its writes
 * pass while the provider's write gate holds the daemon read-only. A doc is a
 * record whose id column (`key` or `uid`) holds the doc id and whose `data`
 * holds the doc; `projectKey` (the old sha hash) follows `data.projectId` on
 * every record the move writes, so the board's projectKey filters see the
 * registry id. backup_units records are looked up by projectKey and uid
 * together (its unique index). Writes go one record at a time, in order: a
 * rename's new record is created before the old one is deleted. Not atomic
 * across a batch, which the move does not need (every step is checked and can
 * be run again). PocketBase's API has no conditional write: a guarded delete
 * and an `update` read the record just before writing it, so a write landing
 * between that read and the write is not seen (the daemon is read-only for the
 * whole move, which is what keeps that window empty).
 */
export function pocketbaseMoveStore(pb: PbLike): MoveStore {
  const records = async (coll: MoveCollection): Promise<PbRecord[]> => {
    const t = PB_TABLES[coll];
    return (await pb.collection(t.table).getFullList()).filter((r) => typeof r[t.idField] === 'string' && r[t.idField]);
  };
  const keyOf = (coll: MoveCollection, id: string, projectKey: string | null): string => (COMPOSITE.has(coll) ? `${projectKey ?? ''}\u0000${id}` : id);
  const recKey = (coll: MoveCollection, r: PbRecord): string => keyOf(coll, r[PB_TABLES[coll].idField] as string, str(r.projectKey) ?? '');
  /** The project key a write to `id` of a composite table is for: the data's project, else the uid's `<projectId>~`. */
  const projectKeyFor = (id: string, data: Record<string, unknown> | undefined): string | null =>
    str(data?.projectId) ?? (id.includes(UID_SEPARATOR) ? id.slice(0, id.indexOf(UID_SEPARATOR)) : null);
  const settingsRecord = async (): Promise<PbRecord | null> => (await pb.collection('meta').getFullList()).find((r) => r.key === 'settings') ?? null;
  const dataOf = (r: PbRecord | null | undefined): Record<string, unknown> => (r?.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : {});
  const split = (path: string): { coll: MoveCollection; id: string } => {
    const i = path.indexOf('/');
    const coll = path.slice(0, i) as MoveCollection;
    if (!(coll in PB_TABLES) || coll === 'devices' || coll === 'projects') throw new Error(`not a collection the move writes: ${path}`);
    return { coll, id: path.slice(i + 1) };
  };
  return {
    kind: 'pocketbase',
    describe: 'PocketBase (this Mac)',
    async getSettings() {
      const r = await settingsRecord();
      return r ? (dataOf(r) as unknown as SettingsDoc) : null;
    },
    async transactSettings(fn) {
      // No transactions over PocketBase's API: the record is read again by id
      // right before the write, and nothing else is awaited between the two.
      // A write to meta/settings landing in that window would be overwritten;
      // the daemon writes none while it is read-only (below data format 2 or
      // while a move runs), so what is left is the board's own settings save.
      const found = await settingsRecord();
      if (!found) {
        fn(null);
        return null;
      }
      const r = await pb.collection('meta').getOne(found.id);
      const cur = dataOf(r);
      const patch = fn(cur as unknown as SettingsDoc);
      if (!patch) return null;
      const next = { ...cur, ...plain(patch as Record<string, unknown>) };
      await pb.collection('meta').update(r.id, { data: next });
      return next as unknown as SettingsDoc;
    },
    async list(coll) {
      const out: Row[] = [];
      for (const r of await records(coll)) {
        const id = r[PB_TABLES[coll].idField] as string;
        const data = dataOf(r);
        out.push({ id, data: coll === 'devices' ? { ...data, deviceId: id } : data, version: pbVersion(r), ref: r.id });
      }
      return out.sort((a, b) => a.id.localeCompare(b.id));
    },
    async createProject(doc) {
      // false only for a project row already there. A row under that key with
      // no name or colour is the retired meta/project, which older code kept
      // under a project id: it is filled with the project (its own fields
      // kept) and counts as created. LEGACY_PROJECT_KEY is never a project id
      // the move is given, so that row is never touched.
      const fill = async (): Promise<boolean | null> => {
        const cur = (await records('projects')).find((r) => r.key === doc.uid);
        if (!cur) return null;
        if (isProjectData(cur.data)) return false;
        await pb.collection('projects').update(cur.id, { projectKey: doc.uid, data: filledProject(dataOf(cur), doc) });
        return true;
      };
      const had = await fill();
      if (had !== null) return had;
      try {
        await pb.collection('projects').create({ key: doc.uid, projectKey: doc.uid, data: plain(doc) });
        return true;
      } catch (e) {
        if (statusOf(e) !== 400) throw e;
        const again = await fill();
        if (again === null) throw e;
        return again;
      }
    },
    async apply(ops) {
      if (ops.length > BATCH) throw new Error(`a batch holds at most ${BATCH} writes (got ${ops.length})`);
      const cache = new Map<MoveCollection, Map<string, PbRecord>>();
      const table = async (coll: MoveCollection) => {
        let m = cache.get(coll);
        if (!m) cache.set(coll, (m = new Map((await records(coll)).map((r) => [recKey(coll, r), r]))));
        return m;
      };
      const skipped: string[] = [];
      for (const o of ops) {
        const { coll, id } = split(o.path);
        const t = PB_TABLES[coll];
        const m = await table(coll);
        if ('guard' in o) {
          // Delete the record that was read, and only while it is the same.
          const recId = typeof o.guard.ref === 'string' ? o.guard.ref : null;
          if (!recId) throw new Error(`no record id for the guarded delete of ${o.path}`);
          let now: PbRecord;
          try {
            now = await pb.collection(t.table).getOne(recId);
          } catch (e) {
            if (statusOf(e) === 404) continue; // gone already: done
            throw e;
          }
          if (pbVersion(now) !== o.guard.version) {
            skipped.push(o.path);
            continue;
          }
          try {
            await pb.collection(t.table).delete(recId);
          } catch (e) {
            if (statusOf(e) !== 404) throw e;
          }
          m.delete(recKey(coll, now));
          continue;
        }
        const pk = COMPOSITE.has(coll) ? projectKeyFor(id, o.data) : null;
        let cur = m.get(keyOf(coll, id, pk));
        if (!cur && COMPOSITE.has(coll) && !pk) {
          const same = [...m.values()].filter((r) => r[t.idField] === id);
          if (same.length === 1) cur = same[0];
        }
        if (o.op === 'delete') {
          if (!cur) continue;
          try {
            await pb.collection(t.table).delete(cur.id);
          } catch (e) {
            if (statusOf(e) !== 404) throw e;
          }
          m.delete(recKey(coll, cur));
          continue;
        }
        if (o.op === 'update' && !cur) {
          skipped.push(o.path); // deleted since read: never recreated
          continue;
        }
        const data = o.op === 'set' ? plain(o.data ?? {}) : { ...dataOf(cur), ...plain(o.data ?? {}) };
        // A merge into a record keeps its other columns (a session's `archived` column is written
        // without its data); only projectKey follows the data. A new record gets them all.
        const cols = cur && o.op !== 'set' ? { projectKey: str(data.projectId) ?? '' } : t.mirror(data);
        const body = { ...cols, data };
        let rec: PbRecord;
        if (cur) {
          try {
            rec = await pb.collection(t.table).update(cur.id, body);
          } catch (e) {
            if (o.op === 'update' && statusOf(e) === 404) {
              skipped.push(o.path);
              m.delete(recKey(coll, cur));
              continue;
            }
            throw e;
          }
        } else rec = await pb.collection(t.table).create({ [t.idField]: id, ...body });
        const stored = { ...rec, [t.idField]: id, data } as PbRecord;
        m.set(recKey(coll, stored), stored);
      }
      return { skipped };
    },
  };
}
