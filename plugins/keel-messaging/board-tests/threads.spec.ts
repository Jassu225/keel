// Not picked up by `node --test` in scripts/ or by `claude plugin test` (the name is .spec.ts, and it is in neither folder).
// Run, from plugins/keel-messaging/board-tests (tsx is keel-board's; its CLI needs a socket, so load it as a loader):
//   node --import ../../keel-board/src/node_modules/tsx/dist/loader.mjs --test threads.spec.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstLine, groupConversations, parseMessage, partyOf, senderIndex } from '../board/threads';

const side = (o: Record<string, unknown>) => ({ sessionId: 's', name: 'n', unitId: null, app: 'claude', deviceId: 'dev-a', mac: 'Mac A', project: 'p', ...o });
let n = 0;
const rec = (from: Record<string, unknown>, to: Record<string, unknown>, at: string, extra: Record<string, unknown> = {}) => ({
  uid: `m${++n}`,
  createdAt: at,
  data: { from: side(from), to: side(to), text: 'hello', status: 'waiting', ...extra },
});
const macs: Record<string, string> = { 'dev-a': 'A', 'dev-b': 'B' };
const macOf = (id: string | null) => (id ? (macs[id] ?? '') : '');

test('party: ticket, master, folder on a Mac', () => {
  assert.deepEqual(partyOf(side({ unitId: 'AGW-5', name: 'A:AGW-5' }) as never, macOf), { key: 'unit:AGW-5', name: 'AGW-5' });
  assert.deepEqual(partyOf(side({ name: 'agent-works-master' }) as never, macOf), { key: 'master', name: 'master' });
  assert.deepEqual(partyOf(side({ name: 'scratch' }) as never, macOf), { key: 'session:dev-a:scratch', name: 'scratch on A' });
  // A ticket that moved Mac keeps its party; a name ending in -master is a ticket first.
  assert.equal(partyOf(side({ unitId: 'AGW-5', deviceId: 'dev-b' }) as never, macOf).key, 'unit:AGW-5');
  assert.equal(partyOf(side({ unitId: 'X-1', name: 'x-master' }) as never, macOf).key, 'unit:X-1');
  // No Mac name from the board: what the sender wrote.
  assert.equal(partyOf(side({ name: 'scratch', deviceId: 'gone' }) as never, macOf).name, 'scratch on Mac A');
});

test('one conversation per unordered pair, across sessions and Macs', () => {
  const recs = [
    rec({ unitId: 'AGW-5', sessionId: 's1' }, { name: 'agw-master' }, '2026-12-18T10:00:00Z'),
    rec({ name: 'agw-master', sessionId: 'm1' }, { unitId: 'AGW-5', sessionId: 's2', deviceId: 'dev-b' }, '2026-12-18T10:05:00Z'),
    rec({ unitId: 'AGW-5', sessionId: 's3', deviceId: 'dev-b' }, { unitId: 'KAR-1' }, '2026-12-18T09:00:00Z'),
  ];
  const cs = groupConversations(recs, macOf);
  assert.equal(cs.length, 2);
  const [a, b] = cs;
  assert.deepEqual(a.parties.map((p) => p.name), ['AGW-5', 'master']);
  assert.equal(a.messages.length, 2);
  assert.deepEqual(b.parties.map((p) => p.name), ['AGW-5', 'KAR-1']);
});

test('conversations: newest activity first; messages: oldest first, ties by uid', () => {
  const recs = [
    rec({ unitId: 'A-1' }, { unitId: 'B-1' }, '2026-12-18T10:00:00Z'),
    rec({ unitId: 'C-1' }, { unitId: 'D-1' }, '2026-12-18T12:00:00Z'),
    rec({ unitId: 'B-1' }, { unitId: 'A-1' }, '2026-12-18T11:00:00Z'),
    rec({ unitId: 'A-1' }, { unitId: 'B-1' }, '2026-12-18T11:00:00Z'),
  ];
  const cs = groupConversations([...recs].reverse(), macOf);
  assert.deepEqual(cs.map((c) => c.parties.map((p) => p.name).join('<>')), ['C-1<>D-1', 'A-1<>B-1']);
  const ab = cs[1];
  assert.deepEqual(ab.messages.map((m) => m.uid), [recs[0].uid, ...[recs[2].uid, recs[3].uid].sort()]);
  assert.equal(ab.last.uid, ab.messages[2].uid);
});

test('pending counts waiting and handed only', () => {
  const at = '2026-12-18T10:00:00Z';
  const recs = ['waiting', 'handed', 'delivered', 'dropped', 'failed'].map((status) => rec({ unitId: 'A-1' }, { unitId: 'B-1' }, at, { status }));
  const [c] = groupConversations(recs, macOf);
  assert.equal(c.pending, 2);
});

test('a party shows its newest app; parties are in a fixed order whoever wrote first', () => {
  const recs = [
    rec({ unitId: 'A-1', app: 'claude' }, { name: 'p-master' }, '2026-12-18T10:00:00Z'),
    rec({ name: 'p-master' }, { unitId: 'A-1', app: 'codex' }, '2026-12-18T11:00:00Z'),
  ];
  const [c] = groupConversations(recs, macOf);
  assert.deepEqual(c.parties.map((p) => [p.name, p.app]), [['A-1', 'codex'], ['master', 'claude']]);
  assert.deepEqual(c.messages.map((m) => senderIndex(c, m, macOf)), [0, 1]);
});

test('a message to itself is one party shown twice; stray records are skipped', () => {
  const recs = [rec({ unitId: 'A-1' }, { unitId: 'A-1' }, '2026-12-18T10:00:00Z'), { uid: 'x', createdAt: '2026-12-18T10:00:00Z', data: { nope: 1 } }, { uid: 'y' }];
  const cs = groupConversations(recs, macOf);
  assert.equal(cs.length, 1);
  assert.equal(cs[0].parties[1].name, 'A-1');
  assert.equal(parseMessage({ uid: 'z', data: { text: 'x', status: 'weird' } })?.status, 'waiting');
});

test('firstLine skips blank lines', () => {
  assert.equal(firstLine('\n  \n  Reply here\nmore'), 'Reply here');
  assert.equal(firstLine(''), '');
});

test('outcome fields are read', () => {
  const m = parseMessage(rec({ unitId: 'A-1' }, { unitId: 'B-1' }, '2026-12-18T10:00:00Z', { status: 'delivered', deliveredTo: { sessionId: 's9', name: 'B:B-1' }, deliveredAt: '2026-12-18T10:01:00Z' }))!;
  assert.deepEqual(m.deliveredTo, { sessionId: 's9', name: 'B:B-1' });
  assert.equal(m.deliveredAt, '2026-12-18T10:01:00Z');
  assert.equal(m.note, null);
  const w = parseMessage(rec({ unitId: 'A-1' }, { unitId: 'B-1' }, '2026-12-18T10:00:00Z', { status: 'waiting', why: 'no keel-messaging module in that session yet' }))!;
  assert.equal(w.why, 'no keel-messaging module in that session yet');
  const d = parseMessage(rec({ unitId: 'A-1' }, { unitId: 'B-1' }, '2026-12-18T10:00:00Z', { status: 'delivered', note: 'codex queue timed out; probably queued' }))!;
  assert.equal(d.note, 'codex queue timed out; probably queued');
});
