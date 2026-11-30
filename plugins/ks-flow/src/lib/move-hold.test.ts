// The daemon's decision about a store move (lib/move-hold.ts; docs/ks-flow-links-spec.md
// section 32, finding 2): hold, go on, or exit. Nothing here touches a real data folder.
import { strict as assert } from 'node:assert';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { EXIT_AFTER_MOVE_HOLD, moveHoldDecision } from './move-hold.js';
import { lockPath, MOVING_SENTENCE } from './move-lock.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';

after(cleanTmp);

const T = '2026-11-30T10:00:00.000Z';
const lock = (dir: string): void =>
  writeFileSync(lockPath(dir), JSON.stringify({ v: 1, pid: 4242, at: T, from: { kind: 'pocketbase', project: null }, to: { kind: 'firestore', project: 'p', mode: 'cloud' } }));
const journal = (dir: string, state: string): void =>
  writeFileSync(join(dir, 'store-switch.json'), JSON.stringify({ v: 2, state, pid: 4242, at: T, from: { kind: 'pocketbase', project: null }, fromStore: null, to: { kind: 'firestore', project: 'p', mode: 'cloud' }, toStore: null, bundle: null, acts: [] }));
const dead = (): boolean => false;

test('a lock is there: hold, with the lock’s sentence, whether this process held before or not', () => {
  const dir = tmpDir();
  lock(dir);
  for (const was of [false, true]) {
    const d = moveHoldDecision(dir, was, dead);
    assert.equal(d.action, 'hold');
    assert.ok(d.action === 'hold' && d.by === 'lock');
    assert.ok(d.action === 'hold' && d.sentence.startsWith(MOVING_SENTENCE));
    assert.ok(d.action === 'hold' && /not running any more/.test(d.sentence));
  }
});

test('no lock, the journal says moving: hold, with the same sentence as the lock hold (no process words)', () => {
  const dir = tmpDir();
  journal(dir, 'moving');
  const d = moveHoldDecision(dir, false, dead);
  assert.deepEqual(d, { action: 'hold', sentence: MOVING_SENTENCE, by: 'journal' });
  // It holds as long as the journal says moving, held before or not.
  assert.equal(moveHoldDecision(dir, true, dead).action, 'hold');
});

test('was held and now nothing holds: exit (a fresh daemon reads .env anew); never held and nothing holds: go on', () => {
  const dir = tmpDir();
  assert.deepEqual(moveHoldDecision(dir, false, dead), { action: 'go' });
  assert.deepEqual(moveHoldDecision(dir, true, dead), { action: 'exit' });
  // The lock goes away after it held: exit, not go on.
  lock(dir);
  assert.equal(moveHoldDecision(dir, true, dead).action, 'hold');
  rmSync(lockPath(dir));
  assert.deepEqual(moveHoldDecision(dir, true, dead), { action: 'exit' });
});

test('a journal that says done, undone or failed holds nothing; neither does one that is not there or cannot be read', () => {
  const dir = tmpDir();
  for (const state of ['done', 'undone', 'failed']) {
    journal(dir, state);
    assert.deepEqual(moveHoldDecision(dir, false, dead), { action: 'go' }, state);
    assert.deepEqual(moveHoldDecision(dir, true, dead), { action: 'exit' }, state);
  }
  writeFileSync(join(dir, 'store-switch.json'), '{ not json');
  assert.deepEqual(moveHoldDecision(dir, false, dead), { action: 'go' });
});

test('the daemon: a daemon that held exits non-zero and never goes on; KS_FLOW_DRYRUN still skips the hold', () => {
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  const hold = daemon.slice(daemon.indexOf('async function holdOnMoveLock()'), daemon.indexOf('async function holdOnLeftStore()'));
  assert.match(hold, /moveHoldDecision\(DATA_DIR, heldOnMove\)/);
  assert.match(hold, /heldOnMove = true;/);
  assert.match(hold, /if \(heldOnMove\) \{\n\s+log\(EXIT_AFTER_MOVE_HOLD\);\n\s+pbHandle\?\.stop\(\);\n\s+process\.exit\(1\);/);
  // holdUntilClear returns at once in a dry run, so heldOnMove stays false there.
  const until = daemon.slice(daemon.indexOf('async function holdUntilClear('));
  assert.ok(until.slice(0, until.indexOf('let held = false;')).includes("if (process.env.KS_FLOW_DRYRUN === '1') return;"));
  assert.match(EXIT_AFTER_MOVE_HOLD, /exits and launchd starts a fresh one/);
});
