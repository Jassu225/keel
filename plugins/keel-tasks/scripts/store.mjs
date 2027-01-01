// The task list on disk: one <id>.json per task, in the shape Claude Code writes under ~/.claude/tasks
// ({ id, subject, description, activeForm?, owner?, status, blocks, blockedBy }), so one reader serves both (the
// board's src/lib/tasks.ts). Each session, a subagent's included, may have a server of its own on the same
// folder: every change holds a lock, and a file is replaced by a rename.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const STATUSES = ['pending', 'in_progress', 'completed']
const LOCK_WAIT_MS = 5_000, LOCK_STALE_MS = 15_000
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const byId = (a, b) => Number(a.id) - Number(b.id)
const code = e => /** @type {NodeJS.ErrnoException} */ (e).code

export class TaskStore {
  /** @param {string} dir */
  constructor(dir) { this.dir = dir }

  /** Every task, by id. A file that can't be read is an error: a list with a task missing would unblock others. */
  all() {
    let names
    try { names = readdirSync(this.dir) } catch (e) { if (code(e) === 'ENOENT') return []; throw e }
    return names.filter(n => /^\d+\.json$/.test(n)).map(n => {
      try { return JSON.parse(readFileSync(join(this.dir, n), 'utf8')) } catch (e) { throw new Error(`${join(this.dir, n)} can't be read: ${/** @type {Error} */ (e).message}`) }
    }).sort(byId)
  }

  write(task) {
    const file = join(this.dir, `${task.id}.json`), tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(task, null, 2)}\n`)
    renameSync(tmp, file)
  }

  locked(fn) {
    mkdirSync(this.dir, { recursive: true })
    const lock = join(this.dir, '.lock'), until = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try { mkdirSync(lock); break } catch (e) {
        if (code(e) !== 'EEXIST') throw e
        // Left behind by a server that was stopped in the middle.
        try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmdirSync(lock); continue } } catch { continue }
        if (Date.now() > until) throw new Error('the task list is busy; try again')
        sleep(20)
      }
    }
    try { return fn() } finally { try { rmdirSync(lock) } catch { /* taken over as stale */ } }
  }

  create({ subject, description, activeForm, blockedBy = [] }) {
    return this.locked(() => {
      const tasks = this.all(), mark = join(this.dir, '.highwatermark')
      let last = 0
      try { last = Number(readFileSync(mark, 'utf8')) || 0 } catch { /* the first task */ }
      const id = String(Math.max(last, ...tasks.map(t => Number(t.id))) + 1)
      const task = { id, subject, description, ...(activeForm ? { activeForm } : {}), status: 'pending', blocks: [], blockedBy: [] }
      const changed = link([...tasks, task], blockedBy.map(b => [b, id]))
      writeFileSync(mark, id) // a deleted task's number is never used again
      for (const t of new Set([...changed, task])) this.write(t)
      return { task, waitsFor: openBlockers(task, [...tasks, task]) }
    })
  }

  /** Changes one task. → { task, unblocked: the tasks that could not start before and can now }. */
  update({ taskId, status, addBlocks = [], addBlockedBy = [], removeBlockedBy = [], ...fields }) {
    return this.locked(() => {
      const tasks = this.all(), task = find(tasks, taskId)
      const before = new Set(ready(tasks).map(t => t.id)), changed = new Set([task])
      const unblocked = now => ready(now).filter(t => !before.has(t.id) && t.id !== taskId)
      if (status === 'deleted') {
        const rest = tasks.filter(t => t !== task)
        for (const t of rest) for (const k of ['blocks', 'blockedBy']) if (t[k].includes(taskId)) { t[k] = t[k].filter(x => x !== taskId); changed.add(t) }
        changed.delete(task)
        for (const t of changed) this.write(t)
        unlinkSync(join(this.dir, `${taskId}.json`))
        return { task: { ...task, status: 'deleted' }, unblocked: unblocked(rest) }
      }
      for (const b of removeBlockedBy) {
        const other = find(tasks, b)
        task.blockedBy = task.blockedBy.filter(x => x !== b)
        other.blocks = other.blocks.filter(x => x !== taskId)
        changed.add(other)
      }
      for (const t of link(tasks, [...addBlockedBy.map(b => [b, taskId]), ...addBlocks.map(b => [taskId, b])])) changed.add(t)
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) task[k] = v
      if (status) {
        const open = openBlockers(task, tasks)
        if (status !== 'pending' && open.length) throw new Error(`#${taskId} still waits for ${open.map(x => `#${x}`).join(', ')}`)
        task.status = status
      }
      for (const t of changed) this.write(t)
      return { task, unblocked: unblocked(tasks) }
    })
  }
}

export function find(tasks, id) {
  const t = tasks.find(x => x.id === id)
  if (!t) throw new Error(`there is no task #${id}`)
  return t
}
/** The unfinished tasks `task` waits for. */
export const openBlockers = (task, tasks) => task.blockedBy.filter(id => tasks.some(t => t.id === id && t.status !== 'completed'))
/** The tasks that can start now. */
export const ready = tasks => tasks.filter(t => t.status === 'pending' && !openBlockers(t, tasks).length)

/** Adds [blocker, blocked] pairs on both tasks; refuses an unknown task and a circle. → the tasks changed. */
function link(tasks, pairs) {
  const changed = new Set()
  for (const [blocker, blocked] of pairs) {
    const a = find(tasks, blocker), b = find(tasks, blocked)
    const seen = new Set(), reaches = id => id === blocked || (!seen.has(id) && (seen.add(id), find(tasks, id).blockedBy.some(reaches)))
    if (reaches(blocker)) throw new Error(`#${blocked} can't wait for #${blocker}: #${blocker} already waits for it`)
    if (!b.blockedBy.includes(blocker)) { b.blockedBy.push(blocker); changed.add(b) }
    if (!a.blocks.includes(blocked)) { a.blocks.push(blocked); changed.add(a) }
  }
  return changed
}
