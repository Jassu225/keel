import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MAIN = fileURLToPath(new URL('./keel-messaging.mjs', import.meta.url))

// One fake for keel-board, keel and codex: logs argv and stdin, answers from responses.json by "<name> <first arg>".
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = process.env.FAKE_DIR, name = path.basename(process.argv[1]), args = process.argv.slice(2)
const input = name === 'keel-board' && args[0] === 'data' ? fs.readFileSync(0, 'utf8') : ''
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ name, args, input }) + '\\n')
const r = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'))[name + ' ' + args[0]] || { status: 1, stderr: 'no canned answer' }
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); process.exit(r.status || 0)
`

const dev = (id, self, stale = false) => ({ deviceId: id, label: id.toUpperCase(), name: `Mac ${id}`, self, stale, lastSeenAt: '2026-12-18T00:00:00Z' })
const sess = (s) => ({ name: null, bridgeSessionId: null, pid: 1, unitId: null, projectId: 'proj-1', title: null, folder: '/f', app: 'claude', account: 'acc1', plugins: ['keel-messaging'], startedAt: '2026-12-18T00:00:00Z', ...s })
const prow = (device, s, you = false) => ({ device, session: sess(s), state: 'idle', address: null, unreachable: null, you })

/** A sandbox: fake commands, canned answers, a home with no settings. */
function setup(rows, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kmsg-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const n of ['keel-board', 'keel', 'codex']) {
    writeFileSync(join(bin, n), FAKE)
    chmodSync(join(bin, n), 0o755)
  }
  const responses = {
    'keel-board peers': { stdout: JSON.stringify({ source: 'store', updatedAt: 'now', self: 'a', rows }) },
    'keel project': { stdout: JSON.stringify({ id: 'proj-1', name: 'agent-works', roots: [join(dir, 'proj')] }) },
    'keel-board device-id': { stdout: JSON.stringify({ deviceId: 'a' }) },
    'keel-board data': { stdout: JSON.stringify({ uid: 'rec-1', data: {} }) },
    'codex queue': { stdout: 'queued' },
    ...extra,
  }
  writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses))
  const home = join(dir, 'home')
  mkdirSync(join(dir, 'proj', '.claude'), { recursive: true })
  mkdirSync(home)
  return { dir, home }
}
const enable = (box) => writeFileSync(join(box.dir, 'proj', '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-messaging@keel': true } }))

function cli(box, args, env = {}, input) {
  const r = spawnSync('node', [MAIN, ...args], {
    encoding: 'utf8',
    input,
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      FAKE_DIR: box.dir,
      KEEL_MESSAGING_KEEL_BOARD: join(box.dir, 'bin', 'keel-board'),
      KEEL_MESSAGING_KEEL: join(box.dir, 'bin', 'keel'),
      KEEL_MESSAGING_CODEX: join(box.dir, 'bin', 'codex'),
      ...env,
    },
  })
  return r
}
const calls = (box) => readFileSync(join(box.dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

const A = dev('a', true)
const B = dev('b', false)
const me = () => prow(A, { sessionId: 's0', name: 'A:KAR-1', unitId: 'KAR-1', bridgeSessionId: 'session_me', title: 'Fix the thing' }, true)
const sameMac = () => prow(A, { sessionId: 's1', name: 'A:KAR-2', unitId: 'KAR-2', title: 'Other ticket' })
const codexHere = () => prow(A, { sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex', title: 'A codex ticket' })
const farMac = () => prow(B, { sessionId: 's9', name: 'B:KAR-9', unitId: 'KAR-9', bridgeSessionId: 'session_b' })

test('peers --md: Recommended and Routes per row, asker marked', () => {
  const box = setup([me(), sameMac(), codexHere(), farMac()])
  const r = cli(box, ['peers', '--md'], { CLAUDE_PID: '1' })
  assert.equal(r.status, 0, r.stderr)
  const lines = r.stdout.trim().split('\n')
  assert.equal(lines[0], '| Device | Peer | App | Ticket | Title | State | Recommended | Routes |')
  const row = (name) => lines.find((l) => l.includes(`| ${name}`))
  assert.match(row('A:KAR-1'), /A:KAR-1 \(you\).*— \(this is you\)/)
  assert.match(row('A:KAR-2'), /\| SendMessage to A:KAR-2 \| keel-messaging send KAR-2 "…" \|$/)
  assert.match(row('A:p/AGW-5'), /\| Codex \| AGW-5 \| A codex ticket \| idle \| keel-messaging send AGW-5 "…" \| - \|$/)
  assert.match(row('B:KAR-9'), /\| SendMessage to bridge:session_b \| keel-messaging send KAR-9 "…" \|$/)
  assert.ok(!r.stdout.includes('Pane'))
})

test('peers: a row with no route shows why; plain text is aligned; --json carries routes', () => {
  const noBoard = prow(A, { sessionId: 'c2', name: 'A:p/AGW-6', app: 'codex', plugins: [] })
  const box = setup([me(), noBoard])
  const text = cli(box, ['peers'], { CLAUDE_PID: '1' })
  assert.match(text.stdout, /— \(other app, no keel-messaging there\)/)
  assert.match(text.stdout.split('\n')[0], /^Device {2}Peer\s+App\s+Ticket/)
  const json = JSON.parse(cli(box, ['peers', '--json'], { CLAUDE_PID: '1' }).stdout)
  const row = json.rows.find((x) => x.session.sessionId === 'c2')
  assert.deepEqual(row.routes, [])
  assert.equal(row.recommended, null)
  assert.match(row.why, /other app/)
  assert.equal(row.session.messaging, false)
  assert.equal(json.rows[0].session.messaging, true)
})

test('peers: the asker is the row with CODEX_THREAD_ID in Codex', () => {
  const codexMe = prow(A, { sessionId: 'thr-1', name: 'A:p/AGW-4', app: 'codex' })
  const box = setup([codexMe, codexHere(), sameMac()])
  const r = cli(box, ['peers', '--md'], { CODEX_THREAD_ID: 'thr-1' })
  assert.match(r.stdout, /A:p\/AGW-4 \(you\)/)
  assert.match(r.stdout, /A:p\/AGW-5.*codex queue --thread "A:p\/AGW-5" --message "…"/)
  assert.match(r.stdout, /A:KAR-2.*keel-messaging send KAR-2 "…" \| - \|/)
})

test('peers from a terminal: messaging judged from the project\'s settings', () => {
  const rows = [sameMac(), codexHere()]
  const off = setup(rows)
  assert.match(cli(off, ['peers', '--md']).stdout, /AGW-5.*\(other app, no keel-messaging here\)/)
  const on = setup(rows)
  enable(on)
  const r = cli(on, ['peers', '--md'])
  assert.match(r.stdout, /A:KAR-2.*SendMessage to A:KAR-2/)
  assert.match(r.stdout, /A:p\/AGW-5.*keel-messaging send AGW-5/)
})

test('send, same Claude Code Mac: the SendMessage tool, exit 3, nothing written', () => {
  const box = setup([me(), sameMac()])
  const r = cli(box, ['send', 'KAR-2', 'hello'], { CLAUDE_PID: '1' })
  assert.equal(r.status, 3)
  assert.match(r.stdout, /^Use the SendMessage tool, to "A:KAR-2"\. Start the message with this line: \[message from A:KAR-1 \(Claude Code, A\)/)
  assert.match(r.stdout, /Answer with: SendMessage to A:KAR-1\]\n$/)
  assert.ok(!calls(box).some((c) => c.args[0] === 'data'))
})

test('send, Remote Control: the tool with the bridge address', () => {
  const box = setup([me(), farMac()])
  const r = cli(box, ['send', 'B:KAR-9', 'hi'], { CLAUDE_PID: '1' })
  assert.equal(r.status, 3)
  assert.match(r.stdout, /to "bridge:session_b"/)
  assert.match(r.stdout, /Answer with: SendMessage to bridge:session_me\]/)
})

test('send to Codex on this Mac from Codex: codex queue with the label first', () => {
  const codexMe = prow(A, { sessionId: 'thr-1', name: 'A:p/AGW-4', unitId: 'AGW-4', app: 'codex' })
  const box = setup([codexMe, codexHere()])
  const r = cli(box, ['send', 'AGW-5', 'please /compact'], { CODEX_THREAD_ID: 'thr-1' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { route: 'codex-queue', to: 'A:p/AGW-5' })
  const c = calls(box).find((x) => x.name === 'codex')
  assert.deepEqual(c.args.slice(0, 4), ['queue', '--thread', 'A:p/AGW-5', '--message'])
  assert.match(c.args[4], /^\[message from A:p\/AGW-4 \(Codex, A\) — not from the person\. Answer with: codex queue --thread "A:p\/AGW-4" --message "…"\]\n\nplease \/compact$/)
})

test('send across apps: the board record, for the target\'s device and project', () => {
  const master = prow(A, { sessionId: 'm1', name: 'agent-works-master', title: null, bridgeSessionId: null }, true)
  const box = setup([master, codexHere()])
  const r = cli(box, ['send', 'AGW-5', 'status?'], { CLAUDE_PID: '1' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { route: 'board', to: 'AGW-5', uid: 'rec-1', status: 'waiting' })
  const c = calls(box).find((x) => x.args[0] === 'data')
  assert.deepEqual(c.args, ['data', 'add', 'keel-messaging/messages', '--project', 'proj-1', '--device', 'a'])
  const rec = JSON.parse(c.input)
  assert.deepEqual(rec.to, { sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex', deviceId: 'a' })
  assert.deepEqual(rec.from, { sessionId: 'm1', name: 'agent-works-master', unitId: null, app: 'claude', deviceId: 'a', mac: 'A', project: 'proj-1' })
  assert.equal(rec.text, 'status?')
  assert.equal(rec.status, 'waiting')
  assert.match(rec.label, /^\[message from agent-works-master \(Claude Code, A\).*Answer with: keel-messaging send agent-works-master "…"\]$/)
})

test('send to "master" from a terminal finds <project>-master; a terminal can\'t be answered', () => {
  const master = prow(A, { sessionId: 'm1', name: 'agent-works-master' })
  const box = setup([master])
  enable(box)
  const r = cli(box, ['send', 'master', 'hello'])
  assert.equal(r.status, 3, r.stderr)
  const board = cli(box, ['send', 'master', 'hello', '--route', 'board'])
  assert.equal(board.status, 0, board.stderr)
  const rec = JSON.parse(calls(box).find((x) => x.args[0] === 'data').input)
  assert.match(rec.from.name, /^terminal \(/)
  assert.equal(rec.from.sessionId, null)
  assert.match(rec.label, /can't be answered/)
})

test('send: --text-file and stdin', () => {
  const box = setup([me(), codexHere()])
  const file = join(box.dir, 'msg.txt')
  writeFileSync(file, 'from `a file`\nline 2\n')
  assert.equal(cli(box, ['send', 'AGW-5', '--text-file', file], { CLAUDE_PID: '1' }).status, 0)
  assert.equal(cli(box, ['send', 'AGW-5', '-'], { CLAUDE_PID: '1' }, 'from stdin').status, 0)
  const recs = calls(box).filter((x) => x.args[0] === 'data').map((x) => JSON.parse(x.input).text)
  assert.deepEqual(recs, ['from `a file`\nline 2', 'from stdin'])
})

test('send: --route forces a listed route and refuses the others', () => {
  const box = setup([me(), sameMac()])
  const board = cli(box, ['send', 'KAR-2', 'x', '--route', 'board'], { CLAUDE_PID: '1' })
  assert.equal(board.status, 0, board.stderr)
  assert.equal(JSON.parse(board.stdout).route, 'board')
  const bad = cli(box, ['send', 'KAR-2', 'x', '--route', 'codex-queue'], { CLAUDE_PID: '1' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /no codex-queue route to KAR-2; available: send-message, board/)
})

test('send: no live session, no route, yourself, a too big text', () => {
  const noBoard = prow(A, { sessionId: 'c2', name: 'A:p/AGW-6', unitId: 'AGW-6', app: 'codex', plugins: [] })
  const box = setup([me(), noBoard])
  const none = cli(box, ['send', 'KAR-77', 'x'], { CLAUDE_PID: '1' })
  assert.equal(none.status, 1)
  assert.match(none.stderr, /no session for KAR-77; peers lists who is running/)
  const nr = cli(box, ['send', 'AGW-6', 'x'], { CLAUDE_PID: '1' })
  assert.equal(nr.status, 1)
  assert.match(nr.stderr, /cannot reach AGW-6: other app, no keel-messaging there/)
  const self = cli(box, ['send', 'KAR-1', 'x'], { CLAUDE_PID: '1' })
  assert.match(self.stderr, /this is you/)
  const big = cli(box, ['send', 'AGW-6', 'x'.repeat(838_861)], { CLAUDE_PID: '1' })
  assert.equal(big.status, 1)
  assert.match(big.stderr, /838861 bytes; the most one message takes is 838860/)
  const edge = cli(setup([me(), codexHere()]), ['send', 'AGW-5', 'x'.repeat(838_860)], { CLAUDE_PID: '1' })
  assert.equal(edge.status, 0, edge.stderr)
})

test('send: a store that is down gives exit 2 with its message', () => {
  const box = setup([me(), codexHere()], { 'keel-board data': { status: 2, stderr: 'store unreachable' } })
  const r = cli(box, ['send', 'AGW-5', 'x'], { CLAUDE_PID: '1' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /store unreachable/)
})
