#!/usr/bin/env node
// agents.mjs — the agents (AI apps) Keel can start a session in, and which one a
// session gets. The one place that decides it: keel start, keel session start and
// keel session restart ask here, before anything opens (docs/codex-v1-plan.md, "Which
// agent a ticket gets"). No dependencies: keel session start runs it on a bare install.
//
//   agents.mjs session <dir> [--app <id>] [--typed]   the agent for a session in <dir>, on stdout;
//                                                     notes on stderr. A ticket's folder takes
//                                                     only the ticket's own agent (lockNote).
//   agents.mjs ticket <dir>                           the agent of the ticket in <dir>; nothing when none
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OPT_IN, appsPresent } from './apps.mjs'

/**
 * The agents by id, in the order a built-in is picked. `launcher`: the script here that starts a session in it (null:
 * Keel can't yet). `isAuto`: whether auto-mode works in it (lib/auto-ready.mjs). A new one is far more than an entry here (about 130 files name an app): the skill add-new-app in Keel's repository leads it.
 * @type {{ id: string, name: string, launcher: string | null, isAuto: boolean }[]}
 */
export const AGENTS = [
  { id: 'claude', name: 'Claude Code', launcher: 'keel-claude', isAuto: true },
  { id: 'codex', name: 'Codex', launcher: 'keel-codex', isAuto: true },
  { id: 'grok', name: 'Grok Build', launcher: 'keel-grok', isAuto: false },
]
/** The agent of a ticket from before `app` existed, and the built-in where it is here with others (or none is). */
export const DEFAULT_AGENT = 'claude'
export const isAgent = id => AGENTS.some(a => a.id === id)
export const agentName = id => AGENTS.find(a => a.id === id)?.name ?? id
export const badAgent = id => `"${id}" is not an agent Keel can start: ${AGENTS.map(a => a.id).join(' or ')}`
/** The built-in: Claude Code where it is present or no app is, else the first of the list that is. @param {string[]} present */
export const builtinAgent = present => (present.includes(DEFAULT_AGENT) ? DEFAULT_AGENT : AGENTS.find(a => present.includes(a.id))?.id ?? DEFAULT_AGENT)
/** The launcher of a known agent, or null. @param {string} id */
export const launcherOf = id => AGENTS.find(a => a.id === id)?.launcher ?? null
/** Why no session can start in this known agent on any Mac, or null. @param {string} id */
export const notReadyNote = id => (isAgent(id) && !launcherOf(id) ? `Keel can't start ${agentName(id)} yet` : null)
/** What a known app that isn't here lacks. @param {string} id */
const notHere = id => (OPT_IN.includes(id) ? `not set up for Keel on this Mac (keel setup ${id})` : 'not installed on this Mac')
/** Why `id` can't start on this Mac (its app isn't installed), or null. Nothing is refused when no app is found at all: the launcher says so itself. @param {string} id @param {string[]} present */
export const absentNote = (id, present) =>
  present.length && isAgent(id) && !present.includes(id) ? `${agentName(id)} is ${notHere(id)} (found: ${present.map(agentName).join(', ')})` : null

/**
 * Which agent, and what said so. The first that is set:
 *   flag     --app
 *   ticket   the ticket's own (ticketApp(): one from before `app` existed is Claude Code's)
 *   mac      this Mac's choice for the project (its overrides.agent)
 *   project  the project's default (its settings.agent)
 *   builtin  Claude Code where it is present, else the first app that is (builtinAgent)
 * `isTyped`: the command starts a ticket or unit, or a person typed it, so the project's default
 * counts. Only a new session in a folder with no ticket that nobody typed the command for (and the
 * master, which never asks) gets the built-in: `skipped` is then the default it passed over.
 * A default naming an agent this Keel doesn't know (set by a newer one) is `unknown`; one naming an app
 * this Mac doesn't have (the default is shared by every Mac) is `absent`: both fall back to the built-in.
 * `present`: the apps this Mac has (apps.mjs); read here when not given.
 * @param {{ flag?: string, ticket?: string, mac?: string, project?: string, isTyped?: boolean, present?: string[] }} facts
 * @returns {{ id: string, from: 'flag' | 'ticket' | 'mac' | 'project' | 'builtin', skipped?: string, unknown?: string, absent?: string }}
 */
export function pickAgent({ flag, ticket, mac, project, isTyped = false, present }) {
  if (flag) return { id: flag, from: 'flag' }
  if (ticket) return { id: ticket, from: 'ticket' }
  const here = present ?? appsPresent()
  const builtin = builtinAgent(here)
  const [chosen, from] = mac ? [mac, 'mac'] : project ? [project, 'project'] : [builtin, 'builtin']
  if (!isAgent(chosen)) return { id: builtin, from: 'builtin', unknown: chosen }
  if (absentNote(chosen, here)) return { id: builtin, from: 'builtin', absent: chosen }
  if (!isTyped && chosen !== builtin) return { id: builtin, from: 'builtin', skipped: chosen }
  return { id: chosen, from }
}

/**
 * A ticket stays in the app it was started in: its sessions, tasks and waits are that app's. Why `flag` can't
 * start it, or null. @param {string | undefined} flag @param {string | undefined} ticket the ticket's agent, undefined when it is new
 */
export const lockNote = (flag, ticket) =>
  flag && ticket && flag !== ticket ? `this ticket was started in ${agentName(ticket)} and stays in it: leave --app out` : null
/** What to do about an app this Mac lacks (absentNote). @param {boolean} started */
export const absentFix = started => (started ? 'this ticket was started in it: install it, or go on with the ticket on a Mac that has it' : 'pick another with --app')

/** The line for the person when a default was passed over, else null. */
export function pickNote(picked) {
  if (picked.skipped) return `This project's default agent is ${agentName(picked.skipped)}, but sessions nobody typed the command for in a folder with no ticket (and the master) start in ${agentName(picked.id)} for now.`
  if (picked.absent) return `This project's default agent is ${agentName(picked.absent)}, which is ${notHere(picked.absent)}: starting ${agentName(picked.id)}.`
  if (picked.unknown) return `This project's default agent is "${picked.unknown}", which this version of Keel doesn't know: starting ${agentName(picked.id)}.`
  return null
}

const APP_LINE = /^app:[ \t]*["']?([A-Za-z0-9_-]+)["']?[ \t]*(?:#.*)?$/m
/** The agent a state.yaml's text names; Claude Code when it names none (a ticket from before `app`). */
export const appOf = text => APP_LINE.exec(text)?.[1] ?? DEFAULT_AGENT
/** The text with `app: <id>`: its own line changed, else one added after `worktree_dir`. Nothing else moves. */
export function withApp(text, id) {
  if (appOf(text) === id) return text
  if (APP_LINE.test(text)) return text.replace(APP_LINE, `app: ${id}`)
  if (/^worktree_dir:.*$/m.test(text)) return text.replace(/^worktree_dir:.*$/m, m => `${m}\napp: ${id}`)
  return text.replace(/^(?![#\s])/m, `app: ${id}\n`)
}
export function setTicketApp(file, id) {
  const now = readFileSync(file, 'utf8'), next = withApp(now, id)
  if (next !== now) writeFileSync(file, next)
}

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const out = (cmd, args, cwd) => {
  try { return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim() } catch { return '' }
}
/** The state.yaml of the unit a checkout belongs to, or ''. */
export const stateFileOf = dir => out(join(SCRIPTS, 'workflow-unit'), [], dir).split('\t')[0]

/**
 * The two defaults that hold in a folder, each undefined when not set (or the folder is in no project).
 * @param {string} dir
 * @returns {{ mac?: string, project?: string }}
 */
export function defaultsFor(dir) {
  const found = out('/bin/bash', ['-c', '. "$1/lib/keel-config.sh" && . "$1/lib/project.sh" && ksp_project_id "$2" && ksp_registry_read', 'agents', SCRIPTS, dir], dir).split('\n')
  if (found.length < 2) return {}
  try {
    const p = JSON.parse(readFileSync(found[1], 'utf8')).projects?.[found[0]]
    const id = v => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    return { mac: id(p?.overrides?.agent), project: id(p?.settings?.agent) }
  } catch { return {} }
}

function main([cmd, dir = '.', ...rest]) {
  if (cmd === 'ticket') {
    const file = stateFileOf(dir)
    if (file) console.log(appOf(readFileSync(file, 'utf8')))
    return 0
  }
  if (cmd !== 'session') { console.error('usage: agents.mjs session <dir> [--app <id>] [--typed] | ticket <dir>'); return 2 }
  const at = rest.indexOf('--app'), flag = at >= 0 ? rest[at + 1] : undefined
  if (at >= 0 && !isAgent(flag)) { console.error(`keel session start: ${badAgent(flag ?? '')}`); return 2 }
  const file = stateFileOf(dir), ticket = file ? appOf(readFileSync(file, 'utf8')) : undefined
  const locked = lockNote(flag, ticket)
  if (locked) { console.error(`keel session start: ${locked}`); return 1 }
  const picked = pickAgent({ flag, ticket, ...(flag || file ? {} : defaultsFor(dir)), isTyped: rest.includes('--typed') })
  if (!isAgent(picked.id)) { console.error(`keel session start: this ticket runs in "${picked.id}", which this version of Keel doesn't know: keel update`); return 1 }
  const notReady = notReadyNote(picked.id)
  if (notReady) { console.error(`keel session start: ${notReady}`); return 1 }
  const absent = absentNote(picked.id, appsPresent())
  if (absent) { console.error(`keel session start: ${absent}: ${absentFix(!!file)}`); return 1 }
  const note = pickNote(picked)
  if (note) console.error(note)
  console.log(picked.id)
  return 0
}

/** Whether a state.yaml's text has `auto.on: true`. */
export function isAutoOn(text) {
  const inline = /^auto:[ \t]*\{[^}]*\bon:[ \t]*true\b/m.test(text)
  const block = /^auto:[ \t]*(?:#.*)?\n((?:[ \t]+.*\n?)+)/m.exec(text)?.[1]
  return inline || /^[ \t]+on:[ \t]*true\b/m.test(block ?? '')
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
