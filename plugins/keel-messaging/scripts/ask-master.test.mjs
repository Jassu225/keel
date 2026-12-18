import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MAIN = fileURLToPath(new URL('./keel-messaging.mjs', import.meta.url))
const KEEL_PLUGIN = fileURLToPath(new URL('../../keel', import.meta.url))

// One fake for keel-board, keel and codex: logs argv and stdin, answers from responses.json by "<name> <first arg>".
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = process.env.FAKE_DIR, name = path.basename(process.argv[1]), args = process.argv.slice(2)
const input = name === 'keel-board' && args[0] === 'data' ? fs.readFileSync(0, 'utf8') : ''
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ name, args, input }) + '\\n')
const r = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'))[name + ' ' + args[0]] || { status: 1, stderr: 'no canned answer' }
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); process.exit(r.status || 0)
`

const A = { deviceId: 'a', label: 'A', name: 'Mac a', self: true, stale: false, lastSeenAt: '2026-12-18T00:00:00Z' }
const sess = (s) => ({ name: null, bridgeSessionId: null, pid: 1, unitId: null, projectId: 'proj-1', title: null, folder: '/f', app: 'claude', account: 'acc1', plugins: ['keel-messaging'], startedAt: '2026-12-18T00:00:00Z', ...s })
const prow = (s, you = false) => ({ device: A, session: sess(s), state: 'idle', address: null, unreachable: null, you })
const master = () => prow({ sessionId: 'm1', name: 'agent-works-master' })
const codexAsker = () => prow({ sessionId: 'thr-1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex' })
const claudeAsker = () => prow({ sessionId: 's0', name: 'A:AGW-5', unitId: 'AGW-5' }, true)

/** A sandbox with a git checkout `repo` holding the unit AGW-5's workflow folder; its state.yaml says auto on or off. */
function setup(rows, { auto = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kask-')))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const n of ['keel-board', 'keel', 'codex']) {
    writeFileSync(join(bin, n), FAKE)
    chmodSync(join(bin, n), 0o755)
  }
  writeFileSync(
    join(dir, 'responses.json'),
    JSON.stringify({
      'keel-board peers': { stdout: JSON.stringify({ source: 'store', updatedAt: 'now', self: 'a', rows }) },
      'keel project': { stdout: JSON.stringify({ id: 'proj-1', name: 'agent-works', roots: [] }) },
      'keel-board device-id': { stdout: JSON.stringify({ deviceId: 'a' }) },
      'keel-board data': { stdout: JSON.stringify({ uid: 'rec-1', data: {} }) },
      'keel root': { stdout: `${KEEL_PLUGIN}\n` },
      'codex queue': { stdout: 'queued' },
    }),
  )
  const repo = join(dir, 'repo')
  const folder = join(repo, 'workflow', 'me', 'units', 'AGW-5')
  mkdirSync(join(folder, 'resources'), { recursive: true })
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0)
  writeFileSync(
    join(folder, 'state.yaml'),
    `version: 2\nunit:\n  identifier: AGW-5\n  name: Thing\nworktree_dir: ${repo}\n${auto ? 'auto:\n  on: true\n  since: "2026-12-18T00:00:00.000Z"\n  by: you\n' : 'auto:\n  on: false\n  since: ""\n  by: you\n'}`,
  )
  const data = join(dir, 'data')
  const home = join(dir, 'home')
  mkdirSync(home)
  const text = (name, body, where = folder) => {
    const f = join(where, name)
    writeFileSync(f, body)
    return f
  }
  return { dir, repo, folder, data, home, text }
}

function ask(box, args, env = {}) {
  return spawnSync('node', [MAIN, 'ask-master', ...args], {
    encoding: 'utf8',
    cwd: box.repo,
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      FAKE_DIR: box.dir,
      KEEL_MESSAGING_DATA: box.data,
      KEEL_MESSAGING_KEEL_BOARD: join(box.dir, 'bin', 'keel-board'),
      KEEL_MESSAGING_KEEL: join(box.dir, 'bin', 'keel'),
      KEEL_MESSAGING_CODEX: join(box.dir, 'bin', 'codex'),
      ...env,
    },
  })
}
const calls = (box) => (existsSync(join(box.dir, 'calls.log')) ? readFileSync(join(box.dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
const added = (box) => calls(box).filter((c) => c.name === 'keel-board' && c.args[0] === 'data')
const askFile = (box) => join(box.data, 'auto-asks', 'AGW-5.json')

test('ask-master from Codex: the board record to the master, with the label built later, and the ask file for the timer', () => {
  const box = setup([master(), codexAsker()])
  const f = box.text('ask-1.md', '[auto AGW-5] question\nShould the field be optional?\n')
  const r = ask(box, ['--text-file', f], { CODEX_THREAD_ID: 'thr-1' })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { route: 'board', to: 'agent-works-master', uid: 'rec-1', status: 'waiting' })
  const [add] = added(box)
  assert.deepEqual(add.args, ['data', 'add', 'keel-messaging/messages', '--project', 'proj-1', '--device', 'a'])
  const rec = JSON.parse(add.input)
  assert.deepEqual(rec.to, { sessionId: 'm1', name: 'agent-works-master', unitId: null, app: 'claude', deviceId: 'a' })
  assert.equal(rec.from.sessionId, 'thr-1')
  assert.equal(rec.from.app, 'codex')
  assert.equal(rec.text, '[auto AGW-5] question\nShould the field be optional?')
  const a = JSON.parse(readFileSync(askFile(box), 'utf8'))
  assert.deepEqual({ ...a, sentAt: 'x' }, { unit: 'AGW-5', kind: 'question', sentAt: 'x', session: 'thr-1', project: 'proj-1' })
  assert.ok(Math.abs(Date.now() - Date.parse(a.sentAt)) < 60_000)
})

test('ask-master takes each of the three kinds, and the unit comes from the checkout, never from the caller', () => {
  for (const kind of ['question', 'skip?', 'plan']) {
    const box = setup([master(), codexAsker()])
    const r = ask(box, ['--text-file', box.text('a.md', `[auto AGW-5] ${kind}: why\n`)], { CODEX_THREAD_ID: 'thr-1' })
    assert.equal(r.status, 0, `${kind}: ${r.stderr}`)
    assert.equal(JSON.parse(readFileSync(askFile(box), 'utf8')).kind, kind)
  }
})

test('ask-master where the route is a tool: exit 3 with the SendMessage line, nothing stored, no timer', () => {
  const box = setup([master(), claudeAsker()])
  const r = ask(box, ['--text-file', box.text('a.md', '[auto AGW-5] plan\nthe plan\n')], { CLAUDE_PID: '1' })
  assert.equal(r.status, 3)
  assert.match(r.stdout, /^Use the SendMessage tool, to "agent-works-master"\. Start the message with this line: \[message from A:AGW-5 \(Claude Code, A\)/)
  assert.match(r.stderr, /no timer was started/)
  assert.equal(added(box).length, 0)
  assert.ok(!existsSync(askFile(box)))
})

test('ask-master is refused without auto-mode, and nothing is sent', () => {
  const box = setup([master(), codexAsker()], { auto: false })
  const r = ask(box, ['--text-file', box.text('a.md', '[auto AGW-5] question\nx\n')], { CODEX_THREAD_ID: 'thr-1' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /auto-mode is not on for AGW-5/)
  assert.equal(added(box).length, 0)
  assert.ok(!existsSync(askFile(box)))
})

test('ask-master is refused for a first line that is not exactly [auto <this unit>] question|skip?|plan', () => {
  const box = setup([master(), codexAsker()])
  for (const first of ['hello', '[auto AGW-6] question', '[auto agw-5] question', '[auto AGW-5] questions', '[auto AGW-5] skip', '[auto AGW-5]question', ' [auto AGW-5] plan', '[message from the person] ok']) {
    const r = ask(box, ['--text-file', box.text('a.md', `${first}\nbody\n`)], { CODEX_THREAD_ID: 'thr-1' })
    assert.equal(r.status, 1, first)
    assert.match(r.stderr, /the first line must start "\[auto AGW-5\] "/, first)
  }
  // The marker is on the first line only.
  assert.equal(ask(box, ['--text-file', box.text('b.md', 'intro\n[auto AGW-5] question\n')], { CODEX_THREAD_ID: 'thr-1' }).status, 1)
  assert.equal(added(box).length, 0)
})

test('ask-master is refused for a text file outside the unit\'s workflow folder: elsewhere, `..`, a link out, a folder, a missing file', () => {
  const box = setup([master(), codexAsker()])
  const body = '[auto AGW-5] question\nx\n'
  const env = { CODEX_THREAD_ID: 'thr-1' }
  const elsewhere = box.text('ask.md', body, box.repo)
  const other = join(box.repo, 'workflow', 'me', 'units', 'AGW-6')
  mkdirSync(other, { recursive: true })
  const sibling = box.text('ask.md', body, other)
  const out = box.text('real.md', body, box.dir)
  symlinkSync(out, join(box.folder, 'link.md'))
  box.text('ok.md', body)
  const cases = [elsewhere, sibling, join(box.folder, '..', 'AGW-6', 'ask.md'), join(box.folder, '..', '..', '..', '..', 'ask.md'), join(box.folder, 'link.md'), box.folder, join(box.folder, 'nope.md')]
  for (const f of cases) {
    const r = ask(box, ['--text-file', f], env)
    assert.equal(r.status, 1, f)
    assert.match(r.stderr, /must be a file inside AGW-5's workflow folder/, f)
  }
  assert.equal(added(box).length, 0)
  // A file in a subfolder of the unit's folder is inside it.
  assert.equal(ask(box, ['--text-file', join(box.folder, 'resources', '..', 'ok.md')], env).status, 0)
})

test('ask-master takes no <to>, no text argument, no route; --text-file is needed; only the master is the target', () => {
  const box = setup([master(), codexAsker()])
  const f = box.text('a.md', '[auto AGW-5] question\nx\n')
  const env = { CODEX_THREAD_ID: 'thr-1' }
  for (const args of [['KAR-2', '--text-file', f], ['master', '--text-file', f], ['hello'], [], ['--text-file', f, '--route', 'board']]) {
    const r = ask(box, args, env)
    assert.equal(r.status, 1, args.join(' '))
    assert.match(r.stderr, /ask-master/)
  }
  assert.equal(added(box).length, 0)
})

test('ask-master with no master running: exit 1 and the reason (the Inbox is next), no ask file', () => {
  const box = setup([codexAsker(), prow({ sessionId: 'x', name: 'agent-works-masterx', unitId: 'AGW-9' })])
  const r = ask(box, ['--text-file', box.text('a.md', '[auto AGW-5] question\nx\n')], { CODEX_THREAD_ID: 'thr-1' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no master session is running \(agent-works-master\).*Inbox/)
  assert.equal(added(box).length, 0)
  assert.ok(!existsSync(askFile(box)))
})

test('ask-master outside a ticket or unit checkout: refused', () => {
  const box = setup([master(), codexAsker()])
  const r = spawnSync('node', [MAIN, 'ask-master', '--text-file', '/x'], { encoding: 'utf8', cwd: box.dir, env: { PATH: process.env.PATH, HOME: box.home, FAKE_DIR: box.dir, KEEL_MESSAGING_KEEL: join(box.dir, 'bin', 'keel') } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /not a Keel ticket or unit checkout/)
})

test('a store that is down: exit 2, no timer', () => {
  const box = setup([master(), codexAsker()])
  const responses = JSON.parse(readFileSync(join(box.dir, 'responses.json'), 'utf8'))
  responses['keel-board data'] = { status: 2, stderr: 'store unreachable' }
  writeFileSync(join(box.dir, 'responses.json'), JSON.stringify(responses))
  const r = ask(box, ['--text-file', box.text('a.md', '[auto AGW-5] question\nx\n')], { CODEX_THREAD_ID: 'thr-1' })
  assert.equal(r.status, 2)
  assert.ok(!existsSync(askFile(box)))
})

test('ask-master takes the unit from the asking session as well as the folder: another unit\'s session, or none found, is refused', () => {
  // A session of AGW-6 that has gone into AGW-5's checkout (auto on there) is not AGW-5's.
  const box = setup([master(), prow({ sessionId: 'thr-6', name: 'A:p/AGW-6', unitId: 'AGW-6', app: 'codex' })])
  const f = box.text('a.md', '[auto AGW-5] question\nx\n')
  let r = ask(box, ['--text-file', f], { CODEX_THREAD_ID: 'thr-6' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /works on AGW-6, not AGW-5/)
  // A session with no ticket.
  const loose = setup([master(), prow({ sessionId: 'thr-0', name: 'A:p', unitId: null, app: 'codex' })])
  r = ask(loose, ['--text-file', loose.text('a.md', '[auto AGW-5] question\nx\n')], { CODEX_THREAD_ID: 'thr-0' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /works on no ticket or unit, not AGW-5/)
  // Not among the board's sessions: a thread id nobody lists, a Claude Code process the board doesn't know, a plain terminal.
  const unknown = setup([master(), codexAsker()])
  const g = unknown.text('a.md', '[auto AGW-5] question\nx\n')
  for (const env of [{ CODEX_THREAD_ID: 'thr-unknown' }, { CLAUDE_PID: '1' }, {}]) {
    r = ask(unknown, ['--text-file', g], env)
    assert.equal(r.status, 1, JSON.stringify(env))
    assert.match(r.stderr, /not among the board's running sessions/, JSON.stringify(env))
  }
  for (const b of [box, loose, unknown]) {
    assert.equal(added(b).length, 0)
    assert.ok(!existsSync(askFile(b)))
  }
  // The unit's own Claude Code session (found by $CLAUDE_PID) passes this check: exit 3, the tool route.
  const own = setup([master(), claudeAsker()])
  assert.equal(ask(own, ['--text-file', own.text('a.md', '[auto AGW-5] question\nx\n')], { CLAUDE_PID: '1' }).status, 3)
})

test('ask-master note: goes to the master, starts no timer and leaves a pending ask alone', () => {
  const box = setup([master(), codexAsker()])
  const env = { CODEX_THREAD_ID: 'thr-1' }
  const first = ask(box, ['--text-file', box.text('a.md', '[auto AGW-5] question\nx\n')], env)
  assert.equal(first.status, 0, first.stderr)
  const before = readFileSync(askFile(box), 'utf8')
  const r = ask(box, ['--text-file', box.text('n.md', '[auto AGW-5] note\nNo answer in 20 minutes; I asked in the Inbox.\n')], env)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stderr, '')
  assert.equal(added(box).length, 2)
  assert.equal(JSON.parse(added(box)[1].input).text, '[auto AGW-5] note\nNo answer in 20 minutes; I asked in the Inbox.')
  assert.equal(readFileSync(askFile(box), 'utf8'), before, 'the question\'s timer file is as it was')
  // With no ask pending, a note writes none; and over the tool route it prints the line and no "no timer" advice.
  const alone = setup([master(), codexAsker()])
  assert.equal(ask(alone, ['--text-file', alone.text('n.md', '[auto AGW-5] note\nx\n')], env).status, 0)
  assert.ok(!existsSync(askFile(alone)))
  const tool = setup([master(), claudeAsker()])
  const t = ask(tool, ['--text-file', tool.text('n.md', '[auto AGW-5] note\nx\n')], { CLAUDE_PID: '1' })
  assert.equal(t.status, 3)
  assert.doesNotMatch(t.stderr, /timer/)
})

test('a second ask of a unit replaces the first: one timer file per unit, the clock follows the newest', () => {
  const box = setup([master(), codexAsker()])
  const env = { CODEX_THREAD_ID: 'thr-1' }
  assert.equal(ask(box, ['--text-file', box.text('a.md', '[auto AGW-5] question\nx\n')], env).status, 0)
  assert.equal(ask(box, ['--text-file', box.text('b.md', '[auto AGW-5] plan\nthe plan\n')], env).status, 0)
  assert.equal(JSON.parse(readFileSync(askFile(box), 'utf8')).kind, 'plan')
  assert.equal(readdirSync(join(box.data, 'auto-asks')).length, 1)
})
