// lib/peer/publish.ts — what this device publishes to its linked devices: its
// topics (docs/ks-flow-links-spec.md section 4, "Topics"), kept in step with
// the rows it writes to its own store.
//
// - `DeviceRecord`: this device's record (`devices/<self>` in the store, the
//   `device` topic) as ONE document in memory. A patch merges into it; the
//   topic gets the whole document and the store gets the changed fields, from
//   the same merge. A store write that fails is kept and tried again on the
//   next patch or `flush()`.
// - `topicWriter`, `commandStoreWithTopic`, `masterEventsWithTopic`: the
//   daemon's store writers, wrapped so each write also lands in its topic
//   (`cards`, `sessions`, `commands`, `masterEvents`).
// - the pure helpers that turn store rows into a topic's documents (the
//   newest N, the last 60 days, open Briefing items, …).
import type {
  BriefingItemDoc,
  BriefingStore,
  DailyLogDoc,
  DeviceCommandDoc,
  DeviceDoc,
  DeviceStore,
  MasterEventDoc,
  SessionDoc,
  SessionWriter,
} from '../db/types.js';
import { PERSON_DAYS } from '../live-sources.js';
import { type Doc, type TopicDocs, validDocId } from './protocol.js';
import { stableJson, type Topics } from './topics.js';

/** The topics a device publishes (spec section 4). */
export const TOPICS = {
  device: 'device',
  cards: 'cards',
  sessions: 'sessions',
  commands: 'commands',
  backupUnits: 'backupUnits',
  backupRuns: 'backupRuns',
  masterEvents: 'masterEvents',
  settings: 'settings',
  reminders: 'reminders',
  briefingItems: 'briefingItems',
  briefingRuns: 'briefingRuns',
  dailyLogs: 'dailyLogs',
} as const;

/** Published by the master device only; a device that stops being the master empties them. */
export const MASTER_TOPICS = [TOPICS.reminders, TOPICS.briefingItems, TOPICS.briefingRuns, TOPICS.dailyLogs] as const;

/** How many of each a topic holds: the newest. */
export const TOPIC_LIMITS = { backupRuns: 50, masterEvents: 200, briefingRuns: 100 } as const;

const DAY_MS = 86_400_000;

// ── this device's record ─────────────────────────────────────────────────────

/** Fields of the store row that are never in the `device` topic. */
const STORE_ONLY = new Set(['lastSeenAt', 'liveSessionNames', 'forgotten', 'deviceId']);

/** The `device` topic's document: the record without `lastSeenAt` (spec section 4). */
export type DeviceTopicDoc = Omit<Partial<DeviceDoc>, 'lastSeenAt' | 'liveSessionNames' | 'forgotten'> & { deviceId: string };

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

export class DeviceRecord {
  private doc: Record<string, unknown>;
  private pending = new Set<string>();

  constructor(
    private o: {
      self: string;
      topics: Topics;
      /** A merge into this device's store row (`devicesStore.mergeDevice(self, …)`). */
      write: (patch: Partial<DeviceDoc>) => Promise<void>;
    },
  ) {
    this.doc = { deviceId: o.self };
  }

  /** The record as published. */
  get(): DeviceTopicDoc {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(this.doc)) if (!STORE_ONLY.has(k) && v !== undefined) out[k] = v;
    return { ...(out as DeviceTopicDoc), deviceId: this.o.self };
  }

  /** The name this device goes by: the person's, else its default. */
  name(): string {
    const n = typeof this.doc.name === 'string' ? this.doc.name.trim() : '';
    return n || (typeof this.doc.defaultName === 'string' ? this.doc.defaultName : '') || this.o.self;
  }

  /**
   * The store row as read at start: taken as the record, nothing written. A
   * field this run has already set is newer than the row and is kept.
   */
  seed(row: Partial<DeviceDoc> | null): void {
    for (const [k, v] of Object.entries(row ?? {})) {
      if (STORE_ONLY.has(k) || v === undefined || Object.hasOwn(this.doc, k)) continue;
      this.doc[k] = clone(v);
    }
    this.publish();
  }

  /** `name` and `label` as the board wrote them into this device's row: taken, nothing written back. True when one changed. */
  absorb(row: Partial<Pick<DeviceDoc, 'name' | 'label'>> | null): boolean {
    if (!row) return false;
    let changed = false;
    for (const k of ['name', 'label'] as const) {
      if (!(k in row) || row[k] === undefined) continue;
      if (stableJson(this.doc[k] ?? null) === stableJson(row[k] ?? null)) continue;
      this.doc[k] = row[k] ?? null;
      changed = true;
    }
    if (changed) this.publish();
    return changed;
  }

  /**
   * Merge `p` into the record: the topic gets the whole record, the store the
   * changed fields (with `extra`, store-only fields such as `lastSeenAt`, always
   * written). Resolves true when the record changed; rejects when the store
   * write failed (the fields are written again by the next patch or flush).
   */
  async patch(p: Partial<DeviceDoc>, o: { extra?: Partial<DeviceDoc> } = {}): Promise<boolean> {
    let changed = false;
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || STORE_ONLY.has(k)) continue;
      if (Object.hasOwn(this.doc, k) && stableJson(this.doc[k]) === stableJson(v)) continue;
      this.doc[k] = clone(v);
      this.pending.add(k);
      changed = true;
    }
    if (changed) this.publish();
    await this.flush(o.extra);
    return changed;
  }

  /** Write what the store has not got yet (and `extra`). */
  async flush(extra?: Partial<DeviceDoc>): Promise<void> {
    if (!this.pending.size && !extra) return;
    const keys = [...this.pending];
    this.pending.clear();
    const w: Record<string, unknown> = { ...(extra ?? {}) };
    for (const k of keys) w[k] = this.doc[k] ?? null;
    try {
      await this.o.write(w as Partial<DeviceDoc>);
    } catch (e) {
      for (const k of keys) this.pending.add(k);
      throw e;
    }
  }

  /** Fields still waiting for the store. */
  unwritten(): string[] {
    return [...this.pending];
  }

  private publish(): void {
    this.o.topics.set(TOPICS.device, this.o.self, this.get() as unknown as Doc);
  }
}

// ── rows → topic documents ───────────────────────────────────────────────────

/** Rows as a topic's documents, by `id(row)`; rows whose id cannot travel are left out. */
export function byId<T extends object>(rows: readonly T[], id: (r: T) => unknown): TopicDocs {
  const out: TopicDocs = {};
  for (const r of rows) {
    const k = id(r);
    if (validDocId(k)) out[k] = r as unknown as Doc;
  }
  return out;
}

/** The newest `n` rows by `time` (ISO strings sort as times; rows without one last). */
export function newest<T>(rows: readonly T[], n: number, time: (r: T) => unknown): T[] {
  const t = (r: T): string => (typeof time(r) === 'string' ? (time(r) as string) : '');
  return [...rows].sort((a, b) => t(b).localeCompare(t(a))).slice(0, n);
}

/** The `briefingItems` topic: every open item, and the ones archived in the last 60 days. */
export function briefingItemDocs(items: readonly BriefingItemDoc[], now: number): TopicDocs {
  const cutoff = new Date(now - PERSON_DAYS * DAY_MS).toISOString();
  return byId(
    items.filter((i) => i.status === 'open' || (typeof i.archivedAt === 'string' && i.archivedAt >= cutoff)),
    (i) => i.uid,
  );
}

/** The `dailyLogs` topic: the last 60 days. */
export function dailyLogDocs(logs: readonly DailyLogDoc[], now: number): TopicDocs {
  const cutoff = new Date(now - PERSON_DAYS * DAY_MS).toISOString().slice(0, 10);
  return byId(
    logs.filter((l) => typeof l.date === 'string' && l.date >= cutoff),
    (l) => l.uid,
  );
}

/** The `sessions` topic: this device's sessions in the project. */
export function sessionDocs(sessions: readonly SessionDoc[]): TopicDocs {
  return byId(
    sessions.filter((s) => s.inProject),
    (s) => s.sessionId,
  );
}

/** Keep only the newest `n` documents of a topic (by `time` of each document). */
export function trimTopic(topics: Topics, topic: string, n: number, time: (doc: Doc) => unknown): void {
  const docs = topics.docs(topic);
  const ids = Object.keys(docs);
  if (ids.length <= n) return;
  const keep = new Set(newest(ids, n, (id) => time(docs[id])));
  for (const id of ids) if (!keep.has(id)) topics.delete(topic, id);
}

// ── the store writers, with their topics ─────────────────────────────────────

/**
 * The daemon's SessionWriter, each write of its own rows also landing in its
 * topic: a card in `cards`, a session in `sessions` (only `inProject` ones),
 * an archived session's flag. The topic is written first: it holds what this
 * device computed, whether or not the store write is through yet (offline it
 * waits in the outbox).
 */
export function topicWriter(writer: SessionWriter, topics: Topics): SessionWriter {
  const session = (doc: SessionDoc): void => {
    if (!validDocId(doc.sessionId)) return;
    if (doc.inProject) topics.set(TOPICS.sessions, doc.sessionId, doc as unknown as Doc);
    else topics.delete(TOPICS.sessions, doc.sessionId);
  };
  return {
    upsertSession(projectId, doc) {
      session(doc);
      return writer.upsertSession(projectId, doc);
    },
    upsertMany(projectId, docs) {
      for (const d of docs) session(d);
      return writer.upsertMany(projectId, docs);
    },
    upsertWorkUnit(projectId, doc) {
      if (validDocId(doc.unitId)) topics.set(TOPICS.cards, doc.unitId, doc as unknown as Doc);
      return writer.upsertWorkUnit(projectId, doc);
    },
    markArchived(projectId, id) {
      const cur = topics.get(TOPICS.sessions, id);
      if (cur && cur.archived !== true) topics.set(TOPICS.sessions, id, { ...cur, archived: true });
      return writer.markArchived(projectId, id);
    },
    deleteSession(projectId, sessionId) {
      topics.delete(TOPICS.sessions, sessionId);
      return writer.deleteSession(projectId, sessionId);
    },
    getReminders: (projectId) => writer.getReminders(projectId),
    getReminder: (projectId, uid) => writer.getReminder(projectId, uid),
    upsertReminder: (projectId, doc) => writer.upsertReminder(projectId, doc),
    deleteReminder: (projectId, uid) => writer.deleteReminder(projectId, uid),
    ...(writer.close ? { close: () => writer.close!() } : {}),
  };
}

export type CommandStore = Pick<DeviceStore, 'getDeviceCommands' | 'getDeviceCommand' | 'addDeviceCommandOnce' | 'updateDeviceCommand' | 'claimDeviceCommand' | 'deleteDeviceCommand'>;

/**
 * The device store's command methods, each write also landing in the
 * `commands` topic once the store took it, so the asking device sees the
 * command go from queued to its outcome. A read replaces the topic with what
 * the store holds.
 */
export function commandStoreWithTopic(store: CommandStore, topics: Topics): CommandStore {
  const merge = (uid: string, patch: Partial<DeviceCommandDoc>): void => {
    const cur = topics.get(TOPICS.commands, uid);
    if (cur) topics.set(TOPICS.commands, uid, { ...cur, ...(JSON.parse(JSON.stringify(patch)) as Doc) });
  };
  return {
    async getDeviceCommands(self) {
      const list = await store.getDeviceCommands(self);
      topics.replace(
        TOPICS.commands,
        byId(
          list.filter((c) => c.to === self),
          (c) => c.uid,
        ),
      );
      return list;
    },
    getDeviceCommand: (self, uid) => store.getDeviceCommand(self, uid),
    async addDeviceCommandOnce(doc) {
      const added = await store.addDeviceCommandOnce(doc);
      if (added && validDocId(doc.uid)) topics.set(TOPICS.commands, doc.uid, doc as unknown as Doc);
      return added;
    },
    async updateDeviceCommand(uid, patch) {
      await store.updateDeviceCommand(uid, patch);
      merge(uid, patch);
    },
    async claimDeviceCommand(uid, startedAt) {
      const ok = await store.claimDeviceCommand(uid, startedAt);
      if (ok) merge(uid, { status: 'running', startedAt });
      return ok;
    },
    async deleteDeviceCommand(uid) {
      await store.deleteDeviceCommand(uid);
      topics.delete(TOPICS.commands, uid);
    },
  };
}

/** `upsertMasterEvent`, also into the `masterEvents` topic (its newest 200). */
export function masterEventsWithTopic<S extends Pick<BriefingStore, 'upsertMasterEvent'>>(store: S, topics: Topics): Pick<BriefingStore, 'upsertMasterEvent'> {
  return {
    async upsertMasterEvent(projectId: string, doc: MasterEventDoc) {
      if (validDocId(doc.uid)) {
        topics.set(TOPICS.masterEvents, doc.uid, doc as unknown as Doc);
        trimTopic(topics, TOPICS.masterEvents, TOPIC_LIMITS.masterEvents, (d) => d.at);
      }
      await store.upsertMasterEvent(projectId, doc);
    },
  };
}
