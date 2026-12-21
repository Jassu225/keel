#!/usr/bin/env node
// apps.mjs — which agent apps this Mac has (docs/app-neutral-setup-plan.md, "Step 5"). An app is
// present when its command is found: PATH, then the folders it installs itself in (a launchd job's
// PATH is short), or, for Claude Code, when it is what runs this (CLAUDECODE or CLAUDE_PROJECT_DIR:
// the desktop app or an IDE may have no CLI on PATH). Not ~/.claude or ~/.codex: an uninstalled app
// leaves its folder behind.
// The shell twin is lib/apps.sh (the same folders, the same overrides). No dependencies.
//
//   KEEL_CLAUDE_BIN / KEEL_CODEX_BIN   the command to use (present when it exists)
//   KEEL_APPS=claude,codex|claude|codex|none   which are present, for tests; overrides both
//
//   apps.mjs present          the ids present, one per line
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Each app's id and command. */
export const APP_BINS = { claude: 'claude', codex: 'codex' }
const OVERRIDE = { claude: 'KEEL_CLAUDE_BIN', codex: 'KEEL_CODEX_BIN' }

/** The folders searched after PATH. @param {string} home */
export const extraDirs = home => [join(home, '.local/bin'), join(home, '.claude/local'), '/opt/homebrew/bin', '/usr/local/bin']

/**
 * The app's command (a path), or null when this Mac doesn't have it.
 * @param {'claude' | 'codex'} id
 * @param {Record<string, string | undefined>} [env]
 */
export function appBin(id, env = process.env) {
  if (env.KEEL_APPS !== undefined) return appsFromList(env.KEEL_APPS).includes(id) ? (env[OVERRIDE[id]] || APP_BINS[id]) : null
  const forced = env[OVERRIDE[id]]
  if (forced) return existsSync(forced) || !forced.includes('/') ? forced : null
  const home = env.HOME || homedir()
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
  return Object.keys(APP_BINS).filter(id => appBin(/** @type {'claude' | 'codex'} */ (id), env))
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'present') {
    for (const id of appsPresent()) console.log(id)
  } else {
    console.error('usage: apps.mjs present')
    process.exit(2)
  }
}
