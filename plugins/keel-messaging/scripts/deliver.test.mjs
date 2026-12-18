import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const DELIVER = fileURLToPath(new URL('./deliver.mjs', import.meta.url))

// One fake for keel-board and codex: logs argv and stdin, answers from responses.json by "<name> <args 0..1>".
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = process.env.FAKE_DIR, name = path.basename(process.argv[1]), args = process.argv.slice(2)
const input = name === 'keel-board' && args[0] === 'data' && args[1] === 'update' ? fs.readFileSync(0, 'utf8') : ''
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ name, args, input }) + '\\n')
const all = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'))
const r = all[name + ' ' + args.slice(0, 2).join(' ')] || all[name + ' ' + args[0]] || { status: 1, stderr: 'no canned answer' }
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); process.exit(r.status || 0)
`

const dev = (self) => ({ deviceId: self ? 'a' : 'b', label: self ? 'A' : 'B', name: 'Mac', self, stale: false })
const row = (s, self = true) => ({ device: dev(self), session: { name: null, unitId: null, projectId: 'proj-1', app: 'claude', startedAt: '2026-12-18T00:00:00Z', ...s } })
const rec = (uid, over = {}, data = {}) => ({
  uid,
  plugin: 'keel-messaging',
  collection: 'messages',
  projectId: 'proj-1',
  device: 'a',
  createdAt: '2026-12-18T10:00:00.000Z',
  data: {
    to: { sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex', deviceId: 'a' },
    from: { sessionId: 'm1', name: 'master', unitId: null, app: 'claude', deviceId: 'a', mac: 'A', project: 'proj-1' },
    text: 'status?',
    label: '[message from master (Claude Code, A)]',
    status: 'waiting',
    ...data,
  },
  ...over,
})

function setup(rows, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kdel-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const n of ['keel-board', 'codex']) {
    writeFileSync(join(bin, n), FAKE)
    chmodSync(join(bin, n), 0o755)
  }
  const responses = {
    'keel-board peers': { stdout: JSON.stringify({ rows }) },
    'keel-board data update': { stdout: '{}' },
    'keel-board data list': { stdout: '[]' },
    'codex queue': { stdout: 'queued' },
    ...extra,
  }
  writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses))
  const data = join(dir, 'data')
  const stateDir = join(dir, 'state')
  return { dir, data, stateDir, setResponses: (r) => writeFileSync(join(dir, 'responses.json'), JSON.stringify({ ...responses, ...r })) }
}

function deliver(box, input = {}) {
  const job = { job: 'deliver', trigger: 'record', project: { id: 'proj-1' }, device: { id: 'a' }, stateDir: box.stateDir, records: [], ...input }
  const r = spawnSync('node', [DELIVER], {
    encoding: 'utf8',
    input: JSON.stringify(job),
    env: { PATH: process.env.PATH, HOME: box.dir, FAKE_DIR: box.dir, KEEL_MESSAGING_DATA: box.data, KEEL_MESSAGING_KEEL_BOARD: join(box.dir, 'bin', 'keel-board'), KEEL_MESSAGING_CODEX: join(box.dir, 'bin', 'codex') },
  })
  const lines = r.stdout.trim().split('\n')
  return { ...r, summary: lines.length && lines[lines.length - 1] ? JSON.parse(lines[lines.length - 1]).summary : null }
}
const calls = (box) => (existsSync(join(box.dir, 'calls.log')) ? readFileSync(join(box.dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
const updates = (box) => calls(box).filter((c) => c.name === 'keel-board' && c.args[1] === 'update').map((c) => ({ uid: c.args[3], project: c.args[c.args.indexOf('--project') + 1], patch: JSON.parse(c.input) }))
const inbox = (box, sid) => {
  const d = join(box.data, 'inbox', sid)
  return existsSync(d) ? readdirSync(d).filter((n) => n.endsWith('.json')).sort() : []
}

// Local session files, under the box's HOME.
const claudeFile = (box, name, body) => {
  const d = join(box.dir, '.claude', 'sessions')
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, name), JSON.stringify(body))
}
const liveCodex = (box, sessionId, cwd, name = null) => {
  const d = join(box.dir, '.keel', 'plugins', 'keel', 'data', 'codex-sessions')
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${sessionId}.live.json`), JSON.stringify({ sessionId, cwd, name }))
  writeFileSync(join(d, `${sessionId}.json`), JSON.stringify({ sessionId, cwd: '/not/a/live/record/AGW-5' }))
}
const storeCalls = (box) => calls(box).filter((c) => c.name === 'keel-board')
const peersCalls = (box) => storeCalls(box).filter((c) => c.args[0] === 'peers').length

const codexRow = () => row({ sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex' })
const claudeRow = (over = {}) => row({ sessionId: 'k1', name: 'A:KAR-2', unitId: 'KAR-2', ...over })

test('codex target: codex queue with the label first, then delivered', () => {
  const box = setup([codexRow()])
  const r = deliver(box, { records: [rec('r1', {}, { text: '/compact please' })] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  const q = calls(box).find((c) => c.name === 'codex')
  assert.deepEqual(q.args.slice(0, 4), ['queue', '--thread', 'A:p/AGW-5', '--message'])
  assert.equal(q.args[4], '[message from master (Claude Code, A)]\n\n/compact please')
  const [u] = updates(box)
  assert.equal(u.uid, 'r1')
  assert.equal(u.project, 'proj-1')
  assert.equal(u.patch.status, 'delivered')
  assert.deepEqual(u.patch.deliveredTo, { sessionId: 'c1', name: 'A:p/AGW-5' })
  assert.ok(Date.parse(u.patch.deliveredAt))
})

test('codex failure: failed, with the first line of stderr', () => {
  const box = setup([codexRow()], { 'codex queue': { status: 1, stderr: 'no such thread\nmore' } })
  const r = deliver(box, { records: [rec('r1')] })
  assert.equal(r.status, 0)
  assert.deepEqual(updates(box)[0].patch, { status: 'failed', why: 'no such thread' })
})

test('Claude Code target: an inbox file, then handed', () => {
  const box = setup([claudeRow()])
  const r = deliver(box, { records: [rec('r1', {}, { to: { sessionId: 'k1', name: 'A:KAR-2', unitId: 'KAR-2', app: 'claude', deviceId: 'a' } })] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  const files = inbox(box, 'k1')
  assert.equal(files.length, 1)
  assert.match(files[0], /^2026-12-18T10:00:00\.000Z-r1\.json$/)
  const f = JSON.parse(readFileSync(join(box.data, 'inbox', 'k1', files[0]), 'utf8'))
  assert.equal(f.uid, 'r1')
  assert.equal(f.text, 'status?')
  assert.equal(f.label, '[message from master (Claude Code, A)]')
  assert.equal(f.project, 'proj-1')
  assert.equal(f.from.name, 'master')
  const [u] = updates(box)
  assert.equal(u.patch.status, 'handed')
  assert.deepEqual(u.patch.handedTo, { sessionId: 'k1', name: 'A:KAR-2' })
  assert.ok(!calls(box).some((c) => c.name === 'codex'))
})

test('target gone and no ticket: stays waiting, nothing written', () => {
  const box = setup([claudeRow()])
  const r = deliver(box, { records: [rec('r1', {}, { to: { sessionId: 'gone', name: 'x', unitId: null, app: 'claude', deviceId: 'a' } })] })
  assert.equal(r.status, 0)
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting')
  assert.deepEqual(updates(box), [])
  assert.deepEqual(inbox(box, 'k1'), [])
})

test('target gone, ticket has a newer session on this Mac: that one gets it; another Mac\'s does not', () => {
  const box = setup([
    row({ sessionId: 'old', name: 'A:KAR-2', unitId: 'KAR-2', startedAt: '2026-12-17T00:00:00Z' }),
    row({ sessionId: 'new', name: 'A:KAR-2', unitId: 'KAR-2', startedAt: '2026-12-18T09:00:00Z' }),
    row({ sessionId: 'far', unitId: 'KAR-2', startedAt: '2026-12-18T11:00:00Z' }, false),
  ])
  const r = deliver(box, { records: [rec('r1', {}, { to: { sessionId: 'gone', name: 'x', unitId: 'KAR-2', app: 'claude', deviceId: 'a' } })] })
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(inbox(box, 'new').length, 1)
  assert.equal(inbox(box, 'old').length, 0)
  assert.equal(inbox(box, 'far').length, 0)
  assert.deepEqual(updates(box)[0].patch.handedTo, { sessionId: 'new', name: 'A:KAR-2' })
})

test('the same text again from one sender within 60 s is dropped; a later one is not', () => {
  const box = setup([codexRow()])
  const first = rec('r1', { createdAt: '2026-12-18T10:00:00.000Z' })
  const again = rec('r2', { createdAt: '2026-12-18T10:00:30.000Z' })
  const late = rec('r3', { createdAt: '2026-12-18T10:02:00.000Z' })
  const other = rec('r4', { createdAt: '2026-12-18T10:02:10.000Z' }, { text: 'something else' })
  const r = deliver(box, { records: [late, again, first, other] })
  assert.equal(r.summary, '3 delivered, 0 handed, 0 waiting, 1 dropped')
  const byUid = Object.fromEntries(updates(box).map((u) => [u.uid, u.patch]))
  assert.equal(byUid.r1.status, 'delivered')
  assert.deepEqual(byUid.r2, { status: 'dropped', why: 'repeated' })
  assert.equal(byUid.r3.status, 'delivered')
  assert.equal(byUid.r4.status, 'delivered')
  assert.equal(calls(box).filter((c) => c.name === 'codex').length, 3)
})

test('the repeat guard holds across runs (state kept in stateDir)', () => {
  const box = setup([codexRow()])
  deliver(box, { records: [rec('r1')] })
  const r = deliver(box, { records: [rec('r2', { createdAt: '2026-12-18T10:00:20.000Z' })] })
  assert.match(r.summary, /1 dropped/)
})

test('at most 50 undelivered files in one inbox; the rest stay waiting', () => {
  const box = setup([claudeRow()])
  const dir = join(box.data, 'inbox', 'k1')
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 49; i++) writeFileSync(join(dir, `old-${String(i).padStart(2, '0')}.json`), '{}')
  const to = { sessionId: 'k1', name: 'A:KAR-2', unitId: 'KAR-2', app: 'claude', deviceId: 'a' }
  const records = [1, 2, 3].map((i) => rec(`r${i}`, { createdAt: `2026-12-18T10:0${i}:00.000Z` }, { to, text: `text ${i}` }))
  const r = deliver(box, { records })
  assert.equal(r.summary, '0 delivered, 1 handed, 2 waiting')
  assert.equal(inbox(box, 'k1').length, 50)
  assert.deepEqual(updates(box).map((u) => u.uid), ['r1'])
})

test('start with no records lists the waiting ones and delivers them oldest first', () => {
  const sent = [rec('r2', { createdAt: '2026-12-18T10:05:00.000Z' }, { text: 'second' }), rec('r1', { createdAt: '2026-12-18T10:01:00.000Z' }, { text: 'first' })]
  const box = setup([codexRow()], { 'keel-board data list': { stdout: JSON.stringify(sent) } })
  const r = deliver(box, { trigger: 'start', records: [] })
  assert.equal(r.summary, '2 delivered, 0 handed, 0 waiting')
  const list = calls(box).find((c) => c.args[1] === 'list')
  assert.deepEqual(list.args, ['data', 'list', 'keel-messaging/messages', '--project', 'proj-1', '--device', 'a'])
  assert.deepEqual(calls(box).filter((c) => c.name === 'codex').map((c) => c.args[4].split('\n\n')[1]), ['first', 'second'])
})

test('records that are not waiting are left alone', () => {
  const box = setup([codexRow()], { 'keel-board data list': { stdout: JSON.stringify([rec('r1', {}, { status: 'delivered' }), rec('r2', {}, { status: 'handed' })]) } })
  const r = deliver(box, { trigger: 'start', records: [] })
  assert.equal(r.summary, '0 delivered, 0 handed, 0 waiting')
  assert.deepEqual(updates(box), [])
  assert.ok(!calls(box).some((c) => c.name === 'keel-board' && c.args[0] === 'peers'))
})

test('a waiting message is tried again by the every run, with no store read when none waits', () => {
  const box = setup([])
  assert.equal(deliver(box, { records: [rec('r1')] }).summary, '0 delivered, 0 handed, 1 waiting')
  // The session appears (a local file shows it too).
  liveCodex(box, 'c1', '/work/AGW-5')
  writeFileSync(join(box.dir, 'responses.json'), JSON.stringify({ 'keel-board peers': { stdout: JSON.stringify({ rows: [codexRow()] }) }, 'keel-board data get': { stdout: JSON.stringify(rec('r1')) }, 'keel-board data update': { stdout: '{}' }, 'codex queue': {} }))
  const r = deliver(box, { trigger: 'every', records: [] })
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  const quiet = deliver(box, { trigger: 'every', records: [] })
  assert.equal(quiet.summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(calls(box).filter((c) => c.args[0] === 'peers').length, 2)
})

test('an update the board did not take is kept and sent again on the next run (no second delivery)', () => {
  const box = setup([codexRow()], { 'keel-board data update': { status: 2, stderr: 'store offline' } })
  const first = deliver(box, { records: [rec('r1')] })
  assert.equal(first.status, 1)
  assert.match(first.summary, /1 not yet told to the board/)
  box.setResponses({ 'keel-board data update': { stdout: '{}' } })
  const second = deliver(box, { trigger: 'every', records: [] })
  assert.equal(second.status, 0, second.stderr)
  assert.equal(calls(box).filter((c) => c.name === 'codex').length, 1)
  assert.equal(updates(box).at(-1).patch.status, 'delivered')
})

test('keel-board peers failing is a failed run (exit 1) and nothing is changed', () => {
  const box = setup([], { 'keel-board peers': { status: 2, stderr: 'store down' } })
  const r = deliver(box, { records: [rec('r1')] })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /cannot read peers: store down/)
  assert.deepEqual(updates(box), [])
})

const wait = (box, uid = 'r1', to = { sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex', deviceId: 'a' }) => {
  assert.match(deliver(box, { records: [rec(uid, {}, { to })] }).summary, /1 waiting/)
  assert.equal(JSON.parse(readFileSync(join(box.stateDir, 'state.json'), 'utf8')).targets[uid].unitId, to.unitId)
}
const arm = (box, rows, uid = 'r1') => box.setResponses({ 'keel-board peers': { stdout: JSON.stringify({ rows }) }, 'keel-board data get': { stdout: JSON.stringify(rec(uid)) } })
const every = (box) => deliver(box, { trigger: 'every', records: [] })

test('the state keeps what recognises a waiting target locally', () => {
  const box = setup([])
  deliver(box, { records: [rec('r1')] })
  const st = JSON.parse(readFileSync(join(box.stateDir, 'state.json'), 'utf8'))
  assert.deepEqual(st.waiting, ['r1'])
  assert.deepEqual(st.targets.r1, { sessionId: 'c1', unitId: 'AGW-5', name: 'A:p/AGW-5', app: 'codex', project: 'proj-1' })
})

test('a timed run with nothing waiting makes no calls at all', () => {
  const box = setup([codexRow()])
  claudeFile(box, '1.json', { sessionId: 'x', cwd: '/w/AGW-5' })
  const r = every(box)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '0 delivered, 0 handed, 0 waiting')
  assert.deepEqual(calls(box), [])
})

test('a timed run with a waiting message and no matching local session makes no keel-board call', () => {
  const box = setup([])
  wait(box)
  claudeFile(box, '1.json', { sessionId: 'other', cwd: '/w/KAR-9', name: 'A:KAR-9' })
  liveCodex(box, 'c9', '/w/AGW-50', 'A:p/AGW-50')
  arm(box, [codexRow()])
  const before = calls(box).length
  const r = every(box)
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting')
  assert.equal(calls(box).length, before)
  // Still kept, with its target, for the next run.
  const st = JSON.parse(readFileSync(join(box.stateDir, 'state.json'), 'utf8'))
  assert.deepEqual(st.waiting, ['r1'])
  assert.equal(st.targets.r1.unitId, 'AGW-5')
  // A plain (non-live) codex file and a .key file next to the Claude ones don't count.
  const d = join(box.dir, '.claude', 'sessions')
  writeFileSync(join(d, '1.abc.key'), 'AGW-5')
  assert.equal(calls(box).length, before)
  assert.equal(every(box).summary, '0 delivered, 0 handed, 1 waiting')
  assert.equal(calls(box).length, before)
})

test('a matching Claude session file starts the store path, which delivers', () => {
  const box = setup([])
  const to = { sessionId: 'gone', name: 'A:KAR-2', unitId: 'KAR-2', app: 'claude', deviceId: 'a' }
  wait(box, 'r1', to)
  const peers0 = peersCalls(box) // the first run, on the record, asked once
  assert.equal(every(box).summary, '0 delivered, 0 handed, 1 waiting')
  assert.equal(peersCalls(box), peers0)
  claudeFile(box, '42.json', { sessionId: 'k1', cwd: '/home/u/work/Kar-2/', name: 'A:KAR-2' })
  arm(box, [claudeRow()])
  box.setResponses({ 'keel-board data get': { stdout: JSON.stringify(rec('r1', {}, { to })) }, 'keel-board peers': { stdout: JSON.stringify({ rows: [claudeRow()] }) } })
  const r = every(box)
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(peersCalls(box), peers0 + 1)
  assert.equal(inbox(box, 'k1').length, 1)
  assert.equal(JSON.parse(readFileSync(join(box.stateDir, 'state.json'), 'utf8')).waiting.length, 0)
})

test('a unit in a Codex live record\'s cwd matches', () => {
  const box = setup([])
  wait(box, 'r1', { sessionId: 'gone', name: 'x', unitId: 'AGW-5', app: 'codex', deviceId: 'a' })
  liveCodex(box, 'c1', '/Users/x/git/agent-works-worktree/AGW-5')
  arm(box, [codexRow()])
  const r = every(box)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  assert.equal(calls(box).filter((c) => c.name === 'codex').length, 1)
})

test('the session id alone matches (any case); a name ending with the unit id matches', () => {
  const box = setup([])
  const to = { sessionId: 'K1', name: 'x', unitId: null, app: 'claude', deviceId: 'a' }
  wait(box, 'r1', to)
  const peers0 = peersCalls(box)
  claudeFile(box, '7.json', { sessionId: 'k1', cwd: '/anywhere' })
  box.setResponses({ 'keel-board peers': { stdout: JSON.stringify({ rows: [claudeRow()] }) }, 'keel-board data get': { stdout: JSON.stringify(rec('r1', {}, { to: { ...to, sessionId: 'k1' } })) } })
  assert.equal(every(box).summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(peersCalls(box), peers0 + 1)

  const box2 = setup([])
  wait(box2, 'r1', { sessionId: 'gone', name: 'x', unitId: 'AGW-5', app: 'codex', deviceId: 'a' })
  liveCodex(box2, 'c1', '/elsewhere', 'a:agent-works/agw-5')
  arm(box2, [codexRow()])
  assert.equal(every(box2).summary, '1 delivered, 0 handed, 0 waiting')
})

test('a state from before targets were kept is looked at once through the store', () => {
  const box = setup([codexRow()], { 'keel-board data get': { stdout: JSON.stringify(rec('r1')) } })
  mkdirSync(box.stateDir, { recursive: true })
  writeFileSync(join(box.stateDir, 'state.json'), JSON.stringify({ waiting: ['r1'], patches: {}, recent: {} }))
  assert.equal(every(box).summary, '1 delivered, 0 handed, 0 waiting')
})
