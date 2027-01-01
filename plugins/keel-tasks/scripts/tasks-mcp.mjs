// A task list for Codex, whose own has titles only and ends with the session, over MCP (stdio, one JSON message
// per line): a ticket keeps its tasks through a restart. Claude Code's own four tools by name and fields; on top of them,
// blockedBy at creation, removeBlockedBy, and a finished task's answer names what it unblocked.
//
// The list is the checkout's unit's: <its workflow folder>/tasks (found by keel's workflow-unit), so it outlasts
// a restart and is in the unit's backup. Without a unit: one list per folder in this plugin's data folder.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { STATUSES, TaskStore, find, openBlockers, ready } from './store.mjs'

const version = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')).version
const text = { type: 'string', minLength: 1 }
const ids = description => ({ type: 'array', items: { type: 'string' }, description })
// _meta: Claude Code shows them from the start, never behind its tool search.
const tool = (name, description, properties, required, readOnly) =>
  ({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, ...(readOnly ? { annotations: { readOnlyHint: true } } : {}), _meta: { 'anthropic/alwaysLoad': true } })

const TOOLS = [
  tool('TaskCreate', "Add a task to this checkout's task list, for work of three or more steps. The list outlasts the session, so the description must be enough for someone who knows nothing else: the files, the exact changes, the conventions. Look at TaskList first, so no task is there twice.", {
    subject: { ...text, description: 'A short title in the imperative: "Add the due date column"' },
    description: { ...text, description: 'What has to be done, in full' },
    activeForm: { ...text, description: 'How it reads while in progress: "Adding the due date column"' },
    blockedBy: ids('Ids of the tasks that must be completed before this one can start'),
  }, ['subject', 'description']),
  tool('TaskUpdate', 'Change a task. Set in_progress when its work starts (several may be at once) and completed only when it is really done, never with failing tests or parts missing. The answer to completed names the tasks that can start now.', {
    taskId: text,
    status: { type: 'string', enum: [...STATUSES, 'deleted'] },
    subject: text, description: text, activeForm: text,
    owner: { ...text, description: 'Who works on it, such as a subagent' },
    addBlockedBy: ids('Ids of tasks this one must wait for'),
    addBlocks: ids('Ids of tasks that must wait for this one'),
    removeBlockedBy: ids('Ids of tasks it no longer waits for'),
  }, ['taskId']),
  tool('TaskList', 'Every task with its status and what it waits for, and which can start now. Look here at the start of a session and after finishing a task.', {}, [], true),
  tool('TaskGet', 'One task in full, its description included. Read it before you start the task.', { taskId: text }, ['taskId'], true),
]

const hash = s => `#${s}`
const names = list => list.map(t => `#${t.id} ${t.subject}`).join('\n')

/** What a call answers. Exported for the test. */
export function call(store, name, args) {
  if (name === 'TaskCreate') {
    const { task, waitsFor } = store.create(args)
    return `Created #${task.id}: ${task.subject}${waitsFor.length ? ` (waits for ${waitsFor.map(hash).join(', ')})` : ''}`
  }
  if (name === 'TaskUpdate') {
    const { task, unblocked } = store.update(args)
    return `#${task.id}: ${task.status}${unblocked.length ? `\nCan start now:\n${names(unblocked)}` : ''}`
  }
  const tasks = store.all()
  if (name === 'TaskGet') {
    const t = find(tasks, args.taskId), open = openBlockers(t, tasks)
    return [`#${t.id}: ${t.subject}`, `Status: ${t.status}`, t.owner && `Owner: ${t.owner}`, open.length && `Waits for: ${open.map(hash).join(', ')}`, t.blocks.length && `Blocks: ${t.blocks.map(hash).join(', ')}`, '', t.description].filter(x => x || x === '').join('\n')
  }
  if (!tasks.length) return 'No tasks.'
  const can = ready(tasks)
  return [
    `${tasks.filter(t => t.status === 'completed').length} of ${tasks.length} completed`,
    ...tasks.map(t => { const open = openBlockers(t, tasks); return `#${t.id} [${t.status}] ${t.subject}${t.owner ? ` (${t.owner})` : ''}${open.length ? ` [waits for ${open.map(hash).join(', ')}]` : ''}` }),
    ...(can.length ? [`Can start now: ${can.map(t => hash(t.id)).join(', ')}`] : []),
  ].join('\n')
}

/** What is wrong with a call's arguments, or null: the client is not relied on to check them. */
export function problem(name, args) {
  const schema = TOOLS.find(t => t.name === name)?.inputSchema
  if (!schema) return `there is no tool ${name}`
  for (const k of schema.required) if (args[k] === undefined) return `${k} is missing`
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties[k]
    if (!p) return `${name} has no ${k}`
    if (p.type === 'array' ? !Array.isArray(v) || v.some(x => typeof x !== 'string') : typeof v !== 'string' || !v.trim()) return `${k} must be ${p.type === 'array' ? 'a list of task ids' : 'a text'}`
    if (p.enum && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join(', ')}`
  }
  return null
}

let found // the unit's folder, once there is one
async function folder() {
  if (found) return found
  const cwd = process.env.CLAUDE_PROJECT_DIR || process.cwd() // Claude Code names the session's folder; Codex starts the server in it
  const keel = spawnSync(join(homedir(), '.local/bin/keel'), ['root', 'keel'], { encoding: 'utf8' }).stdout?.trim()
  if (!keel) throw new Error("Keel's folder was not found (keel root keel)")
  const state = spawnSync(join(keel, 'scripts/workflow-unit'), { cwd, encoding: 'utf8' }).stdout?.split('\t')[0]
  if (state) return (found = join(dirname(state), 'tasks'))
  const { pluginDir } = await import(pathToFileURL(join(keel, 'scripts/lib/keel-home.mjs')).href)
  return join(pluginDir('keel-tasks', 'data', homedir()), `${basename(cwd).replace(/[^\w.-]/g, '-')}-${createHash('sha256').update(cwd).digest('hex').slice(0, 8)}`)
}

async function answer({ method, params }) {
  if (method === 'initialize') return { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'keel-tasks', version } }
  if (method === 'ping') return {}
  if (method === 'tools/list') return { tools: TOOLS }
  if (method === 'tools/call') {
    const args = params?.arguments ?? {}
    try {
      const bad = problem(params?.name, args)
      if (bad) throw new Error(bad)
      return { content: [{ type: 'text', text: call(new TaskStore(await folder()), params.name, args) }] }
    } catch (e) {
      return { content: [{ type: 'text', text: `Not done: ${/** @type {Error} */ (e).message}` }], isError: true }
    }
  }
  return null
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for await (const line of createInterface({ input: process.stdin })) {
    let m
    try { m = JSON.parse(line) } catch { continue }
    if (m?.id === undefined || !m.method) continue // a notification, or an answer to nothing we asked
    const result = await answer(m)
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, ...(result ? { result } : { error: { code: -32601, message: `no method ${m.method}` } }) })}\n`)
  }
}
