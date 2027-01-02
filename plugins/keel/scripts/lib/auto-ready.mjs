#!/usr/bin/env node
// auto-ready.mjs — can a session of this agent, here, run in auto-mode? The one place that
// decides it (docs/codex-auto-mode-plan.md, "1. Starting"): keel start --auto, keel session
// start, the AUTO switch (keel-board's daemon asks `keel auto-ready`) all go through it.
// No dependencies, like agents.mjs.
//
// The question is whether the session can reach the project's master by some route.
//   Claude Code: yes (Remote Control), unless the project's master runs in Codex: then it needs
//   the same route as a Codex session, below.
//   Codex: has no Remote Control. It reaches the master over the message board, which needs
//   keel-messaging switched on in the project on both sides: for Claude Code here (what
//   `codex-setup.mjs worktree` copies into the checkout's Codex config), and in the project on
//   the Mac that runs the project's master (keel-board's devices data, `projectPlugins`).
//
//   Any other agent: no, whatever else holds (`isAuto` in agents.mjs).
//
//   auto-ready.mjs <dir> [--app <id>]   exit 0: ready (warnings, if any, on stderr)
//                                       exit 1: refused, the reason and the fix on stderr
//                                       exit 2: usage
//   --app: the agent; without it the ticket of <dir>, else Claude Code.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, DEFAULT_AGENT, agentName, appOf, isAgent, stateFileOf } from './agents.mjs'
import { appBin } from './apps.mjs'
import { pluginsOn } from './plugin-list.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const PLUGIN = 'keel-messaging'

/**
 * The verdict, from facts already gathered (so it can be tested without a Mac):
 *   app            the agent
 *   project        the project's id, or null when the folder is in none
 *   messagingHere  keel-messaging is switched on in this project for Claude Code
 *   devices        keel-board's `devices --json --cache` data, or null when it can't be read
 *   claudeHere     Claude Code is on this Mac (the other way out; default true)
 *   inboxMcp       the Plannotator Inbox is among Codex's MCP servers (null: not known, no warning)
 * @returns {{ ok: true, warnings: string[] } | { ok: false, reason: string }}
 */
export function decide({ app, project, messagingHere, devices, inboxMcp = null, claudeHere = true }) {
  if (!AGENTS.find(a => a.id === app)?.isAuto) return { ok: false, reason: `Auto-mode doesn't work in ${agentName(app)} yet. Work on this ticket with auto-mode off.` }
  const codexMaster = Array.isArray(devices?.devices) && !!project && devices.devices.some(d => Array.isArray(d?.masterProjects) && d.masterProjects.includes(project) && d.masters?.[project]?.session?.app === 'codex')
  if (app === DEFAULT_AGENT && !codexMaster) return { ok: true, warnings: [] }
  const name = agentName(app)
  const refuse = (what, fix) => ({ ok: false, reason: `Auto-mode in ${name} needs a route to the project's master, and ${what}. ${fix}`.trim() })
  // Another app is a way out only where the master has Remote Control.
  const useClaude = codexMaster ? '(The master runs in Codex, which has no Remote Control.)' : claudeHere ? `Or start with --app ${DEFAULT_AGENT}.` : ''
  if (!project) return refuse("this folder isn't in a project Keel works in", `Add it with keel project add. ${useClaude}`)
  if (!messagingHere) {
    return refuse(`${name} reaches it through ${PLUGIN}, which isn't switched on in this project`, `Switch it on: keel project plugins add ${PLUGIN}@keel, then keel setup sync, then try again. ${useClaude}`)
  }
  const list = Array.isArray(devices?.devices) ? devices.devices : null
  if (!list) return refuse("can't tell which Mac runs it: the board's device list isn't readable here", `Start the board (keel board start) and try again. ${useClaude}`)
  const master = list.find(d => Array.isArray(d?.masterProjects) && d.masterProjects.includes(project))
  if (!master) return refuse('this project has no master Mac', `Pick one in the board's Settings, Masters, and start its master. ${useClaude}`)
  const label = master.label || master.name || 'the master\'s Mac'
  const plugins = master.projectPlugins?.[project]
  if (master.self === true) {
    // This Mac is the master's: the answer above is this Mac's own.
  } else if (!Array.isArray(plugins)) {
    return refuse(`${label}, which runs the master, has not published which plugins are on there`, `Update Keel there (keel update), then try again. ${useClaude}`)
  } else if (!plugins.includes(PLUGIN)) {
    return refuse(`${PLUGIN} isn't switched on in this project on ${label}, which runs the master`, `Install ${PLUGIN} there too. ${useClaude}`)
  }
  const warnings = app !== DEFAULT_AGENT && inboxMcp === false
    ? [`${name} has no Plannotator Inbox tool: the auto run's report and the 20-minute fallback go to the Inbox. Add it with keel setup codex.`]
    : []
  return { ok: true, warnings }
}

const out = (cmd, args, cwd) => {
  try { return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim() } catch { return '' }
}
const json = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

/** The project's main checkout of a folder (the folder itself outside a worktree or a repository). */
function mainOf(dir) {
  const common = out('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], dir)
  return common && common.endsWith('/.git') ? dirname(common) : dir
}

/** The id of the project a folder is in (lib/project.sh), or null. */
function projectIdOf(dir) {
  const id = out('/bin/bash', ['-c', '. "$1/lib/keel-config.sh" && . "$1/lib/project.sh" && ksp_project_id "$2"', 'auto-ready', SCRIPTS, dir], dir).split('\n')[0]
  return id || null
}

/** keel-messaging is switched on in the project: its shared list as applied here (lib/plugin-list.mjs). */
function messagingOn(dir, env) {
  return pluginsOn(mainOf(dir), env).includes(PLUGIN)
}

/** keel-board's device list from its daemon's cache, or null. */
function devicesOf(dir) {
  const root = out('/bin/bash', ['-c', '. "$1/lib/keel-root.sh" && ksr_live_root keel-board', 'auto-ready', SCRIPTS], dir)
  const bin = root && join(root, 'bin', 'keel-board')
  if (!bin || !existsSync(bin)) return null
  const text = out(bin, ['devices', '--json', '--cache'], dir)
  try { return JSON.parse(text) } catch { return null }
}

/** Whether Codex has a Plannotator Inbox MCP server in its config (none when it has no config). */
function inboxMcpOf(env) {
  try { return /^\s*\[mcp_servers\.["']?plannotator/m.test(readFileSync(join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'), 'utf8')) } catch { return false }
}

/**
 * Whether a session of `app` in `dir` can run in auto-mode: the facts gathered here, then decide().
 * @param {string} app
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} [env]
 */
export function autoReadyFor(app, dir, env = process.env) {
  if (app === DEFAULT_AGENT) return decide({ app, project: projectIdOf(dir), messagingHere: messagingOn(dir, env), devices: devicesOf(dir) })
  return decide({ app, project: projectIdOf(dir), messagingHere: messagingOn(dir, env), devices: devicesOf(dir), inboxMcp: inboxMcpOf(env), claudeHere: appBin('claude', env) !== null })
}

function main(argv) {
  const at = argv.indexOf('--app')
  const flag = at >= 0 ? argv[at + 1] : undefined
  const dir = resolve(argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--app') ?? '.')
  if (at >= 0 && !isAgent(flag)) { console.error('usage: keel auto-ready <dir> [--app claude|codex|grok]'); return 2 }
  const file = flag ? '' : stateFileOf(dir)
  const app = flag ?? (file ? appOf(readFileSync(file, 'utf8')) : DEFAULT_AGENT)
  const r = autoReadyFor(app, dir)
  if (!r.ok) { console.error(r.reason); return 1 }
  for (const w of r.warnings) console.error(`keel: ${w}`)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
