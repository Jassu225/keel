// lib/desk.ts — the Desk page's rules, pure and dependency-free (the browser,
// the /api/desk routes and the tests all use it). Desk is the Briefing page
// turned per project: every entry is a Briefing item, from Slack or a Grain
// call (it has a `source`) or typed by the person (it has none).
import { dueFor } from './briefing-escalation';
import type { BriefingItemDoc, ProjectDoc, SlackRef } from './types';

// ── which items, which tag, where Briefing applies ──────────────────────────

/** Desk's items of the selected project. An item with no `projectId` shows nowhere; with no project selected, none. */
export function itemsOfProject<T extends { projectId?: string | null }>(items: readonly T[], projectId: string | null): T[] {
  return projectId ? items.filter((i) => !!i.projectId && i.projectId === projectId) : [];
}

export type ItemTag = 'Slack' | 'Grain' | 'Typed';

/** The card's tag comes from the data: a `source` is Slack, or Grain by its `kind`; none is Typed. */
export const tagOf = (item: Pick<BriefingItemDoc, 'source'>): ItemTag =>
  !item.source ? 'Typed' : item.source.kind === 'grain' ? 'Grain' : 'Slack';

export const isTyped = (item: Pick<BriefingItemDoc, 'source'>): boolean => !item.source;

/** The project's profile names Slack as a source. */
export const usesSlack = (project: Pick<ProjectDoc, 'sources'> | null | undefined): boolean => !!project?.sources?.includes('slack');

/** Briefing (the Slack pass and pasting Slack links) applies to a project when Settings → Briefing is on AND the project uses Slack. */
export const briefingApplies = (enabled: boolean, project: Pick<ProjectDoc, 'sources'> | null | undefined): boolean =>
  enabled && usesSlack(project);

// ── what Briefing reads (twin of src/lib/briefing/sources.ts) ───────────────

/** The sources the briefing skill can read, in the order it reads them. */
export const BRIEFING_SOURCES = ['slack', 'grain'] as const;
export type BriefingSource = (typeof BRIEFING_SOURCES)[number];

/** "Read from" when a project never saved it. */
export const DEFAULT_READ_FROM: BriefingSource[] = ['slack'];

/** A saved "Read from" list, cleaned: known sources only, each once, in reading order. Not a list: null (never saved). */
export function parseReadFrom(v: unknown): BriefingSource[] | null {
  if (!Array.isArray(v)) return null;
  return BRIEFING_SOURCES.filter((s) => v.includes(s));
}

/** What a run reads: "Read from" (or the default) that the project's profile also names. */
export function briefingReads(readFrom: readonly string[] | null | undefined, profileSources: readonly string[] | null | undefined): BriefingSource[] {
  const want = readFrom ?? DEFAULT_READ_FROM;
  const named = profileSources ?? [];
  return BRIEFING_SOURCES.filter((s) => want.includes(s) && named.includes(s));
}

/**
 * Briefing runs for a project's master when Settings → Briefing is on AND it
 * has something to read: a source checked under "Read from" (Slack when never
 * saved) that the project's profile names too (`projects/<id>.sources`).
 * Wider than briefingApplies, which is about Slack links on Desk.
 */
export const masterBriefingApplies = (
  enabled: boolean,
  project: Pick<ProjectDoc, 'sources'> | null | undefined,
  readFrom?: readonly string[] | null,
): boolean => enabled && briefingReads(readFrom, project?.sources).length > 0;

// ── Desk references (twin of src/lib/briefing/refs.ts) ──────────────────────

const DESK_REF = /^([A-Za-z0-9]{1,4})-[Dd](\d+)(?:\.(\d+))?$/;

/** A Desk reference: a card (`KS-D7`, item null) or an item (`KS-D7.2`); null for anything else. */
export function parseDeskRef(text: string): { prefix: string; card: number; item: number | null } | null {
  const m = DESK_REF.exec(text.trim());
  if (!m) return null;
  const card = Number(m[2]);
  const item = m[3] === undefined ? null : Number(m[3]);
  if (card < 1 || (item !== null && item < 1)) return null;
  return { prefix: m[1].toUpperCase(), card, item };
}

/** A written item's references from its card as a transaction read it (twin of src/lib/briefing/refs.ts refsInCard, without remembered ones). `nextCard` is called only for a card with no number yet. */
export function refsInCard(members: readonly BriefingItemDoc[], nextCard: () => string): { ref: string; groupRef: string } {
  const groupRef = members.find((m) => m.groupRef && parseDeskRef(m.groupRef)?.item === null)?.groupRef ?? nextCard();
  let top = 0;
  for (const m of members) if (m.groupRef === groupRef) top = Math.max(top, (m.ref ? parseDeskRef(m.ref)?.item : null) ?? 0);
  return { ref: `${groupRef}.${top + 1}`, groupRef };
}

/**
 * PocketBase only (Firestore: refsInCard, in a transaction). A new item's references when the board writes it: its card's (an item of the
 * card, `members`, has one), else a new card from `newCard`; the index one past
 * the card's highest. Null when no card number can be had now.
 */
export async function refsForNewItem(
  members: readonly BriefingItemDoc[],
  newCard: () => Promise<string | null>,
): Promise<{ ref: string; groupRef: string } | null> {
  let groupRef: string | null = members.find((m) => m.groupRef && parseDeskRef(m.groupRef)?.item === null)?.groupRef ?? null;
  if (!groupRef) groupRef = await newCard().catch(() => null);
  if (!groupRef) return null;
  let top = 0;
  for (const m of members) if (m.groupRef === groupRef) top = Math.max(top, (m.ref ? parseDeskRef(m.ref)?.item : null) ?? 0);
  return { ref: `${groupRef}.${top + 1}`, groupRef };
}

// ── ids (twin of src/lib/briefing/keys.ts) ──────────────────────────────────

/** `key` with every character outside [A-Za-z0-9_-] replaced by `_`. */
export const itemUid = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, '_');

export const typedKey = (uuid: string): string => `typed:${uuid}`;
export const slackKey = (channel: string, ts: string): string => `slack:${channel}:${ts}`;
export const slackGroupKey = (channel: string, ts: string, threadTs?: string | null): string => `slack:${channel}:${threadTs ?? ts}`;

// ── text and due ────────────────────────────────────────────────────────────

export const TITLE_MAX = 120;

/** Typed text: the first line is the title (at most 120 chars), the rest is the why. */
export function splitText(text: string): { title: string; why: string } {
  const t = text.trim();
  const nl = t.indexOf('\n');
  const first = (nl < 0 ? t : t.slice(0, nl)).trim();
  const rest = nl < 0 ? '' : t.slice(nl + 1).trim();
  if (first.length <= TITLE_MAX) return { title: first, why: rest };
  // Too long for a title: cut at 120 and keep the whole of it in the why.
  return { title: `${first.slice(0, TITLE_MAX - 1).trimEnd()}…`, why: [first, rest].filter(Boolean).join('\n') };
}

/**
 * A due time from an absolute ISO string OR a relative "30m" / "2h" / "1d".
 * undefined when neither is supplied, null when supplied but invalid.
 */
export function resolveDueAt(body: { dueAt?: unknown; relative?: unknown }, now: Date): string | null | undefined {
  if (typeof body.dueAt === 'string' && body.dueAt) {
    const t = Date.parse(body.dueAt);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  if (typeof body.relative === 'string' && body.relative.trim()) {
    const m = body.relative.trim().match(/^(\d+)\s*([mhd])$/i);
    if (!m) return null;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const ms = unit === 'm' ? n * 60_000 : unit === 'h' ? n * 3_600_000 : n * 86_400_000;
    return new Date(now.getTime() + ms).toISOString();
  }
  return undefined;
}

// ── building items ──────────────────────────────────────────────────────────

/** The fields every new item shares. */
function baseItem(projectId: string, key: string, groupKey: string, now: Date): Pick<
  BriefingItemDoc,
  | 'uid' | 'key' | 'groupKey' | 'projectId' | 'receivedAt' | 'dueRule' | 'dueHistory' | 'pushedCount' | 'quick' | 'unit'
  | 'links' | 'evidence' | 'linkedTo' | 'status' | 'archivedAt' | 'resolution' | 'archiveNote' | 'createdBy' | 'runId'
  | 'createdAt' | 'updatedAt'
> {
  const at = now.toISOString();
  return {
    uid: itemUid(key),
    key,
    groupKey,
    projectId,
    receivedAt: at,
    dueRule: 'manual',
    dueHistory: [],
    pushedCount: 0,
    quick: false,
    unit: null,
    links: [],
    evidence: [],
    linkedTo: null,
    status: 'open',
    archivedAt: null,
    resolution: null,
    archiveNote: null,
    createdBy: 'you',
    runId: null,
    createdAt: at,
    updatedAt: at,
  };
}

/**
 * A typed item. With a due time it is an `ask` (dueSetByYou); without one it is
 * an `fyi` (it sits in Worth knowing and never passes warm), due by the manual
 * rule's window.
 */
export function buildTypedItem(input: { projectId: string; text: string; dueAt?: string; uuid: string; now: Date }): BriefingItemDoc {
  const { title, why } = splitText(input.text);
  const key = typedKey(input.uuid);
  const base = baseItem(input.projectId, key, key, input.now);
  if (input.dueAt) {
    return {
      ...base,
      kind: 'ask',
      title,
      why,
      clockStart: base.receivedAt,
      dueAt: input.dueAt,
      dueSetByYou: true,
      fyiCap: false,
    };
  }
  const w = dueFor({ rule: 'manual', receivedAt: input.now });
  return {
    ...base,
    kind: 'fyi',
    title,
    why,
    clockStart: w.clockStart.toISOString(),
    dueAt: w.dueAt.toISOString(),
    dueSetByYou: false,
    fyiCap: true,
  };
}

/** What a typed item's edit changes: its title and why (the due goes through /api/briefing/due). */
export function applyTypedText(item: BriefingItemDoc, text: string, now: Date): BriefingItemDoc {
  const { title, why } = splitText(text);
  return { ...item, title, why, updatedAt: now.toISOString() };
}

// ── Slack links ─────────────────────────────────────────────────────────────

export interface ParsedLink {
  channel: string;
  ts: string;
  threadTs?: string;
}

/**
 * Channel + ts (+ the thread's parent) out of a Slack archive permalink:
 * `https://<team>.slack.com/archives/<CHANNEL>/p<TS16>[?thread_ts=<parent>]`,
 * p1700000000123456 → ts 1700000000.123456 (the dot 6 from the end).
 */
export function parseSlackLink(raw: string): ParsedLink | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const m = u.pathname.match(/\/archives\/([A-Z0-9]+)\/p(\d{6,})/i);
  if (!m) return null;
  const digits = m[2];
  const ts = `${digits.slice(0, -6)}.${digits.slice(-6)}`;
  const threadTs = u.searchParams.get('thread_ts') || undefined;
  return { channel: m[1], ts, threadTs };
}

/** The message as fetched from Slack. */
export interface FetchedMessage {
  ts: string;
  text: string;
  userId: string;
  userName: string | null;
  channelName: string | null;
}

/** The evidence's short text. */
export const shortText = (s: string, max = 200): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

export type SlackDecision =
  | { kind: 'evidence'; item: BriefingItemDoc }
  | { kind: 'exists'; item: BriefingItemDoc }
  | { kind: 'create' }
  | { kind: 'archived'; item: BriefingItemDoc }
  | { kind: 'elsewhere'; item: BriefingItemDoc };

/**
 * A pasted Slack link in a project: if an open item of that thread (same groupKey)
 * exists there, the link is added to it as evidence; else a card is made. A message
 * whose own item was archived is refused (a second write would overwrite the archive), and
 * so is one whose item (same uid) is already another project's.
 */
export function decideSlack(
  existing: readonly BriefingItemDoc[],
  projectId: string,
  link: ParsedLink,
  /** The pasted message's own item (read by uid), whatever its thread. */
  ownItem?: BriefingItemDoc | null,
): SlackDecision {
  const groupKey = slackGroupKey(link.channel, link.ts, link.threadTs);
  const uid = itemUid(slackKey(link.channel, link.ts));
  const own = ownItem ?? existing.find((i) => i.uid === uid) ?? null;
  // The same message, already open in this project: nothing to add (a re-paste).
  if (own && own.uid === uid && own.projectId === projectId && own.status === 'open') return { kind: 'exists', item: own };
  const inGroup = existing.filter((i) => i.projectId === projectId && i.groupKey === groupKey);
  const open = inGroup.filter((i) => i.status === 'open');
  if (open.length > 0) return { kind: 'evidence', item: open.find((i) => i.uid === uid) ?? open[0] };
  const same = own;
  if (same) return { kind: same.projectId === projectId ? 'archived' : 'elsewhere', item: same };
  return { kind: 'create' };
}

/** A Slack link's evidence appended to an open item. */
export function addEvidence(item: BriefingItemDoc, msg: { text: string; url: string }, now: Date): BriefingItemDoc {
  const at = now.toISOString();
  return {
    ...item,
    evidence: [...(item.evidence ?? []), { at, text: shortText(msg.text || '(no text)'), url: msg.url }],
    updatedAt: at,
  };
}

/** A new Slack card (kind 'ask', dueRule 'manual'): the due the person gave, else the manual rule's window. */
export function buildSlackItem(input: {
  projectId: string;
  link: ParsedLink;
  url: string;
  msg: FetchedMessage;
  dueAt?: string;
  now: Date;
}): BriefingItemDoc {
  const { link, msg, now } = input;
  const key = slackKey(link.channel, link.ts);
  const groupKey = slackGroupKey(link.channel, link.ts, link.threadTs);
  const base = baseItem(input.projectId, key, groupKey, now);
  const sec = parseFloat(msg.ts || link.ts);
  const sentAt = Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : now.toISOString();
  const text = msg.text.trim() || '(no text)';
  const source: SlackRef = {
    channel: link.channel,
    channelName: msg.channelName,
    ts: link.ts,
    threadTs: link.threadTs ?? null,
    messageUrl: input.url,
    threadUrl: null,
    from: { id: msg.userId, name: msg.userName ?? msg.userId },
    text,
    sentAt,
  };
  const { title } = splitText(text);
  const w = dueFor({ rule: 'manual', receivedAt: now });
  return {
    ...base,
    kind: 'ask',
    title,
    why: '',
    source,
    clockStart: input.dueAt ? base.receivedAt : w.clockStart.toISOString(),
    dueAt: input.dueAt ?? w.dueAt.toISOString(),
    dueSetByYou: !!input.dueAt,
    fyiCap: false,
  };
}
