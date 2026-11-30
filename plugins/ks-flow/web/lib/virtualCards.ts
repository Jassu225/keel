// When and how a board column virtualizes its cards (components/VirtualCards.tsx).
// Pure helpers, so the decisions are tested without a browser.

/** A column with more cards than this renders only the ones in view; fewer render all of them as before. */
export const VIRTUALIZE_ABOVE = 30;

/** Whether a column of `count` cards is virtualized. */
export function shouldVirtualize(count: number): boolean {
  return count > VIRTUALIZE_ABOVE;
}

/**
 * The card indexes to render: the ones the virtualizer asks for, plus the card that
 * holds keyboard focus (`pinned`), so a focused control is never unmounted when its
 * card scrolls out of view. Ascending, no duplicates; a pinned index outside
 * 0..count-1 (the card is gone) is ignored.
 */
export function withPinned(indexes: readonly number[], pinned: number | null, count: number): number[] {
  if (pinned == null || pinned < 0 || pinned >= count || indexes.includes(pinned)) return [...indexes];
  return [...indexes, pinned].sort((a, b) => a - b);
}

/** What can change the pinned (focused) card: focus entering a card, focus leaving one, the column's cards changing. */
export type PinEvent =
  | { type: 'focus'; key: string }
  | { type: 'blur' }
  | { type: 'cards'; keys: Iterable<string> };

/**
 * The pinned card's key after `event` (review round 25 L14). Focus entering a
 * card pins it: set from the card wrapper's own React `onFocus`, which bubbles
 * through portals, so a dialog the card opened in a portal (outside the list's
 * DOM) still counts as inside it. A blur never clears the pin (its
 * relatedTarget may be a portal of the card's, or nothing while a dialog
 * mounts): only another card taking focus moves it, and the card leaving the
 * column's data clears it. A card kept pinned after focus left the list only
 * stays mounted, which costs nothing.
 */
export function pinAfter(current: string | null, event: PinEvent): string | null {
  if (event.type === 'focus') return event.key;
  if (event.type === 'blur' || current == null) return current;
  for (const k of event.keys) if (k === current) return current;
  return null;
}
