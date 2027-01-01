// Run: node --test scripts/tasks-mcp.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { TaskStore, ready } from './store.mjs'
import { call, problem } from './tasks-mcp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-tasks-')))
after(() => rmSync(T, { recursive: true, force: true }))
let n = 0
const fresh = () => new TaskStore(join(T, `list-${++n}`))
const add = (s, subject, ...blockedBy) => s.create({ subject, description: 'd', blockedBy }).task.id

test('tasks with dependencies: what can start, what a finished task unblocks', () => {
  const s = fresh()
  add(s, 'schema'); add(s, 'page'); add(s, 'api', '1'); add(s, 'wire up', '2', '3')
  assert.deepEqual(ready(s.all()).map(t => t.id), ['1', '2'])
  call(s, 'TaskUpdate', { taskId: '1', status: 'in_progress' }); call(s, 'TaskUpdate', { taskId: '2', status: 'in_progress' })
  assert.equal(call(s, 'TaskUpdate', { taskId: '1', status: 'completed' }), '#1: completed\nCan start now:\n#3 api')
  assert.equal(call(s, 'TaskUpdate', { taskId: '2', status: 'completed' }), '#2: completed', '4 still waits for 3')
  assert.equal(call(s, 'TaskList', {}), '2 of 4 completed\n#1 [completed] schema\n#2 [completed] page\n#3 [pending] api\n#4 [pending] wire up [waits for #3]\nCan start now: #3')
  assert.match(call(s, 'TaskGet', { taskId: '4' }), /^#4: wire up\nStatus: pending\nWaits for: #3\n\nd$/)
  assert.throws(() => call(s, 'TaskUpdate', { taskId: '4', status: 'in_progress' }), /#4 still waits for #3/)
})

test('the files have the shape Claude Code writes, both sides of a link included', () => {
  const s = fresh()
  add(s, 'a'); add(s, 'b', '1')
  assert.deepEqual(readdirSync(s.dir).sort(), ['.highwatermark', '1.json', '2.json'])
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, '1.json'), 'utf8')), { id: '1', subject: 'a', description: 'd', status: 'pending', blocks: ['2'], blockedBy: [] })
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, '2.json'), 'utf8')).blockedBy, ['1'])
})

test('a circle, an unknown task and a half-made change are refused, and nothing is written', () => {
  const s = fresh()
  add(s, 'a'); add(s, 'b', '1'); add(s, 'c', '2')
  const before = JSON.stringify(s.all())
  assert.throws(() => s.update({ taskId: '1', addBlockedBy: ['3'] }), /#1 can't wait for #3/)
  assert.throws(() => s.update({ taskId: '1', addBlockedBy: ['1'] }), /#1 can't wait for #1/)
  assert.throws(() => s.update({ taskId: '1', subject: 'new', addBlocks: ['9'] }), /no task #9/)
  assert.throws(() => s.create({ subject: 'x', description: 'd', blockedBy: ['9'] }), /no task #9/)
  assert.equal(JSON.stringify(s.all()), before)
})

test('a deleted task frees what waited for it, and its number is not used again', () => {
  const s = fresh()
  add(s, 'a'); add(s, 'b', '1'); add(s, 'c', '2')
  assert.equal(call(s, 'TaskUpdate', { taskId: '2', removeBlockedBy: ['1'] }), '#2: pending')
  assert.equal(call(s, 'TaskUpdate', { taskId: '2', status: 'deleted' }), '#2: deleted\nCan start now:\n#3 c')
  call(s, 'TaskUpdate', { taskId: '3', status: 'deleted' })
  assert.equal(add(s, 'd'), '4')
  assert.deepEqual(s.all().map(t => t.id), ['1', '4'])
})

test('an unreadable task is an error, never a task that is not there', () => {
  const s = fresh()
  add(s, 'a'); add(s, 'b', '1')
  writeFileSync(join(s.dir, '1.json'), '{ half')
  assert.throws(() => call(s, 'TaskList', {}), /1\.json can't be read/)
})

test('a lock left by a stopped server is taken over', () => {
  const s = fresh()
  add(s, 'a')
  mkdirSync(join(s.dir, '.lock')); utimesSync(join(s.dir, '.lock'), 1, 1)
  assert.equal(add(s, 'b'), '2')
  assert.ok(!existsSync(join(s.dir, '.lock')))
})

test('arguments are checked', () => {
  assert.equal(problem('TaskCreate', { subject: 'a' }), 'description is missing')
  assert.match(problem('TaskUpdate', { taskId: '1', status: 'done' }), /status must be one of/)
  assert.match(problem('TaskUpdate', { taskId: '1', addBlocks: [2] }), /a list of task ids/)
  assert.match(problem('TaskStop', {}), /no tool/)
  assert.equal(problem('TaskList', {}), null)
})

// The real server, over its pipe, in a checkout with a unit; `keel` is a stand-in that names this repo's keel.
const home = join(T, 'home'), wt = join(T, 'wt'), unit = join(wt, 'workflow/me/units/t-1')
mkdirSync(join(home, '.local/bin'), { recursive: true }); mkdirSync(unit, { recursive: true })
writeFileSync(join(home, '.local/bin/keel'), `#!/bin/bash\necho "${join(HERE, '../../keel')}"\n`); chmodSync(join(home, '.local/bin/keel'), 0o755)
spawnSync('git', ['init', '-q', wt])
writeFileSync(join(unit, 'state.yaml'), `version: 2\nunit:\n  identifier: T-1\n  name: "Trial"\n  url: null\nworktree_dir: "${wt}"\n`)
function server(cwd) {
  const p = spawn(join(HERE, 'tasks-mcp'), { cwd, env: { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: '' }, stdio: ['pipe', 'pipe', 'inherit'] })
  let buf = '', id = 0
  const waiting = new Map()
  p.stdout.on('data', d => { buf += d; const lines = buf.split('\n'); buf = lines.pop() ?? ''; for (const l of lines) { const m = JSON.parse(l); waiting.get(m.id)?.(m) } })
  const ask = (method, params) => new Promise(r => { const i = ++id; waiting.set(i, r); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`) })
  return { ask, use: async (name, args) => (await ask('tools/call', { name, arguments: args })).result, end: () => p.stdin.end() }
}

test('the server: the handshake, four tools, and the list in the unit\'s folder, shared by two servers at once', { timeout: 30_000 }, async () => {
  const a = server(wt), b = server(wt)
  assert.equal((await a.ask('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion, '2025-03-26')
  assert.deepEqual((await a.ask('tools/list')).result.tools.map(t => t.name), ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'])
  assert.equal((await a.ask('resources/list')).error.code, -32601)
  await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).use('TaskCreate', { subject: `t${i}`, description: 'd' })))
  assert.equal(readdirSync(join(unit, 'tasks')).filter(f => f.endsWith('.json')).length, 20, 'no number given twice')
  const bad = await b.use('TaskGet', { taskId: '99' })
  assert.deepEqual([bad.isError, bad.content[0].text], [true, 'Not done: there is no task #99'])
  a.end(); b.end()
})

test('the server without a unit: a list per folder in the plugin\'s data folder', { timeout: 30_000 }, async () => {
  const dir = join(T, 'plain'); mkdirSync(dir)
  const s = server(dir)
  assert.equal((await s.use('TaskCreate', { subject: 'a', description: 'd' })).content[0].text, 'Created #1: a')
  s.end()
  const [list] = readdirSync(join(home, '.keel/plugins/keel-tasks/data'))
  assert.match(list, /^plain-[0-9a-f]{8}$/)
})
