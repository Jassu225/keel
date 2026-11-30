// lib/move-journal.ts — the journal of a store move, and its one undo
// (docs/ks-flow-links-spec.md section 26, "The designer's decisions on part 2b:
// the move is rebuilt around a lock and a journal").
//
// <dataDir>/store-switch.json is written before each act of a move ("about"),
// and again after it ("done"), each time whole: a temp file, fsync, a rename.
// The acts, in the order a move does them:
//
//   lockTaken          the lock (lib/move-lock.ts) is the "about": it is created
//                      first; the journal's first write records "done"
//   stopped            ks-flow stopped and checked (`wasRunning`: whether it ran
//                      before; the undo starts ks-flow only after this act, and
//                      not when it says false)
//   exported           this Mac's own rows copied into the bundle (`bundle`)
//   envRewritten       the store lines of .env changed (`before`, `after`: the
//                      store lines as text; never the key file)
//   importStarted      the rows are being written into the new store
//   importDone         they are in, read back (`counts`, `removedFile`)
//   targetPortWritten  `meta/port` written in the new store (`previous`, `at`)
//   targetLeftRemoved  the new store's `meta/left` taken out (`removed`)
//   sourceLeftWritten  `meta/left` written into the store left (`wrote`,
//                      `replaced`: the note that was there)
//   choiceWritten      `--back` only: the shared choice (`previous`, `wrote`)
//   started            ks-flow started on the new store
//
// `undoFromJournal` is the only undo: the move's own catch path, a signal, a
// `--back` after a kill, and a new `--go` that finds a move that stopped half
// way all call it. It reverses exactly what the journal lists, in reverse
// order. Every step looks at how things are before it changes anything, so it
// is right when an act was recorded "about" and never happened, and when it
// runs twice. Once `started` is done the move is finished: nothing is undone.
// Rows written into the new store are left there (no `.env` names it after the
// undo; the next move fills it exactly), apart from the notes the journal names.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStaleMoveHold } from './copy-gate.js';
import type { DbProvider } from './db/types.js';
import { lockPath, releaseLock, type MoveLock } from './move-lock.js';
import type { Counts, StoreIdentity } from './port-store.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import { parseChoice, placeText, STORE_KINDS, SWITCH_FILE, type StoreChoice, type StoreKind } from './store-choice.js';
import { envPlace, parseEnv, rewriteEnv, sameLines, storeLinesFor, writeKeepingMode, type MovePlace } from './store-env.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export const JOURNAL_ACTS = [
  'lockTaken',
  'stopped',
  'exported',
  'envRewritten',
  'importStarted',
  'importDone',
  'targetPortWritten',
  'targetLeftRemoved',
  'sourceLeftWritten',
  'choiceWritten',
  'started',
] as const;
export type ActName = (typeof JOURNAL_ACTS)[number];

export interface JournalAct {
  act: ActName;
  state: 'about' | 'done';
  at: string;
  data?: Json;
}

/** `meta/left` as a value: when this Mac left the store, and for which store. */
export interface LeftRecord {
  at: string;
  to: StoreIdentity;
}

export function parseLeft(v: unknown): LeftRecord | null {
  if (!isObj(v) || typeof v.at !== 'string' || !isObj(v.to) || typeof v.to.provider !== 'string') return null;
  return { at: v.at, to: v.to as StoreIdentity };
}

export interface Journal {
  v: 2;
  /** `moving` while the move runs (or after a kill); `done`; `failed` (undone by its own catch path, `error` says why); `undone` (by a signal or a clean-up). */
  state: 'moving' | 'done' | 'failed' | 'undone';
  /** The move's process. */
  pid: number;
  /** When the move took its lock. */
  at: string;
  from: MovePlace;
  fromStore: StoreIdentity | null;
  to: MovePlace;
  toStore: StoreIdentity | null;
  /** This move was a `--back`. */
  back?: boolean;
  /** The bundle folder this Mac's rows were copied into. */
  bundle: string | null;
  counts?: Counts;
  /** The PocketBase servers the move started itself (pids): an undo after a kill stops them. */
  servers?: number[];
  acts: JournalAct[];
  doneAt?: string | null;
  error?: string | null;
}

const isPlace = (v: unknown): v is MovePlace => isObj(v) && STORE_KINDS.includes(v.kind as StoreKind);

/**
 * store-switch.json as a journal, or null. A record of an older build (v1:
 * `leftAt`, no acts) is read as a journal whose acts are what that build did:
 * a `moving` one, and a `failed` one that still names the note it wrote, need
 * the same clean-up (their store lines and that note); every other is history.
 */
export function readJournal(dataDir: string): Journal | null {
  let j: Json;
  try {
    const v = JSON.parse(readFileSync(join(dataDir, SWITCH_FILE), 'utf8')) as unknown;
    if (!isObj(v)) return null;
    j = v;
  } catch {
    return null;
  }
  if (!isPlace(j.from) || !isPlace(j.to) || typeof j.at !== 'string') return null;
  const str = (x: unknown): string | null => (typeof x === 'string' && x ? x : null);
  if (j.v === 2) {
    if (!['moving', 'done', 'failed', 'undone'].includes(j.state as string) || !Array.isArray(j.acts)) return null;
    const acts = (j.acts as unknown[]).filter((a): a is JournalAct => isObj(a) && (JOURNAL_ACTS as readonly string[]).includes(a.act as string) && (a.state === 'about' || a.state === 'done'));
    return {
      v: 2,
      state: j.state as Journal['state'],
      pid: typeof j.pid === 'number' ? j.pid : 0,
      at: j.at,
      from: j.from,
      fromStore: isObj(j.fromStore) ? (j.fromStore as StoreIdentity) : null,
      to: j.to,
      toStore: isObj(j.toStore) ? (j.toStore as StoreIdentity) : null,
      ...(j.back === true ? { back: true } : {}),
      bundle: str(j.bundle),
      ...(isObj(j.counts) ? { counts: j.counts as Counts } : {}),
      ...(Array.isArray(j.servers) ? { servers: (j.servers as unknown[]).filter((x): x is number => typeof x === 'number') } : {}),
      acts,
      doneAt: str(j.doneAt),
      error: str(j.error),
    };
  }
  if (j.v !== 1 || !['moving', 'done', 'failed'].includes(j.state as string)) return null;
  // An older build's record.
  const leftAt = str(j.leftAt);
  const open = j.state === 'moving' || (j.state === 'failed' && !!leftAt);
  const acts: JournalAct[] = [];
  if (open) {
    // That build wrote its record after it stopped ks-flow: its undo starts ks-flow, as it always did.
    acts.push({ act: 'stopped', state: 'done', at: j.at });
    acts.push({ act: 'envRewritten', state: 'done', at: j.at, data: { before: storeLinesFor(j.from), after: storeLinesFor(j.to) } });
    if (leftAt && isObj(j.toStore)) acts.push({ act: 'sourceLeftWritten', state: 'done', at: leftAt, data: { wrote: { at: leftAt, to: j.toStore }, replaced: null } });
  }
  return {
    v: 2,
    state: open ? 'moving' : (j.state as Journal['state']),
    pid: 0,
    at: j.at,
    from: j.from,
    fromStore: isObj(j.fromStore) ? (j.fromStore as StoreIdentity) : null,
    to: j.to,
    toStore: isObj(j.toStore) ? (j.toStore as StoreIdentity) : null,
    ...(j.back === true ? { back: true } : {}),
    bundle: str(j.bundle),
    ...(isObj(j.counts) ? { counts: j.counts as Counts } : {}),
    acts,
    doneAt: str(j.doneAt),
    error: str(j.error),
  };
}

/** Write the journal whole: a temp file, fsync, a rename (lib/store-env.ts writeKeepingMode; 0600). */
export function writeJournal(dataDir: string, j: Journal): void {
  writeKeepingMode(join(dataDir, SWITCH_FILE), `${JSON.stringify(j, null, 2)}\n`);
}

/** The last record of an act in the journal, or null. */
export function lastAct(j: Journal, act: ActName): JournalAct | null {
  for (let i = j.acts.length - 1; i >= 0; i--) if (j.acts[i].act === act) return j.acts[i];
  return null;
}

/** The data recorded for an act ("about" carries what the undo needs; "done" may add to it). */
function actData(j: Journal, act: ActName): Json {
  const out: Json = {};
  for (const a of j.acts) if (a.act === act && a.data) Object.assign(out, a.data);
  return out;
}

/** The move is finished: `started` is done. A signal or a clean-up then undoes nothing. */
export function finished(j: Journal): boolean {
  return lastAct(j, 'started')?.state === 'done';
}

// ── the undo ────────────────────────────────────────────────────────────────

/** A store opened for the move or its undo. `close` stops what was started for it (a PocketBase server). */
export interface OpenedStore {
  provider: DbProvider;
  identity: StoreIdentity;
  close(): Promise<void>;
  /** The PocketBase server started for it, when one was (its pid). */
  serverPid?: number;
}

export type Outcome = { ok: true } | { ok: false; why: string };

/** What the undo reaches outside with (lib/store-switch.ts MoveDeps gives all of it). */
export interface UndoDeps {
  dataDir: string;
  /** This process's pid, which the lock it removes must carry (default process.pid; a move or clean-up with an injected pid passes it). */
  pid?: number;
  envPath: string;
  readEnv(): string | null;
  /** Write .env whole (writeKeepingMode: fsync, never a link). Throws a sentence. */
  writeEnv(text: string): void;
  /** Open a store. For PocketBase it starts a server when none answers; `close` stops it. Throws a sentence. */
  open(place: MovePlace): Promise<OpenedStore>;
  /**
   * Stop ks-flow the way `ks-flow stop` does, and check it stopped. `wasRunning`:
   * whether ks-flow ran before this stop (the move's `stopped` act records it;
   * absent = not known, counted as running).
   */
  stop(): Promise<Outcome & { wasRunning?: boolean }>;
  /** Start ks-flow the way `ks-flow start` does. */
  start(): Promise<Outcome>;
  /** Stop a PocketBase server a killed move left running (its pid). */
  stopServer?(pid: number): void;
  now(): Date;
  say(line: string): void;
  /** The read limit of a single store read (default 10 s). */
  probeMs?: number;
}

export interface UndoResult {
  /** Everything the journal lists was reversed (or was so already), and the lock is gone. */
  ok: boolean;
  /** The move had finished (`started` done): nothing was undone, only the lock removed. */
  finished: boolean;
  /** The start on the old store (null: not tried). */
  started: Outcome | null;
  /** Not started on purpose: the move had not stopped ks-flow (NOT_STOPPED_SENTENCE), or it was not running before the move (NOT_STARTED_SENTENCE). */
  startSkipped: boolean;
  /** What could not be put back, as sentences for the person. */
  notes: string[];
  /** The store lines were changed by the move and are back now. */
  linesBack: boolean;
  /** The import into the new store had started. */
  imported: boolean;
  /** The file that keeps the rows the import replaced and removed, when it wrote one. */
  removedFile: string | null;
  /** The lock was left in place at the end: it carried another process's pid (another clean-up took it over), or could not be read. A note says so. */
  lockKept: boolean;
}

const msg = (e: unknown): string => String((e as Error)?.message ?? e).replace(/\.$/, '');

/** What the undo says when it does not start ks-flow because it was not running before the move (docs/ks-flow-links-spec.md section 32, item 3). */
export const NOT_STARTED_SENTENCE = 'ks-flow was not started: it was not running before the move.';

/** What it says when the move had not stopped ks-flow (no `stopped` act in the journal): ks-flow was left as it was. */
export const NOT_STOPPED_SENTENCE = 'ks-flow was not started: the move had not stopped it.';

/** The sentence for a start the undo skipped: by the journal, the move stopped ks-flow (`wasRunning: false`) or never did. */
export function notStartedSentence(j: Journal): string {
  return lastAct(j, 'stopped') ? NOT_STARTED_SENTENCE : NOT_STOPPED_SENTENCE;
}

/** The note when the lock is left because it is not this process's (releaseLock answered `kept`). */
export const lockKeptNote = (dataDir: string): string =>
  `The move's lock (${lockPath(dataDir)}) was left in place: it is not this run's any more (another ks-flow store-switch took it over, or it cannot be read). If no move is running, run: ks-flow store-switch --back`;

/**
 * Does the undo start ks-flow? Only when the move stopped it: the journal has a
 * `stopped` act (about or done) that does not say `wasRunning: false`. A
 * journal from before that field starts it, as before.
 */
export function startsAfterUndo(j: Journal): boolean {
  return !!lastAct(j, 'stopped') && actData(j, 'stopped').wasRunning !== false;
}

function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`${what} did not answer in ${Math.round(ms / 1000)} seconds`)), ms);
    t.unref?.();
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(t));
}

/**
 * Reverse exactly what the journal lists, in reverse order, then remove the
 * lock and start ks-flow on the store this Mac left, when the move had stopped
 * it (`startsAfterUndo`; else `startSkipped`). `final`: the state the
 * journal ends in (`failed` from the move's own catch path, `undone` from a
 * signal or a clean-up). `write: false`: the journal on disk is not this
 * move's (a move killed before its first journal write: only its lock is
 * there), so it is not written.
 *
 * When something cannot be put back, the lock stays (the daemon holds, every
 * other write is refused), the journal stays `moving`, and the notes say what
 * to do; running it again (ks-flow store-switch --back) tries again.
 */
export async function undoFromJournal(j: Journal, d: UndoDeps, o: { final: 'failed' | 'undone'; error?: string | null; write?: boolean }): Promise<UndoResult> {
  const ms = d.probeMs ?? 10_000;
  const write = o.write !== false;
  const save = (next: Journal): void => {
    if (!write) return;
    try {
      writeJournal(d.dataDir, next);
    } catch {
      /* the journal is the person's record; the stores and .env are what count */
    }
  };
  const result: UndoResult = { ok: true, finished: false, started: null, startSkipped: false, notes: [], linesBack: false, imported: !!lastAct(j, 'importStarted'), removedFile: null, lockKept: false };
  const removedFile = actData(j, 'importDone').removedFile ?? actData(j, 'importStarted').removedFile;
  result.removedFile = typeof removedFile === 'string' ? removedFile : null;

  // Finished: nothing to undo. The journal says done; the lock goes.
  if (finished(j)) {
    if (j.state !== 'done') save({ ...j, state: 'done', doneAt: j.doneAt ?? d.now().toISOString() });
    if (releaseLock(d.dataDir, d.pid) === 'kept') {
      result.lockKept = true;
      result.notes.push(lockKeptNote(d.dataDir));
    }
    result.finished = true;
    return result;
  }

  // ks-flow may have been started on the new store (`started` about): it holds on the lock; stop it before anything changes.
  if (lastAct(j, 'started')) {
    const s = await d.stop().catch((e) => ({ ok: false as const, why: msg(e) }));
    if (!s.ok) {
      result.ok = false;
      result.notes.push(`ks-flow did not stop (${s.why}). It writes nothing while the move's lock is there. Run this again: ks-flow store-switch --back`);
      save({ ...j, state: 'moving', error: o.error ?? j.error ?? null });
      return result;
    }
  }

  // Each store is opened once, and closed at the end.
  const opened = new Map<string, OpenedStore>();
  const storeOf = async (place: MovePlace): Promise<DbProvider> => {
    const k = `${place.kind}:${place.project ?? ''}:${place.mode ?? ''}`;
    let s = opened.get(k);
    if (!s) {
      s = await d.open(place);
      opened.set(k, s);
    }
    return s.provider;
  };
  const fail = (sentence: string): void => {
    result.ok = false;
    result.notes.push(sentence);
  };

  const seen = new Set<ActName>();
  for (let i = j.acts.length - 1; i >= 0; i--) {
    const name = j.acts[i].act;
    if (seen.has(name)) continue;
    seen.add(name);
    const data = actData(j, name);
    try {
      switch (name) {
        case 'choiceWritten': {
          // The shared choice back to what it was before the move wrote it.
          const previous = parseChoice(data.previous);
          const file = readBoardSettings(d.dataDir);
          const now = parseChoice(file.store);
          const same = (a: StoreChoice | null, b: StoreChoice | null): boolean => JSON.stringify(a) === JSON.stringify(b);
          if (!same(now, previous)) {
            const next = { ...file };
            if (previous) next.store = previous;
            else delete next.store;
            writeBoardSettings(d.dataDir, next);
          }
          break;
        }
        case 'sourceLeftWritten': {
          // Only the note this move wrote: the note it replaced (an earlier move's) goes back, else none.
          const wrote = parseLeft(data.wrote);
          const replaced = parseLeft(data.replaced);
          if (!wrote) break;
          const dev = (await storeOf(j.from)).devices();
          const now = parseLeft(await within(ms, dev.getMeta('left'), placeText(j.from)));
          if (now && now.at === wrote.at) {
            if (replaced) await within(ms, dev.setMeta('left', replaced as unknown as Json), placeText(j.from));
            else await within(ms, dev.deleteMeta('left'), placeText(j.from));
          }
          break;
        }
        case 'targetLeftRemoved': {
          // The note this Mac had left the new store goes back: this Mac left it, and is not there after the undo.
          const removed = parseLeft(data.removed);
          if (!removed) break;
          const dev = (await storeOf(j.to)).devices();
          if (!parseLeft(await within(ms, dev.getMeta('left'), placeText(j.to)))) await within(ms, dev.setMeta('left', removed as unknown as Json), placeText(j.to));
          break;
        }
        case 'targetPortWritten': {
          // Only the meta/port this move wrote (its `at`): back to the one before it, else none.
          const at = typeof data.at === 'string' ? data.at : j.at;
          const dev = (await storeOf(j.to)).devices();
          const now = await within(ms, dev.getMeta('port'), placeText(j.to));
          if (now && now.from === 'switch' && now.at === at) {
            if (isObj(data.previous)) await within(ms, dev.setMeta('port', data.previous), placeText(j.to));
            else await within(ms, dev.deleteMeta('port'), placeText(j.to));
          }
          break;
        }
        case 'envRewritten': {
          // The store lines name the store this Mac left again. Nothing else in .env changes.
          const text = d.readEnv();
          if (!sameLines(envPlace(parseEnv(text)), j.from)) d.writeEnv(rewriteEnv(text, j.from));
          result.linesBack = true;
          break;
        }
        default:
          // lockTaken, stopped, exported, importStarted, importDone, started: nothing to reverse
          // (the lock goes last; ks-flow is started at the end; the bundle and the rows in the new store stay).
          break;
      }
    } catch (e) {
      const why = msg(e);
      switch (name) {
        case 'envRewritten':
          fail(`The store lines could not be put back (${why}). Put them in ${d.envPath} by hand: ${storeLinesFor(j.from).join(', ')}. Then run: ks-flow store-switch --back`);
          break;
        case 'sourceLeftWritten':
          fail(`The note that this Mac left ${placeText(j.from)} could not be taken out (${why}). Run this again when that store answers: ks-flow store-switch --back`);
          break;
        case 'targetLeftRemoved':
        case 'targetPortWritten':
          fail(`The notes in ${placeText(j.to)} could not be put back (${why}). Run this again when that store answers: ks-flow store-switch --back`);
          break;
        default:
          fail(`The shared store choice could not be put back (${why}). Run this again: ks-flow store-switch --back`);
      }
    }
  }
  for (const s of opened.values()) await s.close().catch(() => undefined);
  // A PocketBase server a killed move left running would hold the port ks-flow's own needs.
  for (const pid of j.servers ?? []) {
    try {
      d.stopServer?.(pid);
    } catch {
      /* gone already */
    }
  }
  // An older build's move held store-copy.json at `copying`: that hold goes with the move.
  try {
    openStaleMoveHold(d.dataDir, d.now());
  } catch {
    /* the daemon opens it at its next start */
  }

  // ks-flow is started only when the move stopped it (a `stopped` act that does not say it was not running): a move
  // killed before it stopped ks-flow left it as it was (running, and held by the lock, or not running), and a Mac
  // whose ks-flow was stopped before the move stays stopped. The same on both endings.
  const startIt = startsAfterUndo(j);
  const startNow = async (): Promise<void> => {
    if (!startIt) {
      result.startSkipped = true;
      return;
    }
    result.started = await d.start().catch((e) => ({ ok: false as const, why: msg(e) }));
  };
  if (!result.ok) {
    // The lock stays: nothing writes while the person puts it right. ks-flow is started (when the move stopped it) so its board says so.
    save({ ...j, state: 'moving', error: o.error ?? j.error ?? null });
    await startNow();
    return result;
  }
  save({ ...j, state: o.final, error: o.error ?? (o.final === 'failed' ? (j.error ?? 'failed') : null) });
  if (releaseLock(d.dataDir, d.pid) === 'kept') {
    result.lockKept = true;
    result.notes.push(lockKeptNote(d.dataDir));
  }
  await startNow();
  return result;
}

/** A journal for a move killed before its first journal write: only its lock tells what it was. Never written. */
export function journalFromLock(lock: MoveLock): Journal {
  return {
    v: 2,
    state: 'moving',
    pid: lock.pid,
    at: lock.at,
    from: { ...lock.from },
    fromStore: null,
    to: { ...lock.to },
    toStore: null,
    bundle: null,
    acts: [{ act: 'lockTaken', state: 'about', at: lock.at }],
  };
}

/** The journal on disk belongs to the move whose lock is there. */
export function journalOfLock(j: Journal | null, lock: MoveLock | null): boolean {
  return !!j && !!lock && j.pid === lock.pid && j.at === lock.at;
}
