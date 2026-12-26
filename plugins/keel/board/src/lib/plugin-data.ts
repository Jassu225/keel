// lib/plugin-data.ts — `keel board data …` (data-cli.ts is the thin shell around it): a plugin's
// records in the board's shared store (docs/keel-plugins.md "Data: `data`"). Everything the command
// reads from the world comes in through `DataDeps`, so the tests run it on the in-memory store.
//
//   data add <plugin>/<collection> --project <id> [--device <id>]   data (a JSON object) on stdin
//   data update <plugin>/<collection> <uid> [--project <id>]        patch on stdin, merged into data
//   data get <plugin>/<collection> <uid> [--project <id>]
//   data list <plugin>/<collection> [--project <id>] [--device <id>] [--since <iso>] [--limit <n>]
//
// Exit codes: 0 ok, 1 refused (bad input, not declared, too big), 2 the store can't answer.
// The checks that need no store (names, the plugin switched on in the project and declaring the
// collection, the size) come first; a store is touched only after them.
import type { DeviceStore, PluginRecordDoc } from './db/types.js';
import { mergedRecord, newPluginRecord, parseCollectionArg, recordDataProblem, recordPatchProblem } from './plugin-records.js';

export interface DataDeps {
  store: DeviceStore;
  /** This Mac's device id (`createdBy`). */
  selfId: string;
  /** The JSON text on stdin. */
  stdin(): string;
  /** A project this Mac follows, by id or name (tracked.json), with its root; null when it doesn't. */
  project(arg: string): { id: string; root: string } | null;
  /** Why the plugin may not keep that collection in the project at `root`, or null (lib/plugin-records-check.ts). */
  collectionProblem(plugin: string, collection: string, root: string): string | null;
  /** Why this device may not write the store now (behind on the data format…), or null; a mere wait for the first settings read counts as null (the outbox queues). */
  writeBlock(): string | null;
  /** Writes waiting in the outbox. */
  pending(): number;
  now(): Date;
  /** Reads wait this long for the store (ms). */
  readTimeoutMs?: number;
}

export interface DataResult {
  code: 0 | 1 | 2;
  out?: string;
  err?: string;
}

export const DATA_USAGE = `usage: keel board data add <plugin>/<collection> --project <id> [--device <id>] < data.json
       keel board data update <plugin>/<collection> <uid> [--project <id>] < patch.json
       keel board data get <plugin>/<collection> <uid> [--project <id>]
       keel board data list <plugin>/<collection> [--project <id>] [--device <id>] [--since <iso>] [--limit <n>]`;

const refuse = (err: string): DataResult => ({ code: 1, err });
const unreachable = (what: string, e: unknown): DataResult => ({ code: 2, err: `the store can't answer (${what}: ${(e as Error).message})` });
const json = (v: unknown): DataResult => ({ code: 0, out: JSON.stringify(v, null, 2) });

/** A record's uid is the UUID `newPluginRecord` gave it; anything else is refused before the store is touched. */
const UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALUED = ['--project', '--device', '--since', '--limit'];

/** The value of a `--flag value`, or null when absent; undefined when the flag has no value. */
function flagValue(args: string[], name: string): string | null | undefined {
  const i = args.indexOf(name);
  if (i < 0) return null;
  return i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
}

function positionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUED.includes(args[i])) {
      if (i + 1 < args.length && !args[i + 1].startsWith('--')) i++;
      continue;
    }
    if (!args[i].startsWith('--')) out.push(args[i]);
  }
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(`no answer in ${ms / 1000}s`)), ms);
    t.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

function parseJsonObject(text: string, what: string): { value: Record<string, unknown> } | { error: string } {
  if (!text.trim()) return { error: `${what}: nothing on stdin (pipe a JSON object in)` };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { error: `${what}: stdin is not valid JSON (${(e as Error).message})` };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { error: `${what}: the JSON on stdin must be an object` };
  return { value: v as Record<string, unknown> };
}

export async function runData(argv: string[], d: DataDeps): Promise<DataResult> {
  const [sub, ...rest] = argv;
  if (sub !== 'add' && sub !== 'update' && sub !== 'get' && sub !== 'list') return refuse(DATA_USAGE);
  const pos = positionals(rest);
  const coll = pos[0] ? parseCollectionArg(pos[0]) : { error: DATA_USAGE };
  if ('error' in coll) return refuse(coll.error);
  const { plugin, collection } = coll;
  const readMs = d.readTimeoutMs ?? 10_000;
  const read = <T>(p: Promise<T>): Promise<T> => withTimeout(p, readMs);

  const projectArg = flagValue(rest, '--project');
  const deviceArg = flagValue(rest, '--device');
  if (projectArg === undefined) return refuse('--project needs a project id or name');
  if (deviceArg === undefined) return refuse('--device needs a device id');

  /** The project this Mac follows for `arg`, and the plugin's right to the collection there. */
  const allowed = (arg: string): { id: string } | DataResult => {
    const p = d.project(arg);
    if (!p) return refuse(`this Mac does not follow a project "${arg}" (keel project list); the plugin's switch and declaration are checked in the project's own folder`);
    const bad = d.collectionProblem(plugin, collection, p.root);
    return bad ? refuse(bad) : { id: p.id };
  };
  const isResult = (v: { id: string } | DataResult): v is DataResult => 'code' in v;
  const store = d.store;

  if (sub === 'add') {
    if (!store.addPluginRecord) return refuse('this store keeps no plugin records');
    if (!projectArg) return refuse('add needs --project <id>');
    const proj = allowed(projectArg);
    if (isResult(proj)) return proj;
    const parsed = parseJsonObject(d.stdin(), 'add');
    if ('error' in parsed) return refuse(parsed.error);
    const bad = recordDataProblem(parsed.value);
    if (bad) return refuse(`add: ${bad}`);
    const blocked = d.writeBlock();
    if (blocked) return { code: 2, err: `store writes are off on this Mac (${blocked}); nothing was written` };
    const rec = newPluginRecord({ plugin, collection, projectId: proj.id, device: deviceArg, data: parsed.value, createdBy: d.selfId }, d.now());
    const before = d.pending();
    try {
      await store.addPluginRecord(rec);
    } catch (e) {
      return unreachable('add', e);
    }
    return { ...json(rec), err: d.pending() > before ? 'the store did not answer: the record waits in the outbox and is written when the daemon reaches it' : undefined };
  }

  if (sub === 'get' || sub === 'update') {
    const uid = pos[1];
    if (!uid) return refuse(DATA_USAGE);
    if (sub === 'update' && !UID_RE.test(uid)) return refuse(`"${uid}" is not a record uid (a UUID, as \`data add\` printed it)`);
    if (!store.getPluginRecord) return refuse('this store keeps no plugin records');
    let patch: Record<string, unknown> | null = null;
    if (sub === 'update') {
      const parsed = parseJsonObject(d.stdin(), 'update');
      if ('error' in parsed) return refuse(parsed.error);
      const bad = recordPatchProblem(parsed.value);
      if (bad) return refuse(`update: ${bad}`);
      patch = parsed.value;
    }
    // Named project: checked before the store is touched.
    if (projectArg) {
      const proj = allowed(projectArg);
      if (isResult(proj)) return proj;
    }
    let rec: PluginRecordDoc | null;
    try {
      rec = await read(store.getPluginRecord(uid));
    } catch (e) {
      // An update that names its project was already checked (names, uid shape, the plugin's switch and
      // declaration there): send it, so it waits in the outbox like an add. Without `--project` nothing
      // establishes whose record it is while it can't be read, so that refuses below.
      if (patch && projectArg && store.mergePluginRecord) {
        const blocked = d.writeBlock();
        if (blocked) return { code: 2, err: `store writes are off on this Mac (${blocked}); nothing was written` };
        try {
          await store.mergePluginRecord(uid, patch, d.now().toISOString());
        } catch (e2) {
          return unreachable('update', e2);
        }
        return { code: 0, out: JSON.stringify({ uid, queued: true }, null, 2), err: `the store did not answer (${(e as Error).message}): the update was sent unread and waits in the outbox if the store stays out of reach` };
      }
      return unreachable(sub, e);
    }
    if (!rec || rec.plugin !== plugin || rec.collection !== collection) return refuse(`no record ${uid} in ${plugin}/${collection}`);
    if (projectArg) {
      const wanted = d.project(projectArg);
      if (wanted && wanted.id !== rec.projectId) return refuse(`record ${uid} belongs to project ${rec.projectId}, not ${wanted.id}`);
    } else {
      const proj = allowed(rec.projectId);
      if (isResult(proj)) return proj;
    }
    if (sub === 'get') return json(rec);
    if (!store.mergePluginRecord) return refuse('this store keeps no plugin records');
    const merged = mergedRecord(rec, patch!, d.now().toISOString());
    const tooBig = recordDataProblem(merged.data);
    if (tooBig) return refuse(`update: ${tooBig} once merged`);
    const blocked = d.writeBlock();
    if (blocked) return { code: 2, err: `store writes are off on this Mac (${blocked}); nothing was written` };
    const before = d.pending();
    try {
      await store.mergePluginRecord(uid, patch!, merged.updatedAt);
    } catch (e) {
      return unreachable('update', e);
    }
    return { ...json(merged), err: d.pending() > before ? 'the store did not answer: the update waits in the outbox and is written when the daemon reaches it' : undefined };
  }

  // list
  if (!store.listPluginRecords) return refuse('this store keeps no plugin records');
  const sinceArg = flagValue(rest, '--since');
  const limitArg = flagValue(rest, '--limit');
  if (sinceArg === undefined) return refuse('--since needs an ISO time');
  if (limitArg === undefined) return refuse('--limit needs a number');
  let since: string | undefined;
  if (sinceArg) {
    const ms = Date.parse(sinceArg);
    if (!Number.isFinite(ms)) return refuse(`--since "${sinceArg}" is not a time (ISO, such as 2026-12-18T09:00:00Z)`);
    since = new Date(ms).toISOString();
  }
  let limit: number | undefined;
  if (limitArg) {
    limit = Number(limitArg);
    if (!Number.isInteger(limit) || limit < 0) return refuse(`--limit "${limitArg}" is not a whole number`);
  }
  let projectId: string | undefined;
  if (projectArg) {
    const proj = allowed(projectArg);
    if (isResult(proj)) return proj;
    projectId = proj.id;
  }
  let recs: PluginRecordDoc[];
  try {
    recs = await read(store.listPluginRecords({ plugin, collection, projectId, device: deviceArg ?? undefined, since, limit: projectId ? limit : undefined }));
  } catch (e) {
    return unreachable('list', e);
  }
  if (projectId) return json(recs);
  // No project named: each record's own project must allow the plugin's collection, as it does for get.
  const verdict = new Map<string, string | null>();
  for (const r of recs) {
    if (verdict.has(r.projectId)) continue;
    const p = d.project(r.projectId);
    verdict.set(r.projectId, p ? d.collectionProblem(plugin, collection, p.root) : `this Mac does not follow project ${r.projectId}`);
  }
  const kept = recs.filter((r) => verdict.get(r.projectId) === null);
  const left = [...verdict].filter(([, why]) => why !== null);
  if (recs.length && !kept.length) return refuse(left[0][1]!);
  const notes = left.map(([id, why]) => `left out the records of project ${id}: ${why}`);
  return { ...json(limit === undefined ? kept : kept.slice(0, limit)), err: notes.length ? notes.join('\n') : undefined };
}
