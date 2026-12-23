// lib/project-move.ts — `keel-board migrate-projects`: the one-time move of the
// store and the bucket into the per-project format (schemaVersion 2,
// docs/ks-flow-multi-project-spec.md section 4). Typed by a person in a
// terminal on one Mac; it reports first, asks once and has no --yes.
//
//   1. report   the store, the bucket, the project the rows will be given, every
//               device record, the rows and bucket objects to move (always; this
//               is all a run without --go does)
//   2. claim    after the yes, one transaction on meta/settings: projectMove =
//               {by: this device, run: this process, state: running, projectId,
//               settleFrom, beat, beatAt}, and schemaVersion raised to 2 in the same
//               write. Another device's running claim refuses; this device's own
//               (same project) resumes (an older run of it still going stops at
//               its next step: the claim names this run now).
//               `--take-over <device>`: clock-free. The claim is read and its beat
//               printed; this Mac then waits BEAT_STALE_MS (3 min; a claim from
//               before beats: 10 min) on its OWN clock, and the take-over
//               transaction takes the claim only if it is exactly as read (same
//               beat count, beatAt, by, run, state, project): its mover did not
//               beat in that time. No timestamp one Mac wrote is ever compared with
//               another Mac's clock. Start, raise and project kept; settleFrom is
//               the taker's now and the take-over run does not wait again (its
//               3 min wait covers the 90 s).
//      beats    from the claim to done or exit, every 30 s a transaction raises
//               projectMove.beat (and writes beatAt) while the claim is still this
//               run's. A failed beat is said, never swallowed.
//      fencing  every write after the claim holds only while the claim is this
//               run's AT COMMIT: on Firestore each row batch (and the project
//               create) is one transaction that reads meta/settings and the batch's
//               docs, checks the claim and each op's condition, and writes; a
//               take-over (which writes meta/settings) in between makes it retry or
//               fail, never land. On PocketBase each write is made under the
//               meta-settings lock file after reading the claim. Self-fence: when
//               the last beat that landed (this Mac's clock) is SELF_FENCE_MS old,
//               the move stops before its next write. Bucket objects cannot be
//               fenced against the store: the claim and the self-fence are checked
//               right before each copy and each delete, the copy only onto an absent
//               name (generation 0) and the delete at the copied generation; what
//               is left is one object op already sent when the take-over lands,
//               which needs it to hang for over a minute (SELF_FENCE_MS is one
//               minute short of the taker's wait) and then still meets those
//               preconditions.
//   3. wait     90 s from settleFrom (a new claim: now; a resume waits only what is
//               left of its own), so a write an old Mac had already sent lands
//               before the copy
//   4. project  projects/<id> created when absent (name and remotes from the
//               registry, the first free colour)
//   5. rows     read again, then, in batches of at most 500 writes and about
//               9 MiB, DIRECT (never the outbox: it drops every write while this
//               Mac is read-only):
//                 workUnits/<unit>     → workUnits/<id>~<unit>      (uid, projectId)
//                 backupUnits/<safeId> → backupUnits/<id>~<safeId>  (uid, projectId)
//               each new doc is created only while it does not exist (a create
//               precondition), read back, and only then is the old doc deleted,
//               and only if it is unchanged since it was read (a changed one is
//               kept and looked at again by the next run). Each copy carries
//               `movedFrom` = {move, version: the old doc's version it holds, copy:
//               a hash of the copy}. An old doc whose new doc is already there:
//                 new doc without movedFrom (written by new code): never
//                   overwritten; the old doc is only deleted (section 4)
//                 movedFrom.version is the old doc's: the old doc is deleted
//                 the old doc changed since (a late write, also after `done`) and
//                   the new doc is still the copy (its hash is movedFrom.copy):
//                   copied again (a replace only while the new doc is unchanged
//                   since read), then the old doc deleted under its own guard
//                 both changed: a conflict, both kept, listed and counted (like a
//                   bucket conflict, it does not hold the move open)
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
//               that moved (an update only while the doc is unchanged since read;
//               a changed one holds the move open for the next run; a doc still
//               the move's copy gets its movedFrom.copy hash renewed). A top-level
//               folder named like a project that holds old-layout unit files is
//               reported, never moved; so are old rows sharing one id (twins).
//   7. done     projectMove.state = done, doneAt (only when every row moved)
//
// Every step can be run again: a run that stopped anywhere is finished by the
// same command on the same Mac, and a later run moves only what an old Mac
// wrote late. Nothing is deleted before its copy exists. Everything it touches
// is handed in (`MoveDeps`), so the tests run it on stand-in stores.
import { createHash, randomUUID } from 'node:crypto';
import type { StoreOp } from './db/outbox.js';
import type { DocDb, ProjectDoc, ProjectMoveClaim, SettingsDoc } from './db/types.js';
import type { GcsConfig } from './archive-core.js';
import { cardUid, isProjectId, pickColour, resolveProjectArg, rowsSharingRemote, UID_SEPARATOR } from './projects.js';
import { isUnitTail, parseObjectName, projectRoot } from './transcript-archive.js';
import { PROJECT_MOVE_SCHEMA, SCHEMA_VERSION } from './versioning.js';
import { assertStillMine, PB_LOCK_OPTIONS, withFileLock, type HeldLock } from './db/file-lock.js';

/** Ops per write batch (Firestore's limit). */
export const BATCH = 500;

/** Estimated bytes per write batch (Firestore refuses a request over 10 MiB). */
export const BATCH_BYTES = 9 * 1024 * 1024;

/** How long after the raise to schemaVersion 2 the copy waits (an old Mac's last write lands first). */
export const SETTLE_MS = 90_000;

/** How often the mover writes `projectMove.beatAt` while it runs. */
export const BEAT_MS = 30_000;

/** `--take-over` watches the claim this long, on the taker's own clock: taken over only if it did not beat meanwhile. */
export const BEAT_STALE_MS = 3 * 60_000;

/** The same watch for a claim from before beats (neither `beat` nor `beatAt`: it never beats, so only a longer wait). */
export const UNBEATEN_STALE_MS = 10 * 60_000;

/** A mover whose last landed beat is this old (its own clock) stops before its next write: a minute before any taker can take over. */
export const SELF_FENCE_MS = BEAT_STALE_MS - 60_000;

/**
 * meta/settings.projectMove as the move writes it: the shared claim plus the
 * run that holds it, when its 90 s settle wait counts from, and its beats.
 * (Older claims lack some of them.)
 */
export type MoveClaim = ProjectMoveClaim & {
  /** The process that holds the claim (a resume on the same Mac takes it over). */
  run?: string | null;
  /** The 90 s settle wait counts from here; a new claim sets it to its own time. */
  settleFrom?: string | null;
  /** Raised by one at the claim and at every beat: what `--take-over` watches (no clock in it). */
  beat?: number | null;
  /** The mover's last beat by its own clock (for a person only; never compared with another Mac's clock). */
  beatAt?: string | null;
};

/** Thrown by a fence: the move may write nothing more. */
export class FenceError extends Error {}

/**
 * Checked at a write's commit, given meta/settings as read in that same
 * transaction (or under the lock): throws a FenceError when the claim is no
 * longer this run's, or this run has lost contact (self-fence).
 */
export type Fence = (settings: SettingsDoc | null) => void;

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

/** A doc as it was read: `version` to compare, `ref` the store's own handle (Firestore's updateTime, PocketBase's record id). */
export interface Guard {
  version: string;
  ref?: unknown;
}

/**
 * One write of the move. Besides the outbox's three ops:
 *   update   merge into a doc that exists; a missing one is skipped, never
 *            created; with `guard`, only while it is unchanged since it was read
 *            (a changed one is skipped too)
 *   create   only while the doc does not exist; one that exists is skipped
 *   replace  the whole doc, only while it is unchanged since it was read (`guard`);
 *            a changed or gone one is skipped
 *   delete with `guard`   only while the doc is unchanged since it was read
 *            (`version` from the read); a changed one is skipped, a gone one is done
 */
export type MoveOp =
  | StoreOp
  | { op: 'update'; path: string; data: Record<string, unknown>; guard?: Guard }
  | { op: 'create'; path: string; data: Record<string, unknown> }
  | { op: 'replace'; path: string; data: Record<string, unknown>; guard: Guard }
  | { op: 'delete'; path: string; guard: Guard };

/** A delete that holds only while the doc is unchanged since it was read. */
const isGuardedDelete = (o: MoveOp): o is { op: 'delete'; path: string; guard: Guard } => o.op === 'delete' && 'guard' in o;
/** An op that is written only under a condition (a failing one is skipped, not an error). */
const isConditional = (o: MoveOp): boolean => o.op === 'update' || o.op === 'create' || o.op === 'replace' || isGuardedDelete(o);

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
  /** Create projects/<doc.uid> unless it exists: false when it did. Only while `fence` holds at commit. */
  createProject(doc: ProjectDoc, fence: Fence): Promise<boolean>;
  /** Direct writes (never an outbox), at most BATCH ops, only while `fence` holds at commit (else it throws: on Firestore nothing of the batch lands, on PocketBase nothing from the op it failed at); throws on failure. */
  apply(ops: MoveOp[], fence: Fence): Promise<ApplyResult>;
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

/** A project as the registry (`keel project list --json`) or tracked.json knows it. */
export interface RegistryProject {
  id: string;
  name: string;
  remotes: string[];
  /** The unit-id prefix of this Mac's registry entry (spec 8.10): copied into the row the move creates. */
  unitPrefix?: string;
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
  /** Run `fn` every `ms` until the returned stop is called (the beats); default setInterval, unref'd. */
  every?: (ms: number, fn: () => void) => () => void;
  /** This process's id in the claim (default a random one). */
  runId?: string;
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

/** The move's mark on a copy: which old doc version it holds, and a hash of the copy as written. */
export interface MovedFrom {
  move: string;
  version: string;
  copy?: string;
}

/** A doc's content without its `movedFrom` mark: equals the mark's `copy` while the doc is still the move's copy. */
export function copyVersion(data: Record<string, unknown>): string {
  const { movedFrom: _m, ...rest } = data;
  return contentVersion(rest);
}

function movedFromOf(data: Record<string, unknown> | undefined): MovedFrom | null {
  const m = data?.movedFrom as Partial<MovedFrom> | undefined;
  return m && typeof m === 'object' && typeof m.version === 'string' ? (m as MovedFrom) : null;
}

/**
 * What to do with an old doc whose new doc (`there`) was read:
 *   create    no new doc: copy it
 *   delete    a new doc not written by the move (new code wrote it: never
 *             overwritten, section 4), or the move's copy of this very version
 *   recopy    the old doc changed since the move copied it (a late write) and the
 *             new doc is still that copy: copy again, then delete the old one
 *   conflict  both changed since the copy (or the copy has no hash to tell):
 *             both kept, for a person
 */
export function renameCase(old: Row, there: Row | undefined): 'create' | 'delete' | 'recopy' | 'conflict' {
  if (!there) return 'create';
  const m = movedFromOf(there.data);
  if (!m) return 'delete';
  if (m.version === (old.version ?? '')) return 'delete';
  return typeof m.copy === 'string' && m.copy === copyVersion(there.data) ? 'recopy' : 'conflict';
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
  return first === '_legacy-backup' || first.startsWith('ks-flow-backup-') || first.startsWith('keel-board-backup-');
}

/**
 * What an object under the bucket's prefix is to the move:
 *   old      `<prefix>/<unit>/<unit file>` (`rest` = `<unit>/<unit file>`): moved
 *   ours     keel-board's but not moved: under a project the store knows (or the
 *            target), the new layout, `_legacy-backup/`, a `ks-flow-backup-*` or
 *            `keel-board-backup-*` copy
 *   mixed    `<prefix>/<name>/<unit file>` where `<name>` is also a project id:
 *            an old unit folder named like a project, or something else under the
 *            project's folder; which one cannot be told, so it is reported for a
 *            person and never moved
 *   foreign  anything else (a stray file, a path a unit folder never holds, a
 *            bucket with no prefix that holds other things): reported, never touched
 *   outside  not under the prefix at all
 */
export function objectKind(
  gcs: Pick<GcsConfig, 'bucket' | 'prefix'>,
  name: string,
  projectId: string | null,
  known: ReadonlySet<string>,
): { kind: 'old'; rest: string } | { kind: 'ours' | 'mixed' | 'foreign' | 'outside' } {
  const root = gcs.prefix ? `${gcs.prefix}/` : '';
  if (!name.startsWith(root)) return { kind: 'outside' };
  const rest = name.slice(root.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return { kind: 'foreign' };
  const first = rest.slice(0, slash);
  if (notAUnit(first)) return { kind: 'ours' };
  // The old layout's shape first: a unit file directly under the first folder.
  const oldShape = isUnitTail(rest.slice(slash + 1));
  if (first === projectId || known.has(first)) return { kind: oldShape ? 'mixed' : 'ours' };
  if (parseObjectName(gcs as GcsConfig, name)) return { kind: 'ours' };
  if (!oldShape) return { kind: 'foreign' };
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
  if (followed.length === 0) return { error: 'this Mac follows no project: add it with keel project add (in its folder), or name it with --project <id or name>' };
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
  /** Objects under the prefix that are not keel-board's: never touched. */
  foreign: string[];
  /** Unit files directly under a folder named like a project (old unit folder or not, cannot be told): never moved. */
  mixed: string[];
}

export interface MovePlan extends BucketPlan {
  settings: SettingsDoc | null;
  projects: ProjectDoc[];
  /** Project ids with a projects row, plus the target. */
  known: Set<string>;
  devices: Row[];
  /** Old docs to rename, per collection (twins left out). */
  rename: Record<RenamedCollection, Row[]>;
  /**
   * Old docs that share their id with another old doc (PocketBase keeps
   * backup_units per old project key): which one is the project's cannot be
   * told, so none of them is moved; reported for a person, like a bucket
   * conflict, and not "left to move".
   */
  twins: Record<RenamedCollection, Row[]>;
  /** Of those, how many already have their new doc (only the old one is deleted). */
  renameThere: Record<RenamedCollection, number>;
  /** Of those, how many changed since the move copied them, the copy unchanged: copied again. */
  recopy: Record<RenamedCollection, number>;
  /**
   * Old docs changed since the move copied them whose copy changed too: both
   * kept, for a person (not in `rename`, not "left to move").
   */
  rowConflicts: Record<RenamedCollection, Row[]>;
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
  const mixed: string[] = [];
  for (const o of all) {
    const k = objectKind(bucket.gcs, o.name, projectId, known);
    if (k.kind === 'foreign') foreign.push(o.name);
    if (k.kind === 'mixed') mixed.push(o.name);
    if (k.kind !== 'old') continue;
    const dest = projectId ? `${projectRoot(bucket.gcs as GcsConfig, projectId)}${k.rest}` : '';
    const to = projectId ? (byName.get(dest) ?? null) : null;
    const m: ObjectMove = { src: o.name, dest, from: o, to, action: decideObject(o, to) };
    (m.action === 'conflict' ? conflicts : objects).push(m);
  }
  return { objects, conflicts, foreign, mixed };
}

/** Read everything the move looks at. `projectId` null: counting only (the doctor's count). */
export async function readPlan(store: MoveStore, bucket: BucketOps | null, projectId: string | null): Promise<MovePlan> {
  const settings = await store.getSettings();
  const projects = projectRows(await store.list('projects'));
  const known = new Set(projects.map((p) => p.uid));
  if (projectId) known.add(projectId);
  const devices = await store.list('devices');
  const rename = {} as Record<RenamedCollection, Row[]>;
  const twins = {} as Record<RenamedCollection, Row[]>;
  const renameThere = {} as Record<RenamedCollection, number>;
  const recopy = {} as Record<RenamedCollection, number>;
  const rowConflicts = {} as Record<RenamedCollection, Row[]>;
  const renamedAlready = {} as Record<RenamedCollection, number>;
  for (const coll of RENAMED) {
    const rows = await store.list(coll);
    const ids = projectId ? rowsById(rows, projectId) : new Map<string, Row>();
    const old = rows.filter((r) => isOldId(r.id));
    const seen = new Map<string, number>();
    for (const r of old) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
    const cases = old.filter((r) => seen.get(r.id) === 1).map((r) => ({ r, c: projectId ? renameCase(r, ids.get(cardUid(projectId, r.id))) : 'create' }));
    rename[coll] = cases.filter((x) => x.c !== 'conflict').map((x) => x.r);
    rowConflicts[coll] = cases.filter((x) => x.c === 'conflict').map((x) => x.r);
    twins[coll] = old.filter((r) => seen.get(r.id)! > 1);
    renamedAlready[coll] = rows.length - old.length;
    renameThere[coll] = cases.filter((x) => x.c === 'delete').length;
    recopy[coll] = cases.filter((x) => x.c === 'recopy').length;
  }
  const tag = {} as Record<TaggedCollection, Row[]>;
  for (const coll of TAGGED) tag[coll] = (await store.list(coll, TAG_FIELDS)).filter((r) => needsProject(coll, r.data, known));
  const b: BucketPlan = bucket && projectId ? await readBucketPlan(bucket, projectId, known) : { objects: [], conflicts: [], foreign: [], mixed: [] };
  return { settings, projects, known, devices, rename, twins, renameThere, recopy, rowConflicts, renamedAlready, tag, ...b, bucketSkipped: !bucket };
}

/** Rows and objects still to move (not counting conflicts and twins, which a person settles, nor foreign or mixed objects). */
export function leftToMove(p: MovePlan): number {
  return RENAMED.reduce((n, c) => n + p.rename[c].length, 0) + TAGGED.reduce((n, c) => n + p.tag[c].length, 0) + p.objects.length;
}

// ── the count (--count-v1 --json) ──────────────────────────────────

export interface V1Count {
  schemaVersion: number | null;
  projectMove: ProjectMoveClaim['state'] | null;
  rows: Record<RenamedCollection | TaggedCollection, number>;
  /** Rows only (bucket objects are bucketLeft; twins are not counted). */
  total: number;
  /** Old rows sharing one id, left for a person (not in total). */
  twins: number;
  /** Old rows changed since the move copied them whose copy changed too, left for a person (not in total). */
  rowConflicts: number;
  /** Old-layout objects still in the bucket (null: no bucket, or it could not be read). */
  bucketLeft: number | null;
  /** Objects kept in both places (new name holds other, newer content); null when unknown. */
  conflicts: number | null;
  /** Unit files under a folder named like a project, left for a person; null when unknown. */
  mixed: number | null;
  bucketError?: string;
}

/** How many project rows are still in the old format (no project), and bucket objects left (`migrate-projects --count-v1`; the doctor of a keel before 2.40.0 reads it). */
export async function countV1(store: MoveStore, bucket: BucketOps | null = null): Promise<V1Count> {
  // The move's project, else the store's only project; with neither, rows are not compared with their copies
  // and objects are counted but not compared.
  const s0 = await store.getSettings();
  const p0 = projectRows(await store.list('projects'));
  const pid = str(s0?.projectMove?.projectId) ?? (p0.length === 1 ? p0[0].uid : null);
  const target = pid && isProjectId(pid) ? pid : null;
  const plan = await readPlan(store, null, target);
  const rows = {} as V1Count['rows'];
  for (const c of RENAMED) rows[c] = plan.rename[c].length;
  for (const c of TAGGED) rows[c] = plan.tag[c].length;
  const s = plan.settings;
  const out: V1Count = {
    schemaVersion: typeof s?.schemaVersion === 'number' ? s.schemaVersion : null,
    projectMove: s?.projectMove?.state ?? null,
    rows,
    total: Object.values(rows).reduce((a, b) => a + b, 0),
    twins: RENAMED.reduce((n, c) => n + plan.twins[c].length, 0),
    rowConflicts: RENAMED.reduce((n, c) => n + plan.rowConflicts[c].length, 0),
    bucketLeft: null,
    conflicts: null,
    mixed: null,
  };
  if (bucket) {
    try {
      const known = new Set(plan.known);
      if (target) known.add(target);
      const b = await readBucketPlan(bucket, target, known);
      out.bucketLeft = b.objects.length;
      out.conflicts = target ? b.conflicts.length : null;
      out.mixed = b.mixed.length;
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
    out.push(`cp -R '${dir}' '${dir}.backup-${date}'   (with keel-board stopped: keel-board stop)`);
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
  const pm = s?.projectMove as MoveClaim | null | undefined;
  if (pm) {
    const beat = pm.state === 'running' ? `, ${beatInfo(pm)}` : '';
    say(`  project move: ${pm.state} (project ${pm.projectId}, by ${deviceLabel(plan.devices, pm.by)}, started ${pm.startedAt}${pm.doneAt ? `, done ${pm.doneAt}` : ''}${beat})`);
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
    const again = plan.recopy[c];
    const notes = [there ? `${there} already have their new doc: only the old one is deleted` : '', again ? `${again} changed since the move copied them: copied again` : ''].filter(Boolean);
    say(`  ${c.padEnd(12)} rename ${plan.rename[c].length}${notes.length ? ` (${notes.join('; ')})` : ''}; already new: ${plan.renamedAlready[c]}`);
    const rc = plan.rowConflicts[c];
    if (rc.length) {
      say(`  ${c.padEnd(12)} ${rc.length} old row(s) changed since the move copied them, and so did the copy: both are kept; look at them by hand:`);
      listSome(say, rc.map((r) => `${c}/${r.id}`));
    }
    const tw = plan.twins[c];
    if (tw.length) {
      say(`  ${c.padEnd(12)} ${tw.length} old row(s) share an id with another old row (another old project key): none of them is moved; look at them by hand:`);
      listSome(say, [...new Set(tw.map((r) => r.id))]);
    }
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
      say(`  bucket       ${plan.foreign.length} object(s) under the prefix that are not keel-board's: left alone`);
      listSome(say, plan.foreign);
    }
    if (plan.mixed.length) {
      say(`  bucket       ${plan.mixed.length} unit file(s) directly under a folder named like a project (an old unit folder of that name, or not): never moved; look at them by hand:`);
      listSome(say, plan.mixed);
    }
  }
}

/**
 * The claim's patch, or null to refuse: a running move by another device, or
 * this device's for another project. A done move (or none) is claimed anew,
 * with a fresh `settleFrom` (the 90 s wait counts from now, so a re-run that
 * picks up late rows waits for them too); this device's running one for the
 * same project is resumed (its start, raise and settleFrom kept; the claim
 * names this run from now on, so an older run of it still going stops at its
 * next step). schemaVersion goes to 2 in the same write; the claim is a beat
 * (`beat` raised, beatAt the claim's time).
 */
export function claimPatch(cur: SettingsDoc | null, self: string, projectId: string, now: string, run: string | null = null): Partial<SettingsDoc> | null {
  if (!cur) return null;
  const pm = (cur.projectMove ?? null) as MoveClaim | null;
  if (pm?.state === 'running' && (pm.by !== self || pm.projectId !== projectId)) return null;
  const was = typeof cur.schemaVersion === 'number' ? cur.schemaVersion : 0;
  const raise = was < PROJECT_MOVE_SCHEMA;
  const resume = pm?.state === 'running';
  const claim: MoveClaim = {
    by: self,
    run,
    startedAt: resume ? pm.startedAt : now,
    state: 'running',
    projectId,
    schemaRaisedAt: raise ? now : (pm?.schemaRaisedAt ?? null),
    settleFrom: raise || !resume ? now : (pm.settleFrom ?? pm.schemaRaisedAt ?? null),
    beat: nextBeat(pm),
    beatAt: now,
    doneAt: null,
  };
  return {
    projectMove: claim,
    ...(raise ? { schemaVersion: PROJECT_MOVE_SCHEMA, versionBy: self, versionAt: now } : {}),
  };
}

/** The claim's next beat count (counts on across resumes and take-overs). */
function nextBeat(pm: MoveClaim | null | undefined): number {
  return (typeof pm?.beat === 'number' && Number.isFinite(pm.beat) ? pm.beat : 0) + 1;
}

/** The claim's last beat for a person: its count, and its time as the mover's own clock wrote it (never compared with this Mac's). */
export function beatInfo(pm: MoveClaim): string {
  if (pm.beat == null && !pm.beatAt) return `no beats (a claim from before beats, started ${pm.startedAt})`;
  return `beat ${pm.beat ?? '-'} (written ${pm.beatAt ?? '?'} by that Mac's clock)`;
}

/**
 * What `--take-over` watches: the claim's fields that change while its mover
 * lives (every beat raises `beat` and rewrites `beatAt`) or when another run
 * takes it. Equal before and after the taker's wait = no beat landed.
 */
export function claimFingerprint(pm: MoveClaim): string {
  return stableJson({ by: pm.by, run: pm.run ?? null, state: pm.state, projectId: pm.projectId, startedAt: pm.startedAt, beat: pm.beat ?? null, beatAt: pm.beatAt ?? null });
}

/** How long `--take-over` watches the claim, on the taker's own clock: BEAT_STALE_MS, or UNBEATEN_STALE_MS for a claim from before beats. */
export function takeOverWait(pm: MoveClaim): number {
  return pm.beat == null && !pm.beatAt ? UNBEATEN_STALE_MS : BEAT_STALE_MS;
}

/**
 * Whether `from`'s running claim for `projectId` may be taken over: `{ok:
 * false, why}` when the claim is not running, another device's or another
 * project's, or (`seen` given: the fingerprint read before the wait) when it
 * changed since: its mover beat. No clock is read.
 */
export function takeOverVerdict(cur: SettingsDoc | null, from: string, projectId: string, seen: string | null = null): { ok: true } | { ok: false; why: string } {
  const pm = (cur?.projectMove ?? null) as MoveClaim | null;
  if (!pm || pm.state !== 'running') return { ok: false, why: `there is no running move to take over${pm ? ` (the move is ${pm.state})` : ''}` };
  if (pm.by !== from) return { ok: false, why: `the running move is ${pm.by}'s, not ${from}'s` };
  if (pm.projectId !== projectId) return { ok: false, why: `the running move is for project ${pm.projectId}: run it again with --project ${pm.projectId}` };
  if (seen !== null && claimFingerprint(pm) !== seen) {
    return { ok: false, why: `its mover beat while this Mac watched (now ${beatInfo(pm)}): it is alive; let it finish there` };
  }
  return { ok: true };
}

/**
 * `--take-over`'s patch: `from`'s running claim for `projectId`, exactly as
 * `seen` before the wait, becomes `self`'s (this run's), its start, raise and
 * project kept, `settleFrom` this Mac's now (a later resume here counts on one
 * clock), a beat; null (nothing written) unless takeOverVerdict allows it.
 * Called inside the transaction, on the doc it read.
 */
export function takeOverPatch(cur: SettingsDoc | null, from: string, self: string, projectId: string, seen: string, now: string, run: string | null = null): Partial<SettingsDoc> | null {
  if (!takeOverVerdict(cur, from, projectId, seen).ok) return null;
  const pm = cur!.projectMove as MoveClaim;
  const claim: MoveClaim = {
    by: self,
    run,
    startedAt: pm.startedAt,
    state: 'running',
    projectId: pm.projectId,
    schemaRaisedAt: pm.schemaRaisedAt ?? null,
    settleFrom: now,
    beat: nextBeat(pm),
    beatAt: now,
    doneAt: null,
  };
  return { projectMove: claim };
}

/** Null when meta/settings' claim is this run's (running, this device, this project, this run); else what it is now, for a person. */
export function claimLost(cur: SettingsDoc | null, self: string, run: string | null, projectId: string): { by: string | null; why: string } | null {
  const pm = (cur?.projectMove ?? null) as MoveClaim | null;
  if (pm && pm.state === 'running' && pm.by === self && pm.projectId === projectId && (pm.run ?? null) === run) return null;
  if (!pm) return { by: null, why: 'the claim in meta/settings is gone' };
  if (pm.by !== self) return { by: pm.by, why: `this move was taken over by ${pm.by}` };
  if (pm.state !== 'running') return { by: pm.by, why: `the move was marked ${pm.state} by another run on this Mac` };
  if (pm.projectId !== projectId) return { by: pm.by, why: `this Mac's claim is now for project ${pm.projectId}` };
  return { by: pm.by, why: 'this move was taken over by another run on this Mac' };
}

/** Thrown by the ownership checks: the claim is no longer this run's. */
class LostClaim extends FenceError {
  constructor(readonly lost: { by: string | null; why: string }) {
    super(lost.why);
  }
}

/** Thrown by the self-fence: no beat has landed for SELF_FENCE_MS (this Mac's clock). */
class SelfFenced extends FenceError {
  constructor(readonly sinceMs: number) {
    super(`lost contact with the database (no beat has landed for ${Math.round(sinceMs / 1000)} s)`);
  }
}

/** What the bucket step did with one object. */
type ObjectOutcome = { kind: 'moved'; copied: boolean; over: boolean } | { kind: 'conflict'; to: BucketObject } | { kind: 'left'; why: string };

/**
 * Move one object: copy (only onto an absent new name, or over the older copy
 * at its generation), check the copy by checksum, delete the original at the
 * generation that was copied. A precondition that fails means the new name
 * changed under us: look at it again (at most three times). `own` is called
 * right before each copy and each delete (the claim read again, the
 * self-fence): it throws when the move may write no more. Throws only then,
 * when a copy fails for another reason, or a copy is not there afterwards (the
 * move stops; nothing was deleted).
 */
async function moveObject(b: BucketOps, o: ObjectMove, own: () => Promise<void>): Promise<ObjectOutcome> {
  const src = o.from;
  let to = o.to;
  let copied = false;
  let over = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const action = decideObject(src, to);
    if (action === 'conflict') return { kind: 'conflict', to: to! };
    if (action === 'copy' || action === 'overwrite') {
      await own();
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
    await own();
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
    say(`The store's data format (${settings.schemaVersion}) is newer than this keel-board's (${SCHEMA_VERSION}): update keel-board first (keel-board update).`);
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

  const pm = (plan.settings?.projectMove ?? null) as MoveClaim | null;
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
    // A first look; the decision is the take-over transaction's, after watching the claim for its beats.
    say(`${deviceLabel(plan.devices, pm.by)} (${pm.by}): the move's ${beatInfo(pm)}`);
    resuming = true;
  } else if (othersRunning) {
    say(`A move is running on ${deviceLabel(plan.devices, pm!.by)} (started ${pm!.startedAt}; ${beatInfo(pm!)}): let it finish there (run the same command on that Mac to resume it).`);
    say(
      `If that Mac is gone or its device id changed, finish it here: keel-board migrate-projects --go --take-over ${pm!.by} (it watches the claim for ${takeOverWait(pm!) / 60_000} minutes and takes it only if no beat lands meanwhile).`,
    );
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
  else if (resuming) {
    say('This Mac started this move and it did not finish: running it again finishes it.');
    // This Mac's own claim: its beatAt is this Mac's clock, so comparing it with now is one clock.
    const at = pm!.beatAt ? Date.parse(pm!.beatAt) : NaN;
    if (Number.isFinite(at) && d.now().getTime() - at < BEAT_STALE_MS) {
      say(`  (its last beat was ${Math.max(0, Math.round((d.now().getTime() - at) / 1000))} s ago: if it still runs in another terminal, that run stops at its next step and this one finishes the move)`);
    }
  }
  if (!args.go) {
    say('Nothing written. To move: keel-board migrate-projects --go' + (args.project ? ` --project ${args.project}` : ''));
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

  /** The claim is no longer this run's: say whose it is and stop, writing nothing more. */
  const lostExit = (l: { by: string | null; why: string }): number => {
    if (l.by && l.by !== self) say(`This move was taken over by ${deviceLabel(plan.devices, l.by)} (${l.by}); stopping. This run writes nothing more.`);
    else say(`${l.why[0].toUpperCase()}${l.why.slice(1)}; stopping. This run writes nothing more.`);
    return 1;
  };
  const stopped = (what: string, e: unknown): number => {
    if (e instanceof LostClaim) return lostExit(e.lost);
    if (e instanceof SelfFenced) {
      say(`Stopped while ${what}: ${msg(e)}; stopping before the next write. Run the command again.`);
      say('Nothing old was deleted before its copy existed. Every board stays read-only until the move is finished.');
      return 1;
    }
    say(`Stopped while ${what} (${msg(e)}).`);
    if (isTimeout(e)) say('It gave up waiting, so the write may have landed anyway: run the command again to see.');
    say('Nothing old was deleted before its copy existed. Run the same command again on this Mac to finish the move (every board stays read-only until then).');
    return 1;
  };

  // ── 2a. take-over: watch the claim on this Mac's own clock ───────────────
  let seen: string | null = null;
  if (takeOver) {
    let watched: MoveClaim;
    try {
      const cur = await d.store.getSettings();
      const v = takeOverVerdict(cur, takeOver, project.id);
      if (!v.ok) {
        say(`Not taken over: ${v.why}. Nothing written.`);
        return 1;
      }
      watched = cur!.projectMove as MoveClaim;
    } catch (e) {
      say(`Reading meta/settings failed (${msg(e)}). Nothing written.`);
      return 1;
    }
    seen = claimFingerprint(watched);
    const wait = takeOverWait(watched);
    say(`Its claim now: ${beatInfo(watched)}. Watching it for ${wait / 60_000} minutes on this Mac's clock: it is taken over only if no beat lands meanwhile …`);
    await d.sleep(wait);
  }

  // ── 2. claim (or take over), with schemaVersion 2 in the same write ───────
  const run = d.runId ?? randomUUID();
  let claimed: SettingsDoc | null;
  let refusedWhy = null as string | null;
  /** When the claim's transaction started (this Mac's clock): the first beat for the self-fence. */
  let lastBeat = d.now().getTime();
  try {
    claimed = await d.store.transactSettings((cur) => {
      if (!takeOver) return claimPatch(cur, self, project.id, d.now().toISOString(), run);
      // The take-over's decision, on the doc this transaction read: exactly the claim watched.
      const v = takeOverVerdict(cur, takeOver, project.id, seen);
      refusedWhy = v.ok ? null : v.why;
      return takeOverPatch(cur, takeOver, self, project.id, seen!, d.now().toISOString(), run);
    });
  } catch (e) {
    if (isTimeout(e)) {
      say(`Claiming the move in meta/settings gave up waiting (${msg(e)}): the claim may have landed; run the command again to see.`);
      return 1;
    }
    return stopped('claiming the move in meta/settings', e);
  }
  const claim = (claimed?.projectMove ?? null) as MoveClaim | null;
  if (!claimed || !claim || claimLost(claimed, self, run, project.id)) {
    if (takeOver && refusedWhy) {
      say(`Not taken over: ${refusedWhy}. Nothing written.`);
      return 1;
    }
    const now = await d.store.getSettings().catch(() => null);
    const other = now?.projectMove;
    say(other?.state === 'running' ? `A move is running on ${deviceLabel(plan.devices, other.by)} (started ${other.startedAt}): nothing written.` : 'meta/settings could not be claimed: nothing written.');
    return 1;
  }
  if (takeOver) say(`Took over the move started at ${claim.startedAt} (no beat landed while this Mac watched): it is this Mac's now.`);
  else say(resuming ? `Resumed the move this Mac started at ${claim.startedAt}.` : `Claimed the move (meta/settings.projectMove: running; schemaVersion ${claimed.schemaVersion}).`);

  // ── beats: the claim is this run's while it beats; every write is fenced ──
  let lost: { by: string | null; why: string } | null = null;
  let beating: Promise<void> | null = null;
  let beatsStopped = false;
  let beatFailures = 0;
  const beat = (): void => {
    if (lost || beating || beatsStopped) return;
    beating = (async () => {
      let l: { by: string | null; why: string } | null = null;
      const started = d.now().getTime();
      try {
        const wrote = await d.store.transactSettings((cur) => {
          l = claimLost(cur, self, run, project.id);
          if (l) return null;
          const pm = cur!.projectMove as MoveClaim;
          return { projectMove: { ...pm, beat: nextBeat(pm), beatAt: new Date(started).toISOString() } };
        });
        if (l) lost = l;
        else if (wrote) {
          // It landed no earlier than it started: counting from the start keeps the self-fence on the safe side.
          lastBeat = Math.max(lastBeat, started);
          beatFailures = 0;
        }
      } catch (e) {
        beatFailures++;
        const since = Math.round((d.now().getTime() - lastBeat) / 1000);
        say(`  (a beat failed: ${msg(e)}; ${beatFailures} in a row, the last one landed ${since} s ago; this run stops before its next write once that is ${SELF_FENCE_MS / 1000} s)`);
      } finally {
        beating = null;
      }
    })();
  };
  const every =
    d.every ??
    ((ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      return () => clearInterval(t);
    });
  const stopTimer = every(BEAT_MS, beat);
  const stopBeats = async (): Promise<void> => {
    if (!beatsStopped) {
      beatsStopped = true;
      stopTimer();
    }
    if (beating) await beating;
  };
  /** Throws SelfFenced once no beat has landed for SELF_FENCE_MS (this Mac's clock). */
  const selfFence = (): void => {
    const since = d.now().getTime() - lastBeat;
    if (since >= SELF_FENCE_MS) throw new SelfFenced(since);
  };
  /** The check every write makes at its commit, on meta/settings as read there. */
  const fence: Fence = (cur) => {
    selfFence();
    const l = lost ?? claimLost(cur, self, run, project.id);
    if (l) {
      lost = l;
      throw new LostClaim(l);
    }
  };
  /** Before a write: the self-fence, and the claim read again (throws LostClaim unless it is still this run's). */
  const own = async (): Promise<void> => {
    selfFence();
    fence(lost ? null : await d.store.getSettings());
  };

  try {
    return await finish();
  } finally {
    await stopBeats();
  }

  async function finish(): Promise<number> {
    // ── 3. wait for an old Mac's last write ─────────────────────────────────
    // A take-over watched the claim for at least BEAT_STALE_MS after it was made, which is past its settle wait.
    const from = takeOver ? null : (claim!.settleFrom ?? claim!.schemaRaisedAt ?? null);
    const settleAt = from ? Date.parse(from) : NaN;
    if (Number.isFinite(settleAt)) {
      const wait = Math.max(0, Math.min(SETTLE_MS, settleAt + SETTLE_MS - d.now().getTime()));
      if (wait > 0) {
        say(`Waiting ${Math.ceil(wait / 1000)} s so a write an old Mac had already sent lands before the copy …`);
        await d.sleep(wait);
      }
    }

    // ── 4. projects/<id> ────────────────────────────────────────────────────
    try {
      await own();
      const current = projectRows(await d.store.list('projects'));
      if (!current.some((p) => p.uid === project.id)) {
        const doc: ProjectDoc = {
          uid: project.id,
          name: project.name,
          colour: pickColour(current.map((p) => p.colour).filter((c): c is string => typeof c === 'string')),
          remotes: project.remotes,
          createdAt: d.now().toISOString(),
          createdBy: self,
          ...(project.unitPrefix ? { unitPrefix: project.unitPrefix } : {}),
        };
        const made = await d.store.createProject(plain(doc), fence);
        say(made ? `Created projects/${project.id} (${project.name}, ${doc.colour}).` : `projects/${project.id} is already there.`);
      }
    } catch (e) {
      return stopped(`creating projects/${project.id}`, e);
    }

    // ── 5. rows, read again after the wait ──────────────────────────────────
    let fresh: MovePlan;
    try {
      fresh = await readPlan(d.store, d.bucket, project.id);
    } catch (e) {
      return stopped('reading the store again', e);
    }
    const totals: string[] = [];
    /** Each batch only while the claim is still this run's. */
    const batches = async (ops: MoveOp[]): Promise<string[]> => {
      const skipped: string[] = [];
      for (const chunk of chunkOps(ops)) {
        await own();
        skipped.push(...(await d.store.apply(chunk, fence)).skipped);
      }
      return skipped;
    };
    /** This move's mark on the new docs it writes: which old doc version each copy holds. */
    const moveId = claim!.startedAt;
    let rowsLeft = 0;
    const rowConflicts: string[] = RENAMED.flatMap((c) => fresh.rowConflicts[c].map((r) => `${c}/${r.id}`));
    for (const coll of RENAMED) {
      const planned = fresh.rename[coll];
      if (planned.length === 0) continue;
      try {
        const before = rowsById(await d.store.list(coll), project.id);
        const sets: MoveOp[] = [];
        const old: Row[] = [];
        let again = 0;
        for (const r of planned) {
          const uid = cardUid(project.id, r.id);
          const path = `${coll}/${uid}`;
          const there = before.get(uid);
          const c = renameCase(r, there);
          if (c === 'conflict') {
            // Both changed since the copy (found since the plan): both kept, for a person; the old doc is never deleted.
            rowConflicts.push(`${coll}/${r.id}`);
            continue;
          }
          old.push(r);
          if (c === 'delete') continue;
          const data: Record<string, unknown> = { ...plain(r.data), uid, projectId: project.id };
          if (coll === 'workUnits' && !str(data.unitId)) data.unitId = r.id;
          const mark: MovedFrom = { move: moveId, version: r.version ?? '', copy: copyVersion(data) };
          data.movedFrom = mark;
          if (c === 'recopy') {
            // The new doc is still the move's copy: replaced only while it is unchanged since this read.
            again++;
            sets.push({ op: 'replace', path, data, guard: { version: there!.version ?? '', ref: there!.ref } });
          } else sets.push({ op: 'create', path, data }); // only while absent: one created since the read is left as it is
        }
        const notWritten = new Set(await batches(sets));
        const written = sets.length - notWritten.size;
        const existed = sets.filter((o) => o.op === 'create' && notWritten.has(o.path)).length;
        // A copy that changed since read was not replaced: its old doc stays, and the next run reads both again.
        const heldBack = new Set(sets.filter((o) => o.op === 'replace' && notWritten.has(o.path)).map((o) => o.path));
        // Read back: an old doc goes only once its new one is there.
        const after = rowsById(await d.store.list(coll), project.id);
        const missing = old.filter((r) => !after.has(cardUid(project.id, r.id)));
        if (missing.length) throw new Error(`${missing.length} new ${coll} doc(s) not found after the write (${missing.slice(0, 3).map((r) => r.id).join(', ')})`);
        // …and only while it is unchanged since it was read; a changed one stays and is looked at again by the next run.
        const toDelete = old.filter((r) => !heldBack.has(`${coll}/${cardUid(project.id, r.id)}`));
        const changed = await batches(toDelete.map((r) => ({ op: 'delete' as const, path: `${coll}/${r.id}`, guard: { version: r.version ?? '', ref: r.ref } })));
        rowsLeft += changed.length + heldBack.size;
        say(
          `  ${coll}: ${written} written${again ? ` (${again} copied again: the old doc had changed)` : ''}, ${old.length - written - heldBack.size} already there` +
            `${existed ? ` (${existed} created by another writer since read: left as it is)` : ''}, ${toDelete.length - changed.length} old doc(s) deleted` +
            (changed.length ? `; ${changed.length} changed since read: kept, copied again by the next run` : '') +
            (heldBack.size ? `; ${heldBack.size} new doc(s) changed since read: not replaced, the next run looks again` : ''),
        );
        totals.push(`${coll} ${toDelete.length - changed.length}`);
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
    const twins = RENAMED.flatMap((c) => fresh.twins[c].map((r) => `${c}/${r.id}`));
    if (twins.length) {
      say(`  ${twins.length} old row(s) share an id with another old row (another old project key): none of them moved; look at them by hand:`);
      listSome(say, [...new Set(twins)]);
    }
    if (rowConflicts.length) {
      say(`  ${rowConflicts.length} old row(s) changed since the move copied them, and so did the copy: both kept; look at them by hand:`);
      listSome(say, rowConflicts);
    }

    // ── 6. bucket, then the backup index's links ────────────────────────────
    const conflicts: string[] = fresh.conflicts.map((o) => o.src);
    const stragglers: string[] = [];
    if (d.bucket) {
      let copied = 0;
      let removed = 0;
      let over = 0;
      for (const o of fresh.objects) {
        let r: ObjectOutcome;
        try {
          r = await moveObject(d.bucket, o, own);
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
        await own();
        const linked = await relink(d.store, d.bucket, project.id, fresh.known, batches);
        if (linked.written) say(`  backupUnits: ${linked.written} doc(s) point at the objects' new names`);
        if (linked.changed) say(`  backupUnits: ${linked.changed} doc(s) changed since read: their links are looked at again by the next run`);
        rowsLeft += linked.changed;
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
    if (fresh.foreign.length) say(`  bucket: ${fresh.foreign.length} object(s) under the prefix that are not keel-board's: left alone`);
    if (fresh.mixed.length) {
      say(`  bucket: ${fresh.mixed.length} unit file(s) directly under a folder named like a project: never moved; look at them by hand`);
      listSome(say, fresh.mixed);
    }

    if (rowsLeft) {
      say(`Not done: ${rowsLeft} row(s) changed while being moved. Run the same command again on this Mac to move them (every board stays read-only until then).`);
      return 1;
    }

    // ── 7. done ─────────────────────────────────────────────────────────────
    await stopBeats();
    try {
      selfFence();
      const done = await d.store.transactSettings((cur) => {
        if (claimLost(cur, self, run, project.id)) return null;
        return { projectMove: { ...(cur!.projectMove as MoveClaim), state: 'done', doneAt: d.now().toISOString() } };
      });
      if (!done) {
        const l = claimLost(await d.store.getSettings().catch(() => null), self, run, project.id);
        return lostExit(l ?? { by: null, why: 'the claim in meta/settings is no longer this run\'s: the move was not marked done' });
      }
    } catch (e) {
      return stopped('marking the move done', e);
    }
    say(`Moved into ${project.name} (${project.id}): ${totals.length ? totals.join(', ') : 'nothing was left to move'}.`);
    say('Every daemon on new code writes again; a Mac on older code is read-only until it updates, which it does by itself.');
    return 0;
  }
}

/**
 * Point each of the project's backup-index docs at the objects' new names,
 * once the bucket step moved them: a link is renamed when its new name exists
 * and the old one is gone (or holds the same content). Links to an object
 * still in the old place only (a conflict, a straggler) are kept. Each update
 * holds only while the doc is unchanged since it was read here; the docs
 * written, and the docs that changed since (looked at again by the next run).
 */
async function relink(
  store: MoveStore,
  bucket: BucketOps,
  projectId: string,
  known: ReadonlySet<string>,
  batches: (ops: MoveOp[]) => Promise<string[]>,
): Promise<{ written: number; changed: number }> {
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
    // A doc still the move's copy stays one after its links follow (M4: a late old write can then be copied again).
    const m = movedFromOf(r.data);
    if (Object.keys(patch).length && m?.copy && m.copy === copyVersion(r.data)) patch.movedFrom = { ...m, copy: copyVersion({ ...r.data, ...patch }) };
    if (Object.keys(patch).length) ops.push({ op: 'update', path: `backupUnits/${r.id}`, data: patch, guard: { version: r.version ?? '', ref: r.ref } });
  }
  const changed = await batches(ops);
  return { written: ops.length - changed.length, changed: changed.length };
}

// ── a MoveStore over a DocDb (the tests' in-memory one) ─────────────────────

/**
 * The move over a DocDb. A conditional op, and the fence, are checked with a
 * read just before the write, not atomically: right for the in-memory store the
 * tests use (nothing runs between the last read and the write). On Firestore
 * the move uses firestoreMoveStore, whose checks are inside one transaction.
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
    async createProject(doc, fence) {
      const path = `projects/${doc.uid}`;
      fence((await db.get(SETTINGS_PATH)) as SettingsDoc | null);
      if (await db.create(path, plain(doc) as unknown as Record<string, unknown>)) return true;
      // A doc there that is not a project row (no name or colour) is filled with the project.
      const cur = await db.get(path);
      if (!cur || isProjectData(cur)) return false;
      await db.write([{ op: 'set', path, data: filledProject(cur, doc) }]);
      return true;
    },
    async apply(ops, fence) {
      if (ops.length > BATCH) throw new Error(`a batch holds at most ${BATCH} writes (got ${ops.length})`);
      const skipped: string[] = [];
      const write: StoreOp[] = [];
      for (const o of ops) {
        if (o.op === 'update') {
          const cur = await db.get(o.path);
          if (cur && (!o.guard || contentVersion(cur) === o.guard.version)) write.push({ op: 'merge', path: o.path, data: o.data });
          else skipped.push(o.path);
        } else if (o.op === 'create') {
          if (await db.get(o.path)) skipped.push(o.path);
          else write.push({ op: 'set', path: o.path, data: o.data });
        } else if (o.op === 'replace') {
          const cur = await db.get(o.path);
          if (cur && contentVersion(cur) === o.guard.version) write.push({ op: 'set', path: o.path, data: o.data });
          else skipped.push(o.path);
        } else if (isGuardedDelete(o)) {
          const cur = await db.get(o.path);
          if (!cur) continue; // gone already: done
          if (contentVersion(cur) === o.guard.version) write.push({ op: 'delete', path: o.path });
          else skipped.push(o.path);
        } else write.push(o);
      }
      // The claim, read last: nothing of the batch is written unless it is still this run's.
      fence((await db.get(SETTINGS_PATH)) as SettingsDoc | null);
      if (write.length) await db.write(write);
      return { skipped };
    },
  };
}

// ── a MoveStore over Firestore itself (each batch one transaction) ──────────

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
/** firebase-admin's Transaction: every read before the first write; it commits only if nothing it read changed. */
export interface FsTx {
  getAll(...refs: unknown[]): Promise<FsSnap[]>;
  /** Fails (ALREADY_EXISTS) when the doc exists. */
  create(ref: unknown, data: Record<string, unknown>): unknown;
  /** The whole doc (with `merge`, merged in). */
  set(ref: unknown, data: Record<string, unknown>, opts?: { merge: boolean }): unknown;
  /** Field / value pairs (`fieldPath(key)` for each key, so a key with a dot is one field). */
  update(ref: unknown, field: unknown, value: unknown, ...moreFieldsAndValues: unknown[]): unknown;
  delete(ref: unknown): unknown;
}
export interface FsQuery {
  get(): Promise<{ docs: FsSnap[] }>;
}
export interface FsLike {
  doc(path: string): unknown;
  collection(path: string): FsQuery & { select(...fields: string[]): FsQuery };
  runTransaction<T>(fn: (tx: FsTx) => Promise<T>): Promise<T>;
  /** firebase-admin's `new FieldPath(key)`: one top-level field, whatever the key holds (a dot is not a path). */
  fieldPath(key: string): unknown;
}

/** How long a read of the move waits (a big collection takes a while; offline, firebase-admin would wait 15 min). */
export const FS_READ_TIMEOUT_MS = 60_000;

function readTimed<T>(p: Promise<T>, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(`firestore ${what} timed out after ${FS_READ_TIMEOUT_MS / 1000}s`)), FS_READ_TIMEOUT_MS);
    t.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

const timeVersion = (t: FsTime | undefined): string | undefined => (t ? `${t.seconds}.${String(t.nanoseconds).padStart(9, '0')}` : undefined);

/**
 * The move on Firestore: meta/settings' reads and its transaction through `db`
 * (directFirestoreDocDb: no outbox, no write gate); the rows' lists on `fs`
 * itself so each row carries its updateTime; and each batch of writes (and the
 * project create) as ONE transaction on `fs` that reads meta/settings and every
 * doc of the batch, runs the fence on meta/settings (the claim still this
 * run's), checks each op's condition on what it read (`update`: the doc exists,
 * guarded: at the read updateTime; `create`: absent; `replace`: at the read
 * updateTime; a guarded delete: at the read updateTime, a gone doc is done) and
 * writes only the ops whose condition holds. The transaction commits only if
 * none of what it read changed meanwhile (else firebase-admin runs it again,
 * deciding afresh), so a take-over landing before the commit means the batch
 * never lands. A replace writes the whole doc (`set`, no merge); an update
 * names each top-level key as a FieldPath (a key with a dot stays one field).
 */
export function firestoreMoveStore(db: DocDb, fs: FsLike, describe: string): MoveStore {
  const base = docDbMoveStore(db, describe, 'firestore');
  const settingsOf = (snap: FsSnap): SettingsDoc | null => (snap.exists === false ? null : ((snap.data() ?? null) as SettingsDoc | null));
  /** An update of `data`'s top-level keys, each named as a FieldPath (never a dotted path). */
  const update = (tx: FsTx, ref: unknown, data: Record<string, unknown>): void => {
    const [field, value, ...more] = Object.entries(data).flatMap(([k, v]) => [fs.fieldPath(k), v]);
    if (field !== undefined) tx.update(ref, field, value, ...more);
  };
  return {
    ...base,
    async list(coll, select) {
      const c = fs.collection(coll);
      const snap = await readTimed((select ? c.select(...select) : c).get(), `read of ${coll}`);
      return snap.docs.map((d) => ({ id: d.id, data: d.data() ?? {}, version: timeVersion(d.updateTime), ref: d.updateTime }));
    },
    async createProject(doc, fence) {
      const path = `projects/${doc.uid}`;
      return readTimed(
        fs.runTransaction(async (tx) => {
          const [settings, cur] = await tx.getAll(fs.doc(SETTINGS_PATH), fs.doc(path));
          fence(settingsOf(settings));
          if (cur.exists === false || !cur.data()) {
            tx.create(fs.doc(path), plain(doc) as unknown as Record<string, unknown>);
            return true;
          }
          // A doc there that is not a project row (no name or colour) is filled with the project.
          const data = cur.data()!;
          if (isProjectData(data)) return false;
          tx.set(fs.doc(path), filledProject(data, doc));
          return true;
        }),
        `transaction on ${path}`,
      );
    },
    async apply(ops, fence) {
      if (ops.length > BATCH) throw new Error(`a batch holds at most ${BATCH} writes (got ${ops.length})`);
      if (ops.length === 0) return { skipped: [] };
      for (const o of ops) if ('guard' in o && o.guard && !o.guard.ref) throw new Error(`no update time for the guarded ${o.op} of ${o.path}`);
      const paths = [...new Set(ops.map((o) => o.path))];
      return readTimed(
        fs.runTransaction(async (tx) => {
          // Decided afresh on every attempt: a retry sees what changed.
          const [settings, ...snaps] = await tx.getAll(fs.doc(SETTINGS_PATH), ...paths.map((p) => fs.doc(p)));
          fence(settingsOf(settings));
          const now = new Map(paths.map((p, i) => [p, snaps[i]]));
          const skipped: string[] = [];
          for (const o of ops) {
            const snap = now.get(o.path)!;
            const exists = snap.exists !== false && snap.data() !== undefined;
            const at = (g: Guard) => exists && timeVersion(snap.updateTime) === g.version;
            const ref = fs.doc(o.path);
            if (isGuardedDelete(o)) {
              if (!exists) continue; // gone already: done
              if (at(o.guard)) tx.delete(ref);
              else skipped.push(o.path);
            } else if (o.op === 'update') {
              if (!exists || (o.guard && !at(o.guard))) skipped.push(o.path); // gone (never recreated) or changed
              else update(tx, ref, o.data);
            } else if (o.op === 'create') {
              if (exists) skipped.push(o.path); // there already: left as it is
              else tx.create(ref, o.data);
            } else if (o.op === 'replace') {
              if (at(o.guard)) tx.set(ref, o.data);
              else skipped.push(o.path); // gone or changed
            } else if (o.op === 'delete') tx.delete(ref);
            else if (o.op === 'merge') tx.set(ref, o.data ?? {}, { merge: true });
            else tx.set(ref, o.data ?? {});
          }
          return { skipped };
        }),
        'transaction of a batch',
      );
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

/** A record's version: its `updated` time when the table has one (keel-board's have none), else a hash of the record. */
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
 *
 * `lockFile` is `<dataDir>/locks/meta-settings.lock`, the lock the board and the
 * daemon take around their own read-modify-writes of meta/settings: every
 * read-modify-write of meta/settings here (claim, beat, take-over, done) runs
 * under it, and so does every row write, after reading the claim and running
 * the fence (so a take-over, which needs the lock, cannot land between the
 * fence and the write).
 */
export function pocketbaseMoveStore(pb: PbLike, lockFile: string): MoveStore {
  // The shared lock options: a lock is left over only when its holder is dead (round 27), and each write
  // below asks `held.stillMine()` right before it (a lost lock aborts: the caller's normal retry applies).
  const locked = <T>(fn: (held: HeldLock) => Promise<T>): Promise<T> => withFileLock(lockFile, fn, PB_LOCK_OPTIONS);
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
      // No transactions over PocketBase's API: the read-modify-write runs under
      // the meta-settings lock, which the board and the daemon take for theirs.
      return locked(async (held) => {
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
        assertStillMine(held, 'meta/settings');
        await pb.collection('meta').update(r.id, { data: next });
        return next as unknown as SettingsDoc;
      });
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
    async createProject(doc, fence) {
      // false only for a project row already there. A row under that key with
      // no name or colour is the retired meta/project, which older code kept
      // under a project id: it is filled with the project (its own fields
      // kept) and counts as created. LEGACY_PROJECT_KEY is never a project id
      // the move is given, so that row is never touched.
      const fill = async (held: HeldLock): Promise<boolean | null> => {
        const cur = (await records('projects')).find((r) => r.key === doc.uid);
        if (!cur) return null;
        if (isProjectData(cur.data)) return false;
        assertStillMine(held, `projects/${doc.uid}`);
        await pb.collection('projects').update(cur.id, { projectKey: doc.uid, data: filledProject(dataOf(cur), doc) });
        return true;
      };
      return locked(async (held) => {
        fence(dataOf(await settingsRecord()) as unknown as SettingsDoc);
        const had = await fill(held);
        if (had !== null) return had;
        try {
          assertStillMine(held, `projects/${doc.uid}`);
          await pb.collection('projects').create({ key: doc.uid, projectKey: doc.uid, data: plain(doc) });
          return true;
        } catch (e) {
          if (statusOf(e) !== 400) throw e;
          const again = await fill(held);
          if (again === null) throw e;
          return again;
        }
      });
    },
    async apply(ops, fence) {
      if (ops.length > BATCH) throw new Error(`a batch holds at most ${BATCH} writes (got ${ops.length})`);
      const cache = new Map<MoveCollection, Map<string, PbRecord>>();
      const table = async (coll: MoveCollection) => {
        let m = cache.get(coll);
        if (!m) cache.set(coll, (m = new Map((await records(coll)).map((r) => [recKey(coll, r), r]))));
        return m;
      };
      const skipped: string[] = [];
      /** One op under the lock, after the fence on the claim as read there (the fallback is op by op: each one fenced). */
      const one = async (o: MoveOp, held: HeldLock): Promise<void> => {
        fence(dataOf(await settingsRecord()) as unknown as SettingsDoc);
        const { coll, id } = split(o.path);
        const t = PB_TABLES[coll];
        /** The record table, for a write: the lock must still be ours (round 27). */
        const w = (): ReturnType<PbLike['collection']> => {
          assertStillMine(held, o.path);
          return pb.collection(t.table);
        };
        const m = await table(coll);
        if (isGuardedDelete(o)) {
          // Delete the record that was read, and only while it is the same.
          const recId = typeof o.guard.ref === 'string' ? o.guard.ref : null;
          if (!recId) throw new Error(`no record id for the guarded delete of ${o.path}`);
          let now: PbRecord;
          try {
            now = await pb.collection(t.table).getOne(recId);
          } catch (e) {
            if (statusOf(e) === 404) return; // gone already: done
            throw e;
          }
          if (pbVersion(now) !== o.guard.version) {
            skipped.push(o.path);
            return;
          }
          try {
            await w().delete(recId);
          } catch (e) {
            if (statusOf(e) !== 404) throw e;
          }
          m.delete(recKey(coll, now));
          return;
        }
        const pk = COMPOSITE.has(coll) ? projectKeyFor(id, o.data) : null;
        let cur = m.get(keyOf(coll, id, pk));
        if (!cur && COMPOSITE.has(coll) && !pk) {
          const same = [...m.values()].filter((r) => r[t.idField] === id);
          if (same.length === 1) cur = same[0];
        }
        if (o.op === 'delete') {
          if (!cur) return;
          try {
            await w().delete(cur.id);
          } catch (e) {
            if (statusOf(e) !== 404) throw e;
          }
          m.delete(recKey(coll, cur));
          return;
        }
        if (o.op === 'create') {
          // Only while there is none: one there already (or created since this batch read the table) is left as it is.
          if (cur) {
            skipped.push(o.path);
            return;
          }
          const data = plain(o.data);
          let rec: PbRecord;
          try {
            rec = await w().create({ [t.idField]: id, ...t.mirror(data), data });
          } catch (e) {
            if (statusOf(e) === 400 && (await records(coll)).some((r) => recKey(coll, r) === keyOf(coll, id, pk))) {
              skipped.push(o.path);
              return;
            }
            throw e;
          }
          const stored = { ...rec, [t.idField]: id, data } as PbRecord;
          m.set(recKey(coll, stored), stored);
          return;
        }
        if (o.op === 'replace' || (o.op === 'update' && o.guard)) {
          // Only while the record is the one that was read (its hash, as for a guarded delete).
          const recId = typeof o.guard!.ref === 'string' ? o.guard!.ref : null;
          if (!recId) throw new Error(`no record id for the guarded ${o.op} of ${o.path}`);
          let now: PbRecord;
          try {
            now = await pb.collection(t.table).getOne(recId);
          } catch (e) {
            if (statusOf(e) !== 404) throw e;
            skipped.push(o.path); // gone since read
            return;
          }
          if (pbVersion(now) !== o.guard!.version) {
            skipped.push(o.path); // changed since read
            return;
          }
          cur = now;
        }
        if (o.op === 'update' && !cur) {
          skipped.push(o.path); // deleted since read: never recreated
          return;
        }
        const whole = o.op === 'set' || o.op === 'replace';
        const data = whole ? plain(o.data ?? {}) : { ...dataOf(cur), ...plain(o.data ?? {}) };
        // A merge into a record keeps its other columns (a session's `archived` column is written
        // without its data); only projectKey follows the data. A new or replaced record gets them all.
        const cols = cur && !whole ? { projectKey: str(data.projectId) ?? '' } : t.mirror(data);
        const body = { ...cols, data };
        let rec: PbRecord;
        if (cur) {
          try {
            rec = await w().update(cur.id, body);
          } catch (e) {
            if ((o.op === 'update' || o.op === 'replace') && statusOf(e) === 404) {
              skipped.push(o.path);
              m.delete(recKey(coll, cur));
              return;
            }
            throw e;
          }
        } else rec = await w().create({ [t.idField]: id, ...body });
        const stored = { ...rec, [t.idField]: id, data } as PbRecord;
        m.set(recKey(coll, stored), stored);
      };
      for (const o of ops) await locked((held) => one(o, held));
      return { skipped };
    },
  };
}
