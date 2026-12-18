// lib/paths.mjs — where this plugin keeps its files. The one place that asks: Keel's own
// keel-home.mjs (`pluginDir`), found with `keel root keel`, never a literal ~/.keel.
// `keel-messaging inbox-dir`, deliver.mjs and (through `inbox-dir`) the Claude Code module all
// get the folder from here, so they cannot disagree.
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** KEEL_MESSAGING_KEEL names the `keel` command (tests); the daemon's PATH may lack ~/.local/bin and Homebrew. */
export function keelRoot(env = process.env) {
  const home = env.HOME || homedir()
  const PATH = [env.PATH, `${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':')
  const r = spawnSync(env.KEEL_MESSAGING_KEEL || 'keel', ['root', 'keel'], { encoding: 'utf8', env: { ...env, PATH }, timeout: 20_000 })
  const root = !r.error && r.status === 0 ? r.stdout.trim().split('\n')[0] : ''
  if (!root) throw new Error(`cannot find the keel plugin (keel root keel): ${r.error ? r.error.message : (r.stderr || `exit ${r.status}`).trim().split('\n')[0]}`)
  return root
}

/** This plugin's data folder: KEEL_MESSAGING_DATA (tests), else Keel's `pluginDir('keel-messaging', 'data')`. */
export async function dataDir(env = process.env) {
  if (env.KEEL_MESSAGING_DATA) return env.KEEL_MESSAGING_DATA.replace(/\/+$/, '')
  const home = env.HOME || homedir()
  const { pluginDir } = await import(pathToFileURL(join(keelRoot(env), 'scripts', 'lib', 'keel-home.mjs')).href)
  return pluginDir('keel-messaging', 'data', home).replace(/\/+$/, '')
}

/** The folder with one subfolder per session: `<data>/inbox`. */
export async function inboxRoot(env = process.env) {
  return join(await dataDir(env), 'inbox')
}
