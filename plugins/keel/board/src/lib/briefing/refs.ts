// lib/briefing/refs.ts — Desk references: one per card, one per item.
//
//   card  <project prefix>-D<n>      KS-D7     every item with the card's groupKey (a Slack thread, a Grain call, a typed item)
//   item  <card>.<i>                 KS-D7.2   the card's items in the order they arrived
//
// The prefix is the project's unit prefix (`projects/<id>.unitPrefix`), so a
// reference names its project and is unique across projects; the `D` keeps it
// apart from a unit (KS-12) and a ticket (KAR-123). The project's master
// device's daemon gives them (the `deskRefs` job): an open item without `ref`
// joins its card's number if any item of the card has one, else the card takes
// the next number of `projects/<id>.nextDesk` (a transaction); its index is one
// past the card's highest. Given once, never changed. A copy of parseDeskRef
// lives in web/lib/desk.ts.
import type { BriefingItemDoc } from '../db/types.js';

const REF = /^([A-Za-z0-9]{1,4})-[Dd](\d+)(?:\.(\d+))?$/;

export interface DeskRef {
  prefix: string; // upper-cased
  card: number;
  /** The item's place on the card; null for a card reference. */
  item: number | null;
}

/** A Desk reference (`KS-D7`, `ks-d7.2`), or null for anything else. */
export function parseDeskRef(text: string): DeskRef | null {
  const m = REF.exec(text.trim());
  if (!m) return null;
  const card = Number(m[2]);
  const item = m[3] === undefined ? null : Number(m[3]);
  if (card < 1 || (item !== null && item < 1)) return null;
  return { prefix: m[1].toUpperCase(), card, item };
}

export const cardRef = (prefix: string, n: number): string => `${prefix.toUpperCase()}-D${n}`;
export const itemRef = (groupRef: string, i: number): string => `${groupRef}.${i}`;

/** The card number of a card reference, or null. */
export function cardNumber(groupRef: string | undefined): number | null {
  const r = groupRef ? parseDeskRef(groupRef) : null;
  return r && r.item === null ? r.card : null;
}

/** An item's place on its card, or null. */
export function itemIndex(ref: string | undefined): number | null {
  const r = ref ? parseDeskRef(ref) : null;
  return r?.item ?? null;
}

/** References this daemon gave, by item uid (`<dataDir>/master/<project>/desk-refs.json`): a whole-doc write that raced the assignment and dropped `ref` gets the same one back. */
export type RememberedRefs = Record<string, { ref: string; groupRef: string }>;

/** The card's reference: one an item of the card already has, else one remembered for an item of it; null when the card has none yet. */
export function groupRefOf(members: readonly BriefingItemDoc[], remembered: RememberedRefs = {}): string | null {
  for (const m of members) if (m.groupRef && cardNumber(m.groupRef) !== null) return m.groupRef;
  for (const m of members) {
    const r = remembered[m.uid];
    if (r && cardNumber(r.groupRef) !== null) return r.groupRef;
  }
  return null;
}

/**
 * The references to write for a card's items that have none (`members`: every
 * item of the card, archived ones too). A remembered one comes back as it was;
 * the rest are numbered after the card's highest index, oldest first.
 */
export function assignInGroup(
  members: readonly BriefingItemDoc[],
  groupRef: string,
  remembered: RememberedRefs = {},
): { uid: string; ref: string; groupRef: string }[] {
  const out: { uid: string; ref: string; groupRef: string }[] = [];
  let top = 0;
  for (const m of members) {
    if (m.groupRef === groupRef) top = Math.max(top, itemIndex(m.ref) ?? 0);
    const r = remembered[m.uid];
    if (r?.groupRef === groupRef) top = Math.max(top, itemIndex(r.ref) ?? 0);
  }
  const missing = members
    .filter((m) => !m.ref)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.key.localeCompare(b.key));
  for (const m of missing) {
    const r = remembered[m.uid];
    if (r?.groupRef === groupRef) out.push({ uid: m.uid, ref: r.ref, groupRef });
    else out.push({ uid: m.uid, ref: itemRef(groupRef, ++top), groupRef });
  }
  return out;
}

/**
 * A new item's references, given when it is written, on a store without
 * `claimDeskRefs` (PocketBase, one Mac): its card's (an item of the
 * card, `members`, already has one), else a new card number from `newCard` (the
 * project's counter, a transaction). Null when `newCard` can't give one (no unit
 * prefix, the store not reachable): the master device's `deskRefs` job gives it later.
 */
export async function refsForNewItem(
  members: readonly BriefingItemDoc[],
  newCard: (() => Promise<string | null>) | undefined,
): Promise<{ ref: string; groupRef: string } | null> {
  let groupRef = groupRefOf(members);
  if (!groupRef) {
    if (!newCard) return null;
    try {
      groupRef = await newCard();
    } catch {
      return null;
    }
    if (!groupRef) return null;
  }
  let top = 0;
  for (const m of members) if (m.groupRef === groupRef) top = Math.max(top, itemIndex(m.ref) ?? 0);
  return { ref: itemRef(groupRef, top + 1), groupRef };
}

/**
 * One written item's references, worked out from the card as a transaction read
 * it (`members`: every item of the card, this one included). A remembered one
 * comes back while no other item took it; else one past the card's highest. A
 * card with no number yet takes `nextCard()`, called only then.
 */
export function refsInCard(
  members: readonly BriefingItemDoc[],
  uid: string,
  nextCard: () => string,
  remembered: RememberedRefs = {},
): { ref: string; groupRef: string } {
  const groupRef = groupRefOf(members, remembered) ?? nextCard();
  const mine = remembered[uid];
  if (mine?.groupRef === groupRef && !members.some((m) => m.uid !== uid && m.ref === mine.ref)) return { ref: mine.ref, groupRef };
  let top = 0;
  for (const m of members) {
    if (m.groupRef === groupRef) top = Math.max(top, itemIndex(m.ref) ?? 0);
    const r = remembered[m.uid];
    if (r?.groupRef === groupRef) top = Math.max(top, itemIndex(r.ref) ?? 0);
  }
  return { ref: itemRef(groupRef, top + 1), groupRef };
}

/** The highest card number among items and remembered references: the counter never goes below one past it. */
export function highestCard(items: readonly BriefingItemDoc[], remembered: RememberedRefs = {}): number {
  let top = 0;
  for (const i of items) top = Math.max(top, cardNumber(i.groupRef) ?? 0);
  for (const r of Object.values(remembered)) top = Math.max(top, cardNumber(r.groupRef) ?? 0);
  return top;
}
