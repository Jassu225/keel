'use client';
// lib/pluginRecordsHub.ts — the live records of a plugin's board page (lib/pluginRecords.ts), over the
// board server's stream (app/api/store/live, scope pluginRecords). A tab has ONE stream, so the page's
// hooks share one registration: every query a mounted hook asks for goes into one `records` parameter,
// and the stream reopens when the set changes.
import { openLive, type LiveHandle } from './liveStore';
import { MAX_RECORDS, newestFirst, queryKey, recordsParam, type PluginRecord, type RecordsQuery } from './pluginRecords';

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

/** Follow one query; the listener gets the whole list (newest first) now and on every change. Returns the stop function. */
export function subscribeRecords(q: RecordsQuery, listener: RecordsListener): () => void {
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
