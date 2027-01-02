import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askerRow, boardReply, findTarget, label, routesTo, sanitizeName, withRoutes } from './routes.mjs'

const dev = (id, self, stale = false) => ({ deviceId: id, label: id.toUpperCase(), name: `Mac ${id}`, self, stale })
const row = (device, s, you = false) => ({
  device,
  you,
  state: 'idle',
  session: { name: null, bridgeSessionId: null, unitId: null, folder: 'f', app: 'claude', account: 'acc1', messaging: true, startedAt: '2026-12-18T00:00:00Z', ...s },
})
const A = dev('a', true)
const B = dev('b', false)
const kinds = (r) => r.routes.map((x) => x.kind)

test('same app, same Mac: the app\'s own way first, then the board', () => {
  const me = row(A, { sessionId: 's0', name: 'A:KAR-1' }, true)
  const claude = row(A, { sessionId: 's1', name: 'A:KAR-2', unitId: 'KAR-2' })
  assert.deepEqual(kinds(routesTo(me, claude)), ['send-message', 'board'])
  assert.equal(routesTo(me, claude).routes[0].to, 'A:KAR-2')
  const codexMe = row(A, { sessionId: 'c0', app: 'codex', name: 'A:p/AGW-4' })
  const codex = row(A, { sessionId: 'c1', app: 'codex', name: 'A:p/AGW-5', unitId: 'AGW-5' })
  const r = routesTo(codexMe, codex)
  assert.deepEqual(kinds(r), ['codex-queue', 'board'])
  assert.deepEqual(r.routes[0].command, ['codex', 'queue', '--thread', 'A:p/AGW-5', '--message'])
  assert.equal(r.routes[1].to, 'AGW-5', 'the board addresses the ticket')
})

test('other app: only the board, and only with keel-messaging on both sides', () => {
  const master = row(A, { sessionId: 's0', name: 'agent-works-master' }, true)
  const codex = row(A, { sessionId: 'c1', app: 'codex', name: 'A:p/AGW-5', unitId: 'AGW-5' })
  assert.deepEqual(kinds(routesTo(master, codex)), ['board'])
  const none = routesTo(master, { ...codex, session: { ...codex.session, messaging: false } })
  assert.deepEqual(none.routes, [])
  assert.match(none.why, /other app/)
  assert.match(none.why, /no keel-messaging there/)
  const notHere = routesTo({ ...master, session: { ...master.session, messaging: false } }, codex)
  assert.match(notHere.why, /no keel-messaging here/)
})

test('Claude Code on another Mac: Remote Control on the same account, else the board', () => {
  const me = row(A, { sessionId: 's0', name: 'A:KAR-1', bridgeSessionId: 'session_me' }, true)
  const there = row(B, { sessionId: 's9', name: 'B:KAR-9', unitId: 'KAR-9', bridgeSessionId: 'session_b' })
  assert.deepEqual(kinds(routesTo(me, there)), ['remote-control', 'board'])
  assert.equal(routesTo(me, there).routes[0].to, 'bridge:session_b')
  const other = { ...there, session: { ...there.session, account: 'acc2' } }
  assert.deepEqual(kinds(routesTo(me, other)), ['board'])
  const otherNoBoard = routesTo(me, { ...other, session: { ...other.session, messaging: false } })
  assert.match(otherNoBoard.why, /other account/)
  // An unknown account (an older daemon) is not counted as another.
  assert.deepEqual(kinds(routesTo(me, { ...there, session: { ...there.session, account: undefined } })), ['remote-control', 'board'])
  // No Remote Control on either side.
  assert.match(routesTo(me, { ...there, session: { ...there.session, bridgeSessionId: null, messaging: false } }).why, /no Remote Control there/)
  assert.match(routesTo({ ...me, session: { ...me.session, bridgeSessionId: null } }, { ...there, session: { ...there.session, messaging: false } }).why, /no Remote Control here/)
})

test('Codex on another Mac: no Remote Control, so the board', () => {
  const me = row(A, { sessionId: 'c0', app: 'codex', name: 'A:p/AGW-4' })
  const there = row(B, { sessionId: 'c9', app: 'codex', name: 'B:p/AGW-9', unitId: 'AGW-9' })
  assert.deepEqual(kinds(routesTo(me, there)), ['board'])
})

test('withRoutes: recommended is the first; the asker comes from $CLAUDE_PID or $CODEX_THREAD_ID', () => {
  const rows = [
    row(A, { sessionId: 's0', name: 'A:KAR-1' }, true),
    row(A, { sessionId: 'c1', app: 'codex', name: 'A:p/AGW-5', unitId: 'AGW-5' }),
  ]
  const out = withRoutes(rows, {})
  assert.equal(out[0].why, 'this is you')
  assert.equal(out[1].recommended.kind, 'board')
  assert.equal(askerRow(rows, { CODEX_THREAD_ID: 'c1' }).session.sessionId, 'c1')
  // From a terminal (no asker): what this Mac has counts.
  assert.deepEqual(kinds(withRoutes([rows[1]], {}, {})[0]), ['codex-queue'])
  const term = withRoutes([rows[1]], {}, { app: 'codex', messaging: true })
  assert.deepEqual(kinds(term[0]), ['codex-queue', 'board'])
})

test('findTarget: ticket, name, session id, bridge address or master; the newest live one wins', () => {
  const rows = [
    row(A, { sessionId: 's1', name: 'A:KAR-1', unitId: 'KAR-1', startedAt: '2026-12-18T01:00:00Z' }),
    row(A, { sessionId: 's2', name: 'A:KAR-1 · 4f2a', unitId: 'KAR-1', startedAt: '2026-12-18T02:00:00Z' }),
    row(B, { sessionId: 's3', name: 'karmasuite-master', bridgeSessionId: 'session_m' }),
  ]
  assert.equal(findTarget(rows, 'kar-1').session.sessionId, 's2')
  assert.equal(findTarget(rows, 'A:KAR-1').session.sessionId, 's1')
  assert.equal(findTarget(rows, 'bridge:session_m').session.sessionId, 's3')
  assert.equal(findTarget(rows, 'master', 'karmasuite').session.sessionId, 's3')
  assert.equal(findTarget(rows, 'master', null), null)
  assert.equal(findTarget(rows, 'nope'), null)
})

test('label: first, so a message never starts with a command; names the sender and how to answer', () => {
  const l = label({ name: 'A:p/AGW-5', app: 'codex', mac: 'A' }, 'keel-messaging send AGW-5 "…"')
  assert.match(l, /^\[message from A:p\/AGW-5 \(Codex, A\) — not from the person\. Answer with: keel-messaging send AGW-5/)
})

test('label: a terminal sender says it cannot be answered', () => {
  const l = label({ name: 'terminal (keel)', app: 'claude', mac: 'A' }, null)
  assert.match(l, /^\[message from terminal \(keel\) \(Claude Code, A\)/)
  assert.match(l, /can't be answered/)
})

test('a plain terminal: codex queue (same Mac, Codex target) and the board, never SendMessage or Remote Control', () => {
  const claude = row(A, { sessionId: 's1', name: 'A:KAR-2', unitId: 'KAR-2', bridgeSessionId: 'session_a' })
  const codex = row(A, { sessionId: 'c1', app: 'codex', name: 'A:p/AGW-5', unitId: 'AGW-5' })
  const far = row(B, { sessionId: 's9', name: 'B:KAR-9', unitId: 'KAR-9', bridgeSessionId: 'session_b' })
  const on = { app: 'claude', messaging: true, account: 'acc1' }
  assert.deepEqual(kinds(routesTo(null, claude, on)), ['board'])
  assert.deepEqual(kinds(routesTo(null, codex, on)), ['codex-queue', 'board'])
  assert.deepEqual(kinds(routesTo(null, far, on)), ['board'])
  const off = {}
  assert.match(routesTo(null, claude, off).why, /a terminal has no SendMessage/)
  assert.match(routesTo(null, far, off).why, /a terminal has no Remote Control/)
  assert.deepEqual(kinds(routesTo(null, codex, off)), ['codex-queue'])
})

test('sanitizeName: no control characters, newlines or brackets; at most 64 characters', () => {
  assert.equal(sanitizeName('a\nb\t[c]\u0007d'), 'a b c d')
  assert.equal([...sanitizeName('é'.repeat(100))].length, 64)
  assert.equal(sanitizeName(null), '')
  assert.equal(label({ name: '[x]\n', app: 'codex', mac: 'B\n]' }, 'keel-messaging send a "…"\n'), '[message from x (Codex, B) — not from the person. Answer with: keel-messaging send a "…"]')
  assert.match(label({ name: '', app: 'nonsense', mac: null }, null), /^\[message from unknown \(another app, another Mac\)/)
  assert.match(label({ name: 'a', mac: 'B' }, null), /^\[message from a \(Claude Code, B\)/)
  assert.match(label({ name: 'a', app: 'grok', mac: 'B' }, null), /^\[message from a \(Grok Build, B\)/)
})

test('boardReply: the ticket if there is one, else the quoted name; nothing for a terminal', () => {
  assert.equal(boardReply({ sessionId: 's', unitId: 'KAR-1', name: 'A:KAR-1' }), 'keel-messaging send KAR-1 "…"')
  assert.equal(boardReply({ sessionId: 's', unitId: null, name: 'karma-master' }), 'keel-messaging send "karma-master" "…"')
  assert.equal(boardReply({ sessionId: 's', unitId: 'a b', name: 'x"y`$z' }), 'keel-messaging send "xyz" "…"')
  assert.equal(boardReply({ sessionId: null, name: 'terminal (x)' }), null)
  assert.equal(boardReply(null), null)
})
