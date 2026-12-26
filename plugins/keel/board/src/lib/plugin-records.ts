// lib/plugin-records.ts — what a plugin's record is, apart from any store: names,
// the size limit, building a record, merging a patch into `data`, and filtering
// and ordering a list (docs/keel-plugins.md "Data: `data`"). The stores
// (lib/db/devicestore.ts, providers/pocketbase.ts) and `keel board data`
// (data-cli.ts) share it, so every store orders and limits the same way.
import { randomUUID } from 'node:crypto';
import type { PluginRecordDoc, PluginRecordFilter } from './db/types.js';

/** The most a record's `data` may hold as JSON (UTF-8 bytes): Firestore's doc limit is 1 MiB, the rest of the doc needs room. */
export const MAX_RECORD_BYTES = 900_000;

/** A plugin or collection name: lowercase letters, digits, hyphens. */
export const RECORD_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `<plugin>/<collection>` as its parts, or why it is not one. */
export function parseCollectionArg(arg: string): { plugin: string; collection: string } | { error: string } {
  const parts = arg.split('/');
  if (parts.length !== 2 || !RECORD_NAME_RE.test(parts[0]) || !RECORD_NAME_RE.test(parts[1])) {
    return { error: `"${arg}" is not <plugin>/<collection>: both names are lowercase letters, digits and hyphens (my-plugin/notes)` };
  }
  return { plugin: parts[0], collection: parts[1] };
}

/** Why `data` can't be a record's `data` (not an object, or too big), or null. */
export function recordDataProblem(data: unknown): string | null {
  if (!isMap(data)) return 'the data must be a JSON object';
  const bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
  return bytes > MAX_RECORD_BYTES ? `the data is ${bytes} bytes as JSON; a record holds at most ${MAX_RECORD_BYTES}` : null;
}

/** Why `patch` can't be merged into a record's `data`, or null. Its keys become field paths in the store, so none may be empty or hold a dot. */
export function recordPatchProblem(patch: unknown): string | null {
  const p = recordDataProblem(patch);
  if (p) return p;
  const bad = Object.keys(patch as Record<string, unknown>).find((k) => k === '' || k.includes('.'));
  return bad === undefined ? null : `the key "${bad}" can't be merged: a top-level key is not empty and holds no dot`;
}

/** A new record: its id given here, the stamps this Mac's clock (the offline outbox keeps the doc as it is). */
export function newPluginRecord(a: { plugin: string; collection: string; projectId: string; device?: string | null; data: Record<string, unknown>; createdBy: string }, now: Date = new Date()): PluginRecordDoc {
  const at = now.toISOString();
  return { uid: randomUUID(), plugin: a.plugin, collection: a.collection, projectId: a.projectId, device: a.device ?? null, data: a.data, createdAt: at, updatedAt: at, createdBy: a.createdBy };
}

/** The record after `mergePluginRecord(uid, patch, updatedAt)`: each top-level key of `patch` replaces that key of `data`. */
export function mergedRecord(rec: PluginRecordDoc, patch: Record<string, unknown>, updatedAt: string): PluginRecordDoc {
  return { ...rec, data: { ...rec.data, ...structuredClone(patch) }, updatedAt };
}

/** The filters a store applies itself (equality only: Firestore needs no index for those). */
export function recordWhere(f: Pick<PluginRecordFilter, 'plugin' | 'collection' | 'projectId' | 'device'>): Array<{ field: string; op: '=='; value: string }> {
  const w = [
    { field: 'plugin', op: '==' as const, value: f.plugin },
    { field: 'collection', op: '==' as const, value: f.collection },
  ];
  if (f.projectId) w.push({ field: 'projectId', op: '==', value: f.projectId });
  if (f.device) w.push({ field: 'device', op: '==', value: f.device });
  return w;
}

/** Newest first by `createdAt`, the uid breaking ties, so two stores order alike. */
export function newestFirst(a: PluginRecordDoc, b: PluginRecordDoc): number {
  return String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.uid).localeCompare(String(a.uid));
}

/** What the store left to memory: `since` and `limit`, on the records ordered newest first. */
export function finishList(records: readonly PluginRecordDoc[], f: Pick<PluginRecordFilter, 'since' | 'limit'>): PluginRecordDoc[] {
  let out = [...records].sort(newestFirst);
  if (f.since) {
    const since = f.since;
    out = out.filter((r) => String(r.createdAt) >= since);
  }
  if (f.limit !== undefined && f.limit >= 0) out = out.slice(0, f.limit);
  return out;
}
