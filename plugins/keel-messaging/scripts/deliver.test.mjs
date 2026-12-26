import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync as fsRm, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
// The real keel-board refuses an update of anything that is not a record's UUID (exit 1), before it looks at the store.
if (name === 'keel-board' && args[0] === 'data' && args[1] === 'update' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args[3])) {
  process.stderr.write('"' + args[3] + '" is not a record uid (a UUID, as data add printed it)\\n'); process.exit(1)
}
const all = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'))
const r = all[name + ' ' + args.slice(0, 2).join(' ')] || all[name + ' ' + args[0]] || { status: 1, stderr: 'no canned answer' }
if (r.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, r.sleepMs)
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); process.exit(r.status || 0)
`

// Record ids are UUIDs, as keel-board makes them. U('r1') is always the same one, and r1 < r2 in order.
const U = (s) => {
  if (/^[0-9a-f]{8}-/.test(s)) return s
  const [, letter, n] = /^([a-z])(\d+)$/.exec(s)
  return `00000000-0000-4000-8000-${letter.charCodeAt(0).toString(16).padStart(4, '0')}${n.padStart(8, '0')}`
}

const PLUGINS = ['keel-messaging']
const sess = (s) => ({ name: null, unitId: null, projectId: 'proj-1', app: 'claude', plugins: PLUGINS, startedAt: '2026-12-18T00:00:00Z', ...s })
const devices = (selfSessions, otherSessions = []) => ({
  source: 'cache',
  self: 'a',
  devices: [
    { deviceId: 'a', label: 'A', name: 'Mac a', self: true, sessions: selfSessions },
    { deviceId: 'b', label: 'B', name: 'Mac b', self: false, sessions: otherSessions },
  ],
})
const rec = (uid, over = {}, data = {}) => ({
  uid,
  plugin: 'keel-messaging',
  collection: 'messages',
  projectId: 'proj-1',
  device: 'a',
  createdBy: 'a',
  createdAt: '2026-12-18T10:00:00.000Z',
  data: {
    to: { sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex', deviceId: 'a' },
    from: { sessionId: 'm1', name: 'master', unitId: null, app: 'claude', deviceId: 'a', mac: 'A', project: 'proj-1' },
    text: 'status?',
    status: 'waiting',
    ...data,
  },
  ...over,
})
const toClaude = { sessionId: 'k1', name: 'A:KAR-2', unitId: 'KAR-2', app: 'claude', deviceId: 'a' }

function setup(selfSessions, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kdel-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const n of ['keel-board', 'codex']) {
    writeFileSync(join(bin, n), FAKE)
    chmodSync(join(bin, n), 0o755)
  }
  const responses = {
    'keel-board devices': { stdout: JSON.stringify(devices(selfSessions)) },
    'keel-board data update': { stdout: '{}' },
    'keel-board data list': { stdout: '[]' },
    'codex queue': { stdout: 'queued' },
    ...extra,
  }
  writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses))
  const data = join(dir, 'data')
  const stateDir = join(dir, 'state')
  const setResponses = (r) => {
    Object.assign(responses, r)
    writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses))
  }
  // A Claude Code session is handed a message only when its module said it runs (inbox/<sid>/module.json).
  const mark = (sessions, seenAt = Date.now()) => {
    for (const x of sessions) {
      if (x.app === 'codex') continue
      mkdirSync(join(data, 'inbox', x.sessionId), { recursive: true })
      writeFileSync(join(data, 'inbox', x.sessionId, 'module.json'), JSON.stringify({ startedAt: new Date(seenAt).toISOString(), seenAt: new Date(seenAt).toISOString(), version: '0.1.0' }))
    }
  }
  mark(selfSessions)
  return {
    dir,
    data,
    stateDir,
    setResponses,
    mark,
    unmark: (sid) => remove(join(data, 'inbox', sid, 'module.json')),
    setDevices: (self, other) => {
      mark(self)
      setResponses({ 'keel-board devices': { stdout: JSON.stringify(devices(self, other)) } })
    },
  }
}
const remove = (f) => fsRm(f, { force: true })

// The test records are from 2026-12-18; the 7-day give-up is off unless a test turns it on (env KEEL_MESSAGING_GIVE_UP_MS='').
function deliver(box, input = {}, env = {}) {
  const job = { job: 'deliver', trigger: 'record', project: { id: 'proj-1' }, device: { id: 'a' }, stateDir: box.stateDir, records: [], ...input }
  const r = spawnSync('node', [DELIVER], {
    encoding: 'utf8',
    input: JSON.stringify(job),
    env: {
      PATH: process.env.PATH,
      HOME: box.dir,
      FAKE_DIR: box.dir,
      KEEL_MESSAGING_DATA: box.data,
      KEEL_MESSAGING_KEEL_BOARD: join(box.dir, 'bin', 'keel-board'),
      KEEL_MESSAGING_CODEX: join(box.dir, 'bin', 'codex'),
      KEEL_MESSAGING_GIVE_UP_MS: String(20 * 365 * 86_400_000),
      ...env,
    },
  })
  const lines = r.stdout.trim().split('\n')
  return { ...r, summary: lines.length && lines[lines.length - 1] ? JSON.parse(lines[lines.length - 1]).summary : null }
}
const every = (box, env) => deliver(box, { trigger: 'every', records: [] }, env)
const calls = (box) => (existsSync(join(box.dir, 'calls.log')) ? readFileSync(join(box.dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
const updates = (box) => calls(box).filter((c) => c.name === 'keel-board' && c.args[1] === 'update').map((c) => ({ uid: c.args[3], project: c.args[c.args.indexOf('--project') + 1], patch: JSON.parse(c.input) }))
const codexCalls = (box) => calls(box).filter((c) => c.name === 'codex')
const inboxDir = (box, sid) => join(box.data, 'inbox', sid)
const inbox = (box, sid) => {
  const d = inboxDir(box, sid)
  return existsSync(d) ? readdirSync(d).filter((n) => /^\d+-.*\.json$/.test(n)).sort() : []
}
const ls = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : [])
const state = (box) => JSON.parse(readFileSync(join(box.stateDir, 'state.json'), 'utf8'))
const report = (box, sid, uid, body) => {
  const d = join(inboxDir(box, sid), 'reports')
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${uid}.json`), JSON.stringify({ uid, project: 'proj-1', at: '2026-12-18T10:00:09.000Z', ...body }))
}

const codexS = () => sess({ sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex' })
const claudeS = (over = {}) => sess({ sessionId: 'k1', name: 'A:KAR-2', unitId: 'KAR-2', ...over })

test('codex target: codex queue with the label built here, first; then delivered', () => {
  const box = setup([codexS()])
  const r = deliver(box, { records: [rec(U('r1'), {}, { text: '/compact please' })] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  const q = codexCalls(box)[0]
  assert.deepEqual(q.args.slice(0, 4), ['queue', '--thread', 'A:p/AGW-5', '--message'])
  assert.equal(q.args[4], '[message from master (Claude Code, A) — not from the person. Answer with: keel-messaging send "master" "…"]\n\n/compact please')
  const [u] = updates(box)
  assert.equal(u.uid, U('r1'))
  assert.equal(u.project, 'proj-1')
  assert.equal(u.patch.status, 'delivered')
  assert.deepEqual(u.patch.deliveredTo, { sessionId: 'c1', name: 'A:p/AGW-5' })
  assert.ok(Date.parse(u.patch.deliveredAt))
  assert.ok(calls(box).some((c) => c.args[0] === 'devices' && c.args.includes('--cache')))
  assert.ok(!calls(box).some((c) => c.args[0] === 'peers' || c.args[1] === 'get'))
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [], 'a final record is not kept')
})

test('the label is built from the record: a stored label is ignored, the name is cleaned, the Mac is the createdBy device\'s, the app is claude or codex', () => {
  const box = setup([codexS()])
  const from = { sessionId: 'm1', name: `bad [name]\n/compact ${'x'.repeat(100)}`, unitId: 'KAR-7', app: 'weird', deviceId: 'b', mac: 'FAKE MAC' }
  deliver(box, { records: [rec(U('r1'), { createdBy: 'b' }, { from, label: '/compact', text: 'hi' })] })
  const msg = codexCalls(box)[0].args[4]
  const first = msg.split('\n\n')[0]
  assert.ok(first.startsWith('[message from bad name /compact xxxx'), first)
  assert.ok(!first.includes('\n') && !first.includes('FAKE') && !/\[.*\[/.test(first))
  const name = first.match(/^\[message from (.*) \(Claude Code, B\) — not from the person\. Answer with: keel-messaging send KAR-7 "…"\]$/)
  assert.ok(name, first)
  assert.ok([...name[1]].length <= 64)
  assert.ok(msg.startsWith('['))
  assert.equal(msg.endsWith('\n\nhi'), true)
  // A codex sender; a terminal sender (nobody to answer).
  const box2 = setup([codexS()])
  deliver(box2, { records: [rec(U('r1'), {}, { from: { sessionId: 'c0', name: 'A:p/AGW-4', unitId: null, app: 'codex' } }), rec(U('r2'), { createdAt: '2026-12-18T10:05:00.000Z' }, { from: { sessionId: null, name: 'terminal (keel)', app: 'claude' }, text: 'other' })] })
  const [m1, m2] = codexCalls(box2).map((c) => c.args[4])
  assert.match(m1, /^\[message from A:p\/AGW-4 \(Codex, A\)/)
  assert.match(m2, /^\[message from terminal \(keel\) \(Claude Code, A\) — not from the person\. It can't be answered: a terminal sent it\]/)
})

test('codex failure: waiting with the first line of stderr (told once), tried again every run, failed after five', () => {
  const box = setup([codexS()], { 'codex queue': { status: 1, stderr: 'no such thread\nmore' } })
  const r = deliver(box, { records: [rec(U('r1'))] })
  assert.equal(r.status, 0)
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting')
  assert.deepEqual(updates(box).map((u) => u.patch), [{ status: 'waiting', why: 'no such thread' }])
  assert.ok(!(U('r1') in state(box).done))
  for (let i = 0; i < 3; i++) every(box)
  assert.equal(codexCalls(box).length, 4)
  assert.equal(updates(box).length, 1, 'the same why is not told again')
  const last = every(box)
  assert.match(last.summary, /1 failed/)
  assert.equal(codexCalls(box).length, 5)
  assert.deepEqual(updates(box).at(-1).patch, { status: 'failed', why: 'codex queue failed 5 times: no such thread' })
  assert.equal(state(box).done[U('r1')].status, 'failed')
  assert.equal(every(box).summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(codexCalls(box).length, 5)
})

test('a missing codex binary waits, then is delivered when it is there; the why told for waiting is cleared', () => {
  const box = setup([codexS()])
  // KEEL_MESSAGING_CODEX points at a file that does not exist: spawn fails with ENOENT.
  const gone = deliver(box, { records: [rec(U('r1'))] }, { KEEL_MESSAGING_CODEX: join(box.dir, 'bin', 'nope') })
  assert.equal(gone.summary, '0 delivered, 0 handed, 1 waiting')
  assert.match(updates(box)[0].patch.why, /codex: /)
  const ok = every(box)
  assert.equal(ok.summary, '1 delivered, 0 handed, 0 waiting')
  assert.deepEqual(updates(box).at(-1).patch.why, null)
  assert.equal(updates(box).at(-1).patch.status, 'delivered')
})

test('a codex call that times out may have queued: delivered with a note, never sent again', () => {
  const box = setup([codexS()], { 'codex queue': { stdout: 'queued', sleepMs: 5000 } })
  const r = deliver(box, { records: [rec(U('r1'))] }, { KEEL_MESSAGING_CODEX_TIMEOUT_MS: '2500' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  const patch = updates(box)[0].patch
  assert.equal(patch.status, 'delivered')
  assert.equal(patch.note, 'codex queue timed out; probably queued')
  assert.equal(codexCalls(box).length, 1)
  every(box)
  assert.equal(codexCalls(box).length, 1)
})

test('a run killed inside the codex call is known to have tried: the next run does not queue again', () => {
  const box = setup([codexS()])
  deliver(box, { records: [rec(U('r2'))] }) // makes the state folders
  const st = state(box)
  // What the killed run left: the record saved, and the call marked as made.
  writeFileSync(join(box.stateDir, 'waiting', `${U('r1')}.json`), JSON.stringify(rec(U('r1'), {}, { text: 'the one that was cut off' })))
  st.codexPending = { [U('r1')]: { at: Date.now() - 100_000 } }
  writeFileSync(join(box.stateDir, 'state.json'), JSON.stringify(st))
  const before = codexCalls(box).length
  const r = every(box)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  assert.equal(codexCalls(box).length, before)
  assert.equal(updates(box).at(-1).patch.note, 'codex queue was cut off; probably queued')
})

test('Claude Code target: record kept, a file in the inbox, handed', () => {
  const box = setup([claudeS()])
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  const files = inbox(box, 'k1')
  assert.deepEqual(files, [`1797588000000-${U('r1')}.json`])
  const f = JSON.parse(readFileSync(join(inboxDir(box, 'k1'), files[0]), 'utf8'))
  assert.equal(f.uid, U('r1'))
  assert.equal(f.text, '[message from master (Claude Code, A) — not from the person. Answer with: keel-messaging send "master" "…"]\n\nstatus?')
  assert.equal(f.project, 'proj-1')
  assert.deepEqual(readJson(join(box.stateDir, 'handed', `${U('r1')}.json`)), { sessionId: 'k1', name: 'A:KAR-2', file: files[0], misses: 0, at: readJson(join(box.stateDir, 'handed', `${U('r1')}.json`)).at })
  assert.ok(Math.abs(readJson(join(box.stateDir, 'handed', `${U('r1')}.json`)).at - Date.now()) < 60_000)
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r1')}.json`], 'the record stays while it is handed')
  const [u] = updates(box)
  assert.equal(u.patch.status, 'handed')
  assert.deepEqual(u.patch.handedTo, { sessionId: 'k1', name: 'A:KAR-2' })
  assert.equal(codexCalls(box).length, 0)
})
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))

test('a session without keel-messaging: named -> failed with why; a ticket waits for one that has it', () => {
  const box = setup([claudeS({ plugins: [] }), sess({ sessionId: 'k5', name: 'A:KAR-5', unitId: 'KAR-5', plugins: undefined })])
  const r = deliver(box, {
    records: [
      rec(U('r1'), {}, { to: { ...toClaude, unitId: null } }),
      rec(U('r2'), { createdAt: '2026-12-18T10:01:00.000Z' }, { to: { sessionId: 'gone', name: null, unitId: 'KAR-5', app: 'claude', deviceId: 'a' }, text: 'two' }),
    ],
  })
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting, 1 failed')
  assert.deepEqual(updates(box).map((u) => [u.uid, u.patch.status]), [[U('r1'), 'failed']])
  assert.match(updates(box)[0].patch.why, /no keel-messaging/)
  assert.deepEqual(inbox(box, 'k5'), [])
})

test('target gone and no ticket: stays waiting, kept locally, nothing written', () => {
  const box = setup([claudeS()])
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: { sessionId: 'gone', name: 'x', unitId: null, app: 'claude', deviceId: 'a' } })] })
  assert.equal(r.status, 0)
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting')
  assert.deepEqual(updates(box), [])
  assert.deepEqual(inbox(box, 'k1'), [])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r1')}.json`])
})

test('target gone, ticket has a newer session on this Mac: that one gets it; another Mac\'s does not', () => {
  const box = setup([])
  box.setDevices(
    [sess({ sessionId: 'old', name: 'A:KAR-2', unitId: 'KAR-2', startedAt: '2026-12-17T00:00:00Z' }), sess({ sessionId: 'new', name: 'A:KAR-2', unitId: 'KAR-2', startedAt: '2026-12-18T09:00:00Z' })],
    [sess({ sessionId: 'far', unitId: 'KAR-2', startedAt: '2026-12-18T11:00:00Z' })],
  )
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: { sessionId: 'gone', name: 'x', unitId: 'KAR-2', app: 'claude', deviceId: 'a' } })] })
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(inbox(box, 'new').length, 1)
  assert.equal(inbox(box, 'old').length + inbox(box, 'far').length, 0)
})

test('the master (no ticket) is found again by its exact name after a restart', () => {
  const box = setup([sess({ sessionId: 'm2', name: 'agent-works-master' }), sess({ sessionId: 'm3', name: 'agent-works-master-2' })])
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: { sessionId: 'm1-old', name: 'agent-works-master', unitId: null, app: 'claude', deviceId: 'a' } })] })
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(inbox(box, 'm2').length, 1)
})

test('the same text again from one sender within 60 s is dropped; a later one is not', () => {
  const box = setup([codexS()])
  const first = rec(U('r1'), { createdAt: '2026-12-18T10:00:00.000Z' })
  const again = rec(U('r2'), { createdAt: '2026-12-18T10:00:30.000Z' })
  const late = rec(U('r3'), { createdAt: '2026-12-18T10:02:00.000Z' })
  const other = rec(U('r4'), { createdAt: '2026-12-18T10:02:10.000Z' }, { text: 'something else' })
  const r = deliver(box, { records: [late, again, first, other] })
  assert.equal(r.summary, '3 delivered, 0 handed, 0 waiting, 1 dropped')
  const byUid = Object.fromEntries(updates(box).map((u) => [u.uid, u.patch]))
  assert.equal(byUid[U('r1')].status, 'delivered')
  assert.deepEqual(byUid[U('r2')], { status: 'dropped', why: 'repeated' })
  assert.equal(codexCalls(box).length, 3)
})

test('the repeat guard holds across runs; a record handed back to waiting is not its own repeat', () => {
  // Times near now: the guard forgets what is over 10 minutes old by the clock, between runs.
  const box = setup([codexS()]), t0 = Date.now() - 60_000
  deliver(box, { records: [rec(U('r1'), { createdAt: new Date(t0).toISOString() })] })
  assert.match(deliver(box, { records: [rec(U('r2'), { createdAt: new Date(t0 + 20_000).toISOString() })] }).summary, /1 dropped/)
})

test('a record seen again after it was delivered is skipped (no second codex queue, no second update)', () => {
  const box = setup([codexS()])
  deliver(box, { records: [rec(U('r1'))] })
  const r = deliver(box, { records: [rec(U('r1'))] })
  assert.equal(r.summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(codexCalls(box).length, 1)
  assert.equal(updates(box).length, 1)
  // At the daemon's start the store may still list it as waiting (an update that was lost): same.
  box.setResponses({ 'keel-board data list': { stdout: JSON.stringify([rec(U('r1'))]) } })
  deliver(box, { trigger: 'start', records: [] })
  assert.equal(codexCalls(box).length, 1)
})

test('no duplicate codex queue when the board could not be told: the patch is kept and sent next run', () => {
  const box = setup([codexS()], { 'keel-board data update': { status: 2, stderr: 'store offline' } })
  const first = deliver(box, { records: [rec(U('r1'))] })
  assert.equal(first.status, 1)
  assert.match(first.summary, /1 not yet told to the board/)
  box.setResponses({ 'keel-board data update': { stdout: '{}' } })
  const second = every(box)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(codexCalls(box).length, 1)
  assert.equal(updates(box).at(-1).patch.status, 'delivered')
  assert.deepEqual(state(box).patches, {})
})

test('only the latest pending patch per record is kept', () => {
  const box = setup([claudeS()], { 'keel-board data update': { status: 2, stderr: 'offline' } })
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  assert.equal(state(box).patches[U('r1')].status, 'handed')
  report(box, 'k1', U('r1'), { status: 'delivered' })
  every(box)
  assert.equal(state(box).patches[U('r1')].status, 'delivered')
  assert.equal(Object.keys(state(box).patches).length, 1)
})

test('a full inbox (50 files) waits: the rest stay waiting, not dropped', () => {
  const box = setup([claudeS()])
  const dir = inboxDir(box, 'k1')
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 49; i++) writeFileSync(join(dir, `${String(1000 + i).padStart(13, '0')}-old${String(i).padStart(2, '0')}.json`), '{}')
  const records = [1, 2, 3].map((i) => rec(U(`r${i}`), { createdAt: `2026-12-18T10:0${i}:00.000Z` }, { to: toClaude, text: `text ${i}` }))
  const r = deliver(box, { records })
  assert.equal(r.summary, '0 delivered, 1 handed, 2 waiting')
  assert.equal(inbox(box, 'k1').length, 50)
  assert.deepEqual(updates(box).map((u) => u.uid), [U('r1')])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r1')}.json`, `${U('r2')}.json`, `${U('r3')}.json`])
})

test('at most 10 messages a minute from one sender to one target; the rest wait for a later run', () => {
  const box = setup([claudeS()])
  const records = Array.from({ length: 12 }, (_, i) => rec(U(`r${String(i).padStart(2, '0')}`), { createdAt: `2026-12-18T10:${String(i).padStart(2, '0')}:00.000Z` }, { to: toClaude, text: `text ${i}` }))
  assert.equal(deliver(box, { records }).summary, '0 delivered, 10 handed, 2 waiting')
  assert.equal(inbox(box, 'k1').length, 10)
  assert.equal(every(box).summary, '0 delivered, 0 handed, 2 waiting')
  // A minute later (the stamps are old):
  const st = state(box)
  for (const k of Object.keys(st.sent)) st.sent[k] = st.sent[k].map((t) => t - 61_000)
  writeFileSync(join(box.stateDir, 'state.json'), JSON.stringify(st))
  assert.equal(every(box).summary, '0 delivered, 2 handed, 0 waiting')
  assert.equal(inbox(box, 'k1').length, 12)
})

test('another sender is not held by the first one\'s limit', () => {
  const box = setup([claudeS()])
  const mine = Array.from({ length: 10 }, (_, i) => rec(U(`a${String(i).padStart(2, '0')}`), { createdAt: `2026-12-18T10:${String(i).padStart(2, '0')}:00.000Z` }, { to: toClaude, text: `t${i}` }))
  const other = rec(U('b00'), { createdAt: '2026-12-18T11:00:00.000Z' }, { to: toClaude, from: { sessionId: 'x', name: 'someone', unitId: 'KAR-9', app: 'claude' }, text: 'hello' })
  assert.equal(deliver(box, { records: [...mine, other] }).summary, '0 delivered, 11 handed, 0 waiting')
})

test('start with no records lists the store\'s waiting ones and delivers them oldest first', () => {
  const sent = [rec(U('r2'), { createdAt: '2026-12-18T10:05:00.000Z' }, { text: 'second' }), rec(U('r1'), { createdAt: '2026-12-18T10:01:00.000Z' }, { text: 'first' })]
  const box = setup([codexS()], { 'keel-board data list': { stdout: JSON.stringify(sent) } })
  const r = deliver(box, { trigger: 'start', records: [] })
  assert.equal(r.summary, '2 delivered, 0 handed, 0 waiting')
  const list = calls(box).find((c) => c.args[1] === 'list')
  assert.deepEqual(list.args.slice(0, 7), ['data', 'list', 'keel-messaging/messages', '--project', 'proj-1', '--device', 'a'])
  // Only the last week's, at most 500.
  assert.equal(list.args[7], '--since')
  assert.ok(Math.abs(Date.parse(list.args[8]) - (Date.now() - 7 * 86_400_000)) < 120_000)
  assert.deepEqual(list.args.slice(9), ['--limit', '500'])
  assert.deepEqual(codexCalls(box).map((c) => c.args[4].split('\n\n')[1]), ['first', 'second'])
})

test('records that are not waiting are left alone', () => {
  const box = setup([codexS()], { 'keel-board data list': { stdout: JSON.stringify([rec(U('r1'), {}, { status: 'delivered' }), rec(U('r2'), {}, { status: 'handed' })]) } })
  const r = deliver(box, { trigger: 'start', records: [] })
  assert.equal(r.summary, '0 delivered, 0 handed, 0 waiting')
  assert.deepEqual(updates(box), [])
  assert.ok(!calls(box).some((c) => c.args[0] === 'devices'))
})

test('a timed run with nothing waiting or handed makes no calls at all', () => {
  const box = setup([codexS()])
  const r = every(box)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '0 delivered, 0 handed, 0 waiting')
  assert.deepEqual(calls(box), [])
})

test('a waiting message is tried again by the every run (from its saved copy, no store read) once its session runs', () => {
  const box = setup([])
  assert.equal(deliver(box, { records: [rec(U('r1'))] }).summary, '0 delivered, 0 handed, 1 waiting')
  box.setDevices([codexS()])
  const r = every(box)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting')
  assert.ok(!calls(box).some((c) => c.args[0] === 'data' && c.args[1] !== 'update'))
  assert.equal(every(box).summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(codexCalls(box).length, 1)
})

test('the daemon\'s devices cache failing: exit 1, the message is kept and nothing is changed', () => {
  const box = setup([], { 'keel-board devices': { status: 2, stderr: 'no cache yet' } })
  const r = deliver(box, { records: [rec(U('r1'))] })
  assert.equal(r.status, 1)
  assert.match(r.summary, /problem: cannot read devices: no cache yet/)
  assert.deepEqual(updates(box), [])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r1')}.json`])
  box.setDevices([codexS()])
  assert.equal(every(box).summary, '1 delivered, 0 handed, 0 waiting')
})

test('the module\'s report becomes the final status; the report and the done/ file are deleted', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude }), rec(U('r2'), { createdAt: '2026-12-18T10:03:00.000Z' }, { to: toClaude, text: 'two' })] })
  const dir = inboxDir(box, 'k1')
  for (const n of inbox(box, 'k1')) {
    mkdirSync(join(dir, 'done'), { recursive: true })
    writeFileSync(join(dir, 'done', n), readFileSync(join(dir, n)))
    writeFileSync(join(dir, n), '')
  }
  for (const n of inbox(box, 'k1')) rmSync(join(dir, n))
  report(box, 'k1', U('r1'), { status: 'delivered' })
  report(box, 'k1', U('r2'), { status: 'dropped', why: 'hook refused' })
  const r = every(box)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.summary, '1 delivered, 0 handed, 0 waiting, 1 dropped')
  const byUid = Object.fromEntries(updates(box).map((u) => [u.uid, u.patch]))
  assert.equal(byUid[U('r1')].status, 'delivered')
  assert.equal(byUid[U('r1')].deliveredAt, '2026-12-18T10:00:09.000Z')
  assert.deepEqual(byUid[U('r1')].deliveredTo, { sessionId: 'k1', name: 'A:KAR-2' })
  assert.deepEqual(updates(box).filter((u) => u.uid === U('r2')).at(-1).patch, { status: 'dropped', why: 'hook refused' })
  assert.deepEqual(ls(join(dir, 'reports')), [])
  assert.deepEqual(ls(join(dir, 'done')), [])
  assert.deepEqual(ls(join(box.stateDir, 'handed')), [])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [])
  assert.deepEqual(Object.keys(state(box).done).sort(), [U('r1'), U('r2')])
  // Final: nothing comes back.
  assert.equal(every(box).summary, '0 delivered, 0 handed, 0 waiting')
})
const rmSync = (f) => unlinkSync(f)

test('a report of another project, or a session still running with its file untaken, is left alone', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  report(box, 'k1', U('r1'), { status: 'delivered', project: 'proj-2' })
  const r = every(box)
  assert.equal(r.summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(updates(box).length, 1)
  assert.deepEqual(ls(join(inboxDir(box, 'k1'), 'reports')), [`${U('r1')}.json`])
  assert.equal(inbox(box, 'k1').length, 1)
  assert.equal(ls(join(box.stateDir, 'handed')).length, 1)
})

test('handed, then the session ends before it took the file: the file is taken out, the record is waiting and goes to the ticket\'s next session', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  assert.equal(inbox(box, 'k1').length, 1)
  // The old session is gone; a new one works on the same ticket (the file may be in taking/ too).
  mkdirSync(join(inboxDir(box, 'k1'), 'taking'), { recursive: true })
  const name = inbox(box, 'k1')[0]
  renameSync(join(inboxDir(box, 'k1'), name), join(inboxDir(box, 'k1'), 'taking', name))
  box.setDevices([claudeS({ sessionId: 'k2', startedAt: '2026-12-18T12:00:00Z' })])
  // In taking/ the message may have been submitted: it is taken back only when the session stayed gone for two runs.
  const first = every(box)
  assert.equal(first.summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(ls(join(inboxDir(box, 'k1'), 'taking')).length, 1)
  assert.equal(readJson(join(box.stateDir, 'handed', `${U('r1')}.json`)).gone, 1)
  const r = every(box)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.summary, /1 handed.*1 sent back to waiting/)
  assert.deepEqual(ls(join(inboxDir(box, 'k1'), 'taking')), [])
  assert.deepEqual(inbox(box, 'k1'), [])
  assert.equal(inbox(box, 'k2').length, 1)
  assert.equal(JSON.parse(readFileSync(join(inboxDir(box, 'k2'), inbox(box, 'k2')[0]), 'utf8')).uid, U('r1'))
  assert.deepEqual(updates(box).map((u) => u.patch.status), ['handed', 'waiting', 'handed'])
  assert.deepEqual(updates(box)[2].patch.handedTo, { sessionId: 'k2', name: 'A:KAR-2' })
  assert.equal(readJson(join(box.stateDir, 'handed', `${U('r1')}.json`)).sessionId, 'k2')
  assert.ok(!(U('r1') in state(box).done), 'handed again, not final')
})

test('handed, session gone, no new session: the record waits (and is not its own repeat when it is delivered later)', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  box.setDevices([])
  assert.match(every(box).summary, /0 handed, 1 waiting, 1 sent back to waiting/)
  assert.equal(inbox(box, 'k1').length, 0)
  assert.deepEqual(ls(join(box.stateDir, 'handed')), [])
  assert.equal(JSON.parse(readFileSync(join(box.stateDir, 'waiting', `${U('r1')}.json`), 'utf8')).data.status, 'waiting')
  box.setDevices([claudeS({ sessionId: 'k3' })])
  const r = every(box)
  assert.match(r.summary, /1 handed/)
  assert.ok(!updates(box).some((u) => u.patch.status === 'dropped'))
  assert.equal(inbox(box, 'k3').length, 1)
})

test('a file in done/ with no report (the module moves one there only for a file that was not a message): dropped, "no report", the session running or not', () => {
  for (const gone of [false, true]) {
    const box = setup([claudeS()])
    deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
    const dir = inboxDir(box, 'k1')
    const name = inbox(box, 'k1')[0]
    mkdirSync(join(dir, 'done'), { recursive: true })
    renameSync(join(dir, name), join(dir, 'done', name))
    if (gone) box.setDevices([])
    assert.match(every(box).summary, /1 dropped/)
    assert.deepEqual(updates(box).at(-1).patch, { status: 'dropped', why: 'no report' })
    assert.deepEqual(ls(join(dir, 'done')), [])
    assert.deepEqual(ls(join(box.stateDir, 'handed')), [])
  }
})

test('handed, session gone, the file still in inbox/: taken back at once (nothing was submitted)', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  box.setDevices([claudeS({ sessionId: 'k2', startedAt: '2026-12-18T12:00:00Z' })])
  assert.match(every(box).summary, /1 handed.*1 sent back to waiting/)
  assert.deepEqual(inbox(box, 'k1'), [])
  assert.equal(inbox(box, 'k2').length, 1)
  assert.equal(state(box).bounces[U('r1')], undefined, 'a session that ended is not counted against the message')
})

test('handed, session gone, the file is nowhere: looked for a few runs, then sent again', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  rmSync(join(inboxDir(box, 'k1'), inbox(box, 'k1')[0]))
  box.setDevices([])
  for (let i = 1; i <= 3; i++) {
    every(box)
    assert.equal(readJson(join(box.stateDir, 'handed', `${U('r1')}.json`)).misses, i)
  }
  every(box)
  every(box)
  assert.deepEqual(ls(join(box.stateDir, 'handed')), [])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r1')}.json`])
  assert.equal(updates(box).at(-1).patch.status, 'waiting')
})

test('handed with its session still running: left as it is (the module will take it)', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  const before = calls(box).length
  assert.equal(every(box).summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(inbox(box, 'k1').length, 1)
  assert.equal(updates(box).length, 1)
  assert.ok(calls(box).length > before) // only the devices cache was read
  assert.deepEqual(calls(box).slice(before).map((c) => c.args[0]), ['devices'])
})

test('a throw on one message does not lose the others; the state is saved; five throws fail it', () => {
  const box = setup([claudeS(), codexS()])
  // A folder stands where the message file goes: writing it throws.
  mkdirSync(join(inboxDir(box, 'k1'), `1797588000000-${U('r1')}.json`), { recursive: true })
  const records = [rec(U('r1'), {}, { to: toClaude }), rec(U('r2'), { createdAt: '2026-12-18T10:09:00.000Z' }, { text: 'codex one' })]
  const r = deliver(box, { records })
  assert.equal(r.status, 1)
  assert.match(r.summary, /1 delivered/)
  assert.match(r.summary, new RegExp(`problem: ${U('r1')}:`))
  assert.equal(state(box).tries[U('r1')], 1)
  assert.equal(state(box).done[U('r2')].status, 'delivered')
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r1')}.json`])
  assert.deepEqual(ls(join(box.stateDir, 'handed')), [])
  for (let i = 0; i < 4; i++) every(box)
  assert.equal(state(box).done[U('r1')].status, 'failed')
  assert.match(updates(box).at(-1).patch.why, /failed 5 times/)
})

test('runs of two projects share the inbox tree but touch only their own files', () => {
  const box = setup([claudeS(), claudeS({ sessionId: 'k9', name: 'A:KAR-9', unitId: 'KAR-9', projectId: 'proj-2' })])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  // A message of project 2, handed by its own job (its state folder is another one), reported.
  const other = { ...box, stateDir: join(box.dir, 'state2') }
  deliver(other, { project: { id: 'proj-2' }, records: [rec(U('p2'), { projectId: 'proj-2' }, { to: { sessionId: 'k9', name: 'A:KAR-9', unitId: 'KAR-9', app: 'claude', deviceId: 'a' }, text: 'for two' })] })
  report(box, 'k9', U('p2'), { status: 'delivered', project: 'proj-2' })
  assert.equal(every(box).summary, '0 delivered, 0 handed, 0 waiting')
  assert.ok(!updates(box).some((u) => u.uid === U('p2') && u.patch.status === 'delivered'))
  assert.deepEqual(ls(join(inboxDir(box, 'k9'), 'reports')), [`${U('p2')}.json`])
  assert.equal(deliver(other, { project: { id: 'proj-2' }, trigger: 'every', records: [] }).summary, '1 delivered, 0 handed, 0 waiting')
  // A record of another project in this job's input is not taken.
  const foreign = deliver(box, { records: [rec(U('x1'), { projectId: 'proj-9' }, { to: toClaude, text: 'foreign' })] })
  assert.ok(!ls(join(box.stateDir, 'waiting')).includes(`${U('x1')}.json`), foreign.stderr)
})

test('the module\'s done/ files older than a week go (this project\'s, and ones that are not messages); other projects\' stay', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  const done = join(inboxDir(box, 'k1'), 'done')
  mkdirSync(done, { recursive: true })
  writeFileSync(join(done, 'mine.json'), JSON.stringify({ uid: 'm', project: 'proj-1' }))
  writeFileSync(join(done, 'theirs.json'), JSON.stringify({ uid: 't', project: 'proj-2' }))
  writeFileSync(join(done, 'new.json'), JSON.stringify({ uid: 'n', project: 'proj-1' }))
  const old = new Date(Date.now() - 8 * 86_400_000)
  for (const n of ['mine.json', 'theirs.json']) utimesSync(join(done, n), old, old)
  const st = state(box)
  assert.ok(st.prunedAt > 0, 'pruned in the first run, then once an hour')
  st.prunedAt = 0
  writeFileSync(join(box.stateDir, 'state.json'), JSON.stringify(st))
  every(box)
  assert.deepEqual(ls(done), ['new.json', 'theirs.json'])
})

test('final statuses are remembered 14 days (a record seen again within that is skipped) and then forgotten', () => {
  const box = setup([codexS()])
  deliver(box, { records: [rec(U('r1'))] })
  const st = state(box)
  st.done[U('r1')].at = Date.now() - 10 * 86_400_000
  st.done[U('r0')] = { status: 'failed', at: Date.now() }
  st.done[U('r2')] = { status: 'failed', at: Date.now() - 15 * 86_400_000 }
  writeFileSync(join(box.stateDir, 'state.json'), JSON.stringify(st))
  every(box)
  assert.deepEqual(Object.keys(state(box).done).sort(), [U('r0'), U('r1')])
  deliver(box, { records: [rec(U('r1'))] })
  assert.equal(codexCalls(box).length, 1, 'ten days on it is still skipped')
})

test('a ticket message whose named session lacks keel-messaging goes to another session of the ticket that has it; a null session id (idle send) finds the ticket', () => {
  const box = setup([claudeS({ plugins: [] }), claudeS({ sessionId: 'k4', startedAt: '2026-12-18T08:00:00Z' })])
  const r = deliver(box, {
    records: [
      rec(U('r1'), {}, { to: toClaude }),
      rec(U('r2'), { createdAt: '2026-12-18T10:01:00.000Z' }, { to: { sessionId: null, name: null, unitId: 'KAR-2', app: null, deviceId: 'a' }, text: 'idle send' }),
    ],
  })
  assert.equal(r.summary, '0 delivered, 2 handed, 0 waiting')
  assert.deepEqual(inbox(box, 'k1'), [])
  assert.equal(inbox(box, 'k4').length, 2)
})

// ---- the module's marker: a session is handed a message only when its module said it runs ----

const handedFile = (box, uid) => join(box.stateDir, 'handed', `${U(uid)}.json`)
const editJson = (file, fn) => writeFileSync(file, JSON.stringify(fn(readJson(file))))
const editState = (box, fn) => editJson(join(box.stateDir, 'state.json'), (st) => fn(st) ?? st)

test('no module marker: the session is not handed the file; the message waits with why (told once), and is handed when the module is there; the why is cleared', () => {
  const box = setup([claudeS()])
  box.unmark('k1') // a session opened before keel-messaging was switched on: its `plugins` say yes, no module runs
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting')
  assert.deepEqual(inbox(box, 'k1'), [])
  assert.deepEqual(updates(box).map((u) => u.patch), [{ status: 'waiting', why: 'no keel-messaging module in that session yet' }])
  every(box)
  assert.equal(updates(box).length, 1, 'the same why is not told again')
  box.mark([claudeS()])
  assert.equal(every(box).summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(inbox(box, 'k1').length, 1)
  assert.deepEqual(updates(box).at(-1).patch.why, null)
  assert.equal(updates(box).at(-1).patch.status, 'handed')
})

test('a stale marker (module not seen for over 5 minutes) is as good as none', () => {
  const box = setup([claudeS()])
  box.mark([claudeS()], Date.now() - 6 * 60_000)
  assert.equal(deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] }).summary, '0 delivered, 0 handed, 1 waiting')
  box.mark([claudeS()], Date.now() - 4 * 60_000)
  assert.equal(every(box).summary, '0 delivered, 1 handed, 0 waiting')
})

test('a ticket goes to another session of it that has a marker; the one without waits', () => {
  const box = setup([claudeS({ sessionId: 'old', startedAt: '2026-12-18T08:00:00Z' }), claudeS({ sessionId: 'new', startedAt: '2026-12-18T09:00:00Z' })])
  box.unmark('new')
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: { ...toClaude, sessionId: 'new' } })] })
  assert.equal(r.summary, '0 delivered, 1 handed, 0 waiting')
  assert.equal(inbox(box, 'old').length, 1)
  assert.equal(inbox(box, 'new').length, 0)
})

test('a message for a named session with no module waits; a codex session needs no marker', () => {
  const box = setup([claudeS(), codexS()])
  box.unmark('k1')
  const r = deliver(box, { records: [rec(U('r1'), {}, { to: { ...toClaude, unitId: null } }), rec(U('r2'), { createdAt: '2026-12-18T10:05:00.000Z' }, { text: 'codex one' })] })
  assert.equal(r.summary, '1 delivered, 0 handed, 1 waiting')
  assert.equal(codexCalls(box).length, 1)
})

test('module.json is not a message: it is not counted in the 50-file limit', () => {
  const box = setup([claudeS()])
  const dir = inboxDir(box, 'k1')
  for (let i = 0; i < 49; i++) writeFileSync(join(dir, `${String(1000 + i).padStart(13, '0')}-old${String(i).padStart(2, '0')}.json`), '{}')
  // 49 files and the marker: one more fits.
  assert.equal(deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] }).summary, '0 delivered, 1 handed, 0 waiting')
})

// ---- a handed message that its session does not take ----

test('handed, its session busy, waiting on the person, or of an unknown or missing status: the clock does not run, however long', () => {
  const states = [{ status: 'busy' }, { status: 'idle', waiting: { tool: 'AskUserQuestion', since: '2026-12-18T10:00:00Z' } }, { status: 'waiting' }, { status: 'weird' }, { status: null }]
  for (const st of states) {
    const box = setup([claudeS(st)])
    deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
    editJson(handedFile(box, 'r1'), (h) => ({ ...h, stuckSince: Date.now() - 3600_000 }))
    every(box)
    assert.equal(readJson(handedFile(box, 'r1')).stuckSince, null, `${JSON.stringify(st)}: the clock stops`)
    assert.equal(inbox(box, 'k1').length, 1, JSON.stringify(st))
    assert.equal(updates(box).length, 1)
    assert.deepEqual(state(box).bounces, {})
  }
})

test('handed, its session idle for 15 minutes with the file untaken: taken back, the message waits and goes to another session of the ticket', () => {
  const box = setup([claudeS({ status: 'idle' })])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  every(box) // the clock starts
  assert.ok(readJson(handedFile(box, 'r1')).stuckSince > 0)
  assert.equal(every(box).summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(inbox(box, 'k1').length, 1, 'not yet')
  editJson(handedFile(box, 'r1'), (h) => ({ ...h, stuckSince: Date.now() - 16 * 60_000 }))
  box.setDevices([claudeS({ status: 'idle' }), claudeS({ sessionId: 'k7', startedAt: '2026-12-17T00:00:00Z', status: 'idle' })])
  const r = every(box)
  assert.match(r.summary, /1 handed.*1 sent back to waiting/)
  assert.equal(inbox(box, 'k1').length, 0)
  assert.equal(inbox(box, 'k7').length, 1, 'the older session, since the newer one did not take it')
  assert.deepEqual(state(box).bounces[U('r1')], { n: 1, sessions: ['k1'] })
  assert.deepEqual(updates(box).map((u) => u.patch.status), ['handed', 'waiting', 'handed'])
})

test('handed, its session busy but its module not seen for 5 minutes (not polling: a reload, a crash): the clock runs, and the file is taken back after 15 minutes', () => {
  const box = setup([claudeS({ status: 'busy' })])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  box.mark([claudeS()], Date.now() - 6 * 60_000)
  every(box)
  assert.ok(readJson(handedFile(box, 'r1')).stuckSince > 0)
  editJson(handedFile(box, 'r1'), (h) => ({ ...h, stuckSince: Date.now() - 16 * 60_000 }))
  assert.match(every(box).summary, /1 sent back to waiting/)
  assert.equal(inbox(box, 'k1').length, 0)
})

test('taken back three times: failed with the reason, not bounced for ever', () => {
  const box = setup([claudeS({ status: 'idle' })])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  for (let i = 0; i < 3; i++) {
    editJson(handedFile(box, 'r1'), (h) => ({ ...h, stuckSince: Date.now() - 16 * 60_000 }))
    every(box)
    if (i < 2) assert.equal(inbox(box, 'k1').length, 1, `back in the only session after take-back ${i + 1}`)
  }
  assert.equal(state(box).done[U('r1')].status, 'failed')
  assert.match(updates(box).at(-1).patch.why, /taken back 3 times/)
  assert.equal(inbox(box, 'k1').length, 0)
  assert.deepEqual(ls(join(box.stateDir, 'handed')), [])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [])
})

test('the run that handed it died between its two writes (handed record, no file): the session lives, the file is looked for, then it is taken back and handed again', () => {
  const box = setup([claudeS({ status: 'idle' })])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  rmSync(join(inboxDir(box, 'k1'), inbox(box, 'k1')[0]))
  for (let i = 1; i <= 4; i++) {
    every(box)
    assert.equal(readJson(handedFile(box, 'r1')).misses, i)
  }
  const r = every(box)
  assert.match(r.summary, /1 handed.*1 sent back to waiting|1 sent back to waiting.*1 handed/)
  assert.equal(inbox(box, 'k1').length, 1, 'handed again')
  assert.equal(state(box).bounces[U('r1')].n, 1)
})

test('a file in taking/ is left alone while its session lives (it is being submitted)', () => {
  const box = setup([claudeS({ status: 'busy' })])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  const dir = inboxDir(box, 'k1')
  mkdirSync(join(dir, 'taking'), { recursive: true })
  const name = inbox(box, 'k1')[0]
  renameSync(join(dir, name), join(dir, 'taking', name))
  for (let i = 0; i < 6; i++) every(box)
  assert.deepEqual(ls(join(dir, 'taking')), [name])
  assert.equal(readJson(handedFile(box, 'r1')).misses, 0)
})

// ---- the board refusing an update, the store being out of reach ----

test('an update the board refuses (exit 1) is dropped, said in the summary, never retried; the record stays done', () => {
  const box = setup([codexS()], { 'keel-board data update': { status: 1, stderr: 'no record x in keel-messaging/messages' } })
  const r = deliver(box, { records: [rec(U('r1'))] })
  assert.equal(r.status, 0, 'nothing to retry: not a failure')
  assert.match(r.summary, /1 delivered.*1 update refused by the board and dropped: .*no record x/)
  assert.match(r.stderr, /refused the update/)
  assert.deepEqual(state(box).patches, {})
  assert.equal(state(box).done[U('r1')].status, 'delivered')
  const before = updates(box).length
  const again = every(box)
  assert.equal(again.summary, '0 delivered, 0 handed, 0 waiting')
  assert.equal(updates(box).length, before)
  deliver(box, { records: [rec(U('r1'))] })
  assert.equal(codexCalls(box).length, 1, 'never redelivered')
})

test('only exit 2 (the store out of reach) is retried; once one call finds it down, the run makes no more', () => {
  const box = setup([codexS()], { 'keel-board data update': { status: 2, stderr: 'store offline' } })
  const records = [1, 2, 3].map((i) => rec(U(`r${i}`), { createdAt: `2026-12-18T10:0${i}:00.000Z` }, { text: `t${i}` }))
  const r = deliver(box, { records })
  assert.equal(r.status, 1)
  assert.match(r.summary, /3 delivered.*3 not yet told to the board/)
  assert.equal(updates(box).length, 1, 'one call found the store down')
  assert.equal(Object.keys(state(box).patches).length, 3)
  box.setResponses({ 'keel-board data update': { stdout: '{}' } })
  const next = every(box)
  assert.equal(next.status, 0, next.stderr)
  assert.deepEqual(state(box).patches, {})
  assert.equal(updates(box).length, 4)
})

test('any other exit of the update (not 0, not 1) is as good as exit 2: kept and retried, not dropped', () => {
  const box = setup([codexS()], { 'keel-board data update': { status: 137, stderr: 'killed' } })
  const r = deliver(box, { records: [rec(U('r1'))] })
  assert.equal(r.status, 1)
  assert.equal(state(box).patches[U('r1')].status, 'delivered')
  assert.doesNotMatch(r.summary, /refused/)
})

test('a record whose final patch is still pending is not delivered again even when its done entry is gone', () => {
  const box = setup([codexS()], { 'keel-board data update': { status: 2, stderr: 'offline' } })
  deliver(box, { records: [rec(U('r1'))] })
  assert.equal(state(box).patches[U('r1')].status, 'delivered')
  editState(box, (st) => {
    delete st.done[U('r1')]
  })
  deliver(box, { records: [rec(U('r1'))] })
  assert.equal(codexCalls(box).length, 1)
})

test('the incoming records are saved before the old patches are tried: a run cut off inside a slow update strands none', () => {
  const box = setup([codexS()], { 'keel-board data update': { status: 2, stderr: 'offline' } })
  deliver(box, { records: [rec(U('r1'))] }) // leaves a patch pending
  box.setResponses({ 'keel-board data update': { stdout: '{}', sleepMs: 10_000 } })
  const r = spawnSync('node', [DELIVER], {
    encoding: 'utf8',
    timeout: 2500, // the job's timeout, killing the run inside the slow update
    input: JSON.stringify({ job: 'deliver', trigger: 'record', project: { id: 'proj-1' }, device: { id: 'a' }, stateDir: box.stateDir, records: [rec(U('r2'), { createdAt: '2026-12-18T10:05:00.000Z' }, { text: 'new' })] }),
    env: { PATH: process.env.PATH, HOME: box.dir, FAKE_DIR: box.dir, KEEL_MESSAGING_DATA: box.data, KEEL_MESSAGING_KEEL_BOARD: join(box.dir, 'bin', 'keel-board'), KEEL_MESSAGING_CODEX: join(box.dir, 'bin', 'codex') },
  })
  assert.ok(r.error || r.signal, 'the run was killed')
  assert.ok(existsSync(join(box.stateDir, 'waiting', `${U('r2')}.json`)), 'saved before the patches')
})

// ---- growth ----

test('a waiting message with no session for 7 days is failed (and stops costing a run); a younger one waits', () => {
  const box = setup([])
  const old = rec(U('r1'), { createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString() })
  const young = rec(U('r2'), { createdAt: new Date(Date.now() - 6 * 86_400_000).toISOString() }, { text: 'young' })
  const r = deliver(box, { records: [old, young] }, { KEEL_MESSAGING_GIVE_UP_MS: '' })
  assert.equal(r.summary, '0 delivered, 0 handed, 1 waiting, 1 failed')
  assert.deepEqual(updates(box).map((u) => [u.uid, u.patch]), [[U('r1'), { status: 'failed', why: 'no session for 7 days' }]])
  assert.deepEqual(ls(join(box.stateDir, 'waiting')), [`${U('r2')}.json`])
})

test('housekeeping: applied reports, old reports and the folders of sessions gone for a week are removed; a live or pending one is not', () => {
  const box = setup([claudeS()])
  deliver(box, { records: [rec(U('r1'), {}, { to: toClaude })] })
  const root = join(box.data, 'inbox')
  // k1 is live with a message pending. A report of something already final, one for something unknown and fresh.
  const reports = join(root, 'k1', 'reports')
  mkdirSync(reports, { recursive: true })
  editState(box, (st) => {
    st.done[U('r8')] = { status: 'delivered', at: Date.now() }
    st.prunedAt = 0
  })
  report(box, 'k1', U('r8'), { status: 'delivered' })
  report(box, 'k1', U('r9'), { status: 'delivered' })
  writeFileSync(join(reports, `.${U('r9')}.1.tmp`), 'x')
  utimesSync(join(reports, `.${U('r9')}.1.tmp`), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000))
  // gone: an old session folder with a marker and empty subfolders; gone-with-a-message: not removed.
  const week = new Date(Date.now() - 9 * 86_400_000)
  for (const sid of ['gone1', 'gone2']) {
    for (const sub of ['taking', 'done', 'reports', 'reclaimed']) mkdirSync(join(root, sid, sub), { recursive: true })
    writeFileSync(join(root, sid, 'module.json'), JSON.stringify({ startedAt: week.toISOString(), seenAt: week.toISOString(), version: '0.1.0' }))
  }
  writeFileSync(join(root, 'gone2', `1797588000000-${U('r5')}.json`), '{}')
  for (const sid of ['gone1', 'gone2']) for (const sub of ['taking', 'done', 'reports', 'reclaimed', '.']) utimesSync(join(root, sid, sub), week, week)
  every(box)
  assert.deepEqual(ls(reports), [`${U('r9')}.json`], 'the applied report and the old temporary file are gone, the unknown fresh one stays')
  assert.ok(!existsSync(join(root, 'gone1')), 'an empty folder of a session gone for a week is removed')
  assert.ok(existsSync(join(root, 'gone2')), 'with a message in it, it stays')
  assert.ok(existsSync(join(root, 'k1', 'module.json')))
})

test('the board is asked with `keel board …` where no board command of its own is named', () => {
  const box = setup([codexS()], {
    'keel board devices': { stdout: JSON.stringify(devices([codexS()])) },
    'keel board data': { stdout: '{}' },
  })
  writeFileSync(join(box.dir, 'bin', 'keel'), FAKE)
  chmodSync(join(box.dir, 'bin', 'keel'), 0o755)
  const r = deliver(box, { records: [rec(U('r1'))] }, { KEEL_MESSAGING_KEEL_BOARD: '', KEEL_MESSAGING_KEEL: join(box.dir, 'bin', 'keel') })
  assert.equal(r.status, 0, r.stderr)
  const asked = calls(box).filter((c) => c.name !== 'codex')
  assert.ok(asked.length > 0 && asked.every((c) => c.name === 'keel' && c.args[0] === 'board'), JSON.stringify(asked.map((c) => `${c.name} ${c.args.join(' ')}`)))
})
