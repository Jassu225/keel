// lib/peer/topics.ts — a device's topics: what its door hands to linked
// devices, and how a follower applies it.
//
// The daemon keeps one Topics and writes into it whenever something of its own
// changes. A write that changes nothing sends nothing (documents are compared
// as JSON), so the daemon can hand over a whole list as often as it likes.
import { type Doc, type Patch, type Snapshot, type TopicDocs, validDocId, validTopicName } from './protocol.js';

/** Stable JSON: keys sorted, so two equal documents always compare equal. */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(val as Record<string, unknown>).sort()) out[k] = (val as Record<string, unknown>)[k];
      return out;
    }
    return val;
  });
}

function check(topic: string, id: string): void {
  if (!validTopicName(topic)) throw new Error(`not a topic name: ${JSON.stringify(topic)}`);
  if (!validDocId(id)) throw new Error(`not a document id: ${JSON.stringify(id)}`);
}

function plain(doc: Doc): Doc {
  return JSON.parse(JSON.stringify(doc)) as Doc;
}

export class Topics {
  private state = new Map<string, Map<string, { doc: Doc; json: string }>>();
  private subs = new Set<(p: Patch) => void>();

  private topic(name: string): Map<string, { doc: Doc; json: string }> {
    let t = this.state.get(name);
    if (!t) this.state.set(name, (t = new Map()));
    return t;
  }

  private emit(p: Patch): void {
    for (const fn of this.subs) {
      try {
        fn(p);
      } catch {
        /* one follower's failure is its own */
      }
    }
  }

  /** Write one document; false when it was already the same. Throws on a topic name or id that cannot travel. */
  set(topic: string, id: string, doc: Doc): boolean {
    check(topic, id);
    const clean = plain(doc);
    const json = stableJson(clean);
    const t = this.topic(topic);
    if (t.get(id)?.json === json) return false;
    t.set(id, { doc: clean, json });
    this.emit({ topic, set: { [id]: clean } });
    return true;
  }

  delete(topic: string, id: string): boolean {
    if (!this.state.get(topic)?.delete(id)) return false;
    this.emit({ topic, del: [id] });
    return true;
  }

  /** Make a topic hold exactly `docs`: one patch with what changed, or none. */
  replace(topic: string, docs: TopicDocs): Patch | null {
    for (const id of Object.keys(docs)) check(topic, id);
    const t = this.topic(topic);
    const set: TopicDocs = {};
    const del: string[] = [];
    for (const [id, doc] of Object.entries(docs)) {
      const clean = plain(doc);
      const json = stableJson(clean);
      if (t.get(id)?.json === json) continue;
      t.set(id, { doc: clean, json });
      set[id] = clean;
    }
    for (const id of [...t.keys()]) {
      if (Object.prototype.hasOwnProperty.call(docs, id)) continue;
      t.delete(id);
      del.push(id);
    }
    if (!Object.keys(set).length && !del.length) return null;
    const patch: Patch = { topic, ...(Object.keys(set).length ? { set } : {}), ...(del.length ? { del } : {}) };
    this.emit(patch);
    return patch;
  }

  get(topic: string, id: string): Doc | null {
    return this.state.get(topic)?.get(id)?.doc ?? null;
  }

  docs(topic: string): TopicDocs {
    const out: TopicDocs = {};
    for (const [id, v] of this.state.get(topic) ?? []) out[id] = v.doc;
    return out;
  }

  snapshot(): Snapshot {
    const topics: Record<string, TopicDocs> = {};
    for (const name of this.state.keys()) topics[name] = this.docs(name);
    return { topics };
  }

  /** Every change from now on. Returns the way to stop. */
  subscribe(fn: (p: Patch) => void): () => void {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function cleanDocs(v: unknown): TopicDocs {
  const out: TopicDocs = {};
  if (!isObject(v)) return out;
  for (const [id, doc] of Object.entries(v)) if (validDocId(id) && isObject(doc)) out[id] = doc;
  return out;
}

/**
 * What a follower keeps of a snapshot that came over the wire: only well-formed
 * topics (names that can be file names) and documents (objects, plain ids).
 * Anything else is dropped, never thrown on: the sender is another device.
 */
export function cleanSnapshot(v: unknown): Snapshot {
  const out: Snapshot = { topics: {} };
  const topics = isObject(v) ? v.topics : undefined;
  if (!isObject(topics)) return out;
  for (const [name, docs] of Object.entries(topics)) if (validTopicName(name)) out.topics[name] = cleanDocs(docs);
  return out;
}

/** The same for one patch; null when it is not one. */
export function cleanPatch(v: unknown): Patch | null {
  if (!isObject(v) || !validTopicName(v.topic)) return null;
  const patch: Patch = { topic: v.topic };
  if (isObject(v.set)) patch.set = cleanDocs(v.set);
  if (Array.isArray(v.del)) patch.del = v.del.filter(validDocId);
  return patch;
}

/** A follower's copy after one change. Changes `snap` in place. Expects a patch from `cleanPatch`. */
export function applyPatch(snap: Snapshot, patch: Patch): void {
  if (!patch || !validTopicName(patch.topic)) return;
  const t = (snap.topics[patch.topic] ??= {});
  for (const [id, doc] of Object.entries(patch.set ?? {})) if (validDocId(id)) t[id] = doc;
  for (const id of patch.del ?? []) delete t[id];
}

export function emptySnapshot(): Snapshot {
  return { topics: {} };
}
