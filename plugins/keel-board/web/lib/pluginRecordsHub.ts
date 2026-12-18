'use client';
// lib/pluginRecordsHub.ts — the live records of a plugin's board page (lib/pluginRecords.ts), over the
// same two backends as the board's own hooks:
//   Firestore   the board server's stream (app/api/store/live, scope pluginRecords). A tab has ONE stream,
//               so the page's hooks share one registration: every query a mounted hook asks for goes
//               into one `records` parameter, and the stream reopens when the set changes.
//   PocketBase  the browser reads the local PocketBase directly (collection plugin_records): a load and a
//               reload on every change, each hook with its own listener (removed with the function
//               subscribe() returns: collection.unsubscribe() would drop the page's other hooks').
import { openLive, type LiveHandle } from './liveStore';
import { getPb } from './pocketbase';
import { MAX_RECORDS, newestFirst, pbRowToRecord, queryKey, recordsParam, type PluginRecord, type RecordsQuery } from './pluginRecords';
import type { BoardConfig } from './types';

export type RecordsListener = (records: PluginRecord[]) => void;

interface Sub {
  q: RecordsQuery;
  listeners: Set<RecordsListener>;
  last: PluginRecord[] | null;
}

const subs = new Map<string, Sub>();
/** The queries the open stream carries, in the order of its `r<i>` keys. */
let order: string[] = [];
let handle: LiveHandle | null = null;
let reopenQueued = false;

function reopen(): void {
  handle?.close();
  handle = null;
  order = [...subs.keys()];
  if (order.length === 0) return;
  const qs = order.map((k) => subs.get(k)!.q);
  const keys = order;
  handle = openLive(
    'pluginRecords',
    {
      onSnap: (key, docs) => {
        const sub = subs.get(keys[Number(key.slice(1))]);
        if (!sub) return;
        sub.last = newestFirst(docs as PluginRecord[], MAX_RECORDS);
        sub.listeners.forEach((l) => l(sub.last!));
      },
    },
    `records=${encodeURIComponent(recordsParam(qs))}`,
  );
}

/** Hooks mounting in the same tick reopen the stream once. */
function scheduleReopen(): void {
  if (reopenQueued) return;
  reopenQueued = true;
  queueMicrotask(() => {
    reopenQueued = false;
    reopen();
  });
}

function subscribeFirestore(q: RecordsQuery, listener: RecordsListener): () => void {
  const key = queryKey(q);
  let sub = subs.get(key);
  if (!sub) {
    sub = { q, listeners: new Set(), last: null };
    subs.set(key, sub);
    scheduleReopen();
  } else if (sub.last) listener(sub.last);
  sub.listeners.add(listener);
  return () => {
    const s = subs.get(key);
    if (!s) return;
    s.listeners.delete(listener);
    if (s.listeners.size === 0) {
      subs.delete(key);
      scheduleReopen();
    }
  };
}

function subscribePocketbase(cfg: BoardConfig, q: RecordsQuery, listener: RecordsListener): () => void {
  const pb = getPb(cfg);
  let cancelled = false;
  let unsubscribe: (() => Promise<void>) | undefined;
  const load = async (): Promise<void> => {
    // The columns of pb_migrations/1700000009_plugin_records.js: `coll` is the record's `collection` (PocketBase
    // keeps that word), `projectKey` its project; the whole record is in `data`.
    const filter = pb.filter(
      `plugin={:plugin} && coll={:collection} && projectKey={:projectId}${q.device !== undefined ? ' && device={:device}' : ''}`,
      { ...q },
    );
    const rows = await pb
      .collection('plugin_records')
      .getFullList({ filter })
      .then((rs) => rs.map((r) => pbRowToRecord(r as unknown as Record<string, unknown>)).filter((r): r is PluginRecord => r !== null))
      .catch(() => [] as PluginRecord[]); // collection missing until the migration runs
    if (!cancelled) listener(newestFirst(rows, MAX_RECORDS));
  };
  void load();
  pb.collection('plugin_records')
    .subscribe('*', () => void load())
    .then((fn) => {
      unsubscribe = fn;
      if (cancelled) void fn();
    })
    .catch(() => {});
  return () => {
    cancelled = true;
    void unsubscribe?.();
  };
}

/** Follow one query; the listener gets the whole list (newest first) now and on every change. Returns the stop function. */
export function subscribeRecords(cfg: BoardConfig, q: RecordsQuery, listener: RecordsListener): () => void {
  return cfg.dbProvider === 'pocketbase' ? subscribePocketbase(cfg, q, listener) : subscribeFirestore(q, listener);
}
