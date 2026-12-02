// Tests for lib/auto-notice.ts: the notice shown when a command lifts git ask rules.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { autoNotice } from './auto-notice.js';

test('autoNotice: title names the unit, body says who and what was lifted', () => {
  const n = autoNotice({ unit: 'KAR-9', by: 'B:KAR-3', lifted: 2 });
  assert.equal(n.title, 'Auto-mode on: KAR-9');
  assert.equal(n.body, 'Turned on from B:KAR-3 — git commit/push prompts lifted in this worktree (2 rules)');
  assert.match(n.log, /KAR-9 from B:KAR-3/);
  assert.match(autoNotice({ unit: 'KAR-9', by: 'x', lifted: 1 }).body, /\(1 rule\)$/);
});

test('autoNotice: unknown count and zero count say so', () => {
  assert.equal(autoNotice({ unit: 'KAR-9', by: 'cli', lifted: null }).body, 'Turned on from cli — commit/push prompts lifted if the worktree had them');
  assert.match(autoNotice({ unit: 'KAR-9', by: 'cli', lifted: 0 }).body, /no git commit\/push prompts to lift/);
});
