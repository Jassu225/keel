// lib/pluginRecords.ts — pure: the records a plugin keeps in the store (`keel-board data`, collection
// `pluginRecords`; PocketBase `plugin_records`) as a board page reads them. Shared by the browser (the
// hook, the PocketBase rows) and the live route (the query the server follows).
//
//   { uid, plugin, collection, projectId, device?, data, createdAt, updatedAt, createdBy }
//
// Read only. The query is equality filters on plugin, collection, projectId (and device): no orderBy, so
// no composite index is needed; the newest are picked in memory.

export interface PluginRecord {
  uid: string;
  plugin: string;
  collection: string;
  projectId: string;
  device?: string;
  /** The plugin's own JSON object. */
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface RecordsQuery {
  plugin: string;
  collection: string;
  projectId: string;
  device?: string;
}

/** The newest records kept per query. */
export const MAX_RECORDS = 500;
/** Queries one stream follows (a page with more collections than this is not what the SDK is for). */
export const MAX_QUERIES = 12;

const PLUGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COLLECTION_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PROJECT_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{1,128}$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A query with every part valid, else null. */
export function validQuery(q: unknown): RecordsQuery | null {
  if (!isObject(q)) return null;
  const { plugin, collection, projectId, device } = q;
  if (typeof plugin !== 'string' || !PLUGIN_RE.test(plugin)) return null;
  if (typeof collection !== 'string' || !COLLECTION_RE.test(collection)) return null;
  if (typeof projectId !== 'string' || !PROJECT_RE.test(projectId)) return null;
  if (device !== undefined && device !== null && (typeof device !== 'string' || !DEVICE_RE.test(device))) return null;
  return { plugin, collection, projectId, ...(typeof device === 'string' ? { device } : {}) };
}

/** One query as a stable text (the key a hook's subscription is shared under). */
export const queryKey = (q: RecordsQuery): string => JSON.stringify([q.plugin, q.collection, q.projectId, q.device ?? null]);

/** The `records` parameter of /api/store/live?scope=pluginRecords: the queries as JSON. */
export const recordsParam = (qs: readonly RecordsQuery[]): string => JSON.stringify(qs.map((q) => ({ ...q })));

/** The queries of a `records` parameter; null when it is not a list of at most MAX_QUERIES valid ones. */
export function parseRecordsParam(text: string | null | undefined): RecordsQuery[] | null {
  if (!text) return null;
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(j) || j.length === 0 || j.length > MAX_QUERIES) return null;
  const out: RecordsQuery[] = [];
  for (const q of j) {
    const v = validQuery(q);
    if (!v) return null;
    out.push(v);
  }
  return out;
}

/** Whether a record is what the query asks for (the outbox overlay re-applies every filter with it). */
export const matchesQuery = (d: Record<string, unknown>, q: RecordsQuery): boolean =>
  d.plugin === q.plugin && d.collection === q.collection && d.projectId === q.projectId && (q.device === undefined || d.device === q.device);

/** Newest first by `createdAt` (then `uid`), at most MAX_RECORDS. */
export function newestFirst<T extends { createdAt?: unknown; uid?: unknown }>(docs: readonly T[], max = MAX_RECORDS): T[] {
  return docs
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(b.uid ?? '').localeCompare(String(a.uid ?? '')))
    .slice(0, max);
}

/**
 * A PocketBase `plugin_records` row as a record: `data` holds the whole record (pb_migrations/1700000009_plugin_records.js,
 * like the board's other collections). A row with the record's fields as columns and the plugin's own object in
 * `data` is read too.
 */
export function pbRowToRecord(row: Record<string, unknown>): PluginRecord | null {
  const d = row.data;
  const whole = isObject(d) && typeof d.uid === 'string' && typeof d.plugin === 'string' && typeof d.collection === 'string' && typeof d.createdAt === 'string';
  const r = whole ? (d as Record<string, unknown>) : row;
  const uid = typeof r.uid === 'string' ? r.uid : typeof row.id === 'string' ? row.id : '';
  if (!uid || typeof r.plugin !== 'string' || typeof r.collection !== 'string') return null;
  const projectId = typeof r.projectId === 'string' ? r.projectId : typeof r.projectKey === 'string' ? r.projectKey : '';
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  return {
    uid,
    plugin: r.plugin,
    collection: r.collection,
    projectId,
    ...(typeof r.device === 'string' && r.device ? { device: r.device } : {}),
    data: whole ? (isObject(r.data) ? r.data : {}) : isObject(d) ? d : {},
    createdAt: str(r.createdAt) || str(row.created),
    updatedAt: str(r.updatedAt) || str(row.updated),
    createdBy: str(r.createdBy),
  };
}
