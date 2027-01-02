#!/usr/bin/env node
// apps.mjs — which agent apps this Mac has (docs/app-neutral-setup-plan.md, "Step 5"). An app is
// present when its command is found: PATH, then the folders it installs itself in (a launchd job's
// PATH is short), or, for Claude Code, when it is what runs this (CLAUDECODE or CLAUDE_PROJECT_DIR:
// the desktop app or an IDE may have no CLI on PATH). Not ~/.claude or ~/.codex: an uninstalled app
// leaves its folder behind.
// The shell twin is lib/apps.sh (the same folders, the same overrides). No dependencies.
//
// Grok Build also needs the person's word: its command alone changes nothing on a Mac. `keel setup grok`
// writes it, `grok.on` in ~/.keel/config/apps.json (docs/grok-v1-plan.md, "Two kinds of Mac").
//
//   KEEL_CLAUDE_BIN / KEEL_CODEX_BIN / KEEL_GROK_BIN   the command to use (present when it exists)
//   KEEL_APPS=claude,codex,grok|…|none   which are present, for tests; overrides all of it
//
//   apps.mjs present          the ids present, one per line
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configDir } from './keel-home.mjs'

/** Each app's id and command. */
export const APP_BINS = { claude: 'claude', codex: 'codex', grok: 'grok' }
const OVERRIDE = { claude: 'KEEL_CLAUDE_BIN', codex: 'KEEL_CODEX_BIN', grok: 'KEEL_GROK_BIN' }
/** The apps that count only once the person set them up for Keel on this Mac (keel setup <id>). */
export const OPT_IN = ['grok']

/** Whether the person set this opt-in app up here. @param {string} id @param {Record<string, string | undefined>} env @param {string} home */
function isSetUp(id, env, home) {
  try { return JSON.parse(readFileSync(join(configDir(env, home), 'apps.json'), 'utf8'))?.[id]?.on === true } catch { return false }
}

/** The folders searched after PATH. @param {string} home */
export const extraDirs = home => [join(home, '.local/bin'), join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin']

/**
 * The app's command (a path), or null when this Mac doesn't have it (an opt-in app: or it isn't set up here).
 * @param {keyof typeof APP_BINS} id
 * @param {Record<string, string | undefined>} [env]
 */
export function appBin(id, env = process.env) {
  if (env.KEEL_APPS !== undefined) return appsFromList(env.KEEL_APPS).includes(id) ? (env[OVERRIDE[id]] || APP_BINS[id]) : null
  if (OPT_IN.includes(id) && !isSetUp(id, env, env.HOME || homedir())) return null
  return commandOf(id, env)
}
/** The app's command, set up for Keel or not; null when this Mac doesn't have it. @param {keyof typeof APP_BINS} id @param {Record<string, string | undefined>} [env] */
export function commandOf(id, env = process.env) {
  const home = env.HOME || homedir()
  const forced = env[OVERRIDE[id]]
  if (forced) return existsSync(forced) || !forced.includes('/') ? forced : null
  const dirs = [...(env.PATH ?? '').split(':'), ...extraDirs(home)].filter(Boolean)
  const found = dirs.map(d => join(d, APP_BINS[id])).find(p => existsSync(p))
  if (found) return found
  // Run by Claude Code itself (its hooks, its Bash tool): present, CLI found or not (the desktop app, an IDE).
  return id === 'claude' && (env.CLAUDECODE || env.CLAUDE_PROJECT_DIR) ? APP_BINS.claude : null
}

/** @param {string} list */
const appsFromList = list => list.split(',').map(s => s.trim()).filter(s => s in APP_BINS)

/**
 * The ids of the apps present here, in AGENTS order.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function appsPresent(env = process.env) {
  return Object.keys(APP_BINS).filter(id => appBin(/** @type {keyof typeof APP_BINS} */ (id), env))
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'present') {
    for (const id of appsPresent()) console.log(id)
  } else {
    console.error('usage: apps.mjs present')
    process.exit(2)
  }
}
