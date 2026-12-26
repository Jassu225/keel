// Tests for lib/card-dedup.ts: one card per uid, per project (spec section 5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupCards, type DedupCard } from './card-dedup.js';

const card = (over: Partial<DedupCard> & { uid: string }): DedupCard => ({
  unitId: over.uid.split('~')[1] ?? over.uid,
  stateYamlPath: '/k/workflow/me/KAR-1/state.yaml',
  worktreeDir: null,
  currentPhase: null,
  phases: [],
  ...over,
});
const opts = {
  isMainCopy: (u: DedupCard) => u.stateYamlPath.startsWith('/k/workflow') || u.stateYamlPath.startsWith('/o/workflow'),
  isLive: (wt: string | null) => wt === '/wt/live' || wt === '/owt/live',
};

test('dedupCards: the same unit in two projects stays two cards (keyed by uid)', () => {
  const out = dedupCards(
    [
      card({ uid: 'karmasuite-k3f9x2~KAR-12' }),
      card({ uid: 'other-a1b2c3~KAR-12', stateYamlPath: '/o/workflow/me/KAR-12/state.yaml' }),
    ],
    opts,
  );
  assert.deepEqual(out.map((c) => c.uid), ['karmasuite-k3f9x2~KAR-12', 'other-a1b2c3~KAR-12']);
});

test('dedupCards: within a project, a worktree copy beats the main copy; a live worktree, then the further phase', () => {
  const main = card({ uid: 'p-1~KAR-1', currentPhase: { number: 10, name: 'x' } });
  const wtDead = card({ uid: 'p-1~KAR-1', stateYamlPath: '/wt/dead/workflow/me/KAR-1/state.yaml', worktreeDir: '/wt/dead', currentPhase: { number: 9, name: 'x' } });
  const wtLive = card({ uid: 'p-1~KAR-1', stateYamlPath: '/wt/live/workflow/me/KAR-1/state.yaml', worktreeDir: '/wt/live', currentPhase: { number: 2, name: 'x' } });
  assert.equal(dedupCards([main, wtDead], opts)[0], wtDead, 'worktree copy over the main copy, whatever the phase');
  assert.equal(dedupCards([main, wtDead, wtLive], opts)[0], wtLive, 'a live worktree first');
  const further = { ...wtLive, currentPhase: { number: 9, name: 'x' } };
  assert.equal(dedupCards([wtLive, further], opts)[0], further, 'then the further phase');
  assert.equal(dedupCards([main], opts)[0], main, 'the main copy once no worktree carries it');
});

test('dedupCards: a card without a uid (older doc) is keyed by its unit', () => {
  const a = { ...card({ uid: 'x' }), uid: undefined, unitId: 'KAR-7' };
  const b = { ...a, stateYamlPath: '/wt/live/workflow/me/KAR-7/state.yaml', worktreeDir: '/wt/live' };
  assert.deepEqual(dedupCards([a, b], opts), [b]);
});
