// lib/fixtures/move-kit.test.ts — what the store-move tests share: one Mac's
// data folder and .env in a temp folder, two stores (a plain one standing in for
// PocketBase, a device's part of a database standing in for Firestore), kept in
// memory or in files (so a child process can be killed and another process
// reads what it left), and recorded fake stop and start. Nothing here touches
// launchd, a real store, a real data folder or a real .env. It holds no tests
// of its own (it only matches the test file pattern so it is not built).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryDocDb } from '../db/docdb.js';
import { createMemoryProvider } from '../db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from '../db/rooted.js';
import type { DbProvider, ReminderDoc, WorkUnitDoc } from '../db/types.js';
import type { StoreOp } from '../db/outbox.js';

type Doc = Record<string, unknown>;
import { stableJson, type StoreIdentity } from '../port-store.js';
import { writeBoardSettings } from '../sharedsettings.js';
import { isLink, writeKeepingMode, type MoveDeps, type MovePlace, type OpenedStore, type Outcome, type StoreChoice } from '../store-switch.js';

export const P = 'proj';
export const SELF = 'dev-a';
export const T = (n: number): string => new Date(Date.UTC(2026, 10, 30, 9, 0, n)).toISOString();

/** A realistic .env: comments, blank lines, quotes, unrelated keys, a CRLF line, the PocketBase admin lines bootstrap adds. */
export const ENV_PB = [
  '# ks-flow settings for this Mac',
  '',
  'DB_PROVIDER=pocketbase',
  'GCS_BUCKET="my-bucket"   ',
  "SLACK_TOKEN='xoxb-not-real'",
  '# FIRESTORE_MODE=cloud  (commented out: never touched)',
  'POCKETBASE_ADMIN_EMAIL=ks-flow@example.com',
  'POCKETBASE_ADMIN_PASSWORD=abc123',
  'CLAUDE_PLUGIN_OPTION_board_port=4317\r',
  '',
].join('\n');

export const PB: MovePlace = { kind: 'pocketbase', project: null };
export const FS: MovePlace = { kind: 'firestore', project: 'ks-flow-test', mode: 'cloud' };
export const choose = (place: MovePlace, at = T(1)): StoreChoice => (place.kind === 'firestore' ? { kind: 'firestore', project: place.project!, at } : { kind: 'pocketbase', at });

/** A memory database kept in a file: every write is in the file before it answers (a process killed after a write left it there). */
export class FileDocDb extends MemoryDocDb {
  constructor(readonly file: string) {
    super(existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Doc>) : {});
  }
  private persist(): void {
    writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.docs)));
  }
  override async write(ops: StoreOp[]): Promise<void> {
    await super.write(ops);
    this.persist();
  }
  override async create(path: string, data: Doc): Promise<boolean> {
    const r = await super.create(path, data);
    this.persist();
    return r;
  }
  override async transact(path: string, fn: (current: Doc | null) => Doc | null): Promise<Doc | null> {
    const r = await super.transact(path, fn);
    this.persist();
    return r;
  }
}

export interface Stores {
  db: MemoryDocDb;
  plainDb: MemoryDocDb;
  /** The plain store (PocketBase's stand-in). */
  plain: DbProvider;
  /** This device's part of a database (Firestore's stand-in). */
  part: DbProvider;
  plainId: StoreIdentity;
  partId: StoreIdentity;
}

/** The two stores, in memory, or in files in `dir` (plain.json, part.json). */
export function stores(dir?: string): Stores {
  const db = dir ? new FileDocDb(join(dir, 'part.json')) : new MemoryDocDb();
  const plainDb = dir ? new FileDocDb(join(dir, 'plain.json')) : new MemoryDocDb();
  return {
    db,
    plainDb,
    plain: createMemoryProvider({ db: plainDb }),
    part: createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, SELF) }),
    plainId: { provider: 'pocketbase', url: 'http://127.0.0.1:8090', dataDir: '/pb', device: SELF, project: P },
    partId: { provider: 'firestore', project: 'ks-flow-test', mode: 'cloud', root: devicePrefix(DEFAULT_FIRESTORE_ROOT, SELF) },
  };
}

/** This device's rows, another device's row (it never moves), and the person-level rows. */
export async function seed(p: DbProvider): Promise<void> {
  const w = p.writer();
  await w.upsertWorkUnit(P, { unitId: 'KAR-1', deviceId: SELF, title: 'one', updatedAt: T(1) } as unknown as WorkUnitDoc);
  await w.upsertWorkUnit(P, { unitId: 'KAR-2', deviceId: SELF, title: 'two', updatedAt: T(1) } as unknown as WorkUnitDoc);
  await w.upsertWorkUnit(P, { unitId: 'KAR-9', deviceId: 'dev-z', title: 'not mine', updatedAt: T(1) } as unknown as WorkUnitDoc);
  await w.upsertMany(P, [{ sessionId: 'S-1', deviceId: SELF, inProject: true, updatedAt: T(1) } as never]);
  await p.backups().upsertBackupRun(P, { uid: 'R-1', deviceId: SELF, startedAt: T(1), trigger: 'daily', scope: 'x', pid: 1 } as never);
  await p.briefing().upsertMasterEvent(P, { uid: 'E-1', deviceId: SELF, at: T(1), kind: 'start', reason: 'x', by: 'daemon' } as never);
  await p.devices().mergeDevice(SELF, { deviceId: SELF, name: 'Mac A', label: 'A' } as never);
  await w.upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'a note', createdAt: T(1) } as ReminderDoc);
  await p.briefing().upsertBriefingItem(P, { uid: 'i1', key: 'k', groupKey: 'g', status: 'open', dueAt: T(9), updatedAt: T(1) } as never);
  await p.slackNames().putSlackNames({ U1: 'Ana' });
}

/** This device's own rows by collection (ids), as both stores show them. */
export async function rows(p: DbProvider): Promise<Record<string, string[]>> {
  const ids = (xs: Array<{ uid?: string; unitId?: string; sessionId?: string }>): string[] => xs.map((x) => String(x.uid ?? x.unitId ?? x.sessionId)).sort();
  return {
    cards: ids(await p.source().getWorkUnits(P, SELF)),
    sessions: ids(await p.source().getSessions(P, SELF)),
    runs: ids(await p.backups().getBackupRuns(P, SELF)),
    events: ids(await p.briefing().getAllMasterEvents(P, SELF)),
    reminders: ids(await p.writer().getReminders(P)),
    items: ids(await p.briefing().getBriefingItems(P)),
    record: (await p.devices().getDevice(SELF)) ? ['record'] : [],
    slack: Object.keys(await p.slackNames().getSlackNames()).sort(),
  };
}

/** A store's bytes, without some documents (by path). */
export const bytes = (db: MemoryDocDb, without: string[] = []): string =>
  stableJson(Object.fromEntries([...db.docs.entries()].filter(([k]) => !without.includes(k)).sort(([x], [y]) => (x < y ? -1 : 1))));

export type Mac = ReturnType<typeof mac>;

/** One Mac: its data folder, its .env, the two stores, recorded calls. Every outside call is injected. */
export function mac(o: { dir?: string; running?: MovePlace; choice?: StoreChoice | null; env?: string; s?: Stores; fresh?: boolean } = {}) {
  const dir = o.dir!;
  mkdirSync(dir, { recursive: true });
  const s = o.s ?? stores();
  const key = join(dir, 'firestore-key.json');
  const envPath = join(dir, '.env');
  if (o.fresh !== false) {
    writeFileSync(key, '{}');
    writeFileSync(envPath, o.env ?? `${ENV_PB}FIRESTORE_CREDENTIALS=${key}\n`, { mode: 0o600 });
    writeBoardSettings(dir, { masterDeviceId: SELF, ...(o.choice === null ? {} : { store: o.choice ?? choose(FS) }) });
  }
  const log: string[] = [];
  const said: string[] = [];
  const failures: Partial<Record<'stop' | 'start' | 'writeEnv' | 'open', Array<string | null>>> = {};
  const next = (what: keyof typeof failures): string | null => failures[what]?.shift() ?? null;
  const open = async (place: MovePlace): Promise<OpenedStore> => {
    log.push(`open ${place.kind}`);
    const why = next('open');
    if (why) throw new Error(why);
    const st = place.kind === 'firestore' ? { provider: s.part, identity: s.partId } : { provider: s.plain, identity: s.plainId };
    return { ...st, close: async () => void log.push(`close ${place.kind}`) };
  };
  const deps: MoveDeps = {
    dataDir: dir,
    self: SELF,
    projectId: P,
    schemaVersion: 2,
    running: o.running ?? PB,
    envPath,
    readEnv: () => (existsSync(envPath) ? readFileSync(envPath, 'utf8') : null),
    writeEnv: (text) => {
      log.push('writeEnv');
      const why = next('writeEnv');
      if (why) throw new Error(why);
      writeKeepingMode(envPath, text);
    },
    envIsLink: () => isLink(envPath),
    exists: existsSync,
    outboxWaiting: () => 0,
    open,
    stop: async (): Promise<Outcome> => {
      log.push('stop');
      const why = next('stop');
      return why ? { ok: false, why } : { ok: true };
    },
    start: async (): Promise<Outcome> => {
      log.push('start');
      const why = next('start');
      return why ? { ok: false, why } : { ok: true };
    },
    isTTY: true,
    confirm: async () => true,
    ask: async () => 'yes',
    now: () => new Date(T(20)),
    say: (l) => said.push(l),
    alive: () => false,
  };
  return { dir, s, envPath, log, said, failures, deps, env: () => readFileSync(envPath, 'utf8') };
}
