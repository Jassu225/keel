// lib/briefing/notes-to-desk.ts — the one-off move of the old Notes onto Desk
// (scripts/one-off/notes-to-desk.ts; docs/desk-plan.md item 15). Pure: note rows
// in, briefing items out. Add-only: a note whose item uid the store already has
// is left alone, so a second run adds nothing.
//
//   Slack note   (section 'slack', sourceUrl a Slack permalink)  → one item per
//                thread, key slack:<ch>:<ts>; a second note on the same thread
//                becomes evidence on the first
//   plain note                                                   → typed item, key typed:<note uid>
//   with a dueAt → kind 'ask', dueSetByYou; without → kind 'fyi' (Worth knowing)
//   done         → archived, resolution 'done'
//   skipped      personal, Trash (cleared), section 'linear'
import type { BriefingItemDoc, ReminderDoc, SlackRef } from '../db/types.js';
import { clockStartFor, dueFor } from './escalation.js';
import { groupKeyOf, itemUid, parseSlackUrl } from './keys.js';

export type SkipReason = 'personal' | 'trash' | 'linear' | 'exists' | 'merged-into-thread';

export interface NotesToDesk {
  /** Items to create, oldest note first. */
  create: BriefingItemDoc[];
  skipped: { uid: string; reason: SkipReason }[];
  /** Evidence lines to add to items already in the store: write `evidence` whole (existing + add). */
  evidenceOps: { uid: string; evidence: BriefingItemDoc['evidence'] }[];
}

/** What the script reads of a stored briefing item. */
export interface ExistingItem {
  uid: string;
  groupKey?: string;
  evidence?: BriefingItemDoc['evidence'];
  status?: string;
}

const TITLE_MAX = 120;

/** First line (trimmed, at most 120 characters) and the rest. */
export function splitText(text: string): { title: string; why: string } {
  const t = text.trim();
  const nl = t.indexOf('\n');
  const first = (nl < 0 ? t : t.slice(0, nl)).trim();
  const rest = nl < 0 ? '' : t.slice(nl + 1).trim();
  if (first.length <= TITLE_MAX) return { title: first || 'Note', why: rest };
  // Too long for a title: cut at 119 and keep the whole first line in `why`.
  return { title: `${first.slice(0, TITLE_MAX - 1).trimEnd()}…`, why: [first, rest].filter(Boolean).join('\n') };
}

/** The thread root's permalink for a reply's message link (null when the note is on a root). */
function threadUrlOf(messageUrl: string, threadTs: string | null): string | null {
  if (!threadTs) return null;
  try {
    const u = new URL(messageUrl);
    u.pathname = u.pathname.replace(/\/p\d{16}\/?$/, `/p${threadTs.replace('.', '')}`);
    u.search = '';
    return u.toString();
  } catch {
    return null;
  }
}

function iso(v: string | undefined, fallback: string): string {
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : fallback;
}

export function notesToDesk(input: {
  reminders: ReminderDoc[];
  existingUids?: ReadonlySet<string>;
  existingItems?: ExistingItem[];
  now: Date;
  projectId: string;
}): NotesToDesk {
  const nowIso = input.now.toISOString();
  const skipped: NotesToDesk['skipped'] = [];
  const create: BriefingItemDoc[] = [];
  const existingUids = new Set<string>([...(input.existingUids ?? []), ...(input.existingItems ?? []).map((i) => i.uid)]);
  const storeByGroup = new Map<string, ExistingItem>();
  for (const i of input.existingItems ?? []) if (i.groupKey && !storeByGroup.has(i.groupKey)) storeByGroup.set(i.groupKey, i);
  const evOps = new Map<string, { uid: string; base: number; evidence: BriefingItemDoc['evidence'] }>();
  const bySlackGroup = new Map<string, BriefingItemDoc>();
  const notes = input.reminders
    .filter((r) => r.kind === 'note')
    .sort((a, b) => iso(a.createdAt, '').localeCompare(iso(b.createdAt, '')) || a.uid.localeCompare(b.uid));

  for (const n of notes) {
    if (n.workType === 'personal') {
      skipped.push({ uid: n.uid, reason: 'personal' });
      continue;
    }
    if (n.cleared === true) {
      skipped.push({ uid: n.uid, reason: 'trash' });
      continue;
    }
    if (n.section === 'linear') {
      skipped.push({ uid: n.uid, reason: 'linear' });
      continue;
    }
    const createdAt = iso(n.createdAt, nowIso);
    const text = n.text ?? '';
    const slack = n.section === 'slack' && n.sourceUrl ? parseSlackUrl(n.sourceUrl) : null;
    const { title, why } = splitText(text);

    let key: string;
    let groupKey: string;
    let source: SlackRef | undefined;
    let receivedAt = createdAt;
    if (slack && n.sourceUrl) {
      key = `slack:${slack.channel}:${slack.ts}`;
      groupKey = groupKeyOf({ channel: slack.channel, ts: slack.ts, threadTs: slack.threadTs });
      const sentAt = iso(n.sourceDate, createdAt);
      receivedAt = sentAt;
      source = {
        channel: slack.channel,
        channelName: null,
        ts: slack.ts,
        threadTs: slack.threadTs,
        messageUrl: n.sourceUrl,
        threadUrl: threadUrlOf(n.sourceUrl, slack.threadTs),
        from: { id: '', name: '' }, // the note never kept the sender
        text,
        sentAt,
      };
    } else {
      key = `typed:${n.uid}`;
      groupKey = key;
    }
    const uid = itemUid(key);

    if (existingUids.has(uid)) {
      skipped.push({ uid: n.uid, reason: 'exists' });
      continue;
    }
    const stored = slack ? storeByGroup.get(groupKey) : undefined;
    if (stored) {
      // The thread already has a card in the store: this note rides on it as one evidence line.
      const line = { at: createdAt, text: text.trim() || 'Note', ...(n.sourceUrl ? { url: n.sourceUrl } : {}) };
      let op = evOps.get(stored.uid);
      if (!op) {
        op = { uid: stored.uid, base: (stored.evidence ?? []).length, evidence: [...(stored.evidence ?? [])] };
        evOps.set(stored.uid, op);
      }
      if (!op.evidence.some((e) => e.url === line.url && e.text === line.text)) op.evidence.push(line);
      skipped.push({ uid: n.uid, reason: 'merged-into-thread' });
      continue;
    }
    const sibling = slack ? bySlackGroup.get(groupKey) : undefined;
    if (sibling) {
      // One card per thread: this note's text and link ride on the first one.
      sibling.evidence.push({ at: createdAt, text: text.trim() || 'Note', ...(n.sourceUrl ? { url: n.sourceUrl } : {}) });
      skipped.push({ uid: n.uid, reason: 'merged-into-thread' });
      continue;
    }

    const dated = typeof n.dueAt === 'string' && Number.isFinite(Date.parse(n.dueAt));
    let clockStart: string;
    let dueAt: string;
    if (dated) {
      // The clock runs from when it was put on the list, not from an old message's date.
      clockStart = clockStartFor(new Date(createdAt)).toISOString();
      dueAt = new Date(n.dueAt as string).toISOString();
    } else {
      const d = dueFor({ rule: 'manual', receivedAt: new Date(receivedAt) });
      clockStart = d.clockStart.toISOString();
      dueAt = d.dueAt.toISOString();
    }
    const done = n.done === true;
    const doc: BriefingItemDoc = {
      uid,
      key,
      groupKey,
      projectId: input.projectId,
      kind: dated ? 'ask' : 'fyi',
      title,
      why,
      ...(source ? { source } : {}),
      receivedAt,
      clockStart,
      dueAt,
      dueRule: 'manual',
      dueSetByYou: dated,
      dueHistory: [],
      pushedCount: 0,
      fyiCap: !dated,
      quick: false,
      unit: null,
      links: !slack && n.section === 'slack' && n.sourceUrl ? [{ label: 'Slack', url: n.sourceUrl }] : [],
      evidence: [],
      linkedTo: null,
      status: done ? 'archived' : 'open',
      archivedAt: done ? nowIso : null,
      resolution: done ? 'done' : null,
      archiveNote: null,
      createdBy: 'you',
      runId: null,
      createdAt,
      updatedAt: nowIso,
    };
    create.push(doc);
    if (slack) bySlackGroup.set(groupKey, doc);
  }
  // Only ops that add a line.
  const evidenceOps = [...evOps.values()].filter((o) => o.evidence.length > o.base).map((o) => ({ uid: o.uid, evidence: o.evidence }));
  return { create, skipped, evidenceOps };
}

/** Briefing item rows (uid + projectId) that have no `projectId`: the ones to tag. */
export function untagged(rows: { id: string; data: Record<string, unknown> }[]): string[] {
  return rows.filter((r) => !(typeof r.data.projectId === 'string' && r.data.projectId)).map((r) => r.id);
}
