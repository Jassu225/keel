// lib/master-takeover.ts — becoming the master device: the notes, reminders and
// Briefing come along (docs/ks-flow-links-spec.md section 17).
//
// The person-level rows (`reminders`, `briefingItems`, `briefingRuns`,
// `dailyLogs`) live in the master device's own store only (rule 2). When the
// shared settings name this device as the master (a newer `masterAt`, or the
// person chose it on this Mac's board), it takes them, in this order:
//
//   1. The old master is linked and answers: its door's `person.export` hands
//      out every row it holds, in pages (lib/peer/ops.ts), and they MERGE into
//      this store (lib/port-store.ts `importBundle`, mode 'merge', the four
//      person-level collections only): by id, the merge rule on `updatedAt`
//      (lib/person-rows.ts mergeWins: a readable time beats a missing or
//      unreadable one, the later of two readable ones wins, an incoming row
//      with no readable time never replaces this device's), and nothing is
//      removed. A person's delete is a tombstone row (`deletedAt`), so it
//      travels like an edit; a take-over never imports exactly, so no set has
//      to be "complete" for it (docs/ks-flow-links-spec.md section 33). Nothing
//      is written before every page of every collection is in hand. Read back
//      afterwards. A second import of the same set changes nothing.
//   2. The old master is not linked, the store is Firestore, and this device's
//      `meta/port` says it never took the person-level rows: they are taken
//      from the flat layout 0.9 wrote, as the first-start copy does on a
//      master (lib/first-copy.ts), and `meta/port.personTakenAt` records it.
//      The same merge.
//   3. Neither: it starts with what it has, and says so once (the log, and a
//      line the board shows). A device that becomes the master with no
//      previous master known (a fresh install naming itself) says nothing.
//
// Then, before `done` (or `none`) is written, the notes and Briefing changes
// that waited for the old master (`peer-outbox/`, lib/peer/person-queue.ts) are
// written to this store, through the keeper's own pass (`applyWaiting`): the
// board's person-level writes stay closed until then, so one made right after
// is never overwritten by an older waiting one (and each waiting write wins or
// loses by its time, lib/peer/ops.ts applyPersonWrite). `rowsDone` (with `via`
// and `counts`) is written BEFORE the pass starts: when a waiting note cannot
// be written, the take-over stays `taking` with that error and its next try
// writes only the waiting notes, without asking the old master again (it may
// be away by then) or the flat layout (which answers "already taken" the
// second time, and would end the take-over as `none`). The keeper's own pass
// after the take-over stays as the safety net for notes that arrive later.
//
// How it stands is kept in <dataDir>/master-takeover.json (written by the
// daemon, read by the board):
//   { v: 1, master, from, fromName, state: 'taking' | 'done' | 'none', via, at, counts?, error?, note?, rowsDone? }
// (`merged` and `incomplete`, written by an earlier build, are ignored.)
// `master` is the master device the daemon last ran under, so a change made
// while the daemon was stopped is found at its next start. While `state` is
// `taking` (and `master` is this device) the daemon does not publish its four
// person-level topics, does not attach the master-only listeners, fires no
// reminder or Briefing notice, and the board's person-level writes answer 409
// with `takingOverSentence`. A take-over cut off anywhere starts again: every
// row is written by id under the merge rule, so running it twice changes nothing.
//
// The old master keeps its rows (it only stops publishing them) and still
// answers `person.export`, so switching back runs the same steps the other way.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DbProvider, PulledEntry } from './db/types.js';
import { PORT_PATH, readPort } from './first-copy.js';
import { masterListenerWanted } from './live-sources.js';
import { writeJsonAtomic } from './peer/layout.js';
import { type Doc, isAway, PeerError } from './peer/protocol.js';
import { countWithDeleted } from './person-rows.js';
import {
  BUNDLE_VERSION,
  deviceFileName,
  DEVICE_COLLECTIONS,
  importBundle,
  PERSON_COLLECTIONS,
  PERSON_FILE,
  personFile,
  readPersonRows,
  type Bundle,
  type Counts,
  type PersonColl,
  type StoreIdentity,
} from './port-store.js';

export const TAKEOVER_FILE = 'master-takeover.json';

/** Rows asked for per `person.export` page (the door also stops a page at 512 KB). */
export const TAKEOVER_PAGE = 200;

type Row = Record<string, unknown>;

export interface TakeoverState {
  v: 1;
  /** The master device the daemon last ran under (this device while it takes over or has taken over). */
  master: string;
  /** The device the rows come from (the old master), or null when there was none. */
  from: string | null;
  /** Its name, for the board's line. */
  fromName: string | null;
  state: 'taking' | 'done' | 'none';
  /** Where the rows came from: the old master's door, or the flat layout. */
  via: 'link' | 'flat' | null;
  at: string;
  /** What was taken, per collection (every row, a person's deleted one — a tombstone — included). */
  counts?: Counts;
  /** How many of those rows are tombstones, per collection (the log and the manifest show live rows and deleted ones apart). */
  deleted?: Counts;
  /** While taking: why it waits (the old master is away, the store does not answer, a waiting note could not be written). */
  error?: string | null;
  /**
   * While taking: the rows step is over (merged in, or nobody to take them from) and only the waiting notes are
   * left: a retry writes those only, without asking the old master or the flat layout again.
   */
  rowsDone?: boolean;
  /** Case 3: what the board shows (the old master could not be reached). */
  note?: string | null;
}

/** What the board's person-level pages show, and its person-level writes answer with (409), while the rows come over. */
export function takingOverSentence(name: string): string {
  return `Taking over the notes and Briefing from ${name}…`;
}

/** Case 3, in words: said once in the log and kept for the board. */
export function noteSentence(name: string): string {
  return `The old master device (${name}) could not be reached. This Mac starts with the notes and Briefing it has.`;
}

/** The problem entry's words while the old master does not answer. */
export function waitingSentence(name: string, id: string, why: string): string {
  return `This Mac is the master device now, but ${name} has not handed over the notes and Briefing yet (${why}). It tries again when ${name} is back. When ${name} is gone for good, unlink it (ks-flow unlink ${id}): this Mac then starts with what it has.`;
}

/** The state file as it is: `missing` (no file: nothing was ever taken), `unreadable` (there, but not whole or not a state), or the state. */
export function takeoverFile(dataDir: string): { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'state'; state: TakeoverState } {
  let text: string;
  try {
    text = readFileSync(join(dataDir, TAKEOVER_FILE), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable' };
  }
  try {
    const j = JSON.parse(text) as Partial<TakeoverState> | null;
    if (!j || typeof j.master !== 'string' || !j.master) return { kind: 'unreadable' };
    if (j.state !== 'taking' && j.state !== 'done' && j.state !== 'none') return { kind: 'unreadable' };
    return {
      kind: 'state',
      state: {
        v: 1,
        master: j.master,
        from: typeof j.from === 'string' && j.from ? j.from : null,
        fromName: typeof j.fromName === 'string' ? j.fromName : null,
        state: j.state,
        via: j.via === 'link' || j.via === 'flat' ? j.via : null,
        at: typeof j.at === 'string' ? j.at : '',
        ...(j.counts && typeof j.counts === 'object' ? { counts: j.counts as Counts } : {}),
        ...(j.deleted && typeof j.deleted === 'object' ? { deleted: j.deleted as Counts } : {}),
        ...(j.rowsDone === true ? { rowsDone: true } : {}),
        error: typeof j.error === 'string' ? j.error : null,
        note: typeof j.note === 'string' ? j.note : null,
      },
    };
  } catch {
    return { kind: 'unreadable' };
  }
}

export function readTakeover(dataDir: string): TakeoverState | null {
  const f = takeoverFile(dataDir);
  return f.kind === 'state' ? f.state : null;
}

export function writeTakeover(dataDir: string, s: TakeoverState): void {
  writeJsonAtomic(join(dataDir, TAKEOVER_FILE), s);
}

/** The sentence the board answers person-level writes with, while this device takes over; else null. */
export function takeoverBlock(dataDir: string, self: string): string | null {
  const s = readTakeover(dataDir);
  if (!s || s.state !== 'taking' || s.master !== self) return null;
  return takingOverSentence(s.fromName || s.from || 'the old master device');
}

/**
 * What of the person-level work runs on this device now: the topics other
 * devices follow (the master, not taking over, with a link), the reminder and
 * Briefing notices (never while taking over), and each master-only listener
 * (lib/live-sources.ts; none while taking over: they would fire or publish on a
 * half-copied set).
 */
export function personGate(o: { master: boolean; taking: boolean; linked: boolean }): { topics: boolean; notices: boolean; listener: (name: string) => boolean } {
  const holds = o.master && !o.taking;
  return {
    topics: holds && o.linked,
    notices: !(o.master && o.taking),
    listener: (name) => masterListenerWanted(name, { master: holds, linked: o.linked }),
  };
}

// ── the rows ──────────────────────────────────────────────────────────────────

/**
 * Every person-level row of a linked device, tombstones included, page by page
 * (`person.export`), and the digest of its rows the export carried (the first
 * `digest` any page says, so a row that lands while the pages come makes the
 * next digest differ and is pulled next time; null when no page said one: an
 * older build). A `complete` an older build puts on its pages is ignored.
 * Throws what the call throws (PeerError `away` when it does not answer).
 */
export async function fetchPersonExport(
  call: (op: string, args: Doc) => Promise<unknown>,
  limit: number = TAKEOVER_PAGE,
): Promise<{ rows: Record<PersonColl, Row[]>; digest: string | null }> {
  const out = {} as Record<PersonColl, Row[]>;
  let digest: string | null = null;
  for (const coll of PERSON_COLLECTIONS) {
    const rows: Row[] = [];
    let after: string | undefined;
    for (;;) {
      const r = (await call('person.export', after === undefined ? { coll, limit } : { coll, after, limit })) as { rows?: unknown; next?: unknown; digest?: unknown } | null;
      if (!r || !Array.isArray(r.rows)) throw new PeerError('failed', 'the old master gave no rows', 502);
      if (digest === null && typeof r.digest === 'string') digest = r.digest;
      for (const row of r.rows) if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row as Row);
      if (typeof r.next !== 'string' || !r.next) break;
      // A page must move on, or the loop would never end.
      if (after !== undefined && r.next <= after) throw new PeerError('failed', 'the old master sent the same page twice', 502);
      after = r.next;
    }
    out[coll] = rows;
  }
  return { rows: out, digest };
}

/** Every person-level row of a linked device (see `fetchPersonExport`). */
export async function fetchPersonRows(call: (op: string, args: Doc) => Promise<unknown>, limit: number = TAKEOVER_PAGE): Promise<Record<PersonColl, Row[]>> {
  return (await fetchPersonExport(call, limit)).rows;
}

/**
 * A bundle that holds only the person-level rows, for `importBundle`: this
 * device's file is there (the import needs one) but empty, so none of this
 * device's own rows is written again.
 */
export function personBundle(o: { self: string; from: StoreIdentity; rows: Record<PersonColl, Row[]>; now: Date }): Bundle {
  const devFile = deviceFileName(o.self);
  const empty: Row = { v: BUNDLE_VERSION, deviceId: o.self, record: null };
  const zero: Counts = { record: 0 };
  for (const c of DEVICE_COLLECTIONS) {
    empty[c] = [];
    zero[c] = 0;
  }
  const { file, counts, deleted } = personFile(o.rows);
  return {
    manifest: {
      v: BUNDLE_VERSION,
      exportedAt: o.now.toISOString(),
      exportedBy: o.self,
      own: true,
      from: o.from,
      schemaVersion: 0,
      masterDeviceId: o.self,
      devices: [{ deviceId: o.self, name: null, label: null, file: devFile, counts: zero }],
      orphans: { to: o.self, counts: {} },
      files: { [devFile]: zero, [PERSON_FILE]: counts },
      counts,
      deleted,
    },
    files: { [devFile]: empty, [PERSON_FILE]: file },
  };
}

/**
 * Merge the rows into this device's store (importBundle's default mode: by id,
 * the merge rule on `updatedAt`, nothing removed) and read them back. `ok`
 * only when every row is there. Every take-over imports this way.
 * The person lock is taken per row inside the import (lib/port-store.ts
 * importBundle, section 37, M4), never across the whole of it: the door's
 * `person.write` and the auto-unpause run between two rows, and a row is read,
 * merged and written as one step. No caller holds the lock while it calls this
 * (it is not reentrant). It waits (not ok) only for person-level writes still in
 * the store outbox (L6), not for a session's or a card's. `skippedFuture`: rows
 * the merge left out for a time ahead of the clock, when the merge says so (the
 * caller then does not record a digest for the pull).
 */
export async function importPerson(o: {
  provider: DbProvider;
  projectId: string;
  self: string;
  dataDir: string;
  target: StoreIdentity;
  bundle: Bundle;
  log?: (line: string) => void;
  /** The clock (a merge ignores a time more than five minutes ahead of it); default: now. */
  now?: () => Date;
}): Promise<{ ok: true; counts: Counts; deleted: Counts; skippedFuture?: number } | { ok: false; why: string }> {
  const r = await importBundle({
    provider: o.provider,
    projectId: o.projectId,
    self: o.self,
    bundle: o.bundle,
    dataDir: o.dataDir,
    write: true,
    force: true,
    settings: 'none',
    target: o.target,
    daemonSign: async () => null,
    log: (l) => o.log?.(l.trim()),
    ...(o.now ? { now: o.now } : {}),
  });
  if (r.refused) return { ok: false, why: r.refused };
  if (!r.nothingToDo && (!r.checked || r.missing > 0 || r.waitingPerson > 0)) {
    return {
      ok: false,
      why: !r.checked ? 'the rows could not be read back' : r.missing > 0 ? `${r.missing} row(s) are not in the store yet` : `${r.waitingPerson} person-level write(s) still wait in the outbox`,
    };
  }
  const skipped = (r as { skippedFuture?: unknown }).skippedFuture;
  return { ok: true, counts: o.bundle.manifest.counts, deleted: o.bundle.manifest.deleted ?? {}, ...(typeof skipped === 'number' && skipped > 0 ? { skippedFuture: skipped } : {}) };
}

/**
 * Case 2: the person-level rows from the flat layout, once. `already` when
 * this device's `meta/port` says it took them (it was the master at its first
 * copy, or took them since), `unknown` when the part has no `meta/port` yet.
 */
export async function takePersonFromFlat(o: {
  flat: DbProvider;
  flatIdentity: StoreIdentity;
  part: DbProvider;
  partIdentity: StoreIdentity;
  self: string;
  projectId: string;
  dataDir: string;
  now: Date;
  log?: (line: string) => void;
}): Promise<{ state: 'taken'; counts: Counts; deleted: Counts } | { state: 'already' } | { state: 'failed'; why: string }> {
  const port = await readPort(o.part);
  if (!port) return { state: 'failed', why: "this device's part of the store is not copied yet" };
  if (port.master || port.personTakenAt) return { state: 'already' };
  const rows = await readPersonRows(o.flat, o.projectId);
  const bundle = personBundle({ self: o.self, from: o.flatIdentity, rows, now: o.now });
  const r = await importPerson({ provider: o.part, projectId: o.projectId, self: o.self, dataDir: o.dataDir, target: o.partIdentity, bundle, log: o.log, now: () => o.now });
  if (!r.ok) return { state: 'failed', why: r.why };
  const db = o.part.docDb?.();
  if (!db) return { state: 'failed', why: 'the store has no path access' };
  await db.write([{ op: 'merge', path: PORT_PATH, data: { personTakenAt: o.now.toISOString() } }]);
  return { state: 'taken', counts: r.counts, deleted: r.deleted };
}

// ── the daemon's take-over ────────────────────────────────────────────────────

export interface TakeoverDeps {
  dataDir: string;
  self: string;
  projectId: string;
  /** This device's store (the rows go here). */
  provider: DbProvider;
  identity: StoreIdentity;
  /** The device is linked with this one now (a forgotten device is not). */
  linked: (deviceId: string) => boolean;
  /** The name this device knows another by. */
  name: (deviceId: string) => string;
  /** A call to a linked device's door, never queued: throws PeerError (`away` when it does not answer). */
  call: (deviceId: string, op: string, args: Doc) => Promise<unknown>;
  /** Firestore: the flat layout 0.9 wrote (case 2). */
  flat?: { provider: DbProvider; identity: StoreIdentity } | null;
  pageLimit?: number;
  now?: () => Date;
  log?: (line: string) => void;
  /**
   * Write the notes and Briefing changes that waited for the old master to this
   * store (the keeper's pass, lib/peer/person-queue.ts `applyOwn`). `blocked`:
   * why one could not be written (it stays queued, in order; nothing is skipped);
   * null when none is left. Without it nothing waits.
   */
  applyWaiting?: () => Promise<{ blocked: string | null }>;
  /** Told every time the state is written (the daemon turns its listeners, topics and problem entry with it). */
  onState?: (s: TakeoverState, before: TakeoverState | null) => void;
  /** The digest the linked device's record shows now (null: none, or its record is not here), asked before the rows are read. */
  recordDigest?: (deviceId: string) => string | null;
  /**
   * L5 (section 36): the rows came from the old master over its door, so the digest its export carried is recorded
   * for it as `pulledDigest` (with the record digest seen when the take-over began reading), and the puller does not
   * pull it once more. Not called when the export carried no digest and the record showed none (an older build), or
   * when the merge skipped rows for a time ahead of the clock.
   */
  recordPulled?: (deviceId: string, entry: PulledEntry) => Promise<void>;
}

/**
 * The take-over as the daemon runs it: `begin` when the master changes (and
 * `startup` at start) decides at once whether this device is taking over, so
 * every gate holds before anything else runs; `run` makes one attempt (the
 * daemon calls it again on its 15 s clock and when the old master comes back).
 */
export class MasterTakeover {
  private s: TakeoverState | null;
  private running: Promise<TakeoverState | null> | null = null;

  constructor(private d: TakeoverDeps) {
    this.s = readTakeover(d.dataDir);
  }

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  /** The state as last written (null before the first). */
  state(): TakeoverState | null {
    return this.s;
  }

  /** This device is taking over the person-level rows now: they are not published, nothing fires. */
  taking(): boolean {
    return this.s?.state === 'taking' && this.s.master === this.d.self;
  }

  /** The sentence for the board and the refusals while taking (null otherwise). */
  sentence(): string | null {
    return this.taking() ? takingOverSentence(this.s?.fromName || this.s?.from || 'the old master device') : null;
  }

  private set(next: TakeoverState): TakeoverState {
    const before = this.s;
    this.s = next;
    try {
      writeTakeover(this.d.dataDir, next);
    } catch (e) {
      this.d.log?.(`master: ${TAKEOVER_FILE} not written (${(e as Error)?.message ?? e})`);
    }
    try {
      this.d.onState?.(next, before);
    } catch (e) {
      this.d.log?.(`master: a take-over listener failed (${(e as Error)?.message ?? e})`);
    }
    return next;
  }

  /** A new state. */
  private base(master: string, from: string | null, state: TakeoverState['state']): TakeoverState {
    return { v: 1, master, from, fromName: from ? this.d.name(from) : null, state, via: null, at: this.now().toISOString(), error: null, note: null };
  }

  /**
   * The master device changed from `before` (null: none was known, which means
   * this device) to `master`. Writes the new state at once; true when a take-over
   * is due (then call `run`).
   */
  begin(before: string | null, master: string): boolean {
    const self = this.d.self;
    if (master !== self) {
      // Not the master (any more): nothing to take. The rows stay in this store (a take-over left half way merged
      // nothing, or merged rows by id: either way the next master's merge takes what is here, and removes nothing).
      this.set(this.base(master, null, 'none'));
      return false;
    }
    const from = before && before !== self ? before : null;
    if (!from) {
      // A device that names itself with no master before it (a fresh install): nothing to say.
      if (this.s?.master !== self || this.s.state === 'taking') this.set(this.base(self, null, 'none'));
      return false;
    }
    if (this.taking() && this.s?.from === from) return true;
    this.set(this.base(self, from, 'taking'));
    this.d.log?.(`master: this device is the master now; taking over the notes and Briefing from ${this.d.name(from)}`);
    return true;
  }

  /**
   * At start: a take-over that did not finish goes on; a master change made
   * while the daemon was stopped (the file names another master than the one
   * it runs under now) starts one. True when a take-over is due.
   */
  startup(master: string): boolean {
    const cur = this.s;
    if (!cur) {
      // The first start with this file (or one that could not be read): whatever came before is not known, so nothing is taken.
      this.set(this.base(master, null, 'none'));
      return false;
    }
    if (cur.master === master) return master === this.d.self && cur.state === 'taking';
    return this.begin(cur.master, master);
  }

  /** One attempt, while taking (a second call while one runs joins it). */
  run(): Promise<TakeoverState | null> {
    if (!this.taking()) return Promise.resolve(this.s);
    this.running ??= this.attempt().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async attempt(): Promise<TakeoverState | null> {
    const cur = this.s;
    if (!cur || !this.taking() || !cur.from) return cur;
    const from = cur.from;
    const name = this.d.name(from);
    const still = (): boolean => this.taking() && this.s?.from === from;
    const wait = (via: 'link' | 'flat', why: string): TakeoverState => {
      if (!still()) return this.s as TakeoverState;
      // Written only when the reason changes: a retry every 15 s is not a new state.
      if (this.s?.error === why && this.s.via === via) return this.s;
      this.d.log?.(`master: the notes and Briefing are not taken over yet (${why}); tried again`);
      return this.set({ ...(this.s as TakeoverState), fromName: name, via, error: why });
    };
    const done = (via: 'link' | 'flat', counts: Counts, deleted: Counts | undefined): TakeoverState => {
      const total = Object.values(counts).reduce((a, n) => a + n, 0);
      const gone = Object.values(deleted ?? {}).reduce((a, n) => a + n, 0);
      this.d.log?.(`master: took over the notes and Briefing from ${name} (${via === 'link' ? 'over the link' : 'from the flat layout'}, merged): ${countWithDeleted(total, gone)} row(s)`);
      return this.set({ ...this.base(this.d.self, from, 'done'), via, counts, ...(deleted ? { deleted } : {}) });
    };

    // The waiting notes are written before the gate opens: `done` (or `none`) only when none is left.
    const finish = async (via: 'link' | 'flat' | null, counts: Counts | undefined, deleted?: Counts): Promise<TakeoverState | null> => {
      // The rows are in (or none could be): remembered before the first waiting note is written, so a retry after a
      // waiting note that could not be written writes only those (the old master may be away by then, and the flat
      // layout answers "already taken" the second time).
      if (!this.s?.rowsDone) {
        if (!still()) return this.s;
        this.set({ ...(this.s as TakeoverState), fromName: name, via, rowsDone: true, ...(counts ? { counts } : {}), ...(deleted ? { deleted } : {}), error: null });
      }
      let why: string | null = null;
      try {
        const w = await this.d.applyWaiting?.();
        if (w?.blocked) why = `a waiting note could not be written: ${w.blocked}`;
      } catch (e) {
        why = `a waiting note could not be written: ${(e as Error)?.message ?? e}`;
      }
      if (!still()) return this.s;
      if (why) {
        if (this.s?.rowsDone && this.s.error === why) return this.s;
        this.d.log?.(`master: the notes that waited are not written yet (${why}); tried again`);
        return this.set({ ...(this.s as TakeoverState), fromName: name, via, rowsDone: true, ...(counts ? { counts } : {}), ...(deleted ? { deleted } : {}), error: why });
      }
      if (via) return done(via, counts ?? {}, deleted);
      const note = noteSentence(name);
      this.d.log?.(`master: ${note}`);
      return this.set({ ...this.base(this.d.self, from, 'none'), note });
    };

    // The rows were taken (or none could be) by an earlier attempt that then could not write the waiting notes: only those are left.
    if (cur.rowsDone) return finish(cur.via, cur.counts, cur.deleted);

    // 1. The old master is linked: its door hands out the rows.
    if (this.d.linked(from)) {
      let got: Awaited<ReturnType<typeof fetchPersonExport>>;
      const seen = this.d.recordDigest?.(from) ?? null;
      try {
        got = await fetchPersonExport((op, args) => this.d.call(from, op, args), this.d.pageLimit);
      } catch (e) {
        const why = isAway(e) ? `${name} does not answer` : e instanceof PeerError && e.code === 'unknown_op' ? `${name} runs an older ks-flow: update it there (ks-flow update)` : `${(e as Error)?.message ?? e}`;
        return wait('link', why);
      }
      if (!still()) return this.s;
      // A merge (by id, the merge rule on `updatedAt`, nothing removed): never exact.
      let r: Awaited<ReturnType<typeof importPerson>>;
      try {
        r = await importPerson({
          provider: this.d.provider,
          projectId: this.d.projectId,
          self: this.d.self,
          dataDir: this.d.dataDir,
          target: this.d.identity,
          bundle: personBundle({ self: this.d.self, from: { provider: 'peer', device: from }, rows: got.rows, now: this.now() }),
          log: this.d.log,
          now: () => this.now(),
        });
      } catch (e) {
        return wait('link', `the rows were not written: ${(e as Error)?.message ?? e}`);
      }
      if (!r.ok) return wait('link', r.why);
      if (!still()) return this.s;
      const digest = got.digest ?? seen;
      if (digest !== null && !r.skippedFuture) {
        try {
          await this.d.recordPulled?.(from, { export: digest, record: seen });
        } catch (e) {
          // The rows are in; the puller pulls once more at worst.
          this.d.log?.(`master: the pull from ${name} is not in this device's record yet (${(e as Error)?.message ?? e})`);
        }
      }
      return still() ? finish('link', r.counts, r.deleted) : this.s;
    }

    // 2. Not linked, on Firestore: the flat layout, once.
    if (this.d.flat) {
      let r: Awaited<ReturnType<typeof takePersonFromFlat>>;
      try {
        r = await takePersonFromFlat({
          flat: this.d.flat.provider,
          flatIdentity: this.d.flat.identity,
          part: this.d.provider,
          partIdentity: this.d.identity,
          self: this.d.self,
          projectId: this.d.projectId,
          dataDir: this.d.dataDir,
          now: this.now(),
          log: this.d.log,
        });
      } catch (e) {
        return wait('flat', `the store does not answer: ${(e as Error)?.message ?? e}`);
      }
      if (r.state === 'failed') return wait('flat', r.why);
      if (!still()) return this.s;
      if (r.state === 'taken') return finish('flat', r.counts, r.deleted);
    }

    // 3. Nobody to take them from: start with what this store has, and say so once.
    if (!still()) return this.s;
    return finish(null, undefined);
  }
}
