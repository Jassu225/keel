// lib/store-switch.ts — `keel board store-switch --go`: bring this Mac, whose store
// is its own (lib/localstore.ts), onto the shared Firestore database. One command, typed by a
// person in a terminal; it asks once before it writes and has no --yes.
//
//   1. check    this Mac is on its own store and it answers; the key file reads;
//               keel setup is found; Firestore answers; its data format is not
//               newer than this build's; it is not a database from before devices
//   2. count    what this Mac's store holds that the daemon cannot rebuild, against the
//               database by id: rows to add, rows already there (a preview); one y/N
//   3. copy     after the yes, read and sort again, then write the rows to add,
//               whole documents, straight to Firestore (not through the offline
//               outbox), and read back. Projects go first (lib/store-switch-projects.ts):
//               one the database lacks is created from this Mac's row, one it has
//               gets its unit and Desk counters raised, so no number is given twice
//   4. settings a database with no meta/settings gets one from this Mac's, with
//               this Mac as the master; one that has it is left alone
//   5. switch   keel setup writes the store lines into the data folder's .env
//   6. restart  keel board restart
//
// Nothing is deleted or replaced in either store (the two counters are only raised) and .env is written after the
// copy, so a run that stops before step 5 leaves the Mac on its own store as it
// was, and running it again writes the rows still missing. Everything it touches is handed in
// (`SwitchDeps`), so the tests run it with no store, terminal or process.
import { resolve } from 'node:path';
import type { StoreOp } from './db/outbox.js';
import type { SettingsDoc } from './db/types.js';
import { sharedBlocks } from './device-backfill.js';
import { storeMode, type StoreMode } from './config.js';
import { countersOf, matchProjects, raiseCounters, settleDeskRefs, withProjectIds } from './store-switch-projects.js';
import { initialSchemaVersion, PROJECT_ROW_COLLECTIONS, SCHEMA_VERSION } from './versioning.js';

/** What this Mac's store holds that the daemon cannot rebuild; each is a top-level Firestore collection. */
export const COLLECTIONS = [
  'reminders',
  'briefingItems',
  'briefingRuns',
  'dailyLogs',
  'masterEvents',
  'backupRuns',
  'backupUnits',
  'slack_names',
  // Safe to copy: a Mac's jobs follow only the records addressed to it, and this Mac keeps which it has handed on (jobs-state.json).
  'pluginRecords',
] as const;
export type Collection = (typeof COLLECTIONS)[number];

/** Rows that belong to one Mac: a row without `deviceId` is stamped with this Mac's. */
const DEVICE_OWNED: ReadonlySet<string> = new Set(['masterEvents', 'backupRuns', 'backupUnits']);

/** Collections whose rows keep the project id they have: a backup row's id and its files in the bucket are named after it. */
const KEEPS_PROJECT: ReadonlySet<string> = new Set(['backupUnits', 'backupRuns']);

/** Ops per write batch (Firestore's limit is 500). */
export const BATCH = 400;
/** Bytes of documents per write batch (Firestore takes 10 MiB a request; a plugin's record can be 900 KB). */
export const BATCH_BYTES = 4_000_000;

/** The ops in batches within both limits, in order. */
export function batches(ops: readonly StoreOp[]): StoreOp[][] {
  const out: StoreOp[][] = [];
  let size = 0;
  for (const op of ops) {
    const bytes = Buffer.byteLength(JSON.stringify(op.data ?? {}));
    const last = out.at(-1);
    if (last && last.length < BATCH && size + bytes <= BATCH_BYTES) {
      last.push(op);
      size += bytes;
    } else {
      out.push([op]);
      size = bytes;
    }
  }
  return out;
}

export interface Row {
  id: string;
  data: Record<string, unknown>;
}

export interface Sorted {
  add: Row[];
  /** Rows whose id the database already has. */
  there: number;
}

/**
 * Sort this Mac's rows of one collection against the database's, by id. A row
 * the database already has is left as it is, whatever either side's `updatedAt`:
 * the same Briefing item or daily log can exist on both sides (their ids come
 * from the Slack thread and the date), and writing this Mac's over the shared
 * row could undo an archive or a day's log another Mac wrote. A Mac that moves
 * joins the board as it is.
 */
export function sortRows(mine: Row[], theirs: Row[]): Sorted {
  const there = new Set(theirs.map((r) => r.id));
  const out: Sorted = { add: [], there: 0 };
  for (const row of mine) {
    if (there.has(row.id)) out.there++;
    else out.add.push(row);
  }
  return out;
}

/**
 * The key path to hand on: a leading `~` stays as typed (every reader expands it,
 * and it reads the same on every Mac); anything else is made absolute against
 * `cwd`, since the daemon and the board read it from their own folders.
 */
export function keyPath(typed: string, cwd: string): string {
  if (typed === '~' || typed.startsWith('~/')) return typed;
  return resolve(cwd, typed);
}

/** The store a data folder's .env names, as the config reads it (storeMode). */
export function storeInEnv(text: string): StoreMode {
  const value = (key: string): string | undefined => {
    for (const line of text.split('\n')) {
      const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*?)\\s*$`).exec(line);
      if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2');
    }
    return undefined;
  };
  return storeMode({ provider: value('DB_PROVIDER'), mode: value('FIRESTORE_MODE'), project: value('FIREBASE_PROJECT_ID') });
}

/** The set ops for the rows to copy, whole documents at `<collection>/<id>`. */
export function copyOps(coll: Collection, rows: Row[], selfId: string): StoreOp[] {
  return rows.map((r) => {
    const data = JSON.parse(JSON.stringify(r.data)) as Record<string, unknown>;
    if (DEVICE_OWNED.has(coll) && (typeof data.deviceId !== 'string' || !data.deviceId)) data.deviceId = selfId;
    return { op: 'set', path: `${coll}/${r.id}`, data };
  });
}

/** The database side: reads by collection and the few device-store calls the move needs. */
export interface Target {
  /** A collection's rows; of `pluginRecords` the ids are enough. */
  list(coll: Collection): Promise<Row[]>;
  listProjects(): Promise<Row[]>;
  /** Create `projects/<id>` unless it exists: false when it did. */
  createProject(row: Row): Promise<boolean>;
  /** Merge what `fn` returns for the row into it, in one transaction (null: nothing); the row after it. */
  changeProject(id: string, fn: (row: Record<string, unknown>) => Record<string, unknown> | null): Promise<Record<string, unknown>>;
  getSettings(): Promise<SettingsDoc | null>;
  getLegacyProject(): Promise<unknown | null>;
  /** Create meta/settings unless it exists: false when it did. */
  createSettings(doc: SettingsDoc): Promise<boolean>;
  /** Direct writes, one batch each (never the offline outbox). */
  apply(ops: StoreOp[]): Promise<void>;
}

export interface SwitchArgs {
  project?: string;
  credentials?: string;
}

export interface SwitchDeps {
  /** Is stdin a terminal? */
  isTerminal: boolean;
  /** This Mac's store now: `local` or `cloud`. */
  store: StoreMode;
  selfId: string;
  /** The ready-to-paste one-time backfill command, for a database from before devices. */
  backfillCommand: string;
  now: () => Date;
  out: (line: string) => void;
  /** Ask one question; the answer line. */
  ask: (question: string) => Promise<string>;
  /** Null when this Mac's store answers, else why not. */
  localProblem: () => Promise<string | null>;
  /** Null when the key file reads, else why not. */
  keyProblem: (file: string) => string | null;
  /** keel's scripts/keel-setup, or null when it is not found. */
  ksSetup: string | null;
  /** This Mac's rows of each collection (a row with no id is an error). */
  readSource: () => Promise<Record<Collection, Row[]>>;
  /** This Mac's `projects` rows. */
  readProjects: () => Promise<Row[]>;
  /** The shared settings blocks this Mac holds (its own meta/settings, else board-settings.json). */
  sharedSettings: () => Promise<Partial<SettingsDoc>>;
  /** This Mac's store meta/settings.schemaVersion, or null when it has none. */
  sourceSchemaVersion: () => Promise<number | null>;
  target: Target;
  /** Run keel setup with these arguments; its exit code. */
  runKsSetup: (bin: string, args: string[]) => number;
  /** The store this Mac's data folder .env names now, read from the file (not from this process's environment). */
  storeAfterSwitch: () => StoreMode;
  /** Run `keel board restart`; its exit code. */
  restart: () => number;
}

const msg = (e: unknown): string => (e as Error)?.message ?? String(e);

/**
 * The data format of this Mac's store: its meta/settings' schemaVersion,
 * else what a new meta/settings would get from its rows (initialSchemaVersion:
 * 1 when it holds backup rows, which are of a project, else 2).
 */
export function sourceSchema(stated: number | null, rows: Partial<Record<string, number>>): number {
  return typeof stated === 'number' && Number.isFinite(stated) ? stated : initialSchemaVersion(rows);
}

/** The database's data format: its meta/settings' schemaVersion; one without it is from before projects (1). */
function targetSchema(settings: SettingsDoc): number {
  return typeof settings.schemaVersion === 'number' ? settings.schemaVersion : 1;
}

/** Why the two stores cannot be joined (their data formats differ), or null. */
export function schemaMismatch(source: number, target: number, project: string): string | null {
  if (source === target) return null;
  return source < target
    ? `This Mac's store is on data format ${source} and Firestore project ${project} on ${target}: run \`keel board migrate-projects\` on this Mac first (it moves this Mac's store data), then this again. Nothing written.`
    : `Firestore project ${project} is on data format ${target} and this Mac's store on ${source}: run \`keel board migrate-projects\` on a Mac that uses Firestore project ${project} first, then this again. Nothing written.`;
}

/**
 * The projects, before any row of theirs: create the ones the database lacks, raise
 * the counters of the others. Then this Mac's Desk items to add, their card numbers
 * settled against the items the database has (read after the raise, so no Mac can be
 * given one of this Mac's numbers any more). A second run finds nothing left to do.
 */
async function moveProjects(
  from: { sorted: Record<Collection, Sorted>; projects: Row[]; ids: Map<string, string>; items: Row[] },
  target: Target,
  renumbered: Array<{ from: string; to: string }>,
): Promise<Row[]> {
  const rows = new Map<string, Record<string, unknown>>();
  for (const p of from.projects) {
    const id = from.ids.get(p.id) ?? p.id;
    const atLeast = countersOf(p, from.items);
    if (id === p.id) await target.createProject({ id, data: { ...p.data, ...raiseCounters(p.data, atLeast) } });
    rows.set(id, await target.changeProject(id, (row) => raiseCounters(row, atLeast)));
  }
  let add = from.sorted.briefingItems.add;
  const theirs = add.length ? await target.list('briefingItems') : [];
  for (const [id, row] of rows) {
    const mine = add.filter((r) => r.data.projectId === id);
    if (!mine.length) continue;
    const there = theirs.filter((r) => r.data.projectId === id);
    const prefix = typeof row.unitPrefix === 'string' && row.unitPrefix ? row.unitPrefix : undefined;
    const count = settleDeskRefs(mine, there, prefix, 1).used;
    let next = 1;
    if (count) {
      await target.changeProject(id, (cur) => {
        next = raisedDesk(cur);
        return { nextDesk: next + count };
      });
    }
    const plan = settleDeskRefs(mine, there, prefix, next);
    renumbered.push(...plan.changed);
    add = [...add.filter((r) => r.data.projectId !== id), ...plan.rows];
  }
  return add;
}

const raisedDesk = (row: Record<string, unknown>): number => (typeof row.nextDesk === 'number' ? row.nextDesk : 1);

/** Exit code: 0 moved, 1 refused, declined or failed, 2 usage. */
export async function storeSwitch(args: SwitchArgs, d: SwitchDeps): Promise<number> {
  const say = d.out;
  const { project, credentials } = args;

  // ── 1. check (nothing is written) ─────────────────────────────────────────
  if (!project || !credentials) {
    say('usage: keel board store-switch --go --project <gcp id> --credentials <key.json>');
    return 2;
  }
  if (!d.isTerminal) {
    say('store-switch asks before it writes, so it needs a terminal: run it yourself in one (it has no --yes).');
    return 1;
  }
  if (d.store !== 'local') {
    say('This Mac is already on the shared Firestore: there is nothing to move.');
    return 1;
  }
  const pbProblem = await d.localProblem();
  if (pbProblem) {
    say(`This Mac's store does not answer (${pbProblem}). It runs with the daemon: run keel board start, then this again.`);
    return 1;
  }
  const keyProblem = d.keyProblem(credentials);
  if (keyProblem) {
    say(`The key file ${credentials} cannot be read (${keyProblem}).`);
    return 1;
  }
  if (!d.ksSetup) {
    say('keel setup was not found: install Keel and run keel setup apply in a terminal first.');
    return 1;
  }
  let settings: SettingsDoc | null;
  let legacy: unknown | null = null;
  try {
    settings = await d.target.getSettings();
    if (!settings) legacy = await d.target.getLegacyProject();
  } catch (e) {
    say(`Firestore project ${project} does not answer (${msg(e)}). Check the project id, the key and the network.`);
    return 1;
  }
  if (settings && typeof settings.schemaVersion === 'number' && settings.schemaVersion > SCHEMA_VERSION) {
    say(`The database's data format (${settings.schemaVersion}) is newer than this board's (${SCHEMA_VERSION}): update Keel first (keel board update).`);
    return 1;
  }
  if (!settings && legacy) {
    say(`The database has no meta/settings but still has meta/project: it is from before devices. Run the one-time backfill on the Mac that has been using it: ${d.backfillCommand} (see its header). Then run this again.`);
    return 1;
  }

  // ── 2. count, then ask ────────────────────────────────────────────────────
  // Reads both sides and sorts the rows. A failure reads as a sentence, never a throw.
  const plan = async (): Promise<{ sorted: Record<Collection, Sorted>; projects: Row[]; there: Set<string>; ids: Map<string, string>; items: Row[] } | { problem: string }> => {
    const sorted = {} as Record<Collection, Sorted>;
    let mine: Record<Collection, Row[]>;
    let projects: Row[];
    try {
      [mine, projects] = await Promise.all([d.readSource(), d.readProjects()]);
    } catch (e) {
      return { problem: `This Mac's store could not be read (${msg(e)}). Nothing written.` };
    }
    try {
      const theirs = await d.target.listProjects();
      const ids = matchProjects(projects, theirs);
      for (const coll of COLLECTIONS) sorted[coll] = sortRows(KEEPS_PROJECT.has(coll) ? mine[coll] : withProjectIds(mine[coll], ids), await d.target.list(coll));
      return { sorted, projects, there: new Set(theirs.map((p) => p.id)), ids, items: mine.briefingItems };
    } catch (e) {
      return { problem: `Firestore could not be read (${msg(e)}). Nothing written.` };
    }
  };
  const preview = await plan();
  if ('problem' in preview) {
    say(preview.problem);
    return 1;
  }
  // The two stores must be on the same data format (spec section 4): rows of the old shape must not land in a moved database, nor the other way round.
  let stated: number | null;
  try {
    stated = await d.sourceSchemaVersion();
  } catch (e) {
    say(`This Mac's store could not be read (${msg(e)}). Nothing written.`);
    return 1;
  }
  const rowCounts = (sorted: Record<Collection, Sorted>): Record<string, number> =>
    Object.fromEntries(PROJECT_ROW_COLLECTIONS.map((c) => [c, c in sorted ? sorted[c as Collection].add.length + sorted[c as Collection].there : 0]));
  const fromSchema = sourceSchema(stated, rowCounts(preview.sorted));
  if (settings) {
    const why = schemaMismatch(fromSchema, targetSchema(settings), project);
    if (why) {
      say(why);
      return 1;
    }
  }
  say(`This Mac's store against Firestore project ${project} (counted now; counted again when you answer):`);
  const joined = preview.projects.filter((p) => preview.there.has(preview.ids.get(p.id) ?? p.id)).length;
  say(`  ${'projects'.padEnd(14)} add ${preview.projects.length - joined}, already there ${joined}`);
  for (const coll of COLLECTIONS) {
    const s = preview.sorted[coll];
    say(`  ${coll.padEnd(14)} add ${s.add.length}, already there ${s.there}`);
  }
  say('Rows the database already has are left as they are and are not compared. Nothing is deleted, in either store. keel-board keeps running during the copy, so a note you change in the next few seconds stays in this Mac\'s store.');
  const answer = (await d.ask(`Move this Mac to Firestore project ${project}? [y/N] `)).trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') {
    say('nothing written');
    return 1;
  }

  // ── 3. copy, then read back ───────────────────────────────────────────────
  // Both sides are read again: what changed while the question was on screen is copied, and a row another Mac wrote meanwhile is not written over.
  const fresh = await plan();
  if ('problem' in fresh) {
    say(fresh.problem);
    return 1;
  }
  const renumbered: Array<{ from: string; to: string }> = [];
  try {
    fresh.sorted.briefingItems.add = await moveProjects(fresh, d.target, renumbered);
  } catch (e) {
    say(`The projects could not be written to Firestore (${msg(e)}). This Mac is still on its own store; run the command again.`);
    return 1;
  }
  const ops: StoreOp[] = [];
  const written: Array<{ coll: Collection; ids: string[] }> = [];
  for (const coll of COLLECTIONS) {
    const rows = fresh.sorted[coll].add;
    if (rows.length) written.push({ coll, ids: rows.map((r) => r.id) });
    ops.push(...copyOps(coll, rows, d.selfId));
  }
  try {
    let done = 0;
    for (const batch of batches(ops)) {
      await d.target.apply(batch);
      done += batch.length;
      say(`  wrote ${done}/${ops.length}`);
    }
  } catch (e) {
    say(`Writing to Firestore failed (${msg(e)}). This Mac is still on its own store; run the command again.`);
    return 1;
  }
  const missing: string[] = [];
  try {
    for (const { coll, ids } of written) {
      const there = new Set((await d.target.list(coll)).map((r) => r.id));
      const gone = ids.filter((id) => !there.has(id));
      if (gone.length) missing.push(`${coll} ${gone.length}`);
    }
  } catch (e) {
    say(`Reading back from Firestore failed (${msg(e)}). Nothing was switched; run the command again.`);
    return 1;
  }
  if (missing.length) {
    say(`Read back: rows are missing in Firestore (${missing.join(', ')}). Nothing was switched; run the command again.`);
    return 1;
  }

  // ── 4. settings ───────────────────────────────────────────────────────────
  if (settings) {
    say('The database already has its settings: this Mac joins that board.');
  } else {
    try {
      // The new database takes this Mac's data format (spec section 3: store-switch copies the source's).
      const doc: SettingsDoc = {
        ...sharedBlocks(await d.sharedSettings()),
        masterDeviceId: d.selfId,
        sharedUpdatedAt: d.now().toISOString(),
        schemaVersion: sourceSchema(stated, rowCounts(fresh.sorted)),
      };
      if (await d.target.createSettings(doc)) {
        say('Created the database\'s settings from this Mac\'s: this Mac is the master device.');
      } else {
        const theirs = await d.target.getSettings();
        const why = theirs ? schemaMismatch(doc.schemaVersion as number, targetSchema(theirs), project) : null;
        if (why) {
          say(`Another Mac created the database's settings just now. ${why.replace(/ Nothing written\.$/, '')} The rows copied are harmless; this Mac is still on its own store.`);
          return 1;
        }
        say('Another Mac created the database\'s settings just now: this Mac joins that board.');
      }
    } catch (e) {
      say(`The database's settings could not be written (${msg(e)}). Nothing was switched; run the command again.`);
      return 1;
    }
  }

  // ── 5. switch ─────────────────────────────────────────────────────────────
  const code = d.runKsSetup(d.ksSetup, ['store', 'firestore', '--project', project, '--credentials', credentials]);
  if (code !== 0) {
    say(`keel setup store failed (exit ${code}). The rows copied are harmless; this Mac is still on its own store. Fix that, then run the command again.`);
    return 1;
  }

  // keel setup can exit 0 with the .env write failed (an unwritable data folder): look at the file.
  if (d.storeAfterSwitch() !== 'cloud') {
    say('keel setup finished but the store lines were not written to this Mac\'s .env: this Mac is still on its own store. Check that the keel-board data folder is writable, then run the command again.');
    return 1;
  }

  // ── 6. restart ────────────────────────────────────────────────────────────
  const restarted = d.restart();
  const total = ops.length;
  say(`Moved this Mac to Firestore project ${project}: ${total} row${total === 1 ? '' : 's'} copied.`);
  if (renumbered.length) {
    say(`Desk cards whose number another Mac's card already had: ${renumbered.map((c) => `${c.from} is now ${c.to}`).join(', ')}.`);
  }
  if (restarted !== 0) {
    say(`keel-board did not restart (exit ${restarted}): run keel board restart.`);
    return 1;
  }
  say('keel-board was restarted and now uses Firestore.');
  say("To go back: keel setup store local, then keel board restart. This Mac's own store is still on disk as it was at the move; what you write from now on stays in Firestore.");
  return 0;
}
