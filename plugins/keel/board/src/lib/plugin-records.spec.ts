// Plugin records (`keel board data`): the helpers (lib/plugin-records.ts), the store (docDeviceStore on the
// in-memory DocDb, which runs the Firestore code, and PocketBase behind a fake client), the declaration
// check (lib/plugin-records-check.ts) and the command itself (lib/plugin-data.ts). Throwaway folders only.
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { MemoryDocDb } from './db/docdb.js';
import { docDeviceStore } from './db/devicestore.js';
import { createPocketbaseProvider } from './db/providers/pocketbase.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { WriteGate } from './db/write-gate.js';
import type { PluginRecordDoc } from './db/types.js';
import type { Config } from './config.js';
import { MAX_RECORD_BYTES, finishList, newPluginRecord, parseCollectionArg, recordDataProblem, recordPatchProblem } from './plugin-records.js';
import { collectionProblem } from './plugin-records-check.js';
import { runData, type DataDeps } from './plugin-data.js';
import type { Locations } from './plugin-jobs.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'precs-'));
  made.push(d);
  return d;
};
const json = (path: string, v: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(v));
};

const rec = (over: Partial<PluginRecordDoc> = {}): PluginRecordDoc => ({
  uid: 'r1',
  plugin: 'my-plugin',
  collection: 'notes',
  projectId: 'proj-aaaaaa',
  device: null,
  data: { text: 'hi' },
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
  createdBy: 'dev-a',
  ...over,
});

// ── helpers ──────────────────────────────────────────────────────────────────

test('parseCollectionArg: <plugin>/<collection> in lowercase letters, digits and hyphens', () => {
  assert.deepEqual(parseCollectionArg('my-plugin/notes'), { plugin: 'my-plugin', collection: 'notes' });
  for (const bad of ['notes', 'a/b/c', 'My/notes', 'a/No_tes', '/x', 'x/', 'a b/c', '-a/b', '../x']) assert.ok('error' in parseCollectionArg(bad), bad);
});

test('recordDataProblem: an object up to 900,000 UTF-8 bytes of JSON; not an array, not a string', () => {
  assert.equal(recordDataProblem({ a: 1 }), null);
  assert.match(recordDataProblem([1])!, /JSON object/);
  assert.match(recordDataProblem('x')!, /JSON object/);
  // `{"s":"…"}` is 8 bytes of framing: this one is exactly at the limit.
  const exact = { s: 'x'.repeat(MAX_RECORD_BYTES - 8) };
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), MAX_RECORD_BYTES);
  assert.equal(recordDataProblem(exact), null);
  assert.match(recordDataProblem({ s: 'x'.repeat(MAX_RECORD_BYTES - 7) })!, /at most 900000/);
  // Bytes, not characters: 300,000 three-byte characters are 900,000 bytes plus the framing.
  assert.match(recordDataProblem({ s: '€'.repeat(300_000) })!, /bytes as JSON/);
});

test('recordPatchProblem: top-level keys are field paths, so none is empty or holds a dot', () => {
  assert.equal(recordPatchProblem({ a: { 'b.c': 1 } }), null, 'nested keys are values, only written whole');
  assert.match(recordPatchProblem({ 'a.b': 1 })!, /"a\.b"/);
  assert.match(recordPatchProblem({ '': 1 })!, /not empty/);
});

test('finishList: newest first by createdAt (uid breaks ties), since is inclusive, limit after', () => {
  const l = [rec({ uid: 'a', createdAt: '2026-12-18T10:00:00.000Z' }), rec({ uid: 'b', createdAt: '2026-12-18T12:00:00.000Z' }), rec({ uid: 'c', createdAt: '2026-12-18T12:00:00.000Z' }), rec({ uid: 'd', createdAt: '2026-12-18T11:00:00.000Z' })];
  assert.deepEqual(finishList(l, {}).map((r) => r.uid), ['c', 'b', 'd', 'a']);
  assert.deepEqual(finishList(l, { since: '2026-12-18T11:00:00.000Z' }).map((r) => r.uid), ['c', 'b', 'd']);
  assert.deepEqual(finishList(l, { limit: 2 }).map((r) => r.uid), ['c', 'b']);
  assert.deepEqual(finishList(l, { since: '2026-12-18T11:00:00.000Z', limit: 1 }).map((r) => r.uid), ['c']);
});

test('newPluginRecord: a uid, both stamps the same, device null when none', () => {
  const r = newPluginRecord({ plugin: 'p', collection: 'c', projectId: 'x-aaaaaa', data: { a: 1 }, createdBy: 'dev' }, new Date('2026-12-18T10:00:00Z'));
  assert.match(r.uid, /^[0-9a-f-]{36}$/);
  assert.equal(r.createdAt, '2026-12-18T10:00:00.000Z');
  assert.equal(r.updatedAt, r.createdAt);
  assert.equal(r.device, null);
});

// ── the store: Firestore's code on the in-memory DocDb ───────────────────────

test('store: add, get; update merges the top-level keys of data and keeps a field only an older writer knows', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  await store.addPluginRecord!(rec({ data: { text: 'hi', tags: ['a'], older: { keep: true }, deep: { x: 1, y: 2 } } }));
  assert.deepEqual((await store.getPluginRecord!('r1'))?.data.older, { keep: true });
  assert.equal(await store.getPluginRecord!('nope'), null);

  await store.mergePluginRecord!('r1', { text: 'changed', tags: [], deep: { x: 9 }, fresh: null }, '2026-12-18T11:00:00.000Z');
  const got = (await store.getPluginRecord!('r1'))!;
  assert.deepEqual(got.data, { text: 'changed', tags: [], older: { keep: true }, deep: { x: 9 }, fresh: null }, 'a key of the patch replaces that key whole (deep.y is gone); older stays');
  assert.equal(got.updatedAt, '2026-12-18T11:00:00.000Z');
  assert.equal(got.createdAt, '2026-12-18T10:00:00.000Z');
  assert.deepEqual([got.plugin, got.collection, got.projectId, got.createdBy], ['my-plugin', 'notes', 'proj-aaaaaa', 'dev-a']);

  await store.mergePluginRecord!('r1', { deep: {} }, '2026-12-18T12:00:00.000Z');
  assert.deepEqual((await store.getPluginRecord!('r1'))!.data.deep, {}, 'an empty map written whole is a value');
  await store.mergePluginRecord!('r1', {}, '2026-12-18T13:00:00.000Z');
  assert.equal((await store.getPluginRecord!('r1'))!.updatedAt, '2026-12-18T13:00:00.000Z', 'an empty patch only stamps');
  await assert.rejects(store.mergePluginRecord!('r1', { 'a.b': 1 }, 'x'), /not empty and holds no dot/);
});

test('store: an add or an update over the size limit is refused; nothing is written', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  await assert.rejects(store.addPluginRecord!(rec({ data: { s: 'x'.repeat(MAX_RECORD_BYTES) } })), /at most 900000/);
  assert.equal(db.docs.size, 0);
});

test('store: a patch is one merge write with each key replaced whole (the outbox sees the nested replace paths)', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  await store.addPluginRecord!(rec());
  await store.mergePluginRecord!('r1', { text: 'x', n: 1 }, '2026-12-18T11:00:00.000Z');
  const op = db.batches.at(-1)![0];
  assert.equal(op.op, 'merge');
  assert.deepEqual(op.replace, ['data.text', 'data.n']);
});

test('store: list filters on plugin, collection, project and device; newest first; since and limit', async () => {
  const db = new MemoryDocDb();
  const store = docDeviceStore(db);
  const all = [
    rec({ uid: 'a', createdAt: '2026-12-18T10:00:00.000Z', device: 'dev-a' }),
    rec({ uid: 'b', createdAt: '2026-12-18T11:00:00.000Z', device: 'dev-b' }),
    rec({ uid: 'c', createdAt: '2026-12-18T12:00:00.000Z', device: null }),
    rec({ uid: 'd', createdAt: '2026-12-18T13:00:00.000Z', projectId: 'other-bbbbbb', device: 'dev-a' }),
    rec({ uid: 'e', createdAt: '2026-12-18T14:00:00.000Z', collection: 'tasks' }),
    rec({ uid: 'f', createdAt: '2026-12-18T15:00:00.000Z', plugin: 'other-plugin' }),
  ];
  for (const r of all) await store.addPluginRecord!(r);
  const ids = async (f: Partial<Parameters<NonNullable<typeof store.listPluginRecords>>[0]> = {}) =>
    (await store.listPluginRecords!({ plugin: 'my-plugin', collection: 'notes', ...f })).map((r) => r.uid);
  assert.deepEqual(await ids(), ['d', 'c', 'b', 'a'], 'newest first; other collections and plugins left out');
  assert.deepEqual(await ids({ projectId: 'proj-aaaaaa' }), ['c', 'b', 'a']);
  assert.deepEqual(await ids({ device: 'dev-a' }), ['d', 'a']);
  assert.deepEqual(await ids({ device: 'dev-a', projectId: 'proj-aaaaaa' }), ['a']);
  assert.deepEqual(await ids({ since: '2026-12-18T11:00:00.000Z' }), ['d', 'c', 'b']);
  assert.deepEqual(await ids({ limit: 2 }), ['d', 'c']);
  assert.deepEqual(await ids({ since: '2026-12-18T11:00:00.000Z', limit: 1 }), ['d']);
  assert.deepEqual(await store.listPluginRecords!({ plugin: 'my-plugin', collection: 'none' }), []);
});

test('store: watchPluginRecords gives the matching records at once and again on every change (memory provider)', async () => {
  const store = createMemoryProvider().devices();
  const seen: string[][] = [];
  const errors: Error[] = [];
  const stop = store.watchPluginRecords!({ plugin: 'my-plugin', collection: 'notes', device: 'dev-a' }, (rs) => seen.push(rs.map((r) => r.uid)), (e) => errors.push(e));
  assert.deepEqual(seen, [[]], 'the first call delivers what is there (nothing)');
  await store.addPluginRecord!(rec({ uid: 'a', device: 'dev-a', createdAt: '2026-12-18T10:00:00.000Z' }));
  assert.deepEqual(seen.at(-1), ['a']);
  await store.addPluginRecord!(rec({ uid: 'x', device: 'dev-b' }));
  await store.addPluginRecord!(rec({ uid: 'y', device: 'dev-a', collection: 'tasks' }));
  assert.ok(seen.every((s) => s.every((u) => u === 'a')), 'records for another device or collection never show (the fake may repeat a snapshot)');
  await store.addPluginRecord!(rec({ uid: 'b', device: 'dev-a', createdAt: '2026-12-18T11:00:00.000Z' }));
  assert.deepEqual(seen.at(-1), ['b', 'a']);
  const n = seen.length;
  await store.mergePluginRecord!('a', { done: true }, '2026-12-18T12:00:00.000Z');
  assert.ok(seen.length > n, 'an update fires it too');
  stop();
  const m = seen.length;
  await store.addPluginRecord!(rec({ uid: 'c', device: 'dev-a' }));
  assert.equal(seen.length, m, 'stopped');
  assert.deepEqual(errors, []);
});

// ── PocketBase behind a fake client ──────────────────────────────────────────

type Row = { id: string; uid: string; plugin: string; coll: string; projectKey: string; device: string; createdAt: string; updatedAt: string; data: Record<string, unknown> };

function fakePb(rows: Row[]) {
  let n = 0;
  const matches = (filter: string, r: Row): boolean => {
    // the fake `filter()` below renders `field="value"` pairs joined by ` && `
    return filter.split(' && ').every((p) => {
      const m = /^(\w+)="(.*)"$/.exec(p)!;
      return String((r as unknown as Record<string, unknown>)[m[1]]) === m[2];
    });
  };
  const subs: Array<() => void> = [];
  const calls: Array<{ filter: string; sort?: string; fields?: string }> = [];
  return {
    subs,
    calls,
    collection: (name: string) => {
      assert.equal(name, 'plugin_records');
      return {
        getFullList: async (o: { filter: string }) => rows.filter((r) => matches(o.filter, r)),
        getFirstListItem: async (filter: string) => {
          const hit = rows.find((r) => matches(filter, r));
          if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
          return hit;
        },
        create: async (body: Omit<Row, 'id'>) => {
          rows.push({ id: `p${++n}`, ...body });
          subs.forEach((f) => f());
        },
        update: async (id: string, body: Partial<Row>) => {
          Object.assign(rows.find((r) => r.id === id)!, body);
          subs.forEach((f) => f());
        },
        getList: async (_page: number, _per: number, o: { filter: string; sort?: string; fields?: string }) => {
          calls.push(o);
          const hits = rows.filter((r) => matches(o.filter, r)).sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)));
          return { totalItems: hits.length, items: hits.slice(0, 1).map((r) => ({ uid: r.uid, updatedAt: r.updatedAt })) };
        },
      };
    },
    filter: (expr: string, params: Record<string, string>) => expr.replace(/(\w+)=\{:(\w+)\}/g, (_m, f, p) => `${f}="${params[p]}"`),
  };
}

test('PocketBase: add, get, merge keeps an older field, list filters and orders', async () => {
  const rows: Row[] = [];
  const store = createPocketbaseProvider({ pocketbaseUrl: 'http://127.0.0.1:1' } as Config, new WriteGate(() => null, () => {})).devices() as unknown as ReturnType<typeof docDeviceStore> & { pb: unknown; recordsLockFile: () => string };
  const pb = fakePb(rows);
  store.pb = pb;
  const lockDir = tmp();
  store.recordsLockFile = () => join(lockDir, 'plugin-records.lock');

  await store.addPluginRecord!(rec({ uid: 'a', createdAt: '2026-12-18T10:00:00.000Z', data: { text: 'hi', older: 1 } }));
  await store.addPluginRecord!(rec({ uid: 'b', createdAt: '2026-12-18T11:00:00.000Z', device: 'dev-a' }));
  await store.addPluginRecord!(rec({ uid: 'c', createdAt: '2026-12-18T12:00:00.000Z', projectId: 'other-bbbbbb' }));
  await assert.rejects(store.addPluginRecord!(rec({ uid: 'big', data: { s: 'x'.repeat(MAX_RECORD_BYTES) } })), /at most 900000/);
  assert.equal(rows.length, 3);
  assert.equal(rows[1].device, 'dev-a');
  assert.equal(rows[0].device, '', 'no device is an empty column');
  assert.equal((await store.getPluginRecord!('a'))?.device, null, 'and null in the record');

  await store.mergePluginRecord!('a', { text: 'new' }, '2026-12-18T13:00:00.000Z');
  const a = (await store.getPluginRecord!('a'))!;
  assert.deepEqual(a.data, { text: 'new', older: 1 });
  assert.equal(a.updatedAt, '2026-12-18T13:00:00.000Z');
  assert.equal(rows[0].updatedAt, '2026-12-18T13:00:00.000Z');
  await assert.rejects(store.mergePluginRecord!('zzz', { a: 1 }, 'x'), /no plugin record zzz/);

  const f = { plugin: 'my-plugin', collection: 'notes' };
  assert.deepEqual((await store.listPluginRecords!(f)).map((r) => r.uid), ['c', 'b', 'a']);
  assert.deepEqual((await store.listPluginRecords!({ ...f, projectId: 'proj-aaaaaa' })).map((r) => r.uid), ['b', 'a']);
  assert.deepEqual((await store.listPluginRecords!({ ...f, device: 'dev-a' })).map((r) => r.uid), ['b']);
  assert.deepEqual((await store.listPluginRecords!({ ...f, limit: 1, since: '2026-12-18T11:00:00.000Z' })).map((r) => r.uid), ['c']);
});

test('PocketBase watch: a 3 s probe (getList) re-reads only when its signature changes, an update counts, an error goes to onError, unsubscribe stops it', async () => {
  const rows: Row[] = [];
  const store = createPocketbaseProvider({ pocketbaseUrl: 'http://127.0.0.1:1' } as Config, new WriteGate(() => null, () => {})).devices() as unknown as ReturnType<typeof docDeviceStore> & { pb: unknown; recordsLockFile: () => string; recordsWatchMs: number };
  const pb = fakePb(rows);
  store.pb = pb;
  store.recordsLockFile = () => join(tmp(), 'plugin-records.lock');
  assert.equal(store.recordsWatchMs, 3000, 'the probe runs every 3 s');
  store.recordsWatchMs = 5;
  const f = { plugin: 'my-plugin', collection: 'notes' };
  await store.addPluginRecord!(rec({ uid: 'a', createdAt: '2026-12-18T10:00:00.000Z', updatedAt: '2026-12-18T10:00:00.000Z' }));
  const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  const seen: string[][] = [];
  const errors: string[] = [];
  const stop = store.watchPluginRecords!(f, (rs) => seen.push(rs.map((r) => r.uid)), (e) => errors.push(e.message));
  await wait();
  assert.equal(seen.length, 1, 'the initial load only: the probes found the signature unchanged');
  assert.ok(pb.calls.length >= 3, 'and kept probing');
  assert.ok(pb.calls.every((c) => c.fields === 'uid,updatedAt' && /plugin="my-plugin"/.test(c.filter)), 'a one-row probe of the same filter');

  await store.addPluginRecord!(rec({ uid: 'b', createdAt: '2026-12-18T11:00:00.000Z', updatedAt: '2026-12-18T11:00:00.000Z' }));
  await wait();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.at(-1), ['b', 'a']);

  await store.mergePluginRecord!('a', { x: 1 }, '2026-12-18T12:00:00.000Z');
  await wait();
  assert.equal(seen.length, 3, 'an update of an older record changes the signature too');

  await wait();
  assert.equal(seen.length, 3, 'nothing changed: no re-read');

  // a record of another collection is not this watch's business
  await store.addPluginRecord!(rec({ uid: 'z', collection: 'other', createdAt: '2026-12-18T13:00:00.000Z', updatedAt: '2026-12-18T13:00:00.000Z' }));
  await wait();
  assert.equal(seen.length, 3);

  const real = pb.collection;
  pb.collection = () => ({ getList: async () => { throw new Error('pocketbase is down'); } }) as unknown as ReturnType<typeof real>;
  await wait();
  assert.ok(errors.includes('pocketbase is down'));
  pb.collection = real;

  stop();
  const after = pb.calls.length;
  await store.addPluginRecord!(rec({ uid: 'c', createdAt: '2026-12-18T14:00:00.000Z', updatedAt: '2026-12-18T14:00:00.000Z' }));
  await wait();
  assert.equal(pb.calls.length, after, 'no probe after unsubscribe');
  assert.equal(seen.length, 3);
});

// ── the declaration check ────────────────────────────────────────────────────

/** A Claude config folder with a directory marketplace `mk` whose plugin `my-plugin` declares `decl`; switched on in the project when `on`. */
function world(decl: unknown, on = true) {
  const root = tmp();
  const home = join(root, 'home');
  const claudeDir = join(home, '.claude');
  const mkDir = join(root, 'market');
  json(join(claudeDir, 'plugins', 'known_marketplaces.json'), { mk: { source: { source: 'directory', path: mkDir }, installLocation: mkDir } });
  json(join(mkDir, '.claude-plugin', 'marketplace.json'), { name: 'mk', plugins: [{ name: 'my-plugin', source: './plugins/my-plugin' }] });
  const dir = join(mkDir, 'plugins', 'my-plugin');
  json(join(dir, '.claude-plugin', 'plugin.json'), { name: 'my-plugin', version: '1.0.0' });
  if (decl !== undefined) json(join(dir, 'keel-plugin.json'), decl);
  const project = join(root, 'proj');
  mkdirSync(project, { recursive: true });
  const loc: Locations = { home, claudeDir, configDir: join(home, '.config', 'keel') };
  json(join(loc.configDir, 'projects.json'), { v: 1, projects: { p: { id: 'p', name: 'p', roots: [project], keelPluginsApplied: on ? ['my-plugin@mk'] : [] } } });
  return { project, loc };
}

test('collectionProblem: the plugin must be switched on in the project and declare the collection', () => {
  const ok = world({ data: { collections: ['notes', 'tasks'] } });
  assert.equal(collectionProblem('my-plugin', 'notes', ok.project, ok.loc), null);
  assert.equal(collectionProblem('my-plugin', 'tasks', ok.project, ok.loc), null);
  assert.match(collectionProblem('my-plugin', 'other', ok.project, ok.loc)!, /does not declare the collection "other".*notes, tasks/);
  assert.match(collectionProblem('nobody', 'notes', ok.project, ok.loc)!, /not switched on/);
  const off = world({ data: { collections: ['notes'] } }, false);
  assert.match(collectionProblem('my-plugin', 'notes', off.project, off.loc)!, /not switched on/);
  const none = world({ jobs: [] });
  assert.match(collectionProblem('my-plugin', 'notes', none.project, none.loc)!, /does not declare/);
  const nofile = world(undefined);
  assert.match(collectionProblem('my-plugin', 'notes', nofile.project, nofile.loc)!, /does not declare/);
  const wrong = world({ data: { collections: 'notes' } });
  assert.match(collectionProblem('my-plugin', 'notes', wrong.project, wrong.loc)!, /does not declare/);
});

// ── the command ──────────────────────────────────────────────────────────────

function cmd(over: Partial<DataDeps> = {}, declared = true) {
  const provider = createMemoryProvider();
  let input = '';
  let blocked: string | null = null;
  const projects: Record<string, string> = { 'proj-aaaaaa': '/p/a', 'other-bbbbbb': '/p/b' };
  let clock = Date.parse('2026-12-18T10:00:00Z');
  const deps: DataDeps = {
    store: provider.devices(),
    selfId: 'dev-self',
    stdin: () => input,
    project: (arg) => {
      const id = Object.keys(projects).find((k) => k === arg || k.split('-')[0] === arg);
      return id ? { id, root: projects[id] } : null;
    },
    collectionProblem: (plugin, collection, root) => (declared && plugin === 'my-plugin' && collection === 'notes' && root === '/p/a' ? null : `plugin "${plugin}" does not declare "${collection}" in ${root}`),
    writeBlock: () => blocked,
    pending: () => 0,
    now: () => new Date((clock += 1000)),
    ...over,
  };
  return {
    deps,
    run: (argv: string[], stdin = '') => {
      input = stdin;
      return runData(argv, deps);
    },
    block: (why: string | null) => (blocked = why),
  };
}

test('data add/get/update/list through the command: the printed JSON, exit 0', async () => {
  const c = cmd();
  const added = await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa', '--device', 'dev-b'], '{"text":"hello","n":1}');
  assert.equal(added.code, 0, added.err);
  const r = JSON.parse(added.out!) as PluginRecordDoc;
  assert.deepEqual([r.plugin, r.collection, r.projectId, r.device, r.createdBy, r.data], ['my-plugin', 'notes', 'proj-aaaaaa', 'dev-b', 'dev-self', { text: 'hello', n: 1 }]);

  const got = await c.run(['get', 'my-plugin/notes', r.uid]);
  assert.deepEqual(JSON.parse(got.out!), r);
  const upd = await c.run(['update', 'my-plugin/notes', r.uid], '{"n":2,"done":true}');
  assert.equal(upd.code, 0, upd.err);
  const u = JSON.parse(upd.out!) as PluginRecordDoc;
  assert.deepEqual(u.data, { text: 'hello', n: 2, done: true });
  assert.ok(u.updatedAt > r.updatedAt);
  assert.deepEqual(JSON.parse((await c.run(['get', 'my-plugin/notes', r.uid, '--project', 'proj-aaaaaa'])).out!), u, 'what update printed is what is stored');

  await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"text":"second"}');
  const list = JSON.parse((await c.run(['list', 'my-plugin/notes', '--project', 'proj-aaaaaa'])).out!) as PluginRecordDoc[];
  assert.deepEqual(list.map((x) => x.data.text), ['second', 'hello'], 'newest first');
  assert.equal(JSON.parse((await c.run(['list', 'my-plugin/notes', '--device', 'dev-b'])).out!).length, 1);
  assert.equal(JSON.parse((await c.run(['list', 'my-plugin/notes', '--limit', '1'])).out!).length, 1);
  assert.equal(JSON.parse((await c.run(['list', 'my-plugin/notes', '--since', '2099-01-01'])).out!).length, 0);
});

test('data add: refused (exit 1) for a bad name, a missing or unknown project, an undeclared collection, bad or too big data', async () => {
  const c = cmd();
  const code = async (argv: string[], stdin = '{"a":1}') => (await c.run(argv, stdin)).code;
  assert.equal(await code(['add', 'notes', '--project', 'proj-aaaaaa']), 1, 'not <plugin>/<collection>');
  assert.equal(await code(['add', 'My-Plugin/notes', '--project', 'proj-aaaaaa']), 1);
  assert.equal(await code(['add', 'my-plugin/notes']), 1, 'no --project');
  assert.equal(await code(['add', 'my-plugin/notes', '--project']), 1);
  assert.equal(await code(['add', 'my-plugin/notes', '--project', 'nope-cccccc']), 1, 'a project this Mac does not follow');
  const undeclared = await c.run(['add', 'my-plugin/tasks', '--project', 'proj-aaaaaa'], '{"a":1}');
  assert.equal(undeclared.code, 1);
  assert.match(undeclared.err!, /does not declare "tasks"/);
  assert.equal(await code(['add', 'my-plugin/notes', '--project', 'other-bbbbbb']), 1, 'not switched on in that project');
  assert.equal(await code(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], ''), 1, 'no stdin');
  assert.equal(await code(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{nope'), 1);
  assert.equal(await code(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '[1]'), 1);
  const big = await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], JSON.stringify({ s: 'x'.repeat(MAX_RECORD_BYTES) }));
  assert.equal(big.code, 1);
  assert.match(big.err!, /at most 900000/);
  assert.equal(await code(['frob', 'my-plugin/notes']), 1);
  assert.equal((await c.deps.store.listPluginRecords!({ plugin: 'my-plugin', collection: 'notes' })).length, 0, 'nothing reached the store');
});

test('data add on a store where the declaration is not met touches no store at all', async () => {
  let touched = 0;
  const base = createMemoryProvider().devices();
  // Reading a method off the store is not using it: count calls.
  const counted = new Proxy(base, { get: (t, k) => (typeof (t as never)[k] === 'function' ? (...a: unknown[]) => (touched++, ((t as never)[k] as (...x: unknown[]) => unknown)(...a)) : (t as never)[k]) }) as typeof base;
  const c = cmd({ store: counted }, false);
  assert.equal((await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"a":1}')).code, 1);
  assert.equal((await c.run(['get', 'my-plugin/notes', 'x', '--project', 'proj-aaaaaa'])).code, 1);
  assert.equal((await c.run(['list', 'my-plugin/notes', '--project', 'proj-aaaaaa'])).code, 1);
  assert.equal(touched, 0);
});

test('data get/update: a record of another collection or plugin is not found; its own project is checked; --project must match', async () => {
  const c = cmd();
  const a = JSON.parse((await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"a":1}')).out!) as PluginRecordDoc;
  assert.equal((await c.run(['get', 'my-plugin/notes', 'missing'])).code, 1);
  assert.match((await c.run(['get', 'my-plugin/notes', 'missing'])).err!, /no record missing/);
  // A record in another project is read through the declaration of that project.
  await c.deps.store.addPluginRecord!({ ...a, uid: 'elsewhere', projectId: 'other-bbbbbb' });
  const other = await c.run(['get', 'my-plugin/notes', 'elsewhere']);
  assert.equal(other.code, 1);
  assert.match(other.err!, /does not declare "notes" in \/p\/b/);
  assert.equal((await c.run(['get', 'my-plugin/notes', a.uid, '--project', 'other-bbbbbb'])).code, 1, 'the other project does not allow it');
  const E = 'aaaaaaaa-1111-4222-8333-444444444444';
  await c.deps.store.addPluginRecord!({ ...a, uid: E, projectId: 'other-bbbbbb' });
  const upd = await c.run(['update', 'my-plugin/notes', E], '{"x":1}');
  assert.equal(upd.code, 1);
  assert.match(upd.err!, /does not declare "notes" in \/p\/b/);
  assert.equal((await c.deps.store.getPluginRecord!(E))!.data.x, undefined);
  // update wants a UUID-shaped uid, before anything is read or sent
  const notUuid = await c.run(['update', 'my-plugin/notes', 'missing', '--project', 'proj-aaaaaa'], '{"x":1}');
  assert.equal(notUuid.code, 1);
  assert.match(notUuid.err!, /not a record uid/);
  assert.equal((await c.run(['update', 'my-plugin/notes', a.uid], '{"a.b":1}')).code, 1, 'a dotted key');
  const big = await c.run(['update', 'my-plugin/notes', a.uid], JSON.stringify({ s: 'x'.repeat(MAX_RECORD_BYTES - 20) }));
  assert.equal(big.code, 0, 'the merged data still fits');
  const tooBig = await c.run(['update', 'my-plugin/notes', a.uid], JSON.stringify({ t: 'x'.repeat(100) }));
  assert.equal(tooBig.code, 1, 'merged over the limit');
  assert.match(tooBig.err!, /once merged/);
});

test('data list without --project: records of a project that does not allow the plugin are left out, said on stderr; all left out is a refusal', async () => {
  const c = cmd();
  const a = JSON.parse((await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"a":1}')).out!) as PluginRecordDoc;
  await c.deps.store.addPluginRecord!({ ...a, uid: 'elsewhere', projectId: 'other-bbbbbb', createdAt: '2027-01-01T00:00:00.000Z' });
  await c.deps.store.addPluginRecord!({ ...a, uid: 'unfollowed', projectId: 'gone-dddddd', createdAt: '2027-01-02T00:00:00.000Z' });
  const l = await c.run(['list', 'my-plugin/notes', '--limit', '5']);
  assert.equal(l.code, 0);
  assert.deepEqual((JSON.parse(l.out!) as PluginRecordDoc[]).map((r) => r.uid), [a.uid]);
  assert.match(l.err!, /left out the records of project other-bbbbbb/);
  assert.match(l.err!, /left out the records of project gone-dddddd: this Mac does not follow/);
  const none = cmd({}, false);
  await none.deps.store.addPluginRecord!(a);
  assert.equal((await none.run(['list', 'my-plugin/notes'])).code, 1);
});

test('data: exit 2 when the store can not answer or writes are off here', async () => {
  const down = (): never => {
    throw new Error('offline');
  };
  const broken = { addPluginRecord: async () => down(), getPluginRecord: async () => down(), mergePluginRecord: async () => down(), listPluginRecords: async () => down() } as unknown as DataDeps['store'];
  const c = cmd({ store: broken });
  const add = await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"a":1}');
  assert.equal(add.code, 2);
  assert.match(add.err!, /store can't answer.*offline/);
  assert.equal((await c.run(['get', 'my-plugin/notes', 'x'])).code, 2);
  assert.equal((await c.run(['list', 'my-plugin/notes', '--project', 'proj-aaaaaa'])).code, 2);
  const U1 = '11111111-2222-4333-8444-555555555555';
  assert.equal((await c.run(['update', 'my-plugin/notes', U1], '{"a":1}')).code, 2, 'unread and no --project: nothing is sent');

  // update that names its project was checked already: it is sent unread, and waits in the outbox when the store stays out of reach
  let sent: unknown[] = [];
  const queued = cmd({ store: { ...broken, mergePluginRecord: async (...a: unknown[]) => void (sent = a) } as unknown as DataDeps['store'] });
  const u = await queued.run(['update', 'my-plugin/notes', U1, '--project', 'proj-aaaaaa'], '{"a":1}');
  assert.equal(u.code, 0);
  assert.deepEqual(JSON.parse(u.out!), { uid: U1, queued: true });
  assert.deepEqual(sent.slice(0, 2), [U1, { a: 1 }]);
  // unread with --project: still not a uid of another shape, not another plugin's collection, not an undeclared one
  sent = [];
  assert.equal((await queued.run(['update', 'my-plugin/notes', 'abc', '--project', 'proj-aaaaaa'], '{"a":1}')).code, 1);
  assert.equal((await queued.run(['update', 'my-plugin/nope', U1, '--project', 'proj-aaaaaa'], '{"a":1}')).code, 1);
  assert.equal((await queued.run(['update', 'my-plugin/notes', U1, '--project', 'other-bbbbbb'], '{"a":1}')).code, 1);
  assert.deepEqual(sent, [], 'nothing was sent');

  const off = cmd();
  off.block('behind on the data format');
  const w = await off.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"a":1}');
  assert.equal(w.code, 2);
  assert.match(w.err!, /writes are off.*behind on the data format.*nothing was written/);
  assert.equal((await off.deps.store.listPluginRecords!({ plugin: 'my-plugin', collection: 'notes' })).length, 0);
});

test('data add: says so on stderr when the write waited in the outbox', async () => {
  let pending = 0;
  const base = createMemoryProvider().devices();
  const c = cmd({ pending: () => pending, store: { ...base, addPluginRecord: async (d: PluginRecordDoc) => { pending++; await base.addPluginRecord!(d); } } as typeof base });
  const r = await c.run(['add', 'my-plugin/notes', '--project', 'proj-aaaaaa'], '{"a":1}');
  assert.equal(r.code, 0);
  assert.match(r.err!, /waits in the outbox/);
});
