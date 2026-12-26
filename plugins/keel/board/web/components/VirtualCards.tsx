'use client';
// A board column's cards when there are many (more than VIRTUALIZE_ABOVE): only the
// cards in view (plus a few) are mounted, absolutely positioned inside a spacer as
// tall as the whole list. Cards differ in height, so each is measured
// (measureElement, which also watches it with a ResizeObserver: a card that grows
// or shrinks — a reminder form, Inbox threads, a refresh note — is re-measured and
// the cards below move). The key stays the card's uid, so a card's state belongs
// to it, not to its place in the list. The card holding keyboard focus stays
// mounted when it scrolls out of view, or when an update re-sorts the column,
// also while the focus is in a dialog the card opened in a portal (lib/virtualCards.ts pinAfter).
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useState, type ReactNode, type RefObject } from 'react';
import { pinAfter, withPinned } from '@/lib/virtualCards';

const GAP = 8; // gap-2 between cards, as in the plain list
const PAD_START = 4;
const PAD_END = 12;
const ESTIMATE = 150; // a typical card, until it is measured

export function VirtualCards({
  count,
  keyOf,
  scrollRef,
  children,
}: {
  count: number;
  /** The card's stable key (its uid) at an index. */
  keyOf: (index: number) => string;
  /** The column's scroll box. */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** The card at an index. */
  children: (index: number) => ReactNode;
}) {
  // The focused card by key (an index would point at another card after a re-sort).
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const focusedIndex = (() => {
    if (focusedKey == null) return null;
    for (let i = 0; i < count; i++) if (keyOf(i) === focusedKey) return i;
    return null;
  })();

  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    getItemKey: keyOf,
    estimateSize: () => ESTIMATE,
    gap: GAP,
    paddingStart: PAD_START,
    paddingEnd: PAD_END,
    overscan: 6,
    rangeExtractor: (range) => withPinned(defaultRangeExtractor(range), focusedIndex, count),
  });

  // Pinned from each card's own onFocus: React's focus events bubble through
  // portals, so focus in a dialog the card rendered elsewhere still pins it. No
  // blur clears it (pinAfter): another card taking focus moves it, the card
  // leaving the column's data clears it.
  const onCardFocus = useCallback((key: string) => setFocusedKey((cur) => pinAfter(cur, { type: 'focus', key })), []);
  useEffect(() => {
    if (focusedKey == null || focusedIndex != null) return;
    const keys = Array.from({ length: count }, (_, i) => keyOf(i));
    setFocusedKey((cur) => pinAfter(cur, { type: 'cards', keys }));
  }, [focusedKey, focusedIndex, count, keyOf]);

  return (
    <div
      style={{ height: virtualizer.getTotalSize() }}
      className="relative w-full"
    >
      {virtualizer.getVirtualItems().map((v) => (
        <div
          key={v.key}
          data-index={v.index}
          ref={virtualizer.measureElement}
          onFocus={() => onCardFocus(String(v.key))}
          className="absolute left-0 top-0 w-full"
          style={{ transform: `translateY(${v.start}px)` }}
        >
          {children(v.index)}
        </div>
      ))}
    </div>
  );
}
