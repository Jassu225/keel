// lib/recopy.ts — back to ks-flow 0.9 after the first-start copy
// (docs/ks-flow-links-spec.md section 27).
//
// The first-start copy runs once per Mac (lib/first-copy.ts). A Mac that runs
// 0.9 again after its copy (a trial of a branch build, then back) writes into
// the flat layout, and what it writes there never reaches its part. Two parts:
//
//   The start check (`recopyCheck`, the daemon's storeReady, Firestore only):
//     once the part's `meta/port` is found and before the mark or any write,
//     the flat `devices/<self>.lastSeenAt` is read. 0.9's daemon wrote it with
//     every heartbeat (each minute, `mergeDevice`), and nothing else writes it.
//     When it is more than two minutes after `meta/port.recopiedAt` (else
//     `meta/port.at`), this Mac ran 0.9 after its copy: the daemon writes
//     nothing and does not mark; it holds the copy gate with its own sentence
//     (store-copy.json `sentence` and `recopy`), raises `store:recopy` with a
//     notice, and looks again every minute. Not checked: a part a store move
//     filled (`from: 'switch'`), a flat layout with no `devices/<self>`. A flat
//     layout that carries `unmarkedAt` is checked like any other (`unmark` is
//     how a Mac goes back to 0.9).
//
//   `ks-flow port-store recopy [--yes]` (`runRecopy`, in the foreground with
//     ks-flow stopped): the first copy again, from the flat layout into the
//     part, the flat layout's rows winning (lib/first-copy.ts recopyFromFlat:
//     the same copier, `exact`). It first checks the gate (a store move's lock,
//     a first-start copy under way), then prints what it would add, replace
//     (and how many of those are newer here) and remove per collection and asks
//     for a typed yes at a terminal. Without a terminal (`--yes`) it goes on only
//     when it would remove nothing and replace no newer row. Then
//     `meta/port.recopiedAt` (written directly, never through the outbox; a
//     failure fails the command: "not written (…)"); the next daemon start
//     passes the check and marks as usual. It never writes to the flat layout.
//
//   `ks-flow port-store recopy --keep-part` (`runKeepPart`): the other way out of
//     the same hold. It copies nothing: after a typed yes (a terminal; refused
//     without one) it writes `meta/port.recopiedAt` now, directly, which clears the
//     hold (also the hold entries `sendOld` could not send cause: those written before
//     it stay in the outbox and no longer hold), and says that what 0.9 wrote since the
//     copy stays only in the old layout and how many entries stay in the outbox.
//
//   The plan pass of `recopy` (before the typed yes) never flushes the outbox: only the real run
//   does. A person-level entry this Mac may not write (it is not the master) is handed to the master's
//   waiting-note queue with the daemon's own hand-over (lib/peer/outbox-handover.ts: files only, the entry
//   keeps its time and is removed from the outbox), and the run goes on. It stops before writing any row
//   (the entry stays, never `failed/`: its own writes would queue behind it) only when the entry cannot be
//   handed over now: no other master is named (this Mac is its own), or the hand-over threw.
//
//   Before the check reads 0.9's heartbeat, the daemon sends the entries 0.9 left in
//   its outbox (no `store`, a flat path; whenever they were written, there is no cutoff:
//   one written after the copy is the proof that 0.9 ran) to the old layout (`sendOld`,
//   lib/db/outbox.ts), so a heartbeat 0.9 queued offline counts at this start, and the
//   check then sees its `lastSeenAt` if it carries one. Entries that cannot be sent hold
//   the check as if 0.9 ran.
import type { DbProvider, DeviceStore } from './db/types.js';
import { COPY_BLOCK, openCheckHold, readCopyState, writeCopyState } from './copy-gate.js';
import type { DeviceIdentity } from './device.js';
import { markRecopied, readPort, recopyFromFlat, type PortRecord } from './first-copy.js';
import type { CliResult } from './link-cli.js';
import { moveBlock } from './move-lock.js';
import type { Outbox, OutboxEntry, Refused, SendOldResult } from './db/outbox.js';
import { keeperForCli, outboxHandOver } from './peer/outbox-handover.js';
import { countWithDeleted } from './person-rows.js';
import type { CollPlan, StoreIdentity } from './port-store.js';
import { removedSince, within, writeHeldStore, type MovePlace, PROBE_MS } from './store-switch.js';
import type { CodeVersion } from './versioning.js';

/** A 0.9 heartbeat this long after the copy means 0.9 ran after it (its heartbeat is every minute). */
export const RECOPY_MARGIN_MS = 2 * 60_000;

/** `a` is a readable time at or before `b` (also readable). */
function isBeforeOrAt(a: string | null, b: string): boolean {
  const x = a ? Date.parse(a) : NaN;
  const y = Date.parse(b);
  return Number.isFinite(x) && Number.isFinite(y) && x <= y;
}

const day = (iso: string): string => (iso.length >= 10 ? iso.slice(0, 10) : iso);
const msg = (e: unknown): string => String((e as Error)?.message ?? e).replace(/\.$/, '');

/** The sentence the daemon holds the gate with (store-copy.json `sentence`), the problem entry, the board. */
export function recopySentence(copiedAt: string): string {
  return `This Mac ran ks-flow 0.9 after its data was copied on ${day(copiedAt)}. What 0.9 wrote since is not in this Mac's part of the store. Run: ks-flow port-store recopy`;
}

/**
 * Did 0.9 run after the copy? The time the part was copied (or copied again)
 * and 0.9's last heartbeat when the heartbeat is more than RECOPY_MARGIN_MS
 * after it; else null. Pure.
 */
export function ranAfterCopy(port: Pick<PortRecord, 'at' | 'recopiedAt' | 'from'>, lastSeenAt: unknown): { copiedAt: string; lastSeenAt: string } | null {
  if (port.from === 'switch') return null;
  const copiedAt = typeof port.recopiedAt === 'string' && port.recopiedAt ? port.recopiedAt : port.at;
  const base = Date.parse(copiedAt);
  const seen = typeof lastSeenAt === 'string' ? Date.parse(lastSeenAt) : NaN;
  if (!Number.isFinite(base) || !Number.isFinite(seen)) return null;
  return seen - base > RECOPY_MARGIN_MS ? { copiedAt, lastSeenAt: lastSeenAt as string } : null;
}

/**
 * The daemon's start, one look (it looks again every minute while held): did
 * this Mac run 0.9 after its copy? Reads only (the part's `meta/port`, the flat
 * `devices/<self>`). When it did: device.json first (`heldStore`: the store it
 * started on, `held: 'recopy'`), then the copy gate held with the sentence,
 * then `problem`. When it did not: a recopy hold still in store-copy.json
 * (this run's, or an earlier one's) is opened (`opened`).
 */
export async function recopyCheck(o: {
  flat: { devices(): Pick<DeviceStore, 'getDevice'> };
  part: DbProvider;
  self: string;
  dataDir: string;
  held: boolean;
  problem: (sentence: string) => void;
  heldStore?: { self: DeviceIdentity; running: MovePlace; failed?: (e: unknown) => void };
  /**
   * Send what 0.9 left in the outbox to the old layout first (every such entry, whenever written). Entries that
   * cannot be sent (`left`) hold the check as if 0.9 ran. Absent: nothing is sent (a CLI, a test).
   */
  sendOld?: (port: PortRecord) => Promise<SendOldResult>;
  now?: () => Date;
  ms?: number;
}): Promise<{ state: 'clear'; opened: boolean } | { state: 'held'; sentence: string; copiedAt: string; lastSeenAt: string } | { state: 'unreadable'; why: string }> {
  const ms = o.ms ?? PROBE_MS;
  const now = o.now ?? (() => new Date());
  // `open`: this check may open a hold of its own in store-copy.json. Not on a part with no `meta/port`: the first copy runs
  // next, and a `done` written now would open the gate before it (a recopy hold that stale file carries is the copy's to replace).
  const clear = (open = true): { state: 'clear'; opened: boolean } => ({ state: 'clear', opened: open ? openCheckHold(o.dataDir, 'recopy', now()) : false });
  let port: PortRecord | null;
  try {
    port = await within(ms, readPort(o.part), 'the store');
  } catch (e) {
    return { state: 'unreadable', why: msg(e) };
  }
  // Not copied yet (the first copy runs next: nothing is opened), or filled by a store move (the flat layout was not its home).
  if (!port) return clear(false);
  if (port.from === 'switch') return clear();
  // 0.9's offline writes first: a heartbeat among them counts at this very start, not at the next one.
  let stuck: SendOldResult | null = null;
  if (o.sendOld) {
    try {
      const r = await o.sendOld(port);
      if (r.left > 0) stuck = r;
    } catch (e) {
      return { state: 'unreadable', why: msg(e) };
    }
  }
  let lastSeenAt: unknown;
  try {
    lastSeenAt = (await within(ms, o.flat.devices().getDevice(o.self), 'the store'))?.lastSeenAt;
  } catch (e) {
    return { state: 'unreadable', why: msg(e) };
  }
  let ran = ranAfterCopy(port, lastSeenAt);
  // Entries 0.9 left that cannot be sent to the old layout: the check holds as if 0.9 ran (what they hold is not in the part).
  // After a recopy or `--keep-part` (`recopiedAt`) the entries written before it were seen by that decision: they stay in the
  // outbox (the daemon sends them when it can) and no longer hold; a newer one (the oldest is after it) does.
  if (!ran && stuck && !(typeof port.recopiedAt === 'string' && port.recopiedAt && isBeforeOrAt(stuck.oldestAt, port.recopiedAt))) ran = { copiedAt: typeof port.recopiedAt === 'string' && port.recopiedAt ? port.recopiedAt : port.at, lastSeenAt: stuck.oldestAt ?? now().toISOString() };
  if (!ran) return clear();
  const sentence = recopySentence(ran.copiedAt);
  if (!o.held) {
    if (o.heldStore) {
      try {
        writeHeldStore(o.dataDir, o.heldStore.self, o.heldStore.running, 'recopy');
      } catch (e) {
        o.heldStore.failed?.(e);
      }
    }
    writeCopyState(o.dataDir, 'copying', 'this Mac ran ks-flow 0.9 after its copy', now(), { sentence, recopy: ran });
    o.problem(sentence);
  }
  return { state: 'held', sentence, ...ran };
}

// ── `ks-flow port-store recopy` ───────────────────────────────────────────────

export interface RecopyDeps {
  dataDir: string;
  self: string;
  projectId: string;
  /** This Mac's part (the store .env names). */
  provider: DbProvider;
  identity: StoreIdentity;
  /** The flat layout at the database root (absent on PocketBase). */
  flat?: { provider: DbProvider; identity: StoreIdentity };
  schemaVersion: number;
  /**
   * This process's offline outbox (0.9's entries go to the flat layout first, as at the first copy; only the real run flushes).
   * With `onRefused` the real run hands a person-level entry this Mac may not write to the master's waiting-note queue.
   */
  outbox?: (Pick<Outbox, 'pending' | 'flush'> & Partial<Pick<Outbox, 'onRefused'>>) | null;
  /** The answer for such an entry (default: the daemon's, over a keeper that reads the master from board-settings.json). A test injects its own. */
  handOver?: (entry: OutboxEntry, file: string) => Refused;
  isTTY: boolean;
  /** A question answered by typing; the answer as typed. */
  ask: (question: string) => Promise<string>;
  /** A sentence saying why ks-flow's daemon is running, or null (lib/port-store.ts daemonSign). */
  daemonSign: () => Promise<string | null>;
  now?: () => Date;
  log?: (line: string) => void;
}

/** The lines per collection, for the person (Slack names left out: a cache). `newer here`: of the rows to replace, those the part holds a newer version of. */
function planLines(colls: CollPlan[]): string[] {
  return colls
    .filter((c) => c.coll !== 'slack' && (c.add.length || c.replace.length || c.remove.length))
    .map((c) => `  ${c.coll}: ${c.add.length} to add, ${c.replace.length} to replace (${c.newerThere} newer here), ${c.remove.length} to remove`);
}

const total = (colls: CollPlan[], k: 'add' | 'replace' | 'remove'): number => colls.filter((c) => c.coll !== 'slack').reduce((n, c) => n + c[k].length, 0);
const newerHere = (colls: CollPlan[]): number => colls.filter((c) => c.coll !== 'slack').reduce((n, c) => n + c.newerThere, 0);

/**
 * Why recopy (and --keep-part) cannot start now, before anything is asked, or
 * null: a store move holds its lock (a write would be refused after the typed
 * yes), or a first-start copy is under way. This hold's own mark (`recopy`) and
 * a left store's (`left`) are not reasons: the first is what this command
 * clears.
 */
export function recopyGate(dataDir: string): string | null {
  const moving = moveBlock(dataDir);
  if (moving) return moving;
  const f = readCopyState(dataDir);
  if (f?.state === 'copying' && !f.recopy && !f.left) return f.sentence || COPY_BLOCK;
  return null;
}

const noPeriod = (s: string): string => s.replace(/\.$/, '');

/** `ks-flow port-store recopy [--yes]` (see the header). */
export async function runRecopy(d: RecopyDeps, yes: boolean): Promise<CliResult> {
  const fail = (...err: string[]): CliResult => ({ code: 1, out: [], err });
  if (!d.flat) return fail('recopy is for a Firestore store. This Mac uses another store, which has no old layout to copy from. Nothing was changed.');
  // The gate before any question: a lock would refuse the write after the typed yes.
  const gate = recopyGate(d.dataDir);
  if (gate) return fail(`${noPeriod(gate)}. Nothing was changed.`);
  if (!yes && !d.isTTY) return fail("This copies the old layout into this Mac's part of the store again, and a person decides that. Run it in a terminal, or pass --yes after the person agreed. Nothing was changed.");
  const sign = await d.daemonSign();
  if (sign) return fail(`ks-flow is running (${sign}). Run ks-flow stop first, then run this again. Nothing was changed.`);
  // The real run's flush: a person-level entry this Mac may not write goes to the master's waiting-note queue, as the
  // daemon does it. What cannot be handed over now stays in the outbox (`later`: counted, the copy stops before any row).
  const kept = new Set<string>();
  let handed = 0;
  if (d.outbox?.onRefused) {
    const answer = d.handOver ?? outboxHandOver(keeperForCli({ dataDir: d.dataDir, self: d.self, log: d.log }));
    d.outbox.onRefused((entry, file) => {
      let fate: Refused;
      try {
        fate = answer(entry, file);
      } catch (e) {
        d.log?.(`could not hand ${file} to the master device (${msg(e)})`);
        fate = 'later';
      }
      if (fate === 'later') kept.add(file);
      else if (fate === 'handed') handed++;
      return fate;
    });
  }
  const opts = (write: boolean) => ({
    flat: d.flat!.provider,
    part: d.provider,
    self: d.self,
    projectId: d.projectId,
    dataDir: d.dataDir,
    // The copier reads only the data format from the code (the bundle's manifest); a recopy never marks.
    code: { version: '', schemaVersion: d.schemaVersion, dev: true, devReason: 'recopy' } satisfies CodeVersion,
    outbox: d.outbox ?? null,
    outboxKept: () => kept.size,
    flatIdentity: d.flat!.identity,
    partIdentity: d.identity,
    now: d.now,
    log: d.log,
    write,
    daemonSign: d.daemonSign,
  });
  const plan = await recopyFromFlat(opts(false));
  if (plan.state === 'refused') return fail(`Refused: ${plan.why}. Nothing was changed.`);
  const colls = plan.imported.colls;
  const removes = total(colls, 'remove');
  const newer = newerHere(colls);
  const say: string[] = [
    "This copies the old layout (what ks-flow 0.9 wrote) into this Mac's part of the store again. The old layout's rows win.",
    plan.master ? 'This Mac is the master: its notes, reminders and Briefing come too.' : 'This Mac is not the master: only its own rows come.',
    ...(planLines(colls).length ? planLines(colls) : ['  nothing to add, replace or remove']),
  ];
  if (removes) say.push("Rows that this Mac's part holds and the old layout does not are removed. They are kept in a file first.");
  if (newer) say.push("A row that is newer in this Mac's part than in the old layout is replaced by the old layout's too. The part's version is kept in a file first.");
  for (const l of say) d.log?.(l);
  // A removal or a newer row replaced is a loss a person must say yes to: a typed yes, and never without a terminal.
  const risky = removes > 0 || newer > 0;
  if (risky && !d.isTTY) {
    const what = [removes ? `remove ${removes} row(s) from this Mac's part` : '', newer ? `replace ${newer} row(s) that are newer in this Mac's part` : ''].filter(Boolean).join(' and ');
    return fail(`It would ${what}. Without a terminal this stops here. Run it in a terminal: ks-flow port-store recopy`, 'Nothing was changed.');
  }
  if (d.isTTY && (!yes || risky)) {
    const typed = (await d.ask('Type yes to copy: ')).trim();
    if (typed !== 'yes') return fail('You did not type yes. Nothing was changed.');
  }
  // The removed file is found by its time on disk: the real clock, not the injected one.
  const startedAt = new Date().toISOString();
  const r = await recopyFromFlat(opts(true));
  const removed = removedSince(d.dataDir, startedAt);
  if (r.state !== 'written') {
    return fail(
      `The copy did not finish: ${r.state === 'refused' ? r.why : 'unknown'}.`,
      ...(removed ? [`Rows it removed are kept in ${removed}.`] : []),
      'ks-flow still holds its writes until the copy is done. Run it again: ks-flow port-store recopy',
    );
  }
  const done = r.imported.colls;
  return {
    code: 0,
    out: [
      `Copied again: ${total(done, 'add')} added, ${total(done, 'replace')} replaced, ${total(done, 'remove')} removed.`,
      ...(removed ? [`The removed rows are kept in ${removed}.`] : []),
      ...(handed ? [`${handed} person-level write(s) made here wait for the master device (this Mac is not the master): ks-flow's daemon sends them when it starts.`] : []),
      'The old layout was not changed.',
      'Start ks-flow now: ks-flow start',
    ],
    err: [],
  };
}

/**
 * `ks-flow port-store recopy --keep-part`: the other way out of the hold. It
 * copies nothing. At a terminal, after a typed yes (never `--yes`, and refused
 * without a terminal), it writes `meta/port.recopiedAt` now, directly, so the
 * start check passes again, and says that what 0.9 wrote since the copy stays
 * only in the old layout.
 */
export async function runKeepPart(d: RecopyDeps): Promise<CliResult> {
  const fail = (...err: string[]): CliResult => ({ code: 1, out: [], err });
  if (!d.flat) return fail('recopy is for a Firestore store. This Mac uses another store, which has no old layout to copy from. Nothing was changed.');
  const gate = recopyGate(d.dataDir);
  if (gate) return fail(`${noPeriod(gate)}. Nothing was changed.`);
  if (!d.isTTY) return fail("This keeps this Mac's part of the store as it is and leaves what ks-flow 0.9 wrote since the copy out of it, and a person decides that. Run it in a terminal: ks-flow port-store recopy --keep-part. Nothing was changed.");
  const sign = await d.daemonSign();
  if (sign) return fail(`ks-flow is running (${sign}). Run ks-flow stop first, then run this again. Nothing was changed.`);
  let port: PortRecord | null;
  try {
    port = await readPort(d.provider);
  } catch (e) {
    return fail(`The store does not answer (${msg(e)}). Nothing was changed.`);
  }
  if (!port) return fail("This Mac's part of the store was never copied. Start ks-flow (ks-flow start): its first start copies it. Nothing was changed.");
  if (port.from === 'switch') return fail("This Mac's part was filled by a store move. The old layout was not its home, so there is nothing to keep it against. Nothing was changed.");
  const copiedAt = typeof port.recopiedAt === 'string' && port.recopiedAt ? port.recopiedAt : port.at;
  for (const l of [
    `This keeps this Mac's part of the store as it is (copied on ${day(copiedAt)}) and copies nothing.`,
    'What ks-flow 0.9 wrote since then (notes, reminders, Briefing, cards, the backup index) stays only in the old layout. It will not be in this Mac\'s part.',
  ]) d.log?.(l);
  const stays = d.outbox?.pending() ?? 0;
  if (stays > 0) d.log?.(`${stays} write(s) wait in this Mac's outbox and stay there: ks-flow's daemon sends them (ks-flow 0.9's to the old layout, the others to the part).`);
  const typed = (await d.ask("Type yes to keep this Mac's part: ")).trim();
  if (typed !== 'yes') return fail('You did not type yes. Nothing was changed.');
  const at = (d.now ?? (() => new Date()))().toISOString();
  try {
    await markRecopied(d.provider, at);
  } catch (e) {
    return fail(`${msg(e)}. The hold stays. Run this again: ks-flow port-store recopy --keep-part`);
  }
  return {
    code: 0,
    out: [
      "Kept: this Mac's part of the store stays as it is, and the hold is cleared.",
      `What ks-flow 0.9 wrote since ${day(copiedAt)} stays only in the old layout; it is not in this Mac's part.`,
      ...(stays > 0 ? [`${stays} write(s) stay in this Mac's outbox; ks-flow's daemon sends them when it starts.`] : []),
      'Start ks-flow now: ks-flow start',
    ],
    err: [],
  };
}
