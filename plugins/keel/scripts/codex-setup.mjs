#!/usr/bin/env node
// codex-setup.mjs — what Keel puts into Codex, and how it checks it. No dependencies:
// `keel setup` runs it before the CLI's own are installed.
//
//   setup [--yes] [--source <folder|git url>]   keel setup codex
//   doctor                  lines for keel setup doctor: id TAB level TAB ok(0|1) TAB message TAB fix
//   update                  for keel setup update: the Codex copies to this Keel's version
//   able                    exit 0 when Codex is here and set up for Keel, else 1 and why
//   worktree <dir>          write <dir>/.codex/config.toml (switches Keel on there)
//   name <session> <name>   give a session that name, the one `codex queue --thread` takes
//   ready <dir>             exit 0 when a Codex session in <dir> would get Keel, else 1 and why
//   autostops               one line, "an auto run will stop at: …", when a Codex auto run would stop on a
//                           question (rules, writable roots, the Inbox's approval); nothing when it wouldn't
//
// What is Keel's in Codex (docs/codex-v1-plan.md):
//   - the plugins keel and each other plugin Codex's keel list offers (codex plugin list
//     --json --available -m keel) that Claude Code has installed, installed and OFF for the
//     user: a worktree's own .codex/config.toml switches on those that are on for Claude Code
//     in the project, and writes the stdio MCP servers their .mcp.json starts from their own
//     folder. `codex plugin add` switches a plugin on each time, so it is switched off again
//     after every add. A plugin Claude Code no longer has installed is removed from Codex.
//   - ~/.codex/hooks.json: codex/hooks.json's entries, added after what is there and never
//     rewritten. Codex ties its approval to an entry's place and to every field of it.
//     Approving is the person's (`/hooks` in Codex); nothing here does it for them.
//   - ~/.codex/rules/keel.rules: Keel's own file, replaced when it changes; and
//     ~/.codex/rules/keel-messaging.rules, keel-messaging's (its codex/keel-messaging.rules),
//     only while Codex should have that plugin, removed once it shouldn't.
//   - the Plannotator Inbox as an MCP server, only when asked (docs/codex-auto-mode-plan.md,
//     decision 4): `default_tools_approval_mode = "approve"` runs its tools with no question, for
//     EVERY Codex session on the Mac, so setup asks about it on its own (--inbox says yes).
// Its status line is in none of these: keel-codex passes it on the command line.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { configDir } from './lib/keel-home.mjs'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const KEEL = dirname(SCRIPTS)
const HOME = process.env.HOME || homedir()
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex')
// keel-board's daemon updates Keel with launchd's short PATH, so look where Codex installs itself too.
const CODEX = process.env.KEEL_CODEX_BIN || [...(process.env.PATH ?? '').split(':'), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).map(d => join(d, 'codex')).find(p => existsSync(p)) || 'codex'
const CONFIG = join(CODEX_HOME, 'config.toml')
const HOOKS = join(CODEX_HOME, 'hooks.json')
const RULES = join(CODEX_HOME, 'rules', 'keel.rules')
const MESSAGING_RULES = join(CODEX_HOME, 'rules', 'keel-messaging.rules')
const MARK = '# Written by Keel (--app codex)'
const REPO = 'https://github.com/Jassu225/keel'
/** The repository this copy sits in, when it runs from a clone. */
const CLONE = realpathSync(dirname(dirname(KEEL)))

const read = p => { try { return readFileSync(p, 'utf8') } catch { return null } }
const json = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const tilde = p => (p.startsWith(HOME + '/') ? '~' + p.slice(HOME.length) : p)
/** A path as stored in the project list (`~/…`, `$HOME/…`, `${HOME}/…`: the same value on every Mac) made absolute for this one. */
export const expandHome = p => (typeof p === 'string' ? p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, HOME) : p)
const sameDir = (a, b) => { try { return a === b || realpathSync(a) === realpathSync(b) } catch { return false } }
function write(p, text) {
  mkdirSync(dirname(p), { recursive: true })
  const target = existsSync(p) ? realpathSync(p) : p
  const tmp = `${target}.keel-tmp-${process.pid}`
  writeFileSync(tmp, text, { mode: existsSync(target) ? statSync(target).mode & 0o777 : 0o600 })
  renameSync(tmp, target)
}
/**
 * The programs a rules text allows to run outside the sandbox: the first word of each prefix_rule with
 * decision="allow". Codex matches a program by its name at ANY path, so `./keel-messaging ask-master …` or
 * `/tmp/x/keel time` would run unsandboxed under such a rule unless the name is pinned (host_executable).
 */
export function allowedPrograms(text) {
  const names = new Set()
  for (const chunk of text.split(/^\s*prefix_rule\(/m).slice(1)) {
    const name = /^\s*pattern\s*=\s*\[\s*"([^"]+)"/.exec(chunk)?.[1]
    if (name && /\bdecision\s*=\s*"allow"/.test(chunk.split(/^\s*(?:prefix_rule|host_executable)\(/m)[0])) names.add(name)
  }
  return [...names]
}
/**
 * A rules file as written for this Mac: the repo's text, then one host_executable line per program it
 * allows, pinning the name to this Mac's shim (~/.local/bin/<name>, the home path written out: a rules file
 * has no `~`). Without the pin Codex matches any file of that name, `./keel-messaging` in a checkout included.
 */
export function renderRules(text, home = HOME) {
  if (text === null || text === undefined) return text
  const progs = allowedPrograms(text).filter(n => !new RegExp(`host_executable\\(\\s*name\\s*=\\s*"${n}"`).test(text))
  if (!progs.length) return text
  const pins = progs.map(n => `host_executable(name = ${JSON.stringify(n)}, paths = [${JSON.stringify(join(home, '.local/bin', n))}])`)
  return `${text.replace(/\n*$/, '\n')}\n# Added by \`keel setup codex\` for this Mac: an allow rule runs a program outside the sandbox, and Codex matches a\n# program by name at any path, so each name is pinned to its shim (a ./${progs[0]} or any other copy stays sandboxed).\n${pins.join('\n')}\n`
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, ...opts })
/**
 * `codex plugin list` for the keel marketplace only. Without `-m` Codex also asks its remote catalog
 * (chatgpt.com), which can hang until the timeout; under keel-board's daemon it did, once per plugin.
 * Reading a local list is quick, so a short timeout.
 */
const listKeel = (...extra) => run(CODEX, ['plugin', 'list', '--json', ...extra, '-m', 'keel'], { timeout: 30_000 })
/**
 * What Codex has installed from keel's list, asked once per run: each check of a plugin (before and after
 * an update, for every plugin) used to start `codex plugin list` again. Dropped by whatever changes it:
 * a plugin or marketplace added, upgraded or removed.
 */
let installedList = null
const codexList = () => (installedList ??= listKeel())
const listChanged = () => { installedList = null }
export const installed = () => { const r = run(CODEX, ['--version']); return !r.error && r.status === 0 }

// ── config.toml: only `enabled` of one [plugins."<id>"] table, the rest as it is ──

/** `enabled` of [plugins."<id>"] in this TOML text; undefined when the table or the key isn't there. */
export function pluginEnabled(toml, id) {
  let here = false, value
  for (const line of toml.split('\n')) {
    if (/^\s*\[/.test(line)) here = line.replace(/#.*$/, '').trim() === `[plugins."${id}"]`
    const m = here && /^\s*enabled\s*=\s*(true|false)\b/.exec(line)
    if (m) value = m[1] === 'true'
  }
  return value
}
/** The ids of the [plugins."<id>"] tables with `enabled = true`. */
export function enabledPlugins(toml) {
  let here = null
  const on = []
  for (const line of toml.split('\n')) {
    if (/^\s*\[/.test(line)) here = /^\[plugins\."([^"]+)"\]$/.exec(line.replace(/#.*$/, '').trim())?.[1] ?? null
    if (here && /^\s*enabled\s*=\s*true\b/.test(line) && !on.includes(here)) on.push(here)
  }
  return on
}
/** The same text with [plugins."<id>"] `enabled` set. */
export function withPluginEnabled(toml, id, on) {
  const lines = toml.split('\n')
  const at = lines.findIndex(l => l.replace(/#.*$/, '').trim() === `[plugins."${id}"]`)
  if (at < 0) return `${toml.replace(/\n*$/, toml.trim() ? '\n\n' : '')}[plugins."${id}"]\nenabled = ${on}\n`
  for (let i = at + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    if (/^\s*enabled\s*=/.test(lines[i])) { lines[i] = `enabled = ${on}`; return lines.join('\n') }
  }
  lines.splice(at + 1, 0, `enabled = ${on}`)
  return lines.join('\n')
}
/** Whether [projects."<dir>"] has trust_level = "trusted". */
export function isTrusted(toml, dir) {
  let here = false
  for (const line of toml.split('\n')) {
    if (/^\s*\[/.test(line)) here = line.trim() === `[projects."${dir}"]`
    if (here && /^\s*trust_level\s*=\s*"trusted"/.test(line)) return true
  }
  return false
}

// ── hooks.json ──

/** `now` (hooks.json's content, or null) with Keel's missing entries added at the end of each event; and which were. */
export function withKeelHooks(now, ours) {
  const out = structuredClone(now ?? {})
  out.hooks ??= {}
  const added = []
  for (const [event, groups] of Object.entries(ours.hooks)) {
    const have = new Set((out.hooks[event] ?? []).flatMap(g => (g.hooks ?? []).map(h => h.command)))
    for (const g of groups) {
      if (g.hooks.every(h => have.has(h.command))) continue
      out.hooks[event] = [...(out.hooks[event] ?? []), g]
      added.push(event)
    }
  }
  return { hooks: out, added }
}

// ── what Codex itself says ──

/** hooks/list and skills/list for a folder, from a short-lived `codex app-server`; null when it doesn't answer. */
export function ask(cwd, ms = 20_000) {
  return new Promise(done => {
    const p = spawn(CODEX, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'], cwd })
    const got = {}
    let buf = ''
    const end = v => { clearTimeout(timer); p.kill(); done(v) }
    const timer = setTimeout(() => end(null), ms)
    const send = o => p.stdin.write(JSON.stringify(o) + '\n')
    p.on('error', () => end(null))
    p.on('exit', () => end(null))
    p.stdin.on('error', () => {})
    p.stdout.on('data', d => {
      buf += d
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let m
        try { m = JSON.parse(buf.slice(0, i)) } catch { continue }
        if (m.id === 1) {
          send({ method: 'initialized' })
          send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } })
          send({ id: 3, method: 'skills/list', params: { cwds: [cwd] } })
        }
        if (m.id === 2) got.hooks = m.result?.data?.[0]?.hooks ?? []
        if (m.id === 3) got.skills = (m.result?.data?.[0]?.skills ?? []).filter(s => s.enabled !== false).map(s => s.name)
        if (got.hooks && got.skills) return end(got)
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'keel', version: '1' }, capabilities: { experimentalApi: true } } })
  })
}
/**
 * Names a session (`codex queue --thread <name>` reaches it). Codex refuses a name two
 * sessions share, and every phase of a ticket is a session: the newest holds the name, an
 * earlier one that had it gets the end of its id behind it.
 */
async function name(session, wanted) {
  const last = new Map()
  for (const l of (read(join(CODEX_HOME, 'session_index.jsonl')) ?? '').split('\n')) { try { const e = JSON.parse(l); last.set(e.id, e.thread_name?.trim()) } catch { /* a blank or cut line */ } }
  const sets = [...last].filter(([id, n]) => n === wanted && id !== session).map(([id]) => [id, `${wanted} · ${id.slice(-4)}`])
  if (last.get(session) !== wanted) sets.push([session, wanted])
  if (!sets.length) return 0
  return new Promise(done => {
    const p = spawn(CODEX, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const end = code => { clearTimeout(timer); p.kill(); done(code) }
    const timer = setTimeout(() => end(1), 15_000)
    const send = o => p.stdin.write(JSON.stringify(o) + '\n')
    let buf = '', left = sets.length, failed = 0
    p.on('error', () => end(1)); p.on('exit', () => end(1)); p.stdin.on('error', () => {})
    p.stdout.on('data', d => {
      buf += d
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let m
        try { m = JSON.parse(buf.slice(0, i)) } catch { continue }
        if (m.id === 1) { send({ method: 'initialized' }); sets.forEach(([threadId, n], k) => send({ id: 10 + k, method: 'thread/name/set', params: { threadId, name: n } })) }
        // Only this session's own name has to work: an old session may be gone.
        if (m.id >= 10) { if (m.error && sets[m.id - 10][0] === session) { failed = 1; console.error(m.error.message) } if (!--left) return end(failed) }
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'keel', version: '1' }, capabilities: { experimentalApi: true } } })
  })
}
const isOurs = h => /\/\.local\/bin\/keel" hook /.test(h.command ?? '')
const unapproved = hooks => hooks.filter(h => isOurs(h) && !['trusted', 'managed'].includes(h.trustStatus))

// ── the plugins ──

const version = dir => json(join(dir, '.claude-plugin', 'plugin.json'))?.version ?? null
const rootOf = name => {
  if (name === 'keel') return KEEL
  const r = run(join(SCRIPTS, 'keel-root'), [name, '--live'])
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null
}
/**
 * Claude Code's installs (installed_plugins.json `plugins`), read once per run and passed on; null when
 * the file can't be read or parsed (or has no such list): nothing is then removed from Codex and no
 * plugin is treated as uninstalled.
 */
const claudeInstalls = () => {
  const plugins = json(join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'plugins', 'installed_plugins.json'))?.plugins
  return plugins && typeof plugins === 'object' && !Array.isArray(plugins) ? plugins : null
}
/** True when Claude Code has installed <name> (from any marketplace): an entry in `installs`. A folder keel root finds is not enough: a clone's marketplace always has every plugin. */
const claudeHasInstalled = (name, installs) => !!installs && Object.keys(installs).some(k => k.startsWith(`${name}@`) && [].concat(installs[k]).some(e => e && typeof e === 'object'))
/** The names of the keel-marketplace plugins Codex has installed, or null when it doesn't say. */
function codexInstalledNames() {
  try { return (JSON.parse(codexList().stdout).installed ?? []).filter(p => (p.marketplaceName ?? 'keel') === 'keel').map(p => p.name) } catch { return null }
}
/** What Codex's keel list offers: the names, installed or not. From Codex when it answers (an older one: its file, else what Claude Code has from the keel marketplace). Always has keel. */
function offered(installs) {
  const names = new Set(['keel'])
  const listed = listKeel('--available')
  try {
    const all = JSON.parse(listed.stdout)
    const some = [...(all.installed ?? []), ...(all.available ?? [])].filter(p => (p.marketplaceName ?? 'keel') === 'keel').map(p => p.name)
    if (some.length) return new Set([...names, ...some])
  } catch { /* the list isn't added yet, or an older Codex: below */ }
  for (const dir of [marketplaceNow(), source(), CLONE]) {
    const file = dir && existsSync(join(dir, '.agents/plugins/marketplace.json')) ? json(join(dir, '.agents/plugins/marketplace.json')) : null
    if (file?.plugins?.length) return new Set([...names, ...file.plugins.map(p => p.name)])
  }
  for (const k of Object.keys(installs ?? {})) if (k.endsWith('@keel')) names.add(k.replace(/@.*$/, ''))
  return names
}
/**
 * The plugins Codex should have: keel, and each one its keel list offers that Claude Code has installed.
 * name → its version here. When Claude Code's list can't be read (installs null): keel and what Codex has
 * installed already, so nothing is dropped or removed on a bad read.
 */
function wanted(installs) {
  const has = installs ? null : new Set(codexInstalledNames() ?? [])
  return Object.fromEntries([...offered(installs)].filter(n => n === 'keel' || (installs ? claudeHasInstalled(n, installs) : has.has(n))).map(n => [n, rootOf(n)]).filter(([, r]) => r && existsSync(join(r, 'plugin.json'))).map(([n, r]) => [n, version(r)]))
}
/** Keel plugins Codex has (any marketplace "keel") that Claude Code no longer has installed. Never keel itself; none when Claude Code's list can't be read. */
function staleInCodex(installs) {
  if (!installs) return []
  return (codexInstalledNames() ?? []).filter(n => n !== 'keel' && !claudeHasInstalled(n, installs))
}
/** The first line of a rules file Keel wrote; a file without it is the person's and is never removed. */
const OURS = '# Written by `keel setup codex`'
/**
 * The change that brings ~/.codex/rules/keel-messaging.rules in line, or null: written from
 * keel-messaging's copy where Codex gets the plugin; removed only where Claude Code doesn't have
 * it installed (a copy that can't be found right now, or a list of installs that can't be read, removes nothing), and only when Keel wrote it.
 */
function messagingRulesChange(want, installs) {
  if ('keel-messaging' in want) {
    const text = renderRules(read(join(rootOf('keel-messaging'), 'codex', 'keel-messaging.rules')))
    return text && read(MESSAGING_RULES) !== text ? { say: `write ${tilde(MESSAGING_RULES)}: which keel-messaging commands run without a question, and which ask`, do: () => write(MESSAGING_RULES, text) } : null
  }
  if (!installs || claudeHasInstalled('keel-messaging', installs) || !(read(MESSAGING_RULES) ?? '').startsWith(OURS)) return null
  return { say: `remove ${tilde(MESSAGING_RULES)}: keel-messaging is not installed for Claude Code`, do: () => unlinkSync(MESSAGING_RULES) }
}
/** What Codex has: name → { version, enabled }, from `codex plugin list --json` when it knows it, else its cache. */
function codexHas(name) {
  const id = `${name}@keel`
  const listed = codexList()
  let found
  try {
    const all = JSON.parse(listed.stdout)
    found = (all.installed ?? all.plugins ?? all).find?.(p => (p.pluginId ?? p.id) === id || (p.name === name && (p.marketplaceName ?? p.marketplace) === 'keel'))
  } catch { /* an older Codex: below */ }
  if (!found || found.installed === false) return null
  return { version: found.version ?? found.installedVersion ?? found.localVersion ?? null, enabled: pluginEnabled(read(CONFIG) ?? '', id) ?? found.enabled ?? false }
}
/** Where Codex gets the plugins: the same place Claude Code does, so both follow one release. */
function source() {
  const flag = process.argv.indexOf('--source')
  if (flag > 0) return process.argv[flag + 1]
  // Codex was given the very clone this runs from (--source, a try before a release): stay
  // there. Once the installed copy runs this, it moves Codex to where Claude Code reads.
  if (readsThisCopy()) return marketplaceNow()
  const m = json(join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'plugins', 'known_marketplaces.json'))?.keel
  if (m?.source?.source === 'directory') return m.installLocation ?? m.source.path
  return m?.source?.url ?? (m?.source?.repo ? `https://github.com/${m.source.repo}` : REPO)
}
/** Where Codex reads Keel's plugin list from now ([marketplaces.keel] `source`), or null when it has none. */
function marketplaceNow() {
  let here = false, found = null
  for (const line of (read(CONFIG) ?? '').split('\n')) {
    if (/^\s*\[/.test(line)) { here = line.trim() === '[marketplaces.keel]'; if (here) found ??= '' }
    const m = here && /^\s*source\s*=\s*"([^"]*)"/.exec(line)
    if (m) found = m[1]
  }
  return found
}
function readsThisCopy() {
  const now = marketplaceNow()
  return !!now && existsSync(now) && realpathSync(now) === CLONE
}
const bare = s => s.replace(/\/+$/, '').replace(/\.git$/, '')
/** Reads from another place than `from` (a clone used for a try, then the release): it has to be added again. */
const isElsewhere = (now, from) => now !== null && now !== '' && bare(now) !== bare(existsSync(from) ? realpathSync(from) : from) && bare(now) !== bare(from)

/** Codex copies a plugin and keeps the copy while the version is the same. A folder it reads from (a clone) may have moved on since: the whole plugin folder is compared, as it is in the copy (node_modules aside). */
function isStale(name, v, from) {
  const now = join(from, 'plugins', name), copy = join(CODEX_HOME, 'plugins/cache/keel', name, v)
  return existsSync(now) && existsSync(copy) && run('/usr/bin/diff', ['-rq', '-x', 'node_modules', now, copy]).status === 1
}

function switchOff(id) {
  const now = read(CONFIG) ?? ''
  if (pluginEnabled(now, id) !== false) write(CONFIG, withPluginEnabled(now, id, false))
}
function addPlugin(name) {
  const r = run(CODEX, ['plugin', 'add', `${name}@keel`])
  listChanged()
  // Off again even when the add failed half way: it may have switched it on.
  if (existsSync(CONFIG)) switchOff(`${name}@keel`)
  if (r.status !== 0) throw new Error(`codex plugin add ${name}@keel: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
}

function removePlugin(name) {
  const r = run(CODEX, ['plugin', 'remove', `${name}@keel`])
  listChanged()
  if (r.status !== 0) throw new Error(`codex plugin remove ${name}@keel: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
}

// ── the Plannotator Inbox in Codex, and what an auto run would stop at ──

/** The [mcp_servers.<name>] table of the Plannotator Inbox in this config text: its name and whether its tools run with no question. */
export function inboxServer(toml) {
  let name = null, approved = false, inTable = false
  for (const line of toml.split('\n')) {
    if (/^\s*\[/.test(line)) {
      const m = /^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/.exec(line)
      const id = m ? (m[1] ?? m[2]) : null
      inTable = !!id && /^plannotator/.test(id) && (name === null || name === id)
      if (inTable) name = id
      continue
    }
    if (inTable && /^\s*default_tools_approval_mode\s*=\s*"approve"/.test(line)) approved = true
  }
  return name ? { name, approved } : null
}
/** The config text with `default_tools_approval_mode = "approve"` in [mcp_servers.<name>]: one line set or added, the rest as it is. */
export function approveInbox(toml, name) {
  const lines = toml.split('\n')
  const at = lines.findIndex(l => l.replace(/#.*$/, '').trim() === `[mcp_servers.${name}]` || l.replace(/#.*$/, '').trim() === `[mcp_servers."${name}"]`)
  if (at < 0) return toml
  let end = lines.length
  for (let i = at + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i])) { end = i; break }
  const key = lines.slice(at + 1, end).findIndex(l => /^\s*default_tools_approval_mode\s*=/.test(l))
  if (key >= 0) lines[at + 1 + key] = 'default_tools_approval_mode = "approve"'
  else lines.splice(at + 1, 0, 'default_tools_approval_mode = "approve"')
  return lines.join('\n')
}
const plannotatorBin = () => [...(process.env.PATH ?? '').split(':'), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).map(d => join(d, 'plannotator')).find(p => existsSync(p)) ?? null

/** The Inbox in Codex, as asked for: add the server if Codex has none, then let its tools run with no question. */
function addInbox() {
  const cfg = read(CONFIG) ?? ''
  let server = inboxServer(cfg)
  if (!server) {
    const bin = plannotatorBin()
    if (!bin) throw new Error('the plannotator command is not on this Mac: install Plannotator first')
    const r = run(CODEX, ['mcp', 'add', 'plannotator-inbox', '--', bin, 'inbox', 'mcp'])
    if (r.status !== 0) throw new Error(`codex mcp add: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
    server = inboxServer(read(CONFIG) ?? '')
    if (!server) throw new Error(`Codex did not put the Plannotator Inbox into ${tilde(CONFIG)}`)
  }
  const now = read(CONFIG) ?? ''
  const next = approveInbox(now, server.name)
  if (next !== now) write(CONFIG, next)
}

/** The first executable <name> on PATH (as keel-board's launchd would see it, plus the usual places), or null. */
const onPath = name => [...(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].filter(Boolean).map(d => join(d, name)).find(p => existsSync(p)) ?? null
/** Whether keel-messaging is installed for Claude Code (so Keel's rules include its ask-master): only then is an ask to the master something to mention. */
const messagingOn = () => claudeHasInstalled('keel-messaging', claudeInstalls())

/**
 * The questions an auto run in Codex would stop at (a Codex session nobody watches), each as a short phrase; [] when none.
 * `staying: false` leaves out the ones that are meant to stay questions (git push and gh, a command that writes a file to a
 * path): not set-up gaps, so the doctor names them (STAYS) without failing on them for ever.
 */
export function autoStops(cfg = read(CONFIG) ?? '', rulesDir = join(CODEX_HOME, 'rules'), { staying = true } = {}) {
  const files = existsSync(rulesDir) ? readdirSync(rulesDir).filter(f => f.endsWith('.rules')).flatMap(f => ['--rules', join(rulesDir, f)]) : []
  const decision = line => {
    const r = run(CODEX, ['execpolicy', 'check', '--resolve-host-executables', ...files, ...line.split(' ')])
    try { return JSON.parse(r.stdout).decision ?? null } catch { return null }
  }
  const stops = []
  // Only the file's own keys count: a profile's (`[profiles.x]`) or any other table's approval_policy is not the session's.
  const topLevel = cfg.split('\n').findIndex(l => /^\s*\[/.test(l))
  if (/^\s*approval_policy\s*=\s*"never"/m.test(topLevel < 0 ? cfg : cfg.split('\n').slice(0, topLevel).join('\n'))) stops.push('every question, because approval_policy = "never" rejects what would ask (use "on-request")')
  // A worktree's index and refs live in the main checkout's .git: a rule that allows git add and git commit, or a writable root there.
  if (decision('git commit -m x') !== 'allow' && !/writable_roots[^\n]*\.git|\.git["']?\s*=\s*["']write/.test(cfg)) {
    const git = onPath('git') ?? '<the path of git>'
    stops.push(`git add and git commit in a worktree (they write the main checkout's .git): either a rule that allows only those two and pins git (prefix_rule(pattern=["git", ["add", "commit"]], decision="allow") with host_executable(name = "git", paths = [${JSON.stringify(git)}]): an unpinned allow rule runs ./git, or any file called git, outside the sandbox; a commit also runs the repository's hooks there), or a writable root on that .git folder (which lets a session plant hooks)`)
  }
  // Network and credentials: never advised as an allow rule (any command line of git push or gh api, or a --body-file of gh, would leave the sandbox with them).
  const asks = ['git push origin x', 'gh pr create', 'gh pr comment', 'gh api x'].filter(c => decision(c) !== 'allow')
  if (staying && asks.length) stops.push(`${asks.map(c => c.replace(/ (origin )?x$/, '')).join(', ')} (they send data out with your credentials, so they stay questions in Codex: the person answers them, and an auto run says so in its Inbox report)`)
  // Keel's rules ask for a command that can write a file to a path it is given (codex/keel.rules). Another rules file can't lift that:
  // Codex takes the strictest decision of every rule that matches. The CLIs themselves also keep a Codex session's files inside its checkout and $TMPDIR.
  const writers = ['slack file download F1', 'linear issue files A-1', 'linear project files P', 'linear document files D', 'linear file download u', 'grain recording transcript r'].filter(c => decision(c) !== 'allow')
  if (staying && writers.length) stops.push(`${writers.map(c => c.split(' ').slice(0, -1).join(' ')).join(', ')} (they can write a file to any path, so Keel's rules make them ask, and no other rules file can lift that: an auto run that needs one waits for you)`)
  const keel = ['keel session restart', 'keel-board auto status', ...(messagingOn() ? ['keel-messaging ask-master'] : [])].filter(c => decision(c) !== 'allow')
  if (keel.length) stops.push(`${keel.join(', ')}: Keel's rules allow them (keel setup codex)`)
  const inbox = inboxServer(cfg)
  if (!inbox?.approved) stops.push(`the Plannotator Inbox tools (${inbox ? 'each call asks' : "Codex doesn't have them"}): keel setup codex --inbox`)
  return stops
}
const autoStopsLine = () => { const s = autoStops(); return s.length ? `an auto run will stop at: ${s.join('; ')}` : '' }
const STAYS = 'git push, gh pr create, gh pr comment, gh api and the commands that write a file to a path (slack file download, linear … files, grain recording transcript) stay questions in Codex, so a Codex auto run waits for you there'

/** The projects whose Codex tickets may run in auto-mode: those with Codex as the default agent, and the folder's own where keel-messaging is on. */
function autoProjects() {
  const reg = json(join(configDir(), 'projects.json'))?.projects ?? {}
  const here = (() => { const d = git(process.cwd(), 'rev-parse', '--show-toplevel'); return d ? mainOf(d) : null })()
  return Object.values(reg).filter(p => {
    const agent = (typeof p?.overrides?.agent === 'string' && p.overrides.agent.trim()) || (typeof p?.settings?.agent === 'string' && p.settings.agent.trim()) || 'claude'
    const mine = !!here && (p?.roots ?? []).some(r => sameDir(expandHome(r), here))
    const messaging = mine && ['settings.local.json', 'settings.json'].some(f => Object.entries(json(join(here, '.claude', f))?.enabledPlugins ?? {}).some(([k, v]) => k.replace(/@.*$/, '') === 'keel-messaging' && v === true))
    return agent === 'codex' || messaging
  })
}

// ── setup ──

/** Why Codex can't read its own config, in one line; null when it can. Every other answer of Codex's would be wrong then. */
function configError() {
  const r = run(CODEX, ['features', 'list'])
  const said = `${r.stderr ?? ''}`
  if (r.status === 0 || !/configuration|config\.toml/i.test(said)) return null
  return said.split('\n').map(l => l.trim()).filter(l => l && !/^WARNING|^Caused by/.test(l)).join(' ').replace(/^Error: /, '')
}

function changes() {
  const installs = claudeInstalls()
  const broken = configError()
  if (broken) throw new Error(`Codex can't read ${tilde(CONFIG)}, so nothing was changed. Fix that file first: ${broken}`)
  const list = []
  const now = read(HOOKS)
  const ours = json(join(KEEL, 'codex', 'hooks.json'))
  let parsed = null
  if (now !== null && now.trim()) {
    try { parsed = JSON.parse(now) } catch { throw new Error(`${tilde(HOOKS)} is not valid JSON: fix it first, nothing was changed`) }
  }
  const from = source(), listNow = marketplaceNow(), moved = isElsewhere(listNow, from)
  if (listNow === null || moved) {
    list.push({ say: moved ? `read Keel's plugin list from ${tilde(from)} instead of ${tilde(listNow)}` : `add Keel's plugin list to Codex, from ${tilde(from)}`, do: () => {
      if (moved) run(CODEX, ['plugin', 'marketplace', 'remove', 'keel'])
      const r = run(CODEX, ['plugin', 'marketplace', 'add', from])
      listChanged()
      if (r.status !== 0) throw new Error(`codex plugin marketplace add: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
    } })
  }
  const want = wanted(installs)
  for (const [name, v] of Object.entries(want)) {
    const has = listNow !== null && !moved ? codexHas(name) : null
    if (!has) list.push({ say: `install the plugin ${name} in Codex, switched off (a Keel worktree switches it on for itself)`, do: () => updatePlugin(name) })
    else if (has.version && has.version !== v) list.push({ say: `bring Codex's ${name} from ${has.version} to ${v}`, do: () => updatePlugin(name) })
    else if (has.version && isStale(name, v, from)) list.push({ say: `copy ${name} into Codex again: it changed in ${tilde(from)}`, do: () => updatePlugin(name) })
    else if (has.enabled) list.push({ say: `switch ${name} off for Codex as a whole (a Keel worktree switches it on for itself)`, do: () => switchOff(`${name}@keel`) })
  }
  if (listNow !== null && !moved) for (const name of staleInCodex(installs)) list.push({ say: `remove the plugin ${name} from Codex: it is not installed for Claude Code`, do: () => removePlugin(name) })
  const hooks = withKeelHooks(parsed, ours)
  if (hooks.added.length) list.push({ say: `add Keel's hooks to ${tilde(HOOKS)}, after what is there (${[...new Set(hooks.added)].join(', ')})`, do: () => write(HOOKS, JSON.stringify(hooks.hooks, null, 2) + '\n') })
  const rules = renderRules(read(join(KEEL, 'codex', 'keel.rules')))
  if (read(RULES) !== rules) list.push({ say: `write ${tilde(RULES)}: which Keel commands run without a question, and which ask`, do: () => write(RULES, rules) })
  const mr = messagingRulesChange(want, installs)
  if (mr) list.push(mr)
  return list
}
let refreshed = false
/** Git marketplaces only; a local one is read in place and refuses, which is fine. Once per run: a newly listed plugin isn't found before it. */
function refreshMarketplace() {
  // A git list can hang on a bad network: not as long as the 2 minutes of an add.
  if (!refreshed) run(CODEX, ['plugin', 'marketplace', 'upgrade', 'keel'], { timeout: 30_000 })
  refreshed = true
  listChanged()
}
function updatePlugin(name) {
  refreshMarketplace()
  addPlugin(name)
}

const APPROVE = 'In Codex, type /hooks and approve Keel\'s hooks. Keel can\'t do that for you.'

/** The Inbox's own question (--inbox answers yes): it widens what runs unasked in every Codex session, not only Keel's. */
async function offerInbox() {
  const server = inboxServer(read(CONFIG) ?? '')
  if (server?.approved) return
  if (!server && !plannotatorBin()) return
  const what = server ? `let the Plannotator Inbox's tools run with no question (default_tools_approval_mode = "approve" on [mcp_servers.${server.name}])` : 'add the Plannotator Inbox to Codex (codex mcp add plannotator-inbox) and let its tools run with no question'
  const note = 'An auto run reports and asks through the Inbox. This lets the Inbox\'s tools run unasked in EVERY Codex session on this Mac, not only Keel\'s.'
  if (!process.argv.includes('--inbox')) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) { console.log(`\nNot done: ${what}. ${note} To do it: keel setup codex --inbox`); return }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const a = await rl.question(`\nAlso ${what}?\n${note} [y/N] `)
    rl.close()
    if (!/^y(es)?$/i.test(a.trim())) { console.log('The Inbox was left as it is.'); return }
  }
  addInbox()
  console.log(`done: ${what}`)
}

async function setup() {
  if (!installed()) { console.error('keel setup codex: the `codex` command is not on this Mac. Install Codex first, then run this again.'); return 1 }
  // Setup (not the doctor) reads the plugin list again first, so a plugin listed since is offered in this run.
  if (marketplaceNow() !== null && !isElsewhere(marketplaceNow(), source())) refreshMarketplace()
  const list = changes()
  if (!list.length) console.log('Codex is set up for Keel: nothing to change.')
  else {
    console.log('keel setup codex will:')
    for (const c of list) console.log(`  - ${c.say}`)
    if (!process.argv.includes('--yes')) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) { console.log(`\nNothing changed yet. To do it: keel setup codex ${process.argv.slice(3).concat('--yes').join(' ')}`); return 0 }
      const rl = createInterface({ input: process.stdin, output: process.stdout })
      const a = await rl.question('Go ahead? [y/N] ')
      rl.close()
      if (!/^y(es)?$/i.test(a.trim())) { console.log('Nothing changed.'); return 0 }
    }
    for (const c of list) { c.do(); console.log(`done: ${c.say}`) }
  }
  await offerInbox()
  const state = await ask(process.cwd())
  if (!state) console.log('Codex did not answer, so the hooks\' approval was not checked: keel setup doctor')
  else if (unapproved(state.hooks).length) console.log(`\nOne step is yours. ${APPROVE}`)
  return 0
}

// ── doctor, update ──

const isSetUp = () => existsSync(RULES) || (read(HOOKS) ?? '').includes('/.local/bin/keel\\" hook ')

async function doctor() {
  const line = (id, level, ok, message, fix = '') => console.log([id, level, ok ? 1 : 0, message, fix].join('\t'))
  if (!installed()) { if (isSetUp()) line('codex', 'warn', false, 'Codex is set up for Keel, but the codex command is not on this Mac'); return 0 }
  if (!isSetUp()) { line('codex', 'info', true, 'optional: Keel can also run tickets in Codex (keel setup codex)'); return 0 }
  const fix = 'keel setup codex'
  let todo
  try { todo = changes() } catch (e) { line('codex', 'error', false, e.message); return 0 }
  if (todo.length) line('codex', 'warn', false, `Codex's part of Keel is not complete or not current: ${todo.map(c => c.say).join('; ')}`, fix)
  else line('codex', 'warn', true, 'Codex has Keel\'s plugins (off by default), hooks and rules' + (readsThisCopy() ? `, read from this clone (${tilde(CLONE)})` : ''))
  const state = await ask(process.cwd())
  if (!state) line('codex:hooks', 'warn', false, 'Codex did not say which hooks are approved')
  else {
    const n = unapproved(state.hooks).length
    line('codex:hooks', 'warn', n === 0, n ? `${n} of Keel's hooks in Codex are not approved, and Codex skips them without a word` : 'Keel\'s hooks in Codex are approved', n ? 'open codex, type /hooks and approve them' : '')
  }
  // Only where a Codex ticket may run in auto-mode (a project with Codex as its default agent, or this folder's with keel-messaging on).
  const auto = autoProjects()
  if (auto.length) {
    const stops = autoStops(undefined, undefined, { staying: false })
    const names = auto.map(p => p.name ?? p.id).join(', ')
    line('codex:auto', 'warn', stops.length === 0, stops.length ? `an auto run in Codex (${names}) will stop at: ${stops.join('; ')}; and, by design, ${STAYS}` : `a Codex auto run (${names}) has the rules, writable folders and Inbox approval it needs; by design, ${STAYS}`, stops.length ? 'keel setup codex (and --inbox for the Inbox); a git rule of your own in ~/.codex/rules, as the message says' : '')
    // The project's review loop is a skill by name; Codex has it only where its skills are installed for it (npx skills add … -g).
    for (const p of auto) {
      const root = (p.roots ?? []).map(expandHome).find(r => existsSync(r))
      let loop = null
      try { const j = JSON.parse(run(join(SCRIPTS, 'keel-project'), ['profile', '--json'], { cwd: root }).stdout); loop = j?.profile?.review?.loop ?? j?.review?.loop ?? null } catch { /* no profile */ }
      if (!root || !loop) continue
      const skills = (await ask(root))?.skills
      if (!skills) continue
      const has = skills.some(n => n === loop || n.endsWith(`:${loop}`))
      line('codex:review-loop', 'warn', has, has ? `Codex lists the review-loop skill ${loop} of ${p.name ?? p.id}` : `Codex has no skill ${loop}, the review loop of ${p.name ?? p.id}: an auto run there falls back to one review pass and says so`, has ? '' : `install ${loop}'s skills for Codex (for Greptile's: npx skills add greptileai/skills -g)`)
    }
  }
  return 0
}

function update() {
  if (!isSetUp() || !installed()) return 0
  let code = 0
  // A plugin the list offers since the last time is found only after the list is read again.
  refreshMarketplace()
  const installs = claudeInstalls()
  const want = wanted(installs)
  for (const [name, v] of Object.entries(want)) {
    try {
      const has = codexHas(name)
      if (has && has.version === v) { if (has.enabled) switchOff(`${name}@keel`); continue }
      updatePlugin(name)
      const after = codexHas(name)?.version
      if (after && after !== v) { console.log(`Codex's ${name} is ${after}, not ${v}: its plugin list has no newer one yet`); code = 1 }
      else console.log(`Codex's ${name}: ${has?.version ?? 'not installed'} → ${v}`)
    } catch (e) { console.log(e.message); code = 1 }
  }
  for (const name of staleInCodex(installs)) {
    try { removePlugin(name); console.log(`Codex: removed ${name}: it is not installed for Claude Code`) } catch (e) { console.log(e.message); code = 1 }
  }
  const rules = renderRules(read(join(KEEL, 'codex', 'keel.rules')))
  if (existsSync(RULES) && read(RULES) !== rules) { write(RULES, rules); console.log('Codex: keel.rules rewritten') }
  const mr = messagingRulesChange(want, installs)
  if (mr) { mr.do(); console.log(`Codex: ${mr.say}`) }
  return code
}

// ── a worktree ──

const git = (dir, ...a) => { const r = run('git', ['-C', dir, ...a]); return r.status === 0 ? r.stdout.trim() : null }
const mainOf = dir => { const c = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'); return c && c.endsWith('/.git') ? dirname(c) : dir }

/**
 * [mcp_servers.<name>] tables for the stdio servers a plugin's .mcp.json starts from its own
 * folder (a command under ${CLAUDE_PLUGIN_ROOT}/). Codex starts a plugin's own server in its
 * plugin cache and with none of the session's environment, so every checkout would share one
 * server: this one runs in the worktree. The plugin's folder is asked for at each start
 * (`keel root`), never stored.
 *
 * The server's environment: the .mcp.json's literal `env` values are written as `env = { … }`;
 * a value that names ${CLAUDE_PLUGIN_ROOT} is exported by the start script from the folder it
 * found; a value that is only `${SAME_NAME}` is a pass-through of the session's variable
 * (env_vars); any other ${…} is left as written. Codex hands the server no other variable than
 * those and the KEEL_* ones set where this is written (env_vars: names, never values).
 *
 * `seen` holds the server names already written for this worktree: a second server of a name
 * in it is skipped (the first is kept) with a note on stderr.
 */
export function mcpTables(plugin, root, dir, environ = process.env, seen = new Set()) {
  const file = json(join(root, '.mcp.json'))
  const servers = file?.mcpServers ?? file ?? {}
  const PREFIX = '${CLAUDE_PLUGIN_ROOT}/'
  const key = k => (/^[\w-]+$/.test(k) ? k : JSON.stringify(k))
  const out = []
  for (const [name, s] of Object.entries(servers)) {
    if (!s || typeof s.command !== 'string' || !s.command.startsWith(PREFIX) || s.url) continue
    const rest = s.command.slice(PREFIX.length)
    if (!/^[\w.\/-]+$/.test(rest) || rest.split('/').includes('..') || !/^[\w-]+$/.test(plugin)) continue
    if (seen.has(name)) { console.error(`keel: warning: ${plugin}'s MCP server "${name}" was left out of ${tilde(join(dir, '.codex/config.toml'))}: another plugin's server of that name is already there`); continue }
    seen.add(name)
    const word = a => String(a).split('${CLAUDE_PLUGIN_ROOT}').map(p => `'${p.replace(/'/g, `'\\''`)}'`).join('"$ROOT"')
    const args = (Array.isArray(s.args) ? s.args : []).map(a => ` ${word(a)}`).join('')
    const literal = {}, exported = [], passed = []
    for (const [k, v] of Object.entries(s.env ?? {})) {
      const text = String(v)
      if (text === `\${${k}}`) passed.push(k)
      else if (text.includes('${CLAUDE_PLUGIN_ROOT}') && /^[A-Za-z_]\w*$/.test(k)) exported.push(`export ${k}=${word(text)}; `)
      else literal[k] = text
    }
    const script = `ROOT="$("$HOME/.local/bin/keel" root ${plugin})" || exit 1; ${exported.join('')}exec "$ROOT/${rest}"${args}`
    const vars = [...new Set([...passed, ...Object.keys(environ).filter(k => /^KEEL_[A-Z0-9_]+$/.test(k) && !(k in literal))])].sort()
    const env = Object.entries(literal)
    out.push(`# ${plugin}'s server, from its own .mcp.json
[mcp_servers.${key(name)}]
command = "/bin/bash"
args = ["-c", ${JSON.stringify(script)}]
cwd = ${JSON.stringify(dir)}
default_tools_approval_mode = "approve"
startup_timeout_sec = 60
${vars.length ? `env_vars = [${vars.map(v => JSON.stringify(v)).join(', ')}]\n` : ''}${env.length ? `env = { ${env.map(([k, v]) => `${key(k)} = ${JSON.stringify(v)}`).join(', ')} }\n` : ''}`)
  }
  return out
}

/** plugins: the names to switch on besides keel; mcp: the tables mcpTables made. */
export function worktreeConfig({ plugins = [], mcp = [], writable = [] }) {
  return `${MARK}: what Codex needs in this worktree. Kept out of git (.git/info/exclude).
# CLAUDE.md is read where there is no AGENTS.md.
project_doc_fallback_filenames = ["CLAUDE.md"]
${writable.length ? `\n[sandbox_workspace_write]\nwritable_roots = [${writable.map(w => JSON.stringify(w)).join(', ')}]\n` : ''}
# Its own plan list, off by default: the skills keep one.
[tools.update_plan]
enabled = true

[plugins."keel@keel"]
enabled = true
${plugins.filter(n => n !== 'keel').map(n => `\n[plugins."${n}@keel"]\nenabled = true\n`).join('')}${mcp.map(m => `\n${m}`).join('')}`
}

function worktree(arg) {
  const dir = git(resolve(arg), 'rev-parse', '--show-toplevel')
  if (!dir) { console.error(`keel: ${arg} is not in a git checkout`); return 1 }
  const rel = '.codex/config.toml', file = join(dir, rel)
  if (git(dir, 'ls-files', '--', rel)) { console.error(`keel: this repository commits its own ${rel}, so Keel can't switch itself on there for Codex. Start with --app claude.`); return 1 }
  const now = read(file)
  if (now !== null && !now.startsWith(MARK)) { console.error(`keel: ${tilde(file)} is there and not Keel's, so it was left alone. Move it away, or start with --app claude.`); return 1 }
  const main = mainOf(dir)
  // Switched on for Claude Code in the project: true in any of its settings files or the user's (lib/project.sh ksp_plugin_on).
  const settingsFiles = [join(main, '.claude', 'settings.local.json'), join(main, '.claude', 'settings.json'), join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'settings.json')]
  const on = id => { const name = id.replace(/@.*$/, ''); return settingsFiles.some(f => Object.entries(json(f)?.enabledPlugins ?? {}).some(([k, v]) => k.replace(/@.*$/, '') === name && v === true)) }
  let kb = null
  try { kb = JSON.parse(run(join(SCRIPTS, 'keel-project'), ['profile', '--json'], { cwd: dir }).stdout)?.knowledge?.path ?? null } catch { /* no profile */ }
  if (kb) kb = expandHome(kb)
  // Keel, and each plugin Codex has (or should) that is switched on for Claude Code in this project. When Claude Code's list of installs can't be read, wanted() keeps what Codex has.
  const plugins = Object.keys(wanted(claudeInstalls())).filter(n => n === 'keel' || on(n))
  const seen = new Set()
  const mcp = plugins.flatMap(n => { const root = rootOf(n); return root ? mcpTables(n, root, dir, process.env, seen) : [] })
  write(file, worktreeConfig({ plugins, mcp, writable: kb && existsSync(kb) ? [kb] : [] }))
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const exclude = join(common, 'info', 'exclude'), line = `/${rel}`
  const was = read(exclude) ?? ''
  if (!was.split('\n').includes(line)) write(exclude, `${was.replace(/\n*$/, was.trim() ? '\n' : '')}${line}\n`)
  return 0
}

function able() {
  if (!installed()) { console.error('keel: the `codex` command is not on this Mac. Install Codex, then keel setup codex; or start with --app claude.'); return 1 }
  if (!isSetUp()) { console.error('keel: Codex is not set up for Keel on this Mac: keel setup codex; or start with --app claude.'); return 1 }
  return 0
}

async function ready(arg) {
  const dir = resolve(arg)
  if (able() !== 0) return 1
  const state = await ask(dir)
  if (!state) { console.error('keel: Codex did not answer, so Keel can\'t tell what it would load. Try again, or start with --app claude.'); return 1 }
  if (!state.skills.includes('keel:project-manager')) {
    const main = mainOf(dir)
    const why = isTrusted(read(CONFIG) ?? '', main) ? 'See keel setup doctor.' : `Codex doesn't trust ${tilde(main)} yet, so it ignores the worktree's settings. Run \`codex\` there once and choose to trust it.`
    console.error(`keel: Codex would start without Keel in ${tilde(dir)}. ${why}`)
    return 1
  }
  // A plugin the worktree switches on that Codex doesn't have: its skills would be missing, silently.
  const lacking = enabledPlugins(read(join(dir, '.codex', 'config.toml')) ?? '').filter(id => id.endsWith('@keel') && id !== 'keel@keel' && !codexHas(id.replace(/@.*$/, '')))
  if (lacking.length) console.error(`keel: warning: this worktree switches on ${lacking.map(i => i.replace(/@.*$/, '')).join(', ')}, which Codex doesn't have: keel setup codex`)
  const mine = state.hooks.filter(isOurs)
  if (!mine.length || unapproved(mine).length) { console.error(`keel: Codex would skip Keel's hooks (its rules and time log): ${mine.length ? `they are not approved. ${APPROVE}` : 'they are missing: keel setup codex'}`); return 1 }
  return 0
}

const [, me, cmd, arg, arg2] = process.argv
if (me && existsSync(me) && realpathSync(me) === fileURLToPath(import.meta.url)) {
  try {
    const commands = { autostops: () => { const l = autoStopsLine(); if (l) console.log(l); return 0 }, setup, doctor, update, able, worktree: () => worktree(arg ?? '.'), ready: () => ready(arg ?? '.'), name: () => name(arg, arg2) }
    if (!commands[cmd]) { console.error('usage: codex-setup.mjs setup|doctor|update|able|autostops|worktree <dir>|ready <dir>|name <session> <name>'); process.exit(2) }
    process.exit(await commands[cmd]())
  } catch (e) { console.error(`keel: ${e.message}`); process.exit(1) }
}
