// Tests for lib/worktree.ts: the sentence when `ks-flow card-move` does not move the card.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moveFailureMessage } from './worktree.js';

test('card-move exit 1 (the old owner refused, or the Macs are not linked): the ticket is still on that device, and the Macs may need linking', () => {
  const msg = moveFailureMessage('KAR-7', {
    status: 1,
    stdout: JSON.stringify({ moved: false, refused: true, device: 'Work Mac', message: 'KAR-7 is still in use on Work Mac: remove it there first' }),
    stderr: '',
  });
  assert.match(msg, /^KAR-7 is still on Work Mac: it did not let the ticket go \(KAR-7 is still in use on Work Mac: remove it there first\)\./);
  assert.match(msg, /link the two Macs \(ks-flow link --offer on one, ks-flow link <code> on the other\)/);
  assert.match(msg, /Remove the ticket there/);
});

test('card-move exit 1 without a readable answer still says it is on another device', () => {
  const msg = moveFailureMessage('KAR-7', { status: 1, stdout: 'not json', stderr: 'boom\n' });
  assert.match(msg, /^KAR-7 is still on another device: it did not let the ticket go \(boom\)\./);
});

test('any other ending is a plain failure to move', () => {
  assert.equal(moveFailureMessage('KAR-7', { status: 2, stdout: '', stderr: "ks-flow: can't read the store (no answer in 10s)\n" }), "could not move KAR-7 to this device: ks-flow: can't read the store (no answer in 10s)");
  assert.equal(moveFailureMessage('KAR-7', { status: null, error: new Error('ETIMEDOUT'), stdout: '', stderr: '' }), 'could not move KAR-7 to this device');
});
