// When a board column virtualizes its cards, and which cards stay mounted (lib/virtualCards.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { VIRTUALIZE_ABOVE, pinAfter, shouldVirtualize, withPinned } from '@/lib/virtualCards';

test('a column virtualizes only above 30 cards', () => {
  assert.equal(VIRTUALIZE_ABOVE, 30);
  assert.equal(shouldVirtualize(0), false);
  assert.equal(shouldVirtualize(30), false);
  assert.equal(shouldVirtualize(31), true);
  assert.equal(shouldVirtualize(500), true);
});

test('the focused card is added to the rendered range, in order, once', () => {
  assert.deepEqual(withPinned([10, 11, 12], 2, 100), [2, 10, 11, 12]);
  assert.deepEqual(withPinned([10, 11, 12], 40, 100), [10, 11, 12, 40]);
  assert.deepEqual(withPinned([10, 11, 12], 11, 100), [10, 11, 12], 'already in range');
  assert.deepEqual(withPinned([10, 11, 12], null, 100), [10, 11, 12], 'nothing focused');
});

test('a pinned index that no longer exists is ignored', () => {
  assert.deepEqual(withPinned([0, 1], 50, 40), [0, 1]);
  assert.deepEqual(withPinned([0, 1], -1, 40), [0, 1]);
});

test('the pin (L14): focus in a card pins it, a blur never clears it, another card moves it, the card leaving the data clears it', () => {
  assert.equal(pinAfter(null, { type: 'focus', key: 'p~A-1' }), 'p~A-1');
  // Focus moving into a dialog the card opened in a portal: the DOM blur's relatedTarget is outside the list.
  assert.equal(pinAfter('p~A-1', { type: 'blur' }), 'p~A-1');
  // The portal's focus bubbles (React tree) to the same card's wrapper: still that card.
  assert.equal(pinAfter('p~A-1', { type: 'focus', key: 'p~A-1' }), 'p~A-1');
  // An SSE update re-sorts the column: the card is still in it, so it stays pinned.
  assert.equal(pinAfter('p~A-1', { type: 'cards', keys: ['p~A-2', 'p~A-1'] }), 'p~A-1');
  assert.equal(pinAfter('p~A-1', { type: 'focus', key: 'p~A-2' }), 'p~A-2', 'another card takes focus');
  assert.equal(pinAfter('p~A-2', { type: 'cards', keys: ['p~A-1'] }), null, 'gone from the data');
  assert.equal(pinAfter(null, { type: 'cards', keys: ['p~A-1'] }), null);
  assert.equal(pinAfter(null, { type: 'blur' }), null);
});
