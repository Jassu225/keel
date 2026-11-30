// lib/store-switch.ts — a person moves this Mac to the store chosen for every
// Mac, with one command in the foreground, in a terminal (docs/ks-flow-links-spec.md
// sections 25 and 26, "The designer's decisions on part 2b: the move is rebuilt
// around a lock and a journal"). A Mac never moves by itself: its daemon only
// says when its store is not the choice (the problem `store:choice`, its
// record, the board, the doctor).
//
//   ks-flow store-switch --go [--carry-this-store]
//     1. Can it? A terminal; no move is running or stopped half way (a lock
//        whose process is gone is cleaned up first, and the person runs --go
//        again); the choice exists and is not the store this Mac runs on; the
//        store lines of .env name the store it runs on; for Firestore the
//        project and a key this Mac has in .env; nothing waits in the outbox;
//        the store it leaves does not carry `meta/left`.
//     2. Probe the target: every collection the move will read, `meta/port`
//        and `meta/left`, each read within ten seconds. A target that a move
//        filled from this very store, while this store carries no `meta/left`,
//        is the left-store case too (a data folder restored from a copy).
//     3. Take the lock (lib/move-lock.ts): from here on nothing but this
//        process writes anywhere on this Mac. Stop ks-flow (daemon and board),
//        check it stopped, check the outbox is still empty.
//     4. Export this Mac's own rows (port-store --own) into
//        <dataDir>/port/switch-<time>/. Then the counts question: the exact
//        import is planned without writing; a collection that would lose more
//        rows than it gains or changes, or where a row that is newer in the
//        target would be replaced, waits for a typed yes.
//     5. .env is kept as .env.before-switch, and only the store lines change.
//     6. Import into the new store from this process (importBundle, `exact`,
//        read back; the move's own writes never go through the outbox), write
//        the target's `meta/port { from: 'switch' }`, remove its `meta/left`,
//        write `meta/left { at, to }` into the store left (the one thing a move
//        writes there). `--back` also writes the shared choice here.
//     7. Start ks-flow, the journal says done, the lock goes.
//   Every act from step 3 on is written into the journal (store-switch.json,
//   lib/move-journal.ts) before it is done and again after. When an act fails,
//   and when SIGINT, SIGTERM or SIGHUP comes (at a prompt too), the journal is
//   undone (`undoFromJournal`, the only undo): the store lines go back, the
//   notes it names are put back, the lock goes, ks-flow starts on the old
//   store when the move had stopped it. Once `started` is recorded done, a
//   signal undoes nothing; once the undo has begun, the run writes nothing more
//   into the journal. After a kill, `--back` (or `--go`, which cleans up first)
//   takes the dead move's lock over (lib/move-lock.ts takeOverLock), so its own
//   writes pass the gate, and does the same undo.
//
//   --back: the last finished move the other way (the same steps and guards);
//     the shared choice names that store with a new `at`, written before the
//     start. For a move that stopped half way: the clean-up above.
//   --status [--json]: the files, and one short read of the store. No terminal needed.
//
// Everything that reaches outside (stopping and starting ks-flow, the stores,
// .env, the prompts, the clock) is injected: src/store-switch.ts gives the real
// ones, the tests memory stores (and, for the signal and the kill, a child
// process with stores in files: lib/fixtures/move-child.fixture.ts).
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import { openCheckHold, readCopyState, writeCopyState } from './copy-gate.js';
import type { DeviceStore } from './db/types.js';
import { readDeviceFile, writeDeviceFile, type DeviceIdentity } from './device.js';
import { expandHome } from './ksconfig.js';
import type { CliResult } from './link-cli.js';
import { finished, journalFromLock, journalOfLock, lockKeptNote, notStartedSentence, parseLeft, readJournal, undoFromJournal, writeJournal, type ActName, type Journal, type LeftRecord, type OpenedStore, type Outcome, type UndoDeps, type UndoResult } from './move-journal.js';
import { processAlive, readLock, releaseLock, takeLock, takeOverLock, whenText, type HeldLock, type LockPlace, type MoveLock } from './move-lock.js';
import { countWithDeleted } from './person-rows.js';
import { describeStore, exportStore, importBundle, probeTarget, sameStore, writeBundle, type CollPlan, type Counts, type StoreIdentity } from './port-store.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import { parseChoice, placeText, samePlace, type StoreChoice, type StoreKind, type StorePlace } from './store-choice.js';
import { envPlace, parseEnv, removeStaleTemps, rewriteEnv, storeLinesFor, storeLinesIn, writeKeepingMode, type MovePlace } from './store-env.js';

export { newerChoice, parseChoice, placeText, PROJECT_ID, samePlace, STORE_KINDS, SWITCH_FILE, type StoreChoice, type StoreKind, type StorePlace } from './store-choice.js';
export { envPlace, isLink, parseEnv, rewriteEnv, sameLines, storeLinesFor, storeLinesIn, writeKeepingMode, type MovePlace } from './store-env.js';
export { parseLeft, readJournal, undoFromJournal, writeJournal, type ActName, type Journal, type LeftRecord, type OpenedStore, type Outcome } from './move-journal.js';

export const ENV_FILE = '.env';
export const ENV_BEFORE = '.env.before-switch';
/** How long the probe of the target, and every other single read of a store, may take. */
export const PROBE_MS = 10_000;
/** How many `port/switch-*` bundles are kept after a move. */
export const KEEP_BUNDLES = 3;
/** How long a signal waits for the act in hand to end before it undoes. */
export const SETTLE_MS = 15_000;

/** The refusal of a move without a terminal. */
export const TERMINAL_SENTENCE = 'A store move must be run by a person in a terminal on this Mac. Nothing was changed.';

type Json = Record<string, unknown>;

/**
 * The store this Mac runs on, from this process's config (lib/config.ts
 * loadConfig: for the store names a line in the data folder's .env wins). The
 * daemon and `ks-flow store-switch` both take it from here, so one place names
 * the store. device.json's `store` is for display only: a daemon held on a
 * store it left writes it before it holds, but nothing decides by it.
 */
export function runningPlace(cfg: Pick<Config, 'dbProvider' | 'gcpProjectId' | 'firestoreMode'>): MovePlace {
  return cfg.dbProvider === 'firestore' ? { kind: 'firestore', project: cfg.gcpProjectId ?? null, mode: cfg.firestoreMode } : { kind: 'pocketbase', project: null };
}

/** The choice board-settings.json holds, or null. */
export function fileChoice(file: Json): StoreChoice | null {
  return parseChoice(file.store);
}

/** What a Mac publishes in its device record about its store (never a key, never a path). */
export interface DeviceStoreState {
  kind: StoreKind;
  project?: string | null;
  /** `on`: the store chosen for every Mac (or none is chosen); `other`: not the chosen store. */
  state: 'on' | 'other';
  reason?: string | null;
}

/** The record and the problem entry for a store: `other` while it is not the choice. Pure. */
export function storeState(running: StorePlace, choice: StoreChoice | null): DeviceStoreState {
  if (!choice || samePlace(choice, running)) return { kind: running.kind, project: running.project, state: 'on', reason: null };
  return { kind: running.kind, project: running.project, state: 'other', reason: `the store chosen for all Macs is ${placeText(choice)}` };
}

/** The quiet problem entry `store:choice` (no macOS notice). */
export function choiceProblemText(running: StorePlace, choice: StoreChoice): string {
  return `The store chosen for all Macs is ${placeText(choice)}. This Mac is on ${placeText(running)}. To move it, run: ks-flow store-switch --go`;
}

const pick = (env: Record<string, string>, opt: string, raw: string): string | undefined => env[`CLAUDE_PLUGIN_OPTION_${opt}`] || env[raw] || undefined;

export type KeyCheck = { ok: true; mode: 'cloud' | 'emulator' } | { ok: false; sentence: string };

/**
 * Has this Mac a Firestore key in its .env (never says the key's path or value:
 * it names the .env key)? A key file that exists, the key itself
 * (FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY), or the emulator.
 */
export function firestoreKey(env: Record<string, string>, exists: (path: string) => boolean, envPath: string): KeyCheck {
  if (pick(env, 'firestore_client_email', 'FIREBASE_CLIENT_EMAIL') && pick(env, 'firestore_private_key', 'FIREBASE_PRIVATE_KEY')) return { ok: true, mode: 'cloud' };
  const keyFile = pick(env, 'firestore_credentials', 'FIRESTORE_CREDENTIALS') ?? env.GOOGLE_APPLICATION_CREDENTIALS ?? '';
  if (keyFile && exists(expandHome(keyFile))) return { ok: true, mode: 'cloud' };
  if (env.FIRESTORE_EMULATOR_HOST && pick(env, 'firestore_mode', 'FIRESTORE_MODE') === 'emulator') return { ok: true, mode: 'emulator' };
  return {
    ok: false,
    sentence: keyFile
      ? `The Firestore key file that FIRESTORE_CREDENTIALS names in this Mac's ks-flow .env (${envPath}) is not there. Put the key file back, or name the right file there, then run this again.`
      : `This Mac has no Firestore key. Put the path of the key file in FIRESTORE_CREDENTIALS in this Mac's ks-flow .env (${envPath}), then run this again.`,
  };
}

// ── store-switch.json (the journal, lib/move-journal.ts) ──────────────────────

/** store-switch.json: the journal of this Mac's last move (an older build's record is read as one). */
export type SwitchFile = Journal;

export function readSwitch(dataDir: string): SwitchFile | null {
  return readJournal(dataDir);
}

export function writeSwitch(dataDir: string, s: SwitchFile): void {
  writeJournal(dataDir, s);
}

// ── meta/left and meta/port ───────────────────────────────────────────────────

/** The place a store identity names (for the store lines to put back). */
export function identityPlace(i: StoreIdentity): MovePlace {
  if (i.provider === 'firestore') return { kind: 'firestore', project: typeof i.project === 'string' ? i.project : null, mode: i.mode === 'emulator' ? 'emulator' : 'cloud' };
  return { kind: 'pocketbase', project: null };
}

const day = (iso: string): string => (iso.length >= 10 ? iso.slice(0, 10) : iso);
const when = whenText;
const ms = (iso: unknown): number | null => {
  const n = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** The refusal for a store that carries `meta/left` (step 1), and what to do. */
export function leftRefusal(left: LeftRecord, envPath: string, target: MovePlace | null): string[] {
  const to = identityPlace(left.to);
  return [
    `This Mac left this store on ${day(left.at)} for ${placeText(to)}. Its rows here are old.`,
    'Nothing was changed.',
    `To work in ${placeText(to)} again, put these store lines back in ${envPath}, then restart ks-flow (ks-flow restart):`,
    ...storeLinesFor(to).map((l) => `  ${l}`),
    `To carry this store's rows into ${target ? placeText(target) : 'the chosen store'} anyway, run: ks-flow store-switch --go --carry-this-store`,
  ];
}

/**
 * The target says a move filled it from this very store (`meta/port.fromStore`)
 * while this store carries no `meta/left`: a data folder restored from a copy
 * made before that move. It is the left-store case too. Not when the target
 * carries `meta/left` itself (this Mac left it again later), nor when this
 * store's own `meta/port` says a move filled it after that one. Pure.
 */
export function restoredSource(o: { source: StoreIdentity; sourceLeft: LeftRecord | null; sourcePort: Json | null; target: StoreIdentity; targetPort: Json | null; targetLeft: LeftRecord | null }): LeftRecord | null {
  const tp = o.targetPort;
  if (o.sourceLeft || o.targetLeft || !tp || tp.from !== 'switch' || typeof tp.fromStore !== 'object' || tp.fromStore === null) return null;
  if (!sameStore(tp.fromStore as StoreIdentity, o.source)) return null;
  const tAt = ms(tp.at);
  const sAt = o.sourcePort?.from === 'switch' ? ms(o.sourcePort.at) : null;
  if (tAt !== null && sAt !== null && sAt > tAt) return null;
  return { at: typeof tp.at === 'string' ? tp.at : '', to: o.target };
}

/** The sentence a daemon on a store it left holds the gate with (store-copy.json `sentence`). */
export function leftGateSentence(left: LeftRecord, envPath: string): string {
  const to = identityPlace(left.to);
  return `This Mac started on a store it left on ${day(left.at)}. Nothing is written. Put the store lines back in ${envPath} (they are: ${storeLinesFor(to).join(', ')}), or run: ks-flow store-switch --go --carry-this-store`;
}

/**
 * device.json's `store` for a daemon that holds: the store it started on, with
 * `held` (why it writes nothing there). The label, the name and the count of
 * the last write stay. For display only (the board, the doctor).
 */
export function writeHeldStore(dataDir: string, self: DeviceIdentity, running: MovePlace, held: 'left' | 'recopy'): void {
  const file = readDeviceFile(dataDir);
  const keep = file?.deviceId === self.deviceId ? file : null;
  writeDeviceFile(dataDir, {
    ...self,
    label: keep?.label ?? null,
    name: keep?.name ?? null,
    deviceCount: keep?.deviceCount ?? 1,
    store: { kind: running.kind, project: running.project ?? null, ...(running.mode ? { mode: running.mode } : {}), held },
  });
}

/**
 * A daemon's start, one look (the daemon looks again every minute while held):
 * does the store it runs on carry `meta/left`? When it does not, a left-store
 * hold left in store-copy.json is opened (`opened`). When it does, device.json's
 * `store` is written first (the store it started on, `held: 'left'`, when
 * `heldStore` is given), then the copy gate is held with the left sentence
 * (store-copy.json: the board and the CLIs write nothing; the daemon itself
 * writes nothing while it waits), and `problem` is told. Nothing is written
 * into the store.
 */
export async function leftCheck(o: {
  devices: Pick<DeviceStore, 'getMeta'>;
  dataDir: string;
  envPath: string;
  /** The gate is held already (the sentence was written and the problem told). */
  held: boolean;
  problem: (sentence: string) => void;
  /** This daemon and the store it started on: written into device.json before it holds. */
  heldStore?: { self: DeviceIdentity; running: MovePlace; failed?: (e: unknown) => void };
  now?: () => Date;
  ms?: number;
}): Promise<{ state: 'clear'; opened: boolean } | { state: 'held'; left: LeftRecord; sentence: string } | { state: 'unreadable'; why: string }> {
  let left: LeftRecord | null;
  try {
    left = parseLeft(await within(o.ms ?? PROBE_MS, o.devices.getMeta('left'), 'the store'));
  } catch (e) {
    return { state: 'unreadable', why: msg(e) };
  }
  // Clear: a left-store hold still in store-copy.json (this run's, or a daemon's before the store lines were put
  // back and ks-flow restarted) is opened, on both store kinds. A first-start copy's `copying` is not.
  if (!left) return { state: 'clear', opened: openCheckHold(o.dataDir, 'left', o.now?.() ?? new Date()) };
  const sentence = leftGateSentence(left, o.envPath);
  if (!o.held) {
    if (o.heldStore) {
      try {
        writeHeldStore(o.dataDir, o.heldStore.self, o.heldStore.running, 'left');
      } catch (e) {
        o.heldStore.failed?.(e);
      }
    }
    writeCopyState(o.dataDir, 'copying', 'this Mac left this store', o.now?.() ?? new Date(), { sentence, left: { at: left.at, to: placeText(identityPlace(left.to)) } });
    o.problem(sentence);
  }
  return { state: 'held', left, sentence };
}

// ── the move ──────────────────────────────────────────────────────────────────

export type MoveSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

/** What the entry's signal handlers (and a prompt's Ctrl-C) call. */
export interface MoveControl {
  interrupt(signal: MoveSignal): void;
}

export interface MoveDeps extends UndoDeps {
  self: string;
  projectId: string;
  schemaVersion: number;
  /** The store this Mac's ks-flow runs on: this process's config (runningPlace; the data folder's .env wins for the store names). Never device.json. */
  running: MovePlace;
  /** .env is a symbolic link. */
  envIsLink(): boolean;
  /** A file exists (the Firestore key file). */
  exists(path: string): boolean;
  /** Writes waiting in this Mac's outbox (Firestore offline mode). */
  outboxWaiting(): number;
  isTTY: boolean;
  /** A y/N question; true = yes. */
  confirm(question: string): Promise<boolean>;
  /** A question answered by typing; the answer as typed. */
  ask(question: string): Promise<string>;
  /** Is a move's process still there (lib/move-lock.ts processAlive). */
  alive?(pid: number): boolean;
  /** This process's pid, for the lock and the journal (default process.pid). */
  pid?: number;
  /** The move hands the caller its control (the entry's signal handlers call `interrupt`). */
  control?(c: MoveControl): void;
  /** Tests: called right after each journal write, and for lockTaken's "about" right after the lock was created. */
  checkpoint?(act: ActName, state: 'about' | 'done'): void | Promise<void>;
  /** Tests: how long a signal waits for the act in hand (default SETTLE_MS). */
  settleMs?: number;
}

/** A promise with a time limit: rejects with "<what> did not answer in N seconds". */
export function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(`${what} did not answer in ${Math.round(ms / 1000)} seconds`)), ms);
    t.unref?.();
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(t));
}

const msg = (e: unknown): string => String((e as Error)?.message ?? e).replace(/\.$/, '');

/**
 * Collections where the exact import asks for a typed yes: it would remove more
 * rows than it adds or replaces (with a non-empty incoming set), or it would
 * replace a row that is newer in the target than the incoming one.
 */
export function countsTrip(colls: CollPlan[]): CollPlan[] {
  return colls.filter((c) => c.coll !== 'slack' && ((c.bundle > 0 && c.remove.length > c.add.length + c.replace.length) || c.newerThere > 0));
}

/** The numbers per collection, for the counts question and --carry-this-store. */
export function planLines(colls: CollPlan[]): string[] {
  return colls
    .filter((c) => c.coll !== 'slack' && (c.add.length || c.replace.length || c.remove.length))
    .map(
      (c) =>
        `  ${c.coll}: ${countWithDeleted(c.add.length, c.deleted.add)} to add, ${countWithDeleted(c.replace.length, c.deleted.replace)} to replace${c.newerThere ? ` (${c.newerThere} of them newer there)` : ''}, ${countWithDeleted(c.remove.length, c.deleted.remove)} to remove (${countWithDeleted(c.bundle, c.deleted.bundle)} incoming, ${countWithDeleted(c.held, c.deleted.held)} there now)`,
    );
}

/** The newest `port/removed-*.json` written since `sinceIso`, or null. */
export function removedSince(dataDir: string, sinceIso: string): string | null {
  const dir = join(dataDir, 'port');
  const since = Date.parse(sinceIso) - 1_000;
  let best: { path: string; at: number } | null = null;
  try {
    for (const f of readdirSync(dir)) {
      if (!/^removed-.*\.json$/.test(f)) continue;
      const path = join(dir, f);
      const at = statSync(path).mtimeMs;
      if (at >= since && (!best || at > best.at)) best = { path, at };
    }
  } catch {
    return null;
  }
  return best?.path ?? null;
}

/** Keep the newest KEEP_BUNDLES `port/switch-*` folders; delete the older ones. Returns what was deleted. */
export function pruneBundles(dataDir: string, keep = KEEP_BUNDLES): string[] {
  const dir = join(dataDir, 'port');
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith('switch-')).sort();
  } catch {
    return [];
  }
  const old = names.slice(0, Math.max(0, names.length - keep)).map((n) => join(dir, n));
  for (const p of old) rmSync(p, { recursive: true, force: true });
  return old;
}

interface MoveAsk {
  /** Where to: the choice (--go) or the store of the last move (--back). */
  to: MovePlace;
  back: boolean;
  carry: boolean;
}

type Opened = { store: OpenedStore | null };

async function closeAll(...xs: Opened[]): Promise<void> {
  for (const x of xs) {
    const s = x.store;
    x.store = null;
    if (s) await s.close().catch(() => undefined);
  }
}

/** A sentence about a start, for the last lines. */
function startedText(r: Outcome | null, where: string, skipped: string | null = null): string {
  if (skipped) return skipped;
  if (!r) return `ks-flow was not started. Start it: ks-flow start`;
  return r.ok ? `ks-flow was started on ${where}.` : `ks-flow did not start (${r.why}). Start it: ks-flow start`;
}

const refuse = (...err: string[]): CliResult => ({ code: 1, out: [], err });

/** A clean-up found the dead move's lock taken over (or taken) by another run in between. */
export const ANOTHER_CLEANUP_SENTENCE = 'Another ks-flow store-switch is putting the move back. Wait until it ends.';

/**
 * How a clean-up comes to own the lock before it undoes: the lock of a dead
 * move is taken over (the very one `priorMove` read), and with no lock (a
 * journal still `moving`) a new one is taken.
 */
export type CleanHold = { kind: 'takeOver'; read: HeldLock } | { kind: 'take' };

const lockPlace = (p: MovePlace): LockPlace => ({ kind: p.kind, project: p.project, ...(p.mode ? { mode: p.mode } : {}) });

/** A signal stopped the move before it changed anything, or the act in hand ended: the exit code of each signal. */
const SIGNAL_CODE: Record<MoveSignal, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

/** Thrown inside the move once a signal came: the signal's own path undoes. */
class Interrupted extends Error {
  constructor() {
    super('stopped by a signal');
  }
}

/** An act failed with a sentence. */
class StepFailed extends Error {}

/** The lines after an undo (the move's own failure, a signal, a clean-up). */
function undoneLines(j: Journal, u: UndoResult, d: UndoDeps): string[] {
  const from = placeText(j.from);
  const to = placeText(j.to);
  if (u.finished) return [`The move to ${to} had finished; only its lock was left. It is removed: ks-flow runs on ${to}.`];
  const out: string[] = [];
  if (u.ok) out.push(u.linesBack ? `This Mac runs on ${from} again: its store lines are back in ${d.envPath}.` : `This Mac runs on ${from}: its store lines were not changed.`);
  out.push(...u.notes);
  out.push(startedText(u.started, u.ok ? from : 'the store its .env names', u.startSkipped ? notStartedSentence(j) : null));
  if (u.ok) out.push(`The rows of ${from} were not changed by the move.`);
  if (u.imported) out.push(`${to} may now hold some of this Mac's rows; nothing reads them there until this Mac moves there again.`);
  if (u.removedFile) out.push(`Rows the move replaced or removed in ${to} are kept in ${u.removedFile}.`);
  return out;
}

/**
 * One run of `--go`, `--back` or a clean-up: the lock, the journal, the acts,
 * the undo, and the signals. `stopped` resolves when a signal's work is over;
 * the caller races it against the run itself.
 */
class MoveRun implements MoveControl {
  /** This move's journal: set the moment the lock is taken (or, for a clean-up, the dead move's). */
  journal: Journal | null = null;
  private writeJournal = true;
  signalled: MoveSignal | null = null;
  private inflight: Promise<unknown> | null = null;
  private undoing: Promise<UndoResult> | null = null;
  /** A clean-up of a move that stopped half way: a signal before its undo starts changes nothing. */
  private cleaning = false;
  readonly opened: Opened[] = [];
  readonly stopped: Promise<CliResult>;
  private resolveStopped!: (r: CliResult) => void;

  constructor(private readonly d: MoveDeps) {
    this.stopped = new Promise((r) => (this.resolveStopped = r));
  }

  /** The journal is written only by this run's acts, and never once its undo has begun (the undo writes its end itself). */
  private save(): void {
    if (this.journal && this.writeJournal && !this.undoing) writeJournal(this.d.dataDir, this.journal);
  }

  private async record(act: ActName, state: 'about' | 'done', data?: Json): Promise<void> {
    // An act that ends after the undo began (it ran longer than the settle time): nothing more is recorded.
    if (this.undoing) return;
    const j = this.journal!;
    j.acts.push({ act, state, at: this.d.now().toISOString(), ...(data ? { data } : {}) });
    this.save();
    await this.d.checkpoint?.(act, state);
  }

  /** One act: "about" recorded (with what the undo needs), the act, "done" recorded. Never begun after a signal. */
  async act<T>(name: ActName, data: Json | undefined, fn: () => Promise<T> | T, doneData?: (r: T) => Json | undefined): Promise<T> {
    if (this.signalled) throw new Interrupted();
    await this.record(name, 'about', data);
    if (this.signalled) throw new Interrupted();
    const p = Promise.resolve().then(fn);
    this.inflight = p;
    let r: T;
    try {
      r = await p;
    } finally {
      this.inflight = null;
    }
    await this.record(name, 'done', doneData?.(r));
    if (this.signalled) throw new Interrupted();
    return r;
  }

  /** The one undo of this run (the catch path and a signal share it). */
  undo(final: 'failed' | 'undone', error: string | null): Promise<UndoResult> {
    this.undoing ??= (async () => {
      await closeAll(...this.opened);
      return undoFromJournal(this.journal!, this.d, { final, error, write: this.writeJournal });
    })();
    return this.undoing;
  }

  interrupt(signal: MoveSignal): void {
    if (this.signalled) return;
    this.signalled = signal;
    const code = SIGNAL_CODE[signal];
    void (async () => {
      const j = this.journal;
      // Before the lock (or a clean-up not begun): nothing was changed.
      if (!j || (this.cleaning && !this.undoing)) {
        await closeAll(...this.opened);
        this.resolveStopped({
          code,
          out: [],
          err: [`Stopped by ${signal}. Nothing was changed.`, ...(this.cleaning ? ['The move that stopped half way is still there; ks-flow stays held. To clean it up: ks-flow store-switch --back'] : [])],
        });
        return;
      }
      // The act in hand ends first (a write that is on its way would land after the undo looked).
      if (this.inflight) {
        let t: NodeJS.Timeout | undefined;
        await Promise.race([this.inflight.catch(() => undefined), new Promise((r) => (t = setTimeout(r, this.d.settleMs ?? SETTLE_MS)))]);
        clearTimeout(t);
      }
      if (finished(j)) {
        try {
          // Only a lock that carries this run's pid (a clean-up that took it over is left alone).
          releaseLock(this.d.dataDir, this.d.pid ?? process.pid);
        } catch {
          /* the run removes it itself */
        }
        this.resolveStopped({ code, out: [], err: [`Stopped by ${signal} after the move was done: nothing was undone. This Mac runs on ${placeText(j.to)}.`] });
        return;
      }
      if (!this.cleaning) this.d.say(`   Stopped by ${signal}: undoing what the move did.`);
      const u = await this.undo('undone', `stopped by ${signal}`);
      this.resolveStopped({ code, out: [], err: [this.cleaning ? `Stopped by ${signal} while the move was put back.` : `The move to ${placeText(j.to)} was stopped by ${signal} and undone.`, ...undoneLines(j, u, this.d)] });
    })();
  }

  /** A failure after the lock: the undo, and what to tell. */
  private async failed(step: number, e: unknown): Promise<CliResult> {
    if (e instanceof Interrupted || this.signalled) return this.stopped;
    const why = msg(e);
    const j = this.journal!;
    this.d.say(`   Step ${step} failed: ${why}`);
    this.d.say('   Undoing what the move did, and starting ks-flow on the store it was on.');
    const u = await this.undo('failed', why);
    return refuse(`The move to ${placeText(j.to)} failed at step ${step}: ${why}`, ...undoneLines(j, u, this.d));
  }

  /**
   * The clean-up owns the lock before its undo writes anything (docs/ks-flow-links-spec.md
   * section 32, item 1): the dead move's lock taken over, or a new one taken. A refusal when
   * another run got there first, or the data folder cannot be written; else null.
   */
  private ownLock(j: Journal, hold: CleanHold): CliResult | null {
    const d = this.d;
    const pid = d.pid ?? process.pid;
    const takenOverAt = d.now().toISOString();
    try {
      if (hold.kind === 'takeOver') {
        const r = takeOverLock(d.dataDir, hold.read, { pid, takenOverAt, fallback: { at: j.at, from: lockPlace(j.from), to: lockPlace(j.to) } });
        return r.ok ? null : refuse(ANOTHER_CLEANUP_SENTENCE);
      }
      const r = takeLock(d.dataDir, { v: 1, pid, at: j.at, from: lockPlace(j.from), to: lockPlace(j.to), takenOverAt });
      return r.ok ? null : refuse(ANOTHER_CLEANUP_SENTENCE);
    } catch (e) {
      return refuse(`The move's lock could not be written in ${d.dataDir}: ${msg(e)}.`, 'Nothing was changed.');
    }
  }

  /** The move's own temp files that a kill left (the lock's and .env's), older than an hour, are removed (spec section 32, item 10). */
  private clearStaleTemps(): void {
    try {
      const gone = removeStaleTemps(this.d.dataDir, this.d.now());
      if (gone.length) this.d.say(`   Removed ${gone.length} old temporary file(s) of earlier moves in ${this.d.dataDir}.`);
    } catch {
      /* best effort */
    }
  }

  /** `--back` or `--go` found a move that stopped half way: undo it (after a yes), and say so. */
  async cleanUp(j: Journal, write: boolean, verb: 'go' | 'back', hold: CleanHold): Promise<CliResult> {
    const d = this.d;
    this.cleaning = true;
    this.clearStaleTemps();
    this.journal = j;
    this.writeJournal = write;
    if (!finished(j)) {
      const ok = await d.confirm(`A move from ${placeText(j.from)} to ${placeText(j.to)} stopped half way (started ${when(j.at)}). Put this Mac back on ${placeText(j.from)}? [y/N] `);
      if (this.signalled) return this.stopped;
      if (!ok) return refuse('Nothing was changed. ks-flow stays held while the move is there. To put it back: ks-flow store-switch --back');
    }
    if (d.envIsLink()) return refuse(`This Mac's .env (${d.envPath}) is a link to another file. ks-flow does not rewrite a link.`, 'Replace the link by a plain file with the same lines, then run this again. Nothing was changed.');
    // From here to the undo's start nothing awaits, so a signal lands either before the take-over (nothing was
    // changed: the dead move's lock is as it was) or once the undo has begun (it is undone). Were it to land between
    // the two, the taken-over lock stays: the move is still half done, and a later --back takes that lock over again.
    const refused = this.ownLock(j, hold);
    if (refused) return refused;
    if (!finished(j)) d.say(`Undoing the move to ${placeText(j.to)} that stopped half way.`);
    const u = await this.undo('undone', j.error ?? 'it stopped half way; undone by a clean-up');
    if (this.signalled) return this.stopped;
    const lines = undoneLines(j, u, d);
    if (verb === 'go') return { code: 1, out: lines, err: ['The earlier move was cleaned up. Run --go again to move.'] };
    return { code: !u.lockKept && (u.finished || (u.ok && (u.startSkipped || (u.started?.ok ?? false)))) ? 0 : 1, out: lines, err: [] };
  }

  /** The whole move, steps 1 to 7 (see the header). */
  async move(m: MoveAsk): Promise<CliResult> {
    const d = this.d;
    const say = d.say;
    const ms = d.probeMs ?? PROBE_MS;
    const running = d.running;

    // ── 1. can it? ──
    say('1. Checking that this Mac can move.');
    this.clearStaleTemps();
    if (samePlace(m.to, running)) {
      return { code: 0, out: [m.back ? `This Mac already runs on ${placeText(running)}. Nothing to do.` : `This Mac is already on ${placeText(running)}, the store chosen for all Macs. Nothing to do.`], err: [] };
    }
    if (d.envIsLink()) {
      return refuse(`This Mac's .env (${d.envPath}) is a link to another file. ks-flow does not rewrite a link.`, 'Replace the link by a plain file with the same lines, then run this again. Nothing was changed.');
    }
    let env: Record<string, string>;
    try {
      env = parseEnv(d.readEnv());
    } catch (e) {
      return refuse(`${msg(e)}.`, 'Nothing was changed.');
    }
    const named = envPlace(env);
    if (!samePlace(named, running)) {
      const have = storeLinesIn(env);
      return refuse(
        `This Mac runs on ${placeText(running)}, but the store lines in its .env (${d.envPath}) name ${placeText(named)}.`,
        `Its .env has: ${have.length ? have.join(', ') : 'no store lines'}.`,
        `For ${placeText(running)} they are: ${storeLinesFor(running).join(', ')}.`,
        'Put the lines of the store you work in into .env, restart ks-flow (ks-flow restart), then run this again. Nothing was changed.',
      );
    }
    let to: MovePlace = m.to.kind === 'firestore' ? { ...m.to } : { kind: 'pocketbase', project: null };
    if (to.kind === 'firestore') {
      if (!to.project) return refuse('No Firestore project is named for the move. Choose the store again on the board (Settings → Store). Nothing was changed.');
      const key = firestoreKey(env, d.exists, d.envPath);
      if (!key.ok) return refuse(key.sentence, 'Nothing was changed.');
      to = { ...to, mode: key.mode };
    }
    const from: MovePlace = running;
    if (d.outboxWaiting() > 0) {
      return refuse(
        `${d.outboxWaiting()} write(s) still wait in this Mac's outbox to go out to Firestore.`,
        'Start ks-flow and wait until they are sent ("ks-flow status" shows the outbox), then run this again. Nothing was changed.',
      );
    }
    let left: LeftRecord | null;
    let sourcePort: Json | null;
    let fromStore: StoreIdentity;
    {
      const src: Opened = { store: null };
      this.opened.push(src);
      try {
        src.store = await d.open(from);
        fromStore = src.store.identity;
        const dev = src.store.provider.devices();
        const [l, p] = await within(ms, Promise.all([dev.getMeta('left'), dev.getMeta('port')]), placeText(from));
        left = parseLeft(l);
        sourcePort = p;
      } catch (e) {
        await closeAll(src);
        return refuse(`The store this Mac runs on (${placeText(from)}) could not be read: ${msg(e)}.`, 'Nothing was changed. Check that ks-flow works ("ks-flow status"), then run this again.');
      }
      await closeAll(src);
    }
    if (this.signalled) return this.stopped;
    if (left && !m.carry) return refuse(...leftRefusal(left, d.envPath, to));

    // ── 2. probe the target ──
    say(`2. Looking at ${placeText(to)}: every collection the move reads, each within ${Math.round(ms / 1000)} seconds.`);
    let toStore: StoreIdentity;
    {
      const tgt: Opened = { store: null };
      this.opened.push(tgt);
      try {
        tgt.store = await d.open(to);
        toStore = tgt.store.identity;
        const dev = tgt.store.provider.devices();
        const [port, tLeft] = await within(ms, Promise.all([dev.getMeta('port'), dev.getMeta('left')]), placeText(to));
        await within(ms, probeTarget(tgt.store.provider, d.projectId, d.self), placeText(to));
        // A data folder restored from before a move: the target says it was filled from this very store.
        const restored = left ? null : restoredSource({ source: fromStore, sourceLeft: left, sourcePort, target: toStore, targetPort: port, targetLeft: parseLeft(tLeft) });
        if (restored) {
          await closeAll(tgt);
          const why = `${placeText(to)} was filled from this very store by a move on ${day(restored.at)}, but this store carries no note that this Mac left it (was its data folder restored from a copy?).`;
          if (!m.carry) return refuse(why, ...leftRefusal(restored, d.envPath, to));
          say(`   ${why}`);
          left = restored;
        }
      } catch (e) {
        await closeAll(tgt);
        return refuse(
          `${placeText(to)} could not be read: ${msg(e)}.`,
          ...(to.kind === 'firestore'
            ? [`Check the project id chosen on the board (Settings → Store) and that the key FIRESTORE_CREDENTIALS names in ${d.envPath} has access to it.`]
            : ["If a collection is missing, the PocketBase migrations of this ks-flow are older than the move needs: update ks-flow (ks-flow update), then run this again."]),
          'Nothing was changed. ks-flow was not stopped.',
        );
      }
      await closeAll(tgt);
    }
    if (left) say(`   This store carries a note that this Mac left it on ${day(left.at)}. You asked to carry its rows anyway: you are asked once more before anything is written.`);
    if (m.carry && !left) say('   This store carries no note that this Mac left it: --carry-this-store changes nothing here.');
    const ok = await d.confirm(`Move this Mac from ${placeText(from)} to ${placeText(to)}? ks-flow stops while it moves. [y/N] `);
    if (this.signalled) return this.stopped;
    if (!ok) return refuse('Nothing was changed.');

    // ── 3. the lock, then stop ks-flow ──
    say("3. Taking the move's lock, then stopping ks-flow (daemon and board).");
    const pid = d.pid ?? process.pid;
    const at = d.now().toISOString();
    const lock: MoveLock = { v: 1, pid, at, from: { kind: from.kind, project: from.project, ...(from.mode ? { mode: from.mode } : {}) }, to: { kind: to.kind, project: to.project, ...(to.mode ? { mode: to.mode } : {}) } };
    let taken: ReturnType<typeof takeLock>;
    try {
      taken = takeLock(d.dataDir, lock);
    } catch (e) {
      return refuse(`The move's lock could not be written in ${d.dataDir}: ${msg(e)}.`, 'Nothing was changed.');
    }
    if (!taken.ok) {
      return refuse(`A store move is already running on this Mac${taken.other ? ` (started ${when(taken.other.at)})` : ''}.`, 'Nothing was changed. Wait until it ends.');
    }
    this.journal = { v: 2, state: 'moving', pid, at, from, fromStore, to, toStore, ...(m.back ? { back: true } : {}), bundle: null, acts: [], error: null };
    let step = 3;
    try {
      await d.checkpoint?.('lockTaken', 'about');
      await this.record('lockTaken', 'done');
      if (this.signalled) throw new Interrupted();
      // `wasRunning` (when the stop can tell): the undo starts ks-flow again only when it ran before the move.
      await this.act(
        'stopped',
        undefined,
        async () => {
          const s = await d.stop();
          if (!s.ok) throw new StepFailed(`ks-flow did not stop: ${s.why}`);
          return s.wasRunning;
        },
        (wasRunning) => (typeof wasRunning === 'boolean' ? { wasRunning } : undefined),
      );
      if (d.outboxWaiting() > 0) throw new StepFailed(`${d.outboxWaiting()} write(s) still wait in this Mac's outbox to go out to Firestore. Let ks-flow send them ("ks-flow status" shows the outbox), then run this again`);

      // ── 4. export ──
      step = 4;
      const now = new Date(at);
      const base = join(d.dataDir, 'port', `switch-${at.replace(/[:.]/g, '-')}`);
      let dir = base;
      for (let n = 2; existsSync(dir); n++) dir = `${base}-${n}`;
      say(`4. Copying this Mac's own rows out of ${placeText(from)} into ${dir}.`);
      const src: Opened = { store: null };
      const tgt: Opened = { store: null };
      this.opened.push(src, tgt);
      const openFor = async (o: Opened, place: MovePlace): Promise<OpenedStore> => {
        const s = await d.open(place);
        o.store = s;
        // A PocketBase server this move started: an undo after a kill stops it.
        if (s.serverPid) {
          this.journal!.servers = [...(this.journal!.servers ?? []), s.serverPid];
          this.save();
        }
        return s;
      };
      this.journal.bundle = dir;
      const bundle = await this.act('exported', { bundle: dir }, async () => {
        const s = await openFor(src, from);
        const b = await exportStore({
          provider: s.provider,
          projectId: d.projectId,
          self: d.self,
          own: true,
          boardSettings: readBoardSettings(d.dataDir),
          from: s.identity,
          schemaVersion: d.schemaVersion,
          now,
        });
        writeBundle(dir, b);
        return b;
      });
      const importOpts = (write: boolean, target: OpenedStore) =>
        ({
          provider: target.provider,
          projectId: d.projectId,
          self: d.self,
          bundleDir: dir,
          dataDir: d.dataDir,
          write,
          force: true,
          settings: 'none',
          mode: 'exact',
          target: target.identity,
          // ks-flow was stopped (step 3) and the lock holds every other process: this one is the only writer.
          daemonSign: async () => null,
          log: (l: string) => say(`   ${l.trim()}`),
          now: d.now,
        }) as const;
      // The counts question (and what --carry-this-store replaces): the exact import, planned without writing.
      let confirmed = false;
      await openFor(tgt, to);
      const plan = await importBundle(importOpts(false, tgt.store!));
      if (plan.refused) throw new StepFailed(`the rows cannot go into ${placeText(to)}: ${plan.refused}`);
      const trip = countsTrip(plan.colls);
      if (left) {
        say(`   This carries the rows of ${placeText(from)}, which this Mac left on ${day(left.at)}, into ${placeText(to)}. There:`);
        for (const l of planLines(plan.colls).length ? planLines(plan.colls) : ['  nothing to add, replace or remove']) say(l);
        say(`   Rows that ${placeText(to)} holds and these do not are removed, and rows there are replaced (both are kept in a file first).`);
        const typed = (await d.ask('   Type yes to carry these rows: ')).trim();
        if (this.signalled) throw new Interrupted();
        if (typed !== 'yes') throw new StepFailed(`you did not type yes: the rows were not carried. This Mac's rows are copied in ${dir}; nothing reads that copy`);
        confirmed = true;
      } else if (trip.length) {
        say(`   The move would remove more rows from ${placeText(to)} than it adds or replaces, or replace rows that are newer there:`);
        for (const l of planLines(trip)) say(l);
        const typed = (await d.ask('   Type yes to go on (the rows it replaces or removes are kept in a file first): ')).trim();
        if (this.signalled) throw new Interrupted();
        if (typed !== 'yes') throw new StepFailed(`you did not type yes: nothing was moved. This Mac's rows are copied in ${dir}; nothing reads that copy`);
        confirmed = true;
      }

      // ── 5. the store lines ──
      step = 5;
      say(`5. Changing the store lines in ${d.envPath} (the old file is kept as ${ENV_BEFORE}).`);
      const envNow = d.readEnv();
      const before = parseEnv(envNow);
      if (!samePlace(envPlace(before), from)) throw new StepFailed(`the store lines in ${d.envPath} changed while the move ran; they name ${placeText(envPlace(before))} now`);
      await this.act('envRewritten', { before: storeLinesIn(before), after: storeLinesFor(to) }, () => {
        writeKeepingMode(join(d.dataDir, ENV_BEFORE), envNow ?? '');
        d.writeEnv(rewriteEnv(envNow, to));
      });

      // ── 6. import into the new store ──
      step = 6;
      say(`6. Copying the rows into ${placeText(to)} (the incoming set wins), then reading them back.`);
      const target = tgt.store!;
      // Nobody else wrote since the plan; a plan that now asks for a yes nobody gave stops here.
      const again = await importBundle(importOpts(false, target));
      if (again.refused) throw new StepFailed(`the rows cannot go into ${placeText(to)}: ${again.refused}`);
      if (countsTrip(again.colls).length && !confirmed) throw new StepFailed(`${placeText(to)} changed since it was looked at. Run the move again`);
      const r = await this.act(
        'importStarted',
        undefined,
        () => importBundle(importOpts(true, target)),
        () => {
          const f = removedSince(d.dataDir, at);
          return f ? { removedFile: f } : undefined;
        },
      );
      if (r.refused) throw new StepFailed(`the import was refused: ${r.refused}`);
      if (!r.nothingToDo && (!r.checked || r.missing > 0 || r.mismatch > 0)) {
        throw new StepFailed(!r.checked ? 'the rows could not be read back from the new store' : r.missing > 0 ? `${r.missing} row(s) are not in the new store` : `${r.mismatch} row(s) in the new store do not match the copy`);
      }
      const counts: Counts = {};
      for (const c of again.colls) counts[c.coll] = c.bundle;
      this.journal.counts = counts;
      await this.act('importDone', { counts }, () => undefined);
      const dev = target.provider.devices();
      const prior = await within(ms, dev.getMeta('port'), placeText(to));
      const isMaster = bundle.manifest.masterDeviceId === d.self;
      await this.act('targetPortWritten', { previous: prior ?? null, at }, () =>
        within(
          ms,
          dev.setMeta('port', {
            ...(prior ?? {}),
            from: 'switch',
            at,
            fromStore: src.store!.identity,
            counts,
            master: isMaster,
            masterDeviceId: bundle.manifest.masterDeviceId ?? '',
            deviceId: d.self,
            markedAt: typeof prior?.markedAt === 'string' ? prior.markedAt : null,
            ...(isMaster && !prior?.personTakenAt ? { personTakenAt: at } : {}),
          }),
          placeText(to),
        ),
      );
      const tLeft = parseLeft(await within(ms, dev.getMeta('left'), placeText(to)));
      await this.act('targetLeftRemoved', { removed: tLeft }, () => within(ms, dev.deleteMeta('left'), placeText(to)));
      // The one thing a move writes into the store it leaves.
      const srcDev = src.store!.provider.devices();
      const replaced = parseLeft(await within(ms, srcDev.getMeta('left'), placeText(from)));
      const wrote: LeftRecord = { at, to: target.identity };
      await this.act('sourceLeftWritten', { wrote, replaced }, () => within(ms, srcDev.setMeta('left', wrote as unknown as Json), placeText(from)));
      let choice: StoreChoice | null = null;
      if (m.back) {
        // --back: the shared choice names this store again, with a new `at`, so the other Macs are asked to move back too.
        const t = d.now().toISOString();
        const c: StoreChoice = to.kind === 'firestore' && to.project ? { kind: 'firestore', project: to.project, at: t } : { kind: 'pocketbase', at: t };
        choice = c;
        const file = readBoardSettings(d.dataDir);
        await this.act('choiceWritten', { previous: fileChoice(file), wrote: c }, () => writeBoardSettings(d.dataDir, { ...readBoardSettings(d.dataDir), store: c }));
      }

      // ── 7. start ──
      step = 7;
      say(`7. Starting ks-flow on ${placeText(to)}.`);
      await closeAll(src, tgt);
      if (this.signalled) throw new Interrupted();
      await this.record('started', 'about');
      if (this.signalled) throw new Interrupted();
      const p = d.start();
      this.inflight = p;
      let started: Outcome;
      try {
        started = await p;
      } finally {
        this.inflight = null;
      }
      // The start ran longer than the settle time and a signal's undo has begun: that undo ends the run.
      if (this.undoing) throw new Interrupted();
      if (!started.ok) throw new StepFailed(`ks-flow did not start on ${placeText(to)}: ${started.why}`);
      // `started` done and the state done in one write: from here a signal undoes nothing.
      this.journal.state = 'done';
      this.journal.doneAt = d.now().toISOString();
      await this.record('started', 'done');
      // The lock goes only when it is still this run's (a clean-up that took it over meanwhile keeps it, and the move says so).
      const released = releaseLock(d.dataDir, pid);
      const pruned = pruneBundles(d.dataDir);
      return {
        code: 0,
        out: [
          ...(released === 'kept' ? [lockKeptNote(d.dataDir)] : []),
          `Moved: this Mac runs on ${placeText(to)} now.`,
          `${placeText(from)} was left as it was, apart from a note that this Mac left it.`,
          ...(choice ? [`The store chosen for all Macs is ${placeText(to)} again: each other Mac is asked to move with ks-flow store-switch --go.`] : []),
          `This Mac's rows are also copied in ${dir}${pruned.length ? ` (older copies deleted: ${pruned.length}; the last ${KEEP_BUNDLES} are kept)` : ''}.`,
        ],
        err: [],
      };
    } catch (e) {
      return this.failed(step, e);
    }
  }
}

/** The store the store lines of this Mac's .env name, or null when .env cannot be read (then nothing is said against it). */
function namedByEnv(d: MoveDeps): MovePlace | null {
  try {
    return envPlace(parseEnv(d.readEnv()));
  } catch {
    return null;
  }
}

/**
 * Before a move: is a move running, or did one stop half way? A lock whose
 * process lives: refused. A lock whose process is gone (or a journal still
 * `moving` with no lock and no process): the clean-up. Else null (go on).
 */
async function priorMove(d: MoveDeps, run: MoveRun, verb: 'go' | 'back'): Promise<CliResult | null> {
  const alive = d.alive ?? processAlive;
  const lock = readLock(d.dataDir);
  const j = readJournal(d.dataDir);
  if (lock.state === 'held') {
    const l = lock.lock;
    if (l && alive(l.pid)) return refuse(`A store move is already running on this Mac (started ${when(l.at)}).`, 'Nothing was changed. Wait until it ends.');
    // Its process is gone: the clean-up takes this very lock over before it undoes.
    const hold: CleanHold = { kind: 'takeOver', read: lock };
    // A lock that a clean-up took over carries the clean-up's pid, not the journal's: it is that move's lock still.
    if (journalOfLock(j, l) || (l?.takenOverAt && j && j.at === l.at)) return run.cleanUp(j!, true, verb, hold);
    // No journal can be read (damaged, deleted, a newer format): the move may have rewritten .env, and nothing says so.
    // Only when .env still names the store the move left is it the case of a kill before the journal's first write.
    if (l && !j) {
      const named = namedByEnv(d);
      if (named && !samePlace(named, l.from)) {
        return refuse(
          `The move's record cannot be read and this Mac's .env names ${placeText(named)}, not ${placeText(l.from)}. Nothing was changed. Put the store lines of ${placeText(l.from)} back in ${d.envPath} (the copy before the move is ${ENV_BEFORE}), then run: ks-flow store-switch --back`,
        );
      }
    }
    if (l) return run.cleanUp(journalFromLock(l), false, verb, hold);
    // A lock that cannot be read: the journal, when it is still moving; else only the lock goes.
    if (j?.state === 'moving') return run.cleanUp(j, true, verb, hold);
    return run.cleanUp({ v: 2, state: 'moving', pid: 0, at: d.now().toISOString(), from: d.running, fromStore: null, to: d.running, toStore: null, bundle: null, acts: [] }, false, verb, hold);
  }
  if (j?.state === 'moving') {
    if (j.pid && alive(j.pid)) return refuse(`A store move is already running on this Mac (started ${when(j.at)}).`, 'Nothing was changed. Wait until it ends.');
    return run.cleanUp(j, true, verb, { kind: 'take' });
  }
  return null;
}

export interface RunOptions {
  carry: boolean;
}

/** `--go`: move to the store chosen for every Mac. */
export async function runGo(d: MoveDeps, o: RunOptions): Promise<CliResult> {
  if (!d.isTTY) return refuse(TERMINAL_SENTENCE);
  const run = new MoveRun(d);
  d.control?.(run);
  const flow = async (): Promise<CliResult> => {
    const prior = await priorMove(d, run, 'go');
    if (prior) return prior;
    const choice = fileChoice(readBoardSettings(d.dataDir));
    if (!choice) return refuse('No store is chosen for all Macs yet, so there is nowhere to move. Choose one on the board: Settings → Store. Nothing was changed.');
    return run.move({ to: choice.kind === 'firestore' ? { kind: 'firestore', project: choice.project ?? null } : { kind: 'pocketbase', project: null }, back: false, carry: o.carry });
  };
  return Promise.race([flow(), run.stopped]);
}

/** `--back`: the last finished move the other way; a move that stopped half way is cleaned up. */
export async function runBack(d: MoveDeps): Promise<CliResult> {
  if (!d.isTTY) return refuse(TERMINAL_SENTENCE);
  const run = new MoveRun(d);
  d.control?.(run);
  const flow = async (): Promise<CliResult> => {
    const prior = await priorMove(d, run, 'back');
    if (prior) return prior;
    const sw = readJournal(d.dataDir);
    if (!sw) return refuse('There is no move on this Mac to take back. Nothing was changed.');
    if (sw.state !== 'done') {
      return refuse(
        `The last move, to ${placeText(sw.to)}, ${sw.state === 'failed' ? `failed (${sw.error ?? 'no reason recorded'})` : 'was undone'}: this Mac stayed on ${placeText(sw.from)}. There is no move to take back. Nothing was changed.`,
      );
    }
    if (!samePlace(sw.to, d.running)) {
      return refuse(`The last move went to ${placeText(sw.to)}, but this Mac runs on ${placeText(d.running)}. There is no move to take back from here. Nothing was changed.`, 'To move to the store chosen for all Macs, run: ks-flow store-switch --go');
    }
    return run.move({ to: sw.from, back: true, carry: false });
  };
  return Promise.race([flow(), run.stopped]);
}

// ── --status ──────────────────────────────────────────────────────────────────

export interface StatusDeps {
  dataDir: string;
  running: MovePlace;
  envPath: string;
  readEnv(): string | null;
  /** One short read of the store this Mac runs on: `meta/left` and `meta/port` (null when it could not be read: why). */
  readStore(): Promise<{ left: LeftRecord | null; port: Json | null } | { error: string }>;
  /** Is a move's process still there (lib/move-lock.ts processAlive). */
  alive?(pid: number): boolean;
}

export interface StatusView {
  choice: StoreChoice | null;
  running: MovePlace;
  onChoice: boolean;
  last: Pick<SwitchFile, 'from' | 'to' | 'state' | 'at' | 'doneAt' | 'error'> | null;
  /** The move's lock is there: a move runs (`running`) or stopped half way. */
  moving: { at: string; from: MovePlace | null; to: MovePlace | null; running: boolean } | null;
  left: LeftRecord | null;
  storeRead: 'ok' | 'failed';
  storeError: string | null;
  port: Json | null;
  next: string;
}

export async function statusOf(d: StatusDeps): Promise<{ lines: string[]; view: StatusView }> {
  const choice = fileChoice(readBoardSettings(d.dataDir));
  const sw = readSwitch(d.dataDir);
  const lockRead = readLock(d.dataDir);
  const lock = lockRead.state === 'held' ? lockRead.lock : null;
  const alive = d.alive ?? processAlive;
  const moving = lockRead.state === 'held' ? { at: lock?.at ?? '', from: lock?.from ?? null, to: lock?.to ?? null, running: !!lock && alive(lock.pid) } : null;
  const read = await d.readStore();
  const left = 'error' in read ? null : read.left;
  const onChoice = !choice || samePlace(choice, d.running);
  const lines = [
    choice ? `The store chosen for all Macs: ${placeText(choice)} (chosen ${when(choice.at)}).` : 'No store is chosen for all Macs yet. Each Mac runs on what its .env names.',
    `This Mac runs on: ${placeText(d.running)}.`,
  ];
  if (moving) {
    const what = moving.from && moving.to ? `from ${placeText(moving.from)} to ${placeText(moving.to)}` : '';
    lines.push(moving.running ? `A store move ${what} is running now (started ${when(moving.at)}).` : `A store move ${what} stopped half way (started ${when(moving.at)}). ks-flow writes nothing until it is put back.`);
  }
  if (sw) {
    const head = `Last move: from ${placeText(sw.from)} to ${placeText(sw.to)}`;
    if (sw.state === 'done') lines.push(`${head}, done ${when(sw.doneAt ?? sw.at)}.`);
    else if (sw.state === 'failed') lines.push(`${head}, failed (started ${when(sw.at)}) and was undone: ${sw.error ?? 'no reason recorded'}`);
    else if (sw.state === 'undone') lines.push(`${head}, undone (started ${when(sw.at)})${sw.error ? `: ${sw.error}` : ''}.`);
    else if (!moving) lines.push(`${head}: stopped half way (started ${when(sw.at)}).`);
  } else lines.push('Last move: none on this Mac.');
  // What this Mac's daemon found at its start (store-copy.json), when the store itself cannot be read now.
  const held = readCopyState(d.dataDir)?.left ?? null;
  if ('error' in read) {
    lines.push(`The store could not be read now: ${read.error}.`);
    if (held) lines.push(`Its daemon found a note there: this Mac left it on ${day(held.at)} for ${held.to}. It writes nothing there.`);
  } else if (left) lines.push(`This store carries a note: this Mac left it on ${day(left.at)} for ${placeText(identityPlace(left.to))}.`);
  else lines.push('This store carries no note that this Mac left it.');
  let next: string;
  if (moving?.running) next = 'wait until the move ends.';
  else if (moving || sw?.state === 'moving') next = 'ks-flow store-switch --back (in a terminal on this Mac: it puts back the move that stopped half way)';
  else if (left || held) next = `put the store lines back in ${d.envPath}${left ? ` (${storeLinesFor(identityPlace(left.to)).join(', ')})` : ''} and restart ks-flow, or run: ks-flow store-switch --go --carry-this-store`;
  else if (!onChoice) next = 'ks-flow store-switch --go';
  else next = 'nothing: this Mac is on the chosen store.';
  lines.push(`Next: ${next}`);
  return {
    lines,
    view: {
      choice,
      running: d.running,
      onChoice,
      last: sw ? { from: sw.from, to: sw.to, state: sw.state, at: sw.at, doneAt: sw.doneAt ?? null, error: sw.error ?? null } : null,
      moving,
      left,
      storeRead: 'error' in read ? 'failed' : 'ok',
      storeError: 'error' in read ? read.error : null,
      port: 'error' in read ? null : read.port,
      next,
    },
  };
}

export const USAGE = ['usage: ks-flow store-switch --go [--carry-this-store]', '       ks-flow store-switch --back', '       ks-flow store-switch --status [--json]'];

/** `ks-flow store-switch …` over injected dependencies. */
export async function runStoreSwitch(argv: string[], d: MoveDeps & { status: StatusDeps }): Promise<CliResult> {
  const known = new Set(['--go', '--back', '--status', '--carry-this-store', '--json']);
  for (const a of argv) {
    if (a === '--yes') return { code: 2, out: [], err: ['--yes is gone: a store move asks its questions in a terminal, and a person answers them.', ...USAGE] };
    if (!known.has(a)) return { code: 2, out: [], err: [`unknown option ${a}`, ...USAGE] };
  }
  const verbs = ['--go', '--back', '--status'].filter((v) => argv.includes(v));
  if (verbs.length !== 1) return { code: 2, out: [], err: USAGE };
  const has = (f: string): boolean => argv.includes(f);
  if (verbs[0] === '--status') {
    if (has('--carry-this-store')) return { code: 2, out: [], err: USAGE };
    const s = await statusOf(d.status);
    return { code: 0, out: has('--json') ? [JSON.stringify(s.view, null, 2)] : s.lines, err: [] };
  }
  if (has('--json')) return { code: 2, out: [], err: USAGE };
  if (verbs[0] === '--back') {
    if (has('--carry-this-store')) return { code: 2, out: [], err: USAGE };
    return runBack(d);
  }
  return runGo(d, { carry: has('--carry-this-store') });
}

/** describeStore, for the entry's log lines. */
export { describeStore };

/**
 * The signal handlers of a move's process (src/store-switch.ts, and the tests'
 * child): SIGINT, SIGTERM and SIGHUP go to the run's `interrupt` (its undo),
 * and so does Ctrl-C at a prompt (`prompt`, for readline's own SIGINT). A
 * signal before a run exists changes nothing: the process ends at once with
 * the signal's code.
 */
export function moveSignals(proc: Pick<NodeJS.Process, 'on' | 'exit'> = process, err: (line: string) => void = (l) => console.error(l)): { control(c: MoveControl): void; prompt(): void } {
  let run: MoveControl | null = null;
  const on = (sig: MoveSignal): void => {
    if (run) run.interrupt(sig);
    else {
      err(`Stopped by ${sig}. Nothing was changed.`);
      proc.exit(SIGNAL_CODE[sig]);
    }
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) proc.on(sig, () => on(sig));
  return {
    control: (c) => {
      run = c;
    },
    prompt: () => on('SIGINT'),
  };
}
