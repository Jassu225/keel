// threads.ts — pure: turns the `messages` records into conversations, one per pair of parties
// (docs/keel-messaging-plan.md, "The Messages page"). No React and no SDK, so node can test it.
//
// Why parties and not sessions: a ticket goes through several sessions (one per phase,
// restarts, other Macs) and they are one side of the same conversation.

/** An app's id; one this page doesn't know is shown by its id. */
export type App = string;
export type Status = 'waiting' | 'handed' | 'delivered' | 'dropped' | 'failed';

/** One end of a message as keel-messaging writes it (`to` has no mac or project). */
export interface Side {
  sessionId: string | null;
  name: string | null;
  unitId: string | null;
  app: App;
  deviceId: string | null;
  mac: string | null;
}

export interface Target {
  sessionId: string | null;
  name: string | null;
}

export interface Message {
  uid: string;
  /** createdAt as milliseconds (0 when unreadable). */
  at: number;
  createdAt: string;
  from: Side;
  to: Side;
  text: string;
  status: Status;
  why: string | null;
  /** A remark on a final status (`codex queue timed out; probably queued`). */
  note: string | null;
  deliveredTo: Target | null;
  deliveredAt: string | null;
  handedTo: Target | null;
  handedAt: string | null;
}

/** A ticket, the master or a folder on one Mac. `name` is what the row shows. */
export interface Party {
  key: string;
  name: string;
  /** The app of the party's newest session in this conversation. */
  app: App;
}

export interface Conversation {
  /** Both party keys, sorted, joined: the same pair is the same conversation whoever writes first. */
  key: string;
  parties: [Party, Party];
  /** Oldest first. */
  messages: Message[];
  last: Message;
  /** Not delivered yet: waiting or handed. */
  pending: number;
}

type Rec = { uid: string; createdAt?: string; data?: unknown };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const STATUSES: readonly string[] = ['waiting', 'handed', 'delivered', 'dropped', 'failed'];

function side(v: unknown): Side {
  const o = isObj(v) ? v : {};
  return {
    sessionId: str(o.sessionId),
    name: str(o.name),
    unitId: str(o.unitId),
    app: str(o.app) || 'claude',
    deviceId: str(o.deviceId),
    mac: str(o.mac),
  };
}

function target(v: unknown): Target | null {
  if (!isObj(v)) return null;
  return { sessionId: str(v.sessionId), name: str(v.name) };
}

/** A record as a Message; null when it isn't one (no text), so a stray record never breaks the page. */
export function parseMessage(rec: Rec): Message | null {
  if (!isObj(rec.data)) return null;
  const d = rec.data;
  const text = d.text;
  if (typeof text !== 'string') return null;
  const at = Date.parse(rec.createdAt ?? '');
  return {
    uid: rec.uid,
    at: Number.isFinite(at) ? at : 0,
    createdAt: rec.createdAt ?? '',
    from: side(d.from),
    to: side(d.to),
    text,
    status: typeof d.status === 'string' && STATUSES.includes(d.status) ? (d.status as Status) : 'waiting',
    why: str(d.why),
    note: str(d.note),
    deliveredTo: target(d.deliveredTo),
    deliveredAt: str(d.deliveredAt),
    handedTo: target(d.handedTo),
    handedAt: str(d.handedAt),
  };
}

export const MASTER_KEY = 'master';

/** The Mac's name for the party line: the board's name for the device id, else what the sender wrote. */
export type MacOf = (deviceId: string | null) => string;

/** "<ticket>", "master", else "<name> on <Mac>". */
export function partyOf(s: Side, macOf: MacOf = () => ''): Pick<Party, 'key' | 'name'> {
  if (s.unitId) return { key: `unit:${s.unitId}`, name: s.unitId };
  const name = s.name ?? s.sessionId ?? 'unknown';
  if (/-master$/i.test(name)) return { key: MASTER_KEY, name: 'master' };
  const mac = macOf(s.deviceId) || s.mac || '';
  return { key: `session:${s.deviceId ?? ''}:${name}`, name: mac ? `${name} on ${mac}` : name };
}

/** The message's first non-empty line (the label is built by the receiving Mac, so this is the text only). */
export function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

export const isPending = (m: Pick<Message, 'status'>): boolean => m.status === 'waiting' || m.status === 'handed';

/** The party a message was sent by, and the one it went to. */
export function partiesOf(m: Message, macOf?: MacOf): { from: Party; to: Party } {
  return { from: { ...partyOf(m.from, macOf), app: m.from.app }, to: { ...partyOf(m.to, macOf), app: m.to.app } };
}

/** Which of the conversation's two parties sent the message (0 or 1). */
export function senderIndex(c: Conversation, m: Message, macOf?: MacOf): 0 | 1 {
  return partyOf(m.from, macOf).key === c.parties[0].key ? 0 : 1;
}

// Tickets first, then folders on a Mac, the master last: "AGW-5 <-> master", whoever wrote first.
const rank = (key: string): number => (key.startsWith('unit:') ? 0 : key === MASTER_KEY ? 2 : 1);
const byRank = (a: { key: string }, b: { key: string }): number => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key);

/** One conversation per unordered pair of parties, newest activity first. */
export function groupConversations(records: readonly Rec[], macOf?: MacOf): Conversation[] {
  const byKey = new Map<string, { parties: Map<string, { party: Party; at: number }>; messages: Message[] }>();
  for (const rec of records) {
    const m = parseMessage(rec);
    if (!m) continue;
    const p = partiesOf(m, macOf);
    const key = [p.from, p.to].sort(byRank).map((x) => x.key).join(' <> ');
    let c = byKey.get(key);
    if (!c) byKey.set(key, (c = { parties: new Map(), messages: [] }));
    c.messages.push(m);
    // A party's name and app come from its newest message (a ticket changes Mac and session).
    for (const party of [p.to, p.from]) {
      const known = c.parties.get(party.key);
      if (!known || m.at >= known.at) c.parties.set(party.key, { party, at: m.at });
    }
  }
  const out: Conversation[] = [];
  for (const [key, c] of byKey) {
    const messages = c.messages.sort((a, b) => a.at - b.at || a.uid.localeCompare(b.uid));
    const parties = [...c.parties.values()].map((x) => x.party).sort(byRank);
    // Both ends can be one party (a ticket writing to itself): show it twice rather than lose an end.
    if (parties.length === 1) parties.push({ ...parties[0] });
    out.push({ key, parties: [parties[0], parties[1]], messages, last: messages[messages.length - 1], pending: messages.filter(isPending).length });
  }
  return out.sort((a, b) => b.last.at - a.last.at || a.key.localeCompare(b.key));
}
