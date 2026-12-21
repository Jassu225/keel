// lib/waits.mjs — `send --wait-reply <time>`: the sender waits on an answer from the party it wrote to.
// `keel-messaging send` writes one file per wait, `<data>/waits/<id>.json`; deliver.mjs's every-minute run is the
// clock (a background `sleep` wakes no Codex session): past its time, the sender's session gets a note, and the
// file goes. A message from that party to the sender clears it first: one deliver hands (board route), or one
// that party's own `send` (any route on this Mac, a tool route included).
//
// A wait: { id, project, from: { sessionId, unitId, name }, to: { sessionId, unitId, name }, afterMs, sentAt, about }
// `from` is the sender (its session id, its ticket: a restart keeps the ticket), `to` the party written to (its
// session id, its ticket, or its name: a master restarts under the same name). `about` is the message's first line.
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WAIT_MIN_MS = 60_000
export const WAIT_MAX_MS = 24 * 3_600_000

/** `20m`, `90s`, `1h` → ms; null when it isn't one, or is outside a minute to a day. */
export function parseWait(text) {
  const m = /^(\d+)(s|m|h)$/.exec(String(text ?? '').trim())
  if (!m) return null
  const ms = Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2]]
  return ms >= WAIT_MIN_MS && ms <= WAIT_MAX_MS ? ms : null
}

/** `20 minutes`, `1 hour`, `90 seconds` (the note's wording). */
export function spoken(ms) {
  const [n, unit] = ms % 3_600_000 === 0 ? [ms / 3_600_000, 'hour'] : ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [Math.round(ms / 1000), 'second']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

const lower = (v) => String(v ?? '').toLowerCase()
const same = (a, b) => !!a && !!b && lower(a) === lower(b)

/** Whether `who` (a session row or a message's `from`) is the party `p` names: its session, its ticket, or its name. */
export function isParty(p, who) {
  if (!p || !who) return false
  return same(p.sessionId, who.sessionId) || same(p.unitId, who.unitId) || same(p.name, who.name)
}

export const waitsDir = (data) => join(data, 'waits')

export function writeWait(data, wait) {
  const dir = waitsDir(data)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${wait.id}.json`)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(wait)}\n`)
  renameSync(tmp, file)
  return file
}

/** Every wait of this Mac: [{ file, wait }]; a file that isn't one of ours is left alone. */
export function readWaits(data) {
  let names = []
  try {
    names = readdirSync(waitsDir(data)).filter((n) => n.endsWith('.json'))
  } catch {
    return []
  }
  const all = []
  for (const n of names) {
    const file = join(waitsDir(data), n)
    try {
      all.push({ file, wait: JSON.parse(readFileSync(file, 'utf8')) })
    } catch {
      all.push({ file, wait: null })
    }
  }
  return all
}

/** A message from `sender` reached (or is going to) `receiver`: the waits of `receiver` on `sender` are answered. Count removed. */
export function clearWaits(data, { receiver, sender, project = null }) {
  let n = 0
  for (const { file, wait } of readWaits(data)) {
    if (!wait || (project && wait.project && wait.project !== project)) continue
    if (!isParty(wait.from, receiver) || !isParty(wait.to, sender)) continue
    try {
      unlinkSync(file)
      n++
    } catch {}
  }
  return n
}
