// lib/first-copy.ts — the first start of a daemon on Firestore: copy this
// device's data from the flat layout into its own part of the database, then
// mark the flat layout (docs/ks-flow-links-spec.md section 13).
//
// The flat layout at the database root is what ks-flow 0.9 wrote, shared by
// every Mac. From 0.10 on each device reads and writes only its own part,
// `<firestore_root>/<deviceId>/…` (lib/db/rooted.ts). A part that has no
// `meta/port` yet has not been copied:
//
//   1. Wait until the store answers and this device's outbox is empty (an
//      entry 0.9 queued has a flat path and is applied to the flat layout as
//      it is, before the copy reads it).
//   2. The master device, once: board-settings.json's when it names one, else
//      the flat `meta/settings.masterDeviceId` (written into the file with no
//      `masterAt`, so any choice a person makes wins over it), else this device.
//      A recopy keeps the file's master only when it was chosen after the part's
//      first copy (`masterAt` later than `meta/port.at`, which a recopy or
//      `--keep-part` never moves); else the old layout's (`pickMaster`).
//      Two devices starting at once read the same flat answer, so only one of
//      them takes the person-level rows. With no flat `meta/settings` at all (a
//      store from before devices) every device that starts before another is
//      linked believes it is the master.
//   3. Copy, with the port tool's own two steps (lib/port-store.ts
//      `exportStore --own`, then `importBundle`), from the flat layout into the
//      part: the rows of `workUnits`, `sessions`, `backupUnits`, `backupRuns`,
//      `masterEvents` with this device's `deviceId`; `deviceCommands` with `to`
//      = this device; `devices/<self>`; `slack_names`. On the master device
//      only: `reminders`, `briefingItems`, `briefingRuns`, `dailyLogs`, the five
//      shared blocks of `meta/settings`, and every row of a device-owned
//      collection that has no `deviceId`.
//      Sessions the daemon never wrote as part of the project (`inProject` not
//      true) are not copied (nothing reads them; the flat layout keeps them):
//      `meta/port.left.sessions` counts the ones that were this device's to take.
//   4. Read the part back: every copied row must be there (counted per
//      collection). Only then `meta/port` = `{ from: 'flat', at, counts }` is
//      written, last.
//   5. The mark: a daemon that is not a dev build raises the flat
//      `meta/settings.schemaVersion` to 2 and `version` to its own (with
//      `versionBy`, `versionAt`), only upward and only when that doc exists,
//      and only once `meta/port` exists. A Mac still on 0.9 then stops writing
//      to the flat layout and updates. A part whose `meta/port.from` is `switch`
//      (a store move filled it, `ks-flow store-switch --go`, lib/store-switch.ts) never marks, on any build,
//      when it arrives or at any later start. Each device marks once: `meta/port`
//      keeps `markedAt`, so a restart does not mark again after `ks-flow
//      port-store unmark` (the way back); a part a dev build copied is marked
//      by the first release build that starts on it. The mark records what it
//      replaced: the first mark writes `markedFrom` { schemaVersion, version }
//      into the flat `meta/settings` (never overwritten), and each device that
//      marks keeps the same in its `meta/port.markedFrom`. `unmark` puts both
//      numbers back and writes `unmarkedAt` and `unmarkedBy` there; **no daemon
//      marks a flat layout that carries `unmarkedAt`**, on any device, at any
//      start (a person said no); `ks-flow port-store mark` makes the mark again
//      by hand and clears it.
//
// A copy cut off anywhere (sleep, crash, offline) leaves no `meta/port`, so the
// next start runs it again and writes the same rows by id (a row already there
// and equal is left as it is; one that differs and is newer is kept). Nothing in
// the flat layout is changed or deleted, apart from the mark.
import type { DbProvider, SettingsDoc } from './db/types.js';
import type { Outbox } from './db/outbox.js';
import { PORT_DOC } from './copy-gate.js';
import {
  DEVICE_COLLECTIONS,
  deviceFileName,
  exportStore,
  importBundle,
  PERSON_COLLECTIONS,
  type Bundle,
  type Counts,
  type ImportResult,
  type StoreIdentity,
} from './port-store.js';
import { usableTime } from './linked-time.js';
import { fileMasterId, fileShared, readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import { raisePatch, type CodeVersion } from './versioning.js';

/** This device's part has been copied from the flat layout (relative to the part). */
export const PORT_PATH = PORT_DOC;

/** The flat `meta/settings` numbers a mark replaced. */
export interface MarkedFrom {
  schemaVersion: number | null;
  version: string | null;
}

export interface PortRecord {
  /** 'flat': the first-start copy; 'switch': a store move filled the part (`ks-flow store-switch --go`, lib/store-switch.ts). */
  from: 'flat' | 'switch';
  /** A move: the store it came from (lib/port-store.ts storeIdentity; never a key or a key path). */
  fromStore?: Record<string, string | null | undefined>;
  at: string;
  /** What the copy took, per collection (`record`: the device's own record; `slackNames`). */
  counts: Counts;
  /** Of the person-level `counts` (the master's copy), how many rows are a person's deleted ones (tombstones): the live rows are the rest. Absent when this device was not the master, and in a part an earlier build copied. */
  deleted?: Counts;
  /** What the copy left in the flat layout on purpose: this device's sessions that are not in the project (`left.sessions`). Absent in a part an earlier build copied. */
  left?: { sessions: number };
  /** This device was the master device when it copied (it took the person-level rows). */
  master: boolean;
  /** The master device the copy went by. */
  masterDeviceId: string;
  deviceId: string;
  /** When this device marked the flat layout (a release build marks once; `unmark` is then not undone by a restart). */
  markedAt?: string | null;
  /** What this device's mark replaced in the flat `meta/settings` (the numbers `unmark` puts back). Absent when this device made no change. */
  markedFrom?: MarkedFrom | null;
  /**
   * When this device, become the master later, took the person-level rows from
   * the flat layout (lib/master-takeover.ts, case 2): never twice.
   */
  personTakenAt?: string | null;
  /**
   * When `ks-flow port-store recopy` copied the flat layout into this part
   * again (this Mac ran ks-flow 0.9 after its first copy, lib/recopy.ts). The
   * start check then compares 0.9's heartbeat with this time, not with `at`.
   * The master choice (`pickMaster`) never uses it: it compares with `at`.
   */
  recopiedAt?: string | null;
}

export interface FirstCopyOptions {
  /** The flat layout at the database root (createFirestoreProvider with layout 'flat'). */
  flat: DbProvider;
  /** This device's part (the daemon's own provider). */
  part: DbProvider;
  self: string;
  projectId: string;
  dataDir: string;
  code: CodeVersion;
  /** Called once the part is known to have no `meta/port`: the copy is about to run (the daemon says so in store-copy.json, so the CLIs and the board stop writing). */
  onCopying?: () => void;
  /** This device's offline outbox: flushed before the copy (a real run only), and it must be empty. */
  outbox?: Pick<Outbox, 'pending' | 'flush'> | null;
  /**
   * How many entries the caller left in the outbox on purpose after the flush (a person-level write this
   * device may not write now, kept for the daemon's hand-over: `recopy`'s CLI). They are not "sent first";
   * the copy stops with a sentence of their own, since its own writes would queue behind them.
   */
  outboxKept?: () => number;
  flatIdentity: StoreIdentity;
  partIdentity: StoreIdentity;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * Who the master is for a recopy, from the two places that name one: board-settings.json's
 * (`file`, with its `masterAt`) and the flat `meta/settings`' (`flat`: 0.9 wrote no time with
 * it, so it is never read). The file's master wins only when its `masterAt` is later than
 * `copiedAt`, the time of the part's FIRST copy (`meta/port.at`, always: `recopiedAt` and
 * `--keep-part` do not move it, so a master chosen in 0.10 after the first copy keeps winning
 * at every later recopy): a choice made in 0.10 after the copy. A choice with no readable time,
 * or made before the copy (the trial's, echoed at the first copy), loses to the old layout's,
 * which is what a person chose last in 0.9. When the old layout names no master, or the same
 * one, the file's stays. Pure. The returned `at` is the file's time when the file wins, else null.
 */
export function pickMaster(file: { id: string | null; at: unknown }, flat: { id: string | null }, copiedAt: unknown): { id: string | null; at: string | null; from: 'file' | 'flat' } {
  const fileAt = typeof file.at === 'string' && file.at ? file.at : null;
  if (!file.id) return { id: flat.id, at: null, from: 'flat' };
  if (!flat.id || flat.id === file.id) return { id: file.id, at: fileAt, from: 'file' };
  const f = usableTime(file.at);
  const c = usableTime(copiedAt);
  if (f !== null && c !== null && f > c) return { id: file.id, at: fileAt, from: 'file' };
  return { id: flat.id, at: null, from: 'flat' };
}

/** What one pass of the copier did (or, without `write`, would do): the bundle from the flat layout and the import into the part. */
interface CopyPass {
  master: boolean;
  masterId: string;
  at: Date;
  bundle: Bundle;
  imported: ImportResult;
  /** The read-back's counts (with `write`; empty without). */
  found: Counts;
}

/**
 * The copier: steps 1 to 4 of the header, shared by the first copy and by
 * `recopy` (lib/recopy.ts), so both decide who takes what the same way: the
 * outbox first, the master device once, `exportStore --own` from the flat
 * layout (the rows with no device only on the master), `importBundle` into the
 * part (person-level rows only on the master), then the read-back.
 *   merge (the first copy): a row the part holds and the flat layout does not
 *     stays; a differing row is kept when it is newer.
 *   exact (`recopy` only): for each collection the bundle brings, the part
 *     ends up holding the flat layout's rows; with importBundle's guards (a
 *     whole bundle, an empty incoming set removes nothing, the removed rows kept
 *     in <dataDir>/port/removed-<time>.json first).
 * Without `write` it only plans (nothing is written to the part).
 */
async function copyPass(
  o: FirstCopyOptions,
  how: { mode: 'merge' | 'exact'; write: boolean; daemonSign?: () => Promise<string | null> },
): Promise<{ state: 'waiting'; reason: string } | ({ state: 'ok' } & CopyPass)> {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? (() => {});

  // 1. The outbox: what 0.9 queued goes to the flat layout first. A plan (`write: false`) changes nothing, so it does not flush.
  if (o.outbox && o.outbox.pending() > 0) {
    if (!how.write) {
      log(`${o.outbox.pending()} write(s) wait in the outbox; a real run sends them first`);
    } else {
      await o.outbox.flush().catch(() => undefined);
      const left = o.outbox.pending();
      const kept = Math.min(left, o.outboxKept?.() ?? 0);
      if (kept > 0) {
        return {
          state: 'waiting',
          reason: `${kept} person-level write(s) wait in the outbox for the master device (this Mac may not write them now). They stay there for ks-flow's daemon to hand over, and the copy's own writes would queue behind them. Nothing was copied. Run ks-flow port-store recopy --keep-part to let the daemon start and hand them over, then run this again`,
        };
      }
      if (left > 0) return { state: 'waiting', reason: `${left} write(s) wait in the outbox; they are sent first` };
    }
  }

  // 2. The master device, once.
  let flatSettings: SettingsDoc | null;
  try {
    flatSettings = await o.flat.devices().getSettings();
  } catch (e) {
    return { state: 'waiting', reason: `the store does not answer (${(e as Error)?.message ?? e})` };
  }
  let file = readBoardSettings(o.dataDir);
  let masterId = fileMasterId(file);
  // A recopy: the flat layout may hold a newer choice than the file (a person chose in 0.9 after the copy).
  if (how.mode === 'exact' && masterId) {
    const flatId = typeof flatSettings?.masterDeviceId === 'string' && flatSettings.masterDeviceId ? flatSettings.masterDeviceId : null;
    // The copy time is the part's first copy, always: a recopy (`recopiedAt`) and `--keep-part` do not move it.
    let copiedAt: unknown;
    try {
      const port = await readPort(o.part);
      copiedAt = port?.at;
    } catch (e) {
      return { state: 'waiting', reason: `the store does not answer (${(e as Error)?.message ?? e})` };
    }
    const pick = pickMaster({ id: masterId, at: file.masterAt }, { id: flatId }, copiedAt);
    if (pick.from === 'flat' && pick.id && pick.id !== masterId) {
      // The old layout's choice carries no time (0.9 wrote none), so any choice a person makes later wins over it.
      const next = { ...file, masterDeviceId: pick.id };
      delete (next as Record<string, unknown>).masterAt;
      if (how.write) writeBoardSettings(o.dataDir, next);
      file = next;
      masterId = pick.id;
      log(`the master device is ${pick.id === o.self ? 'this device' : pick.id} (the old layout names it, and this Mac's settings did not choose another since the copy)`);
    }
  }
  if (!masterId) {
    masterId = (typeof flatSettings?.masterDeviceId === 'string' && flatSettings.masterDeviceId) || o.self;
    const next = { ...file, masterDeviceId: masterId };
    delete (next as Record<string, unknown>).masterAt;
    if (how.write) writeBoardSettings(o.dataDir, next);
    file = next;
    log(`the master device is ${masterId === o.self ? 'this device' : masterId}${flatSettings?.masterDeviceId ? ' (from the flat meta/settings)' : ' (none was named anywhere)'}`);
  }
  const master = masterId === o.self;

  // 3. Export from the flat layout, import into the part.
  const at = now();
  let bundle: Bundle;
  try {
    bundle = await exportStore({
      provider: o.flat,
      projectId: o.projectId,
      self: o.self,
      own: true,
      takeOrphans: master,
      boardSettings: file,
      from: o.flatIdentity,
      schemaVersion: o.code.schemaVersion,
      now: at,
    });
  } catch (e) {
    return { state: 'waiting', reason: `the flat layout could not be read (${(e as Error)?.message ?? e})` };
  }
  // exportStore's own decision of the master comes from the same file: they agree.
  let imported: ImportResult;
  try {
    imported = await importBundle({
      provider: o.part,
      projectId: o.projectId,
      self: o.self,
      bundle,
      dataDir: o.dataDir,
      write: how.write,
      force: true,
      target: o.partIdentity,
      daemonSign: how.daemonSign ?? (async () => null),
      settings: master ? 'blocks' : 'none',
      ...(how.mode === 'exact' ? { mode: how.mode } : {}),
      log: (l) => log(l.trim()),
      now,
    });
  } catch (e) {
    return { state: 'waiting', reason: `the copy stopped (${(e as Error)?.message ?? e}); it starts again` };
  }
  if (imported.refused) return { state: 'waiting', reason: `the copy was refused: ${imported.refused}` };
  if (!how.write) return { state: 'ok', master, masterId, at, bundle, imported, found: {} };
  if (!imported.nothingToDo && (!imported.checked || imported.waiting > 0 || imported.missing > 0 || imported.mismatch > 0)) {
    return {
      state: 'waiting',
      reason: !imported.checked
        ? 'the copied rows could not be read back'
        : imported.waiting > 0
          ? `${imported.waiting} copied write(s) still wait in the outbox`
          : imported.missing > 0
            ? `${imported.missing} copied row(s) are not in the store yet`
            : `${imported.mismatch} row(s) in the store do not match the copy`,
    };
  }

  // 4. Read back, count by count.
  let check: Awaited<ReturnType<typeof verifyCopy>>;
  try {
    check = await verifyCopy(o.part, o.self, bundle, master);
  } catch (e) {
    return { state: 'waiting', reason: `the copied rows could not be read back (${(e as Error)?.message ?? e})` };
  }
  if (!check.whole) {
    const short = Object.keys(check.expected).filter((k) => check.found[k] !== check.expected[k]).map((k) => `${k} ${check.found[k]} of ${check.expected[k]}`);
    return { state: 'waiting', reason: `the copy is not whole yet (${short.join(', ')})` };
  }
  return { state: 'ok', master, masterId, at, bundle, imported, found: check.found };
}

export type FirstCopyResult =
  /** The part was copied before (this run or an earlier one): the mark was attempted. */
  | { state: 'done'; port: PortRecord; marked: SettingsDoc | null; markError?: string; unmarked?: boolean }
  /** Not copied yet, try again later: the store does not answer, writes are waiting, or the read-back found rows missing. */
  | { state: 'waiting'; reason: string }
  /** Copied now (meta/port written), then the mark was attempted. */
  | { state: 'copied'; port: PortRecord; marked: SettingsDoc | null; markError?: string; unmarked?: boolean; import: ImportResult; bundle: Bundle };

function partDocDb(p: DbProvider) {
  const db = p.docDb?.();
  if (!db) throw new Error('the first copy needs a store with path access (Firestore)');
  return db;
}

/** The part's `meta/port`, or null when the part has not been copied. Throws when the store does not answer. */
export async function readPort(part: DbProvider): Promise<PortRecord | null> {
  return ((await partDocDb(part).get(PORT_PATH)) as PortRecord | null) ?? null;
}

/**
 * The mark: raise the flat `meta/settings` to this code's data format and
 * version, only upward, never from a dev build, never onto a store with no
 * flat `meta/settings`. Resolves to the doc as written, or null when nothing
 * changed.
 */
export async function markFlat(flat: DbProvider, code: CodeVersion, self: string, at: string): Promise<SettingsDoc | null> {
  return (await markFlatNow(flat, code, self, at)).marked;
}

export interface MarkResult {
  marked: SettingsDoc | null;
  /** The flat layout carries `unmarkedAt`: a person took the mark back, so nothing was changed. */
  unmarked?: boolean;
  /** What the mark replaced (the flat layout's own `markedFrom` when an earlier mark wrote one), for this device's `meta/port`. */
  markedFrom?: MarkedFrom | null;
}

/**
 * `markFlat` with what it replaced. The first mark writes `markedFrom` into the
 * flat `meta/settings` and never overwrites it; a flat layout that carries
 * `unmarkedAt` is not marked at all (`unmarked`).
 */
export async function markFlatNow(flat: DbProvider, code: CodeVersion, self: string, at: string, o: { byHand?: boolean } = {}): Promise<MarkResult> {
  if (code.dev && !o.byHand) return { marked: null };
  const store = flat.devices();
  if (!store.raiseVersion) return { marked: null };
  let unmarked = false;
  let from: MarkedFrom | null = null;
  const marked = await store.raiseVersion((cur) => {
    if (!cur) return null;
    if (cur.unmarkedAt && !o.byHand) {
      unmarked = true;
      return null;
    }
    const patch = raisePatch(cur, { ...code, dev: false }, self, at);
    // By hand the mark also clears `unmarkedAt` (it is the person's word, given again), even when the numbers are already as high.
    if (!patch && !(o.byHand && cur.unmarkedAt)) return null;
    const before: MarkedFrom = { schemaVersion: typeof cur.schemaVersion === 'number' ? cur.schemaVersion : null, version: typeof cur.version === 'string' ? cur.version : null };
    from = cur.markedFrom ?? before;
    return { ...(patch ?? { versionBy: self, versionAt: at }), ...(cur.markedFrom ? {} : patch ? { markedFrom: before } : {}), ...(o.byHand ? { unmarkedAt: null, unmarkedBy: null } : {}) };
  });
  return { marked, ...(unmarked ? { unmarked: true } : {}), markedFrom: marked ? from : null };
}

/** Every bundle row is in the part: per collection, how many the bundle holds and how many of those the part has. */
export async function verifyCopy(part: DbProvider, self: string, b: Bundle, master: boolean): Promise<{ whole: boolean; found: Counts; expected: Counts }> {
  const own = (b.files[deviceFileName(self)] ?? {}) as Record<string, unknown>;
  const expected: Counts = {};
  const found: Counts = {};
  const idField: Record<string, string> = { workUnits: 'unitId', sessions: 'sessionId' };
  const has = async (coll: string): Promise<Set<string>> => {
    const db = partDocDb(part);
    return new Set((await db.list(coll)).map((d) => d.id));
  };
  for (const c of DEVICE_COLLECTIONS) {
    const rows = (own[c] as Array<Record<string, unknown>> | undefined) ?? [];
    const ids = await has(c);
    expected[c] = rows.length;
    found[c] = rows.filter((r) => ids.has(String(r[idField[c] ?? 'uid']))).length;
  }
  if (master) {
    const person = (b.files['person.json'] ?? {}) as Record<string, unknown>;
    for (const c of PERSON_COLLECTIONS) {
      const rows = (person[c] as Array<Record<string, unknown>> | undefined) ?? [];
      const ids = await has(c);
      expected[c] = rows.length;
      found[c] = rows.filter((r) => ids.has(String(r.uid))).length;
    }
  }
  const names = Object.keys(((b.files['slack_names.json'] ?? {}) as { names?: Record<string, string> }).names ?? {});
  const slack = await part.slackNames().getSlackNames();
  expected.slackNames = names.length;
  found.slackNames = names.filter((n) => n in slack).length;
  expected.record = own.record ? 1 : 0;
  found.record = own.record ? ((await part.devices().getDevice(self)) ? 1 : 0) : 0;
  const whole = Object.keys(expected).every((k) => found[k] === expected[k]);
  return { whole, found, expected };
}

/**
 * How many flat sessions the copy leaves out: those of this device (and, on the
 * master, those of no device) that are not in the project (`inProject` is
 * false). One single-field query on the flat layout. Null when it could not be read.
 */
export async function countLeftSessions(flat: DbProvider, self: string, master: boolean): Promise<number | null> {
  const db = flat.docDb?.();
  if (!db) return null;
  try {
    const rows = await db.list('sessions', ['deviceId', 'inProject'], [{ field: 'inProject', op: '==', value: false }]);
    return rows.filter((r) => (typeof r.data.deviceId === 'string' && r.data.deviceId ? r.data.deviceId === self : master)).length;
  } catch {
    return null;
  }
}

/**
 * One attempt at the first copy (see the header). The daemon calls it until it
 * answers `done` or `copied`, and writes nothing else to the store meanwhile.
 */
export async function firstCopy(o: FirstCopyOptions): Promise<FirstCopyResult> {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? (() => {});
  const mark = async (p: PortRecord): Promise<{ marked: SettingsDoc | null; markError?: string; unmarked?: boolean }> => {
    // A part a store move filled never marks: the flat layout was not this Mac's old home (a Mac still on 0.9 there is another Mac's concern).
    if (o.code.dev || p.markedAt || p.from === 'switch') return { marked: null };
    try {
      const at = now().toISOString();
      const r = await markFlatNow(o.flat, o.code, o.self, at);
      // A person took the mark back (`unmark`): not marked, on any device; not remembered as marked either, so a hand `mark` is all it takes to start again.
      if (r.unmarked) return { marked: null, unmarked: true };
      if (r.marked) log(`marked the flat layout: data format ${r.marked.schemaVersion ?? '?'}, version ${r.marked.version ?? '?'}. A Mac still on ks-flow 0.9 stops writing there and updates.`);
      // Marked (or nothing to raise: the flat layout is as new, or has no meta/settings): not again from this device.
      await partDocDb(o.part).write([{ op: 'merge', path: PORT_PATH, data: { markedAt: at, ...(r.markedFrom ? { markedFrom: r.markedFrom } : {}) } }]);
      p.markedAt = at;
      if (r.markedFrom) p.markedFrom = r.markedFrom;
      return { marked: r.marked };
    } catch (e) {
      return { marked: null, markError: (e as Error)?.message ?? String(e) };
    }
  };

  let port: PortRecord | null;
  try {
    port = await readPort(o.part);
  } catch (e) {
    return { state: 'waiting', reason: `the store does not answer (${(e as Error)?.message ?? e})` };
  }
  if (port) return { state: 'done', port, ...(await mark(port)) };
  o.onCopying?.();

  // Steps 1 to 4: the copier, as a merge (the first copy never removes a row).
  const pass = await copyPass(o, { mode: 'merge', write: true });
  if (pass.state === 'waiting') return pass;
  const { master, masterId, at, bundle, imported } = pass;

  // This device's settings row in its part (the shared blocks as the file now holds them).
  try {
    const settingsNow = readBoardSettings(o.dataDir);
    await o.part.devices().createSettings({ ...fileShared(settingsNow), masterDeviceId: masterId, sharedUpdatedAt: typeof settingsNow.sharedUpdatedAt === 'string' ? settingsNow.sharedUpdatedAt : null } as SettingsDoc);
  } catch (e) {
    return { state: 'waiting', reason: `this device's meta/settings was not written (${(e as Error)?.message ?? e})` };
  }

  // 5. meta/port, last: direct, never queued.
  const counts: Counts = { ...pass.found };
  const left = await countLeftSessions(o.flat, o.self, master);
  const record: PortRecord = { from: 'flat', at: at.toISOString(), counts, ...(master && bundle.manifest.deleted ? { deleted: bundle.manifest.deleted } : {}), ...(left === null ? {} : { left: { sessions: left } }), master, masterDeviceId: masterId, deviceId: o.self, markedAt: null };
  if (left) log(`${left} session(s) of this device that are not in the project were not copied (they stay in the flat layout)`);
  try {
    const created = await partDocDb(o.part).create(PORT_PATH, JSON.parse(JSON.stringify(record)) as Record<string, unknown>);
    if (!created) port = await readPort(o.part);
  } catch (e) {
    return { state: 'waiting', reason: `meta/port was not written (${(e as Error)?.message ?? e})` };
  }
  const done = port ?? record;
  return { state: 'copied', port: done, import: imported, bundle, ...(await mark(done)) };
}

// ── `ks-flow port-store recopy` (lib/recopy.ts) ─────────────────────────────

export type RecopyResult =
  /** Not now: why, in a sentence (the part was never copied, a move filled it, the store does not answer, a guard refused). */
  | { state: 'refused'; why: string }
  /** Planned (nothing written) or written: what the copier did per collection; `recopiedAt` once written. */
  | { state: 'planned' | 'written'; port: PortRecord; master: boolean; imported: ImportResult; recopiedAt?: string };

/**
 * `meta/port.recopiedAt`, written DIRECTLY (a transaction, never the offline
 * outbox: a write that is only queued would leave the hold standing while the
 * command said it was done). Throws "not written (<why>)" when it did not land.
 */
export async function markRecopied(part: DbProvider, recopiedAt: string): Promise<void> {
  const db = partDocDb(part);
  if (!db.transact) throw new Error('not written (this store cannot write meta/port directly)');
  let out: Record<string, unknown> | null;
  try {
    out = await db.transact(PORT_PATH, (cur) => (cur ? { recopiedAt } : null));
  } catch (e) {
    const m = String((e as Error)?.message ?? e).replace(/\.$/, '');
    throw new Error(m.startsWith('not written (') ? m : `not written (${m})`);
  }
  if (!out) throw new Error('not written (the store did not take it: meta/port is not there, or this Mac is behind on the data format)');
}

/**
 * The first copy again, from the flat layout into this Mac's part, with the
 * flat layout's rows winning: the same copier (`copyPass`), so the same rules
 * for who takes what, run as an exact import (`exact`, the collections
 * the bundle brings). Only for a part the first copy filled (`meta/port.from`
 * is `flat`). Without `write` it plans. With it, after the read-back,
 * `meta/port.recopiedAt` is written directly, never through the outbox (`markRecopied`; `at`, `markedAt`,
 * `markedFrom` kept); a write that did not land fails the run ("not written (…)").
 * Nothing is written to the flat layout (an entry 0.9 left in the outbox goes
 * there, as at the first copy), and nothing is marked.
 */
export async function recopyFromFlat(o: FirstCopyOptions & { write: boolean; daemonSign: () => Promise<string | null> }): Promise<RecopyResult> {
  let port: PortRecord | null;
  try {
    port = await readPort(o.part);
  } catch (e) {
    return { state: 'refused', why: `the store does not answer (${(e as Error)?.message ?? e})` };
  }
  if (!port) return { state: 'refused', why: "this Mac's part of the store was never copied. Start ks-flow (ks-flow start): its first start copies it" };
  if (port.from === 'switch') return { state: 'refused', why: "this Mac's part was filled by a store move. The old layout was not its home, so there is nothing to copy again" };
  const pass = await copyPass(o, { mode: 'exact', write: o.write, daemonSign: o.daemonSign });
  if (pass.state === 'waiting') return { state: 'refused', why: pass.reason };
  if (!o.write) return { state: 'planned', port, master: pass.master, imported: pass.imported };
  const recopiedAt = (o.now ?? (() => new Date()))().toISOString();
  try {
    await markRecopied(o.part, recopiedAt);
  } catch (e) {
    return { state: 'refused', why: `${(e as Error)?.message ?? e}: the rows were copied, but meta/port.recopiedAt was not written. Run this again` };
  }
  return { state: 'written', port: { ...port, recopiedAt }, master: pass.master, imported: pass.imported, recopiedAt };
}

// ── `ks-flow port-store unmark` ─────────────────────────────────────────────

export type UnmarkResult =
  | { ok: true; before: number | null; beforeVersion: string | null; after: MarkedFrom; restoredFrom: 'this device' | 'the flat layout' | 'nothing recorded' }
  | { ok: false; why: string };

/**
 * The way back from the mark: the flat `meta/settings` gets BOTH numbers it had
 * before the mark (`from`: this device's `meta/port.markedFrom`; else the flat
 * layout's own `markedFrom`; with neither, the data format 1 and the version as
 * it is), so a 0.9 Mac writes there again and no longer starts its update; and
 * `unmarkedAt` / `unmarkedBy` say a person did it, which no daemon's mark
 * overrides. Refuses when there is no flat `meta/settings`.
 */
export async function unmarkFlat(flat: DbProvider, self: string, at: string, from?: MarkedFrom | null): Promise<UnmarkResult> {
  const store = flat.devices();
  if (!store.raiseVersion) return { ok: false, why: 'this store cannot be changed in one step (it is not Firestore)' };
  let found = false;
  let before: number | null = null;
  let beforeVersion: string | null = null;
  let after: MarkedFrom = { schemaVersion: 1, version: null };
  let restoredFrom: 'this device' | 'the flat layout' | 'nothing recorded' = 'nothing recorded';
  const out = await store.raiseVersion((cur) => {
    if (!cur) return null;
    found = true;
    before = typeof cur.schemaVersion === 'number' ? cur.schemaVersion : null;
    beforeVersion = typeof cur.version === 'string' ? cur.version : null;
    const own = from && typeof from === 'object' ? from : null;
    const flatFrom = cur.markedFrom && typeof cur.markedFrom === 'object' ? cur.markedFrom : null;
    const src = own ?? flatFrom;
    restoredFrom = own ? 'this device' : flatFrom ? 'the flat layout' : 'nothing recorded';
    // With nothing recorded the format goes back to 1 (what 0.9 writes) and the version stays: it cannot be known.
    after = src ? { schemaVersion: src.schemaVersion ?? 1, version: src.version ?? null } : { schemaVersion: 1, version: beforeVersion };
    return { schemaVersion: after.schemaVersion, version: after.version, versionBy: self, versionAt: at, unmarkedAt: at, unmarkedBy: self };
  });
  if (!found || !out) return { ok: false, why: 'the flat layout has no meta/settings: there is no mark to take back' };
  return { ok: true, before, beforeVersion, after, restoredFrom };
}
