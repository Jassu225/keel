// Which cards the board shows as live (lib/liveunits.ts): this Mac's own cards count while its own device record is not there yet.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { liveCardTest } from '@/lib/liveunits';
import type { DeviceDoc } from '@/lib/types';

const dev = (deviceId: string, worktreePaths: string[], forgotten = false): DeviceDoc => ({ deviceId, worktreePaths, forgotten }) as unknown as DeviceDoc;
const mine = { deviceId: 'A', worktreeDir: '/w/mine' };
const theirs = { deviceId: 'B', worktreeDir: '/w/theirs' };

test('a store not set up for devices: the worktreeDir alone decides', () => {
  const live = liveCardTest([], false, 'A');
  assert.equal(live(mine), true);
  assert.equal(live({ deviceId: 'A', worktreeDir: null }), false);
});

test('set up, own record missing: this Mac’s own cards are live by worktreeDir, another Mac’s are not (its record is unknown)', () => {
  const live = liveCardTest([dev('B', ['/w/theirs'])], true, 'A');
  assert.equal(live(mine), true);
  assert.equal(live({ deviceId: 'A', worktreeDir: null }), false);
  assert.equal(live(theirs), true, 'B’s own record lists its worktree');
  assert.equal(live({ deviceId: 'C', worktreeDir: '/w/c' }), false, 'a Mac with no record is not live');
});

test('without `self`, a missing own record hides the card as before', () => {
  assert.equal(liveCardTest([dev('B', [])], true)(mine), false);
});

test('own record present: its worktree list decides, as for any device', () => {
  const live = liveCardTest([dev('A', ['/w/mine']), dev('B', ['/w/theirs'], true)], true, 'A');
  assert.equal(live(mine), true);
  assert.equal(live({ deviceId: 'A', worktreeDir: '/w/gone' }), false);
  assert.equal(live(theirs), false, 'a forgotten device’s cards are removed cards');
});
