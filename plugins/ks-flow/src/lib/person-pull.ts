// lib/person-pull.ts — the person-level rows live on the master device only,
// literally (docs/ks-flow-links-spec.md section 35, "The designer's decision"):
//
//   1. Each device's record carries `personRows` (how many person-level rows
//      its own store holds, tombstones included, for display) and
//      `personDigest` (a hash of those rows' ids and times, lib/person-digest.ts;
//      '' for none), both recomputed when the rows are counted.
//   2. The master pulls (`person.export`, lib/master-takeover.ts
//      fetchPersonExport) from every linked, online device whose digest is not
//      empty and differs from the one it last pulled, merges the rows (the
//      take-over's merge: by id, the merge rule, nothing removed) and records,
//      in its own record, the digest the export carried (`pulledDigest: {
//      <deviceId>: <digest> }`). No clock is read anywhere in the decision: a
//      row that lands on the source later changes its digest and is pulled next
//      time; a pull is a harmless merge, so a repeated one changes nothing.
//      The first pull from the previous master is the take-over itself (its
//      states and gate); the pulls here run only while this device is the
//      master and not taking over.
//   3. Nothing is ever dropped: a device that is not the master keeps its rows,
//      inert copies that nothing shows or fires and that lose to the master's
//      newer rows and tombstones in every merge. Tombstones are never purged.
//
// Which devices are pulled (`pullDue`; section 36, H1/H2 b). The master keeps,
// per device, the digest the export carried (`export`) and the digest the
// device's record showed when that pull began (`record`):
//   - a record with no `personDigest` (an older build): pulled once;
//   - an empty digest: never;
//   - a digest equal to the `export` recorded: not now (the rows are the ones pulled);
//   - a digest equal to the `record` seen at the last pull: not now (the record
//     is stale, not the rows newer: a record that never caught up with its rows
//     would otherwise be pulled again and again);
//   - any other digest: pulled (a real change after the pull).
// A plain string in `pulledDigest` (the older shape) reads as an `export` with no
// record digest. The device side keeps its record true: `person.export` republishes
// the record with the digest it computed (`OpsDeps.onExportDigest`), and a device
// recounts its rows when they change, never on a timer (lib/person-recount.ts, section 37, M2).
//
// A device whose pull has kept failing for an hour is named in a quiet problem
// (`onStuck`; `person:pull:<deviceId>`), cleared on a successful pull, when it
// is unlinked or forgotten, when it is no longer due, and when this device is
// not the master any more (`onOk`).
import { personDigest } from './person-digest.js';
import { fetchPersonExport } from './master-takeover.js';
import { type Doc, isAway, PeerError } from './peer/protocol.js';
import type { PulledEntry } from './db/types.js';
import { type Counts, PERSON_COLLECTIONS, type PersonColl } from './port-store.js';

export type { PulledEntry };

type Row = Record<string, unknown>;

/** A failed pull is tried again after these waits (then the last one), or at once when the device comes back. */
export const PULL_RETRY_MS = [15_000, 30_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];

/** A pull that has kept failing this long raises a problem naming the device. */
export const PULL_STUCK_MS = 60 * 60_000;

/** What `pulledDigest` holds for a device of an older build (its record has no digest and its export none): it was pulled once. */
export const PULLED_ONCE = 'older-build';

/** What a device's record says for the pull (its `device` topic document). */
export interface HolderRecord {
  deviceId: string;
  personRows?: unknown;
  personDigest?: unknown;
  pulledDigest?: unknown;
}

/**
 * The `pulledDigest` map of a record as entries: a text value is the older shape (`export` only, no record digest;
 * '' is kept), an object needs a text `export` (its `record` is text or null); anything else is left out.
 */
export function pulledDigestOf(rec: { pulledDigest?: unknown } | null | undefined): Record<string, PulledEntry> {
  const v = rec?.pulledDigest;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, PulledEntry> = {};
  for (const [k, t] of Object.entries(v as Record<string, unknown>)) {
    if (typeof t === 'string') out[k] = { export: t, record: null };
    else if (t && typeof t === 'object' && !Array.isArray(t) && typeof (t as { export?: unknown }).export === 'string') {
      const r = (t as { record?: unknown }).record;
      out[k] = { export: (t as { export: string }).export, record: typeof r === 'string' ? r : null };
    }
  }
  return out;
}

/** The person-level rows a store holds, all four collections, tombstones included. */
export function countRows(rows: Partial<Record<PersonColl, readonly unknown[]>>): number {
  let n = 0;
  for (const c of PERSON_COLLECTIONS) n += rows[c]?.length ?? 0;
  return n;
}

/** The digest of a store's person-level rows (lib/person-digest.ts over the four collections). */
export function rowsDigest(rows: Partial<Record<PersonColl, readonly Row[]>>): string {
  const all: { coll: string; uid: string; updatedAt?: string | null; deletedAt?: string | null; fieldAt?: unknown }[] = [];
  for (const coll of PERSON_COLLECTIONS) {
    for (const r of rows[coll] ?? []) {
      all.push({
        coll,
        uid: String(r.uid ?? ''),
        updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
        deletedAt: typeof r.deletedAt === 'string' ? r.deletedAt : null,
        fieldAt: (r as { fieldAt?: unknown }).fieldAt,
      });
    }
  }
  return personDigest(all);
}

export interface PullDecision {
  due: boolean;
  why: string;
  /** The device's digest in the record the decision was made on (null: an older build, which has none). */
  digest: string | null;
}

/** Whether the master pulls from the device whose record this is now (see the file's head). */
export function pullDue(o: { self: string; rec: HolderRecord; pulledDigest: Record<string, PulledEntry> }): PullDecision {
  const { rec } = o;
  if (rec.deviceId === o.self) return { due: false, why: 'this device', digest: null };
  const entry = o.pulledDigest[rec.deviceId];
  if (typeof rec.personDigest !== 'string') {
    // An older build says nothing of its rows: pulled once.
    if (rec.personRows === 0) return { due: false, why: 'holds no person-level rows', digest: null };
    return entry !== undefined ? { due: false, why: 'an older build, pulled once', digest: null } : { due: true, why: 'an older build, never pulled', digest: null };
  }
  if (rec.personDigest === '') return { due: false, why: 'holds no person-level rows', digest: '' };
  if (entry === undefined) return { due: true, why: 'never pulled', digest: rec.personDigest };
  if (entry.export === rec.personDigest) return { due: false, why: 'its rows are the ones last pulled', digest: rec.personDigest };
  if (entry.record !== null && entry.record === rec.personDigest) return { due: false, why: 'its record has not changed since the last pull', digest: rec.personDigest };
  return { due: true, why: 'its rows changed after the last pull', digest: rec.personDigest };
}

/** The ids the master pulls from now: linked, not this device, due. */
export function pullTargets(o: { self: string; records: readonly HolderRecord[]; pulledDigest: Record<string, PulledEntry>; linked: (id: string) => boolean }): { deviceId: string; digest: string | null }[] {
  const out: { deviceId: string; digest: string | null }[] = [];
  for (const rec of o.records) {
    if (!rec || typeof rec.deviceId !== 'string' || !o.linked(rec.deviceId)) continue;
    const d = pullDue({ self: o.self, rec, pulledDigest: o.pulledDigest });
    if (d.due) out.push({ deviceId: rec.deviceId, digest: d.digest });
  }
  return out;
}

// ── the pull ──────────────────────────────────────────────────────────────────

export interface PullDeps {
  self: string;
  /** A call to a linked device's door, never queued: throws PeerError (`away` when it does not answer). */
  call: (deviceId: string, op: string, args: Doc) => Promise<unknown>;
  /** Merge the rows into this store (the take-over's `importPerson`): `ok` only when every row is there. */
  importRows: (from: string, rows: Record<PersonColl, Row[]>) => Promise<{ ok: true; counts: Counts; skippedFuture?: number } | { ok: false; why: string }>;
  /** This device's record's `pulledDigest` now. */
  pulledDigest: () => Record<string, PulledEntry>;
  /** Record the pull in this device's record (`pulledDigest[id] = entry`). */
  recordPulled: (deviceId: string, entry: PulledEntry) => Promise<void>;
  /** This device may pull now: it is the master and does not take over. Asked before and after the rows come. */
  may: () => boolean;
  /** Told after a pull merged rows (the daemon republishes its topics, recounts). */
  onPulled?: (deviceId: string, counts: Counts) => void;
  /** A pull from a device has kept failing for `stuckMs`: said again only when the reason changes. */
  onStuck?: (deviceId: string, why: string, since: Date) => void;
  /** A device is not failing (any more): a pull worked, it is not due, it is not linked, or this device is not the master. */
  onOk?: (deviceId: string) => void;
  stuckMs?: number;
  name?: (deviceId: string) => string;
  pageLimit?: number;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface LookOptions {
  records: () => readonly HolderRecord[];
  /** The device is linked with this one. */
  linked: (id: string) => boolean;
  /** The device answers now (default: every linked device does). A device that is away is pulled once it is back. */
  online?: (id: string) => boolean;
}

/**
 * The master's pulls: one at a time (two merges into one store must not
 * interleave), each device at most once per look; a failure waits
 * PULL_RETRY_MS (growing) before that device is tried again, or less when it
 * comes back (`back`).
 */
export class PersonPuller {
  private running: Promise<void> | null = null;
  private again = false;
  private failed = new Map<string, { n: number; nextAt: number; why: string }>();
  /** Devices whose pull is failing: when it began to (kept across `back`), and the reason last said as a problem. */
  private failing = new Map<string, { since: number; said: string | null; why: string }>();

  constructor(private d: PullDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  private name(id: string): string {
    return this.d.name?.(id) ?? id;
  }

  /** A pull runs now. */
  busy(): boolean {
    return this.running !== null;
  }

  /** A device came back (its follower is online): a failed pull from it is tried at the next look. */
  back(deviceId: string): void {
    this.failed.delete(deviceId);
  }

  /** Why the last pull from a device failed (null: it did not, or it was not tried). */
  failure(deviceId: string): string | null {
    return this.failed.get(deviceId)?.why ?? null;
  }

  /** A device is unlinked or forgotten, or this device is not the master: no pull from it is failing any more. */
  forget(deviceId: string | null = null): void {
    const ids = deviceId === null ? [...this.failing.keys()] : [deviceId];
    for (const id of ids) {
      this.failed.delete(id);
      if (this.failing.delete(id)) this.d.onOk?.(id);
    }
  }

  /**
   * Look at the records and pull from every device that is due. A look while
   * one runs is remembered and made once it ends. Never throws.
   */
  look(o: LookOptions): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const p = this.pass(o)
      .catch((e) => this.d.log?.(`person: the pull failed (${(e as Error)?.message ?? e})`))
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          void this.look(o);
        }
      });
    this.running = p;
    return p;
  }

  private async pass(o: LookOptions): Promise<void> {
    if (!this.d.may()) return;
    const targets = pullTargets({ self: this.d.self, records: o.records(), pulledDigest: this.d.pulledDigest(), linked: o.linked });
    // A device that is no longer linked or no longer due is not failing.
    for (const id of [...this.failing.keys()]) if (!targets.some((t) => t.deviceId === id)) this.forget(id);
    for (const t of targets) {
      if (o.online && !o.online(t.deviceId)) continue;
      const f = this.failed.get(t.deviceId);
      if (f && this.now().getTime() < f.nextAt) continue;
      if (!this.d.may()) return;
      await this.pullOne(t.deviceId, t.digest);
    }
    this.checkStuck();
  }

  /** A pull that has kept failing for an hour: said once per reason. */
  private checkStuck(): void {
    const after = this.d.stuckMs ?? PULL_STUCK_MS;
    for (const [id, f] of this.failing) {
      if (this.now().getTime() - f.since < after || f.said === f.why) continue;
      f.said = f.why;
      try {
        this.d.onStuck?.(id, f.why, new Date(f.since));
      } catch (e) {
        this.d.log?.(`person: the pull problem for ${this.name(id)} was not recorded: ${(e as Error)?.message ?? e}`);
      }
    }
  }

  private fail(id: string, why: string): void {
    const f = this.failed.get(id);
    const n = (f?.n ?? 0) + 1;
    const wait = PULL_RETRY_MS[Math.min(n - 1, PULL_RETRY_MS.length - 1)];
    this.failed.set(id, { n, nextAt: this.now().getTime() + wait, why });
    const g = this.failing.get(id);
    if (g) g.why = why;
    else this.failing.set(id, { since: this.now().getTime(), said: null, why });
    if (f?.why !== why) this.d.log?.(`person: the notes and Briefing ${this.name(id)} holds are not pulled yet (${why}); tried again`);
  }

  private async pullOne(id: string, seen: string | null): Promise<void> {
    const name = this.name(id);
    let got: { rows: Record<PersonColl, Row[]>; digest: string | null };
    try {
      got = await fetchPersonExport((op, args) => this.d.call(id, op, args), this.d.pageLimit);
    } catch (e) {
      const why = isAway(e) ? `${name} does not answer` : e instanceof PeerError && e.code === 'unknown_op' ? `${name} runs an older ks-flow` : `${(e as Error)?.message ?? e}`;
      this.fail(id, why);
      return;
    }
    // Stopped being the master (or began taking over) while the rows came: nothing is written.
    if (!this.d.may()) return;
    let r: Awaited<ReturnType<PullDeps['importRows']>>;
    try {
      r = await this.d.importRows(id, got.rows);
    } catch (e) {
      this.fail(id, `the rows were not written: ${(e as Error)?.message ?? e}`);
      return;
    }
    if (!r.ok) {
      this.fail(id, r.why);
      return;
    }
    // Rows the merge skipped for a time ahead of this Mac's clock are not in: the pull is not recorded, so it is tried
    // again (after a wait), and the hour's failure names the cause (section 36, M1).
    const skipped = r.skippedFuture ?? 0;
    if (skipped > 0) {
      const total = countRows(got.rows);
      this.d.log?.(`person: pulled ${total - skipped} of ${total} row(s) of notes and Briefing from ${name}; ${skipped} carry a time ahead of this Mac's clock`);
      try {
        this.d.onPulled?.(id, r.counts);
      } catch (e) {
        this.d.log?.(`person: after the pull from ${name}: ${(e as Error)?.message ?? e}`);
      }
      this.fail(id, `${skipped} row(s) carry a time ahead of this Mac's clock (check the clocks)`);
      return;
    }
    // The digest the export carried (computed by the source over exactly what it sent). An export with none (an older
    // build): the digest the record showed when this pull began (never newer than the rows read), else "pulled once".
    // Kept with the record digest this pull began with: the record may be stale, and a stale one must not pull again.
    const entry: PulledEntry = { export: got.digest ?? seen ?? PULLED_ONCE, record: seen };
    try {
      await this.d.recordPulled(id, entry);
    } catch (e) {
      // The record keeps the field and writes it with the next patch; the pull counts (it is in the topic).
      this.d.log?.(`person: the pull from ${name} is not in this device's record in the store yet (${(e as Error)?.message ?? e})`);
    }
    this.failed.delete(id);
    this.forget(id);
    const total = countRows(got.rows);
    this.d.log?.(`person: pulled ${total} row(s) of notes and Briefing from ${name} (merged)`);
    try {
      this.d.onPulled?.(id, r.counts);
    } catch (e) {
      this.d.log?.(`person: after the pull from ${name}: ${(e as Error)?.message ?? e}`);
    }
  }
}
