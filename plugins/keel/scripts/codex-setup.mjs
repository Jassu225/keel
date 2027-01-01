#!/usr/bin/env node
// codex-setup.mjs — what Keel puts into Codex, and how it checks it. No dependencies:
// `keel setup` runs it before the CLI's own are installed.
//
//   setup [--yes] [--inbox] [--sandbox] [--source <folder|git url>]   keel setup codex
//   doctor                  lines for keel doctor: id TAB level TAB ok(0|1) TAB message TAB fix
//   update                  for keel update: the Codex copies to this Keel's version
//   update-others           for keel setup sync: the same for the projects' own plugins only
//   able                    exit 0 when Codex is here and set up for Keel, else 1 and why
//   worktree <dir>          write <dir>/.codex/config.toml (switches Keel on there)
//   name <session> <name>   give a session that name, the one `codex queue --thread` takes
//   ready <dir>             exit 0 when a Codex session in <dir> would get Keel, else 1 and why
//   bins <dir>              for keel-codex: the bin/ folders of the project's own plugins that are on there, for PATH
//   sync-state [<dir>…]     for keel setup sync: JSON of what Codex has, and each worktree's switches
//   plugin-status           for keel setup sync --status: JSON of each listed plugin's version, form and hooks here
//   master-plugin           for keel master start: keel-master in Codex, switched off for the user
//   sync-add <id>           for keel setup sync: install a listed plugin (<name>@<marketplace>) in Codex, switched off for the user
//   sync-switch <dir> <id>=true|false…   for keel setup sync: patch only those [plugins] tables of a worktree's Keel config
//   autostops               one line, "an auto run will stop at: …", when a Codex auto run would stop on a
//                           question (rules, writable roots, the Inbox's approval); nothing when it wouldn't
//
// What is Keel's in Codex (docs/codex-v1-plan.md):
//   - the plugins keel and each other plugin Codex's keel list offers (codex plugin list
//     --json --available -m keel) that a project's shared list names (a project without a list:
//     that Claude Code has installed), installed and OFF for the
//     user: a worktree's own .codex/config.toml switches on those that are on for Claude Code
//     in the project, and writes the stdio MCP servers their .mcp.json starts from their own
//     folder. `codex plugin add` switches a plugin on each time, so it is switched off again
//     after every add. A plugin no project uses any more is removed from Codex.
//   - a project's own plugin (another marketplace's, named by a project's applied list) that has a
//     Codex form (.codex-plugin/plugin.json): its marketplace added, the plugin installed and OFF for the
//     user, on in that project's worktrees. Codex loads it whole, its own hooks and connections
//     included: Keel runs none of them. Its hooks need the person's approval again after every
//     release (any change to the plugin's files), and Codex skips them silently until then, so
//     `ready` refuses a session whose switched-on plugin has hooks that aren't approved. Never
//     removed by Keel; a marketplace Codex knows by that name is never re-pointed.
//   - ~/.codex/hooks.json: codex/hooks.json's entries, added after what is there and never
//     rewritten. Codex ties its approval to an entry's place and to every field of it.
//     Approving is the person's (`/hooks` in Codex); nothing here does it for them.
//   - ~/.codex/rules/keel.rules: Keel's own file, replaced when it changes; and
//     ~/.codex/rules/keel-messaging.rules, keel-messaging's (its codex/keel-messaging.rules),
//     only while Codex should have that plugin, removed once it shouldn't.
//   - the Plannotator Inbox as an MCP server, only when asked (docs/codex-auto-mode-plan.md,
//     decision 4): `default_tools_approval_mode = "approve"` runs its tools with no question, for
//     EVERY Codex session on the Mac, so setup asks about it on its own (--inbox says yes).
//   - what Keel's commands need inside the person's permission profile (docs/codex-sandbox-fixes-plan.md,
//     section 3): the folders its plugins declare (keel-plugin.json `sandbox.write`), the main checkouts'
//     git folders, the knowledge bases' and the memory clone's folders, and the knowledge base's .git
//     (write, hooks and config read). Folders only: which hosts a session reaches is the person's.
//     Only missing keys are added, only to a plain profile, only after a question of its own (--sandbox
//     says yes), never from `update`; config.toml is backed up and put back when Codex can't read the result.
// Its status line is in none of these: keel-codex passes it on the command line.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { appBin } from './lib/apps.mjs'
import { boardDataDir, boardFiles, configDir, pluginDir } from './lib/keel-home.mjs'
import { compareVersions } from './keel-copies.mjs'
import { marketplaceArg, repoKey } from './lib/market-source.mjs'
import { listedPlugins, pluginsOn } from './lib/plugin-list.mjs'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const KEEL = dirname(SCRIPTS)
const HOME = process.env.HOME || homedir()
const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex')
// keel-board's daemon updates Keel with launchd's short PATH, so look where Codex installs itself too.
const CODEX = appBin('codex') || 'codex'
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
 * decision="allow". Codex matches a program by its name at ANY path, so `./keel-messaging send …` or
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
/** A plugin as Codex names it, `<name>@<marketplace>`; a bare name is the keel marketplace's. */
const idOf = n => (n.includes('@') ? n : `${n}@keel`)
const nameOf = id => id.replace(/@.*$/, '')
const marketOf = id => idOf(id).replace(/^[^@]*@/, '')
/**
 * `codex plugin list` for one marketplace. Without `-m` Codex also asks its remote catalog
 * (chatgpt.com), which can hang until the timeout; under keel-board's daemon it did, once per plugin.
 * Reading a local list is quick, so a short timeout.
 */
const listOf = (market, ...extra) => run(CODEX, ['plugin', 'list', '--json', ...extra, '-m', market], { timeout: 30_000 })
/**
 * What Codex has installed from a marketplace's list, asked once per run: each check of a plugin (before and
 * after an update, for every plugin) used to start `codex plugin list` again. Dropped by whatever changes it:
 * a plugin or marketplace added, upgraded or removed.
 */
const installedLists = new Map()
const codexList = (market = 'keel') => { if (!installedLists.has(market)) installedLists.set(market, listOf(market)); return installedLists.get(market) }
const listChanged = () => installedLists.clear()
export const installed = () => { if (!appBin('codex')) return false; const r = run(CODEX, ['--version']); return !r.error && r.status === 0 }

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
  const listed = listOf('keel', '--available')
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
 * The keel-marketplace plugins the projects' shared lists name, as this Mac applied them (`keelPluginsApplied`
 * in projects.json, written by keel setup sync; docs/app-neutral-setup-plan.md "Step 2"): a list edited on
 * another Mac removes nothing here before it is applied. A project without a list has only keel. `names`, and
 * `all` when no project here has a list still to be applied (then Claude Code's installs say nothing any more;
 * they count while one has, and on a Mac with no project yet).
 */
export function listedForCodex(file = join(configDir(process.env, HOME), 'projects.json')) {
  const projects = json(file)?.projects
  const names = new Set()
  let all = true, any = false
  for (const p of Object.values(projects && typeof projects === 'object' ? projects : {})) {
    any = true
    const list = p?.keelPluginsApplied
    if (!Array.isArray(list)) { if (p?.settings?.keelPlugins?.length > 0) all = false; continue }
    for (const k of list) if (typeof k === 'string' && k.endsWith('@keel')) names.add(k.replace(/@.*$/, ''))
  }
  return { names, all: any && all, any }
}
/** This Mac's projects, as projects.json has them. */
const projectEntries = () => { const p = json(join(configDir(process.env, HOME), 'projects.json'))?.projects; return p && typeof p === 'object' ? Object.values(p) : [] }
const isOther = k => typeof k === 'string' && /^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][\w.-]*$/.test(k) && marketOf(k) !== 'keel'
/** Whether a plugin has a Codex form here: .codex-plugin/plugin.json (skills, hooks and connections), or a plugin.json at its root (Keel's own; Codex takes no connection from one). */
const hasForm = id => { const r = rootOf(nameOf(id)); return !!r && ['.codex-plugin/plugin.json', 'plugin.json'].some(f => existsSync(join(r, f))) }
/** The other marketplaces' plugins the projects' applied lists name that have a Codex form: id → the version here. */
function wantedOthers() {
  const ids = new Set(projectEntries().flatMap(p => (Array.isArray(p?.keelPluginsApplied) ? p.keelPluginsApplied : [])).filter(isOther))
  return Object.fromEntries([...ids].sort().filter(hasForm).map(id => [id, version(rootOf(nameOf(id)))]))
}
/** Where another marketplace comes from: what `codex plugin marketplace add` tries, in order. A folder where Claude Code reads one here, else its git or GitHub source, else the project's shared one. */
function otherSource(market) {
  const known = json(join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'plugins', 'known_marketplaces.json'))?.[market]
  if (known?.source?.source === 'directory') return [known.installLocation ?? known.source.path]
  for (const source of [known?.source, ...projectEntries().map(p => p?.settings?.keelMarketplaces?.[market])]) {
    const a = marketplaceArg(source)
    if (a) return [a.arg, a.https].filter(Boolean)
  }
  return []
}
/** Adds another marketplace to Codex when it has none of that name. Never asks for a sign-in: nobody may be there. */
function ensureMarketplace(market, tries = otherSource(market)) {
  if (marketplaceNow(market) !== null) return
  if (!tries.length) throw new Error(`no git or GitHub source is known for the marketplace ${market}`)
  let r
  for (const from of tries) {
    r = run(CODEX, ['plugin', 'marketplace', 'add', from], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' } })
    listChanged()
    if (r.status === 0) break
  }
  if (r.status !== 0) throw new Error(`codex plugin marketplace add ${tries.join(' or ')}: ${(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').pop()}`)
  if (marketplaceNow(market) === null) throw new Error(`the marketplace at ${tries.join(' or ')} doesn't call itself ${market}`)
}
/** Whether the process a live record names still runs: its pid is there and began when the record says (ps can't say, in a sandbox: the record is believed). */
function stillRuns(r) {
  if (!Number.isInteger(r?.pid) || r.pid <= 0) return false
  try { process.kill(r.pid, 0) } catch (e) { if (e.code !== 'EPERM') return false }
  const ps = run('ps', ['-o', 'lstart=', '-p', String(r.pid)], { env: { ...process.env, TZ: 'UTC' }, timeout: 4000 })
  if (ps.error || ps.status !== 0) return true
  const flat = t => String(t).trim().replace(/\s+/g, ' ')
  return flat(ps.stdout) === flat(r.procStart)
}
/** How many Codex sessions are open in a folder that switches plugin <id> on (Keel's live records, <keel data>/codex-sessions). */
function openSessions(id) {
  const dir = join(pluginDir('keel', 'data', HOME), 'codex-sessions')
  let files = []
  try { files = readdirSync(dir).filter(f => f.endsWith('.live.json')) } catch { /* none yet */ }
  return files.map(f => json(join(dir, f))).filter(r => typeof r?.cwd === 'string' && switchedOn(git(r.cwd, 'rev-parse', '--show-toplevel') ?? r.cwd).includes(id) && stillRuns(r)).length
}
/**
 * The change another marketplace's plugin needs in Codex, or null. Only upward: its list may be ahead of what this
 * Mac runs. `held`: new files wait while a session that uses the plugin's hooks is open. Codex deletes the old
 * version's folder, and that session would go on with hooks that point at nothing, a guard among them (measured,
 * Codex 0.179.0; approving them again doesn't help it).
 */
function otherChange(id, v) {
  const c = nextChange(id, v)
  if (!c?.files || !c.has || hooksDeclared(copyOf(id, c.has)) !== 'yes') return c
  const n = openSessions(id)
  return n ? { ...c, held: `${c.say}: waits until the ${n === 1 ? 'open Codex session that uses it ends' : `${n} open Codex sessions that use it end`}` } : c
}
/** Codex's copy of a plugin. */
const copyOf = (id, v) => join(CODEX_HOME, 'plugins/cache', marketOf(id), nameOf(id), v)
function nextChange(id, v) {
  const has = marketplaceNow(marketOf(id)) === null ? null : codexHas(id)
  if (!has) return { say: `install the plugin ${id} in Codex, switched off (the project's worktrees switch it on for themselves)`, do: () => updatePlugin(id), files: true }
  if (has.version && v && compareVersions(has.version, v) < 0) return { say: `bring Codex's ${id} from ${has.version} to ${v}`, do: () => updatePlugin(id), files: true, has: has.version, behind: true }
  if (has.version && isStale(id, has.version, marketplaceNow(marketOf(id)))) return { say: `copy ${id} into Codex again: it changed in ${tilde(marketplaceNow(marketOf(id)))}`, do: () => updatePlugin(id), files: true, has: has.version }
  if (has.enabled) return { say: `switch ${id} off for Codex as a whole (the project's worktrees switch it on for themselves)`, do: () => switchOff(id) }
  return null
}

// ── a project plugin's own hooks: Codex skips the ones the person hasn't approved, without a word ──

/**
 * What a plugin's Codex form says of its hooks: 'yes', 'no', or 'unnamed' (a hooks/hooks.json a root plugin.json
 * doesn't name, which Codex then ignores). A root plugin.json wins over .codex-plugin/plugin.json, whose hooks are
 * hooks/hooks.json unless it says otherwise (Codex 0.179.0).
 */
export function hooksDeclared(dir) {
  const file = existsSync(join(dir, 'hooks/hooks.json'))
  const named = h => ((typeof h === 'string' ? h.trim() : Object.keys(Object(h)).length) ? 'yes' : 'no')
  const root = json(join(dir, 'plugin.json')), h = root ? root.extensions?.['com.openai']?.hooks : json(join(dir, '.codex-plugin/plugin.json'))?.hooks
  if (h !== undefined && h !== null) return named(h)
  return file ? (root ? 'unnamed' : 'yes') : 'no'
}
/**
 * The entries of the person's own ~/.codex/hooks.json a plugin can't do without (its keel-plugin.json `userHooks.codex`:
 * [{ event, command, setup }], docs/keel-plugins.md): one fixed command keeps its approval through the plugin's
 * releases, which its own hooks don't. 'bad' when what is there can't be read: never taken for "needs none".
 */
export function userHooksOf(dir) {
  const file = join(dir, 'keel-plugin.json')
  if (!existsSync(file)) return []
  const said = json(file)
  if (!said || typeof said !== 'object') return 'bad'
  const list = said.userHooks?.codex
  if (said.userHooks === undefined || (said.userHooks && typeof said.userHooks === 'object' && !Array.isArray(said.userHooks) && list === undefined)) return []
  const text = v => typeof v === 'string' && !!v.trim()
  return Array.isArray(list) && list.every(h => text(h?.event) && text(h?.command) && text(h?.setup)) ? list : 'bad'
}
/** Why an entry of the person's own hooks file that plugin <id> needs would not run, given hooks/list; null when all do. */
export function userHooksProblem(name, needs, hooks) {
  if (needs === 'bad') return { text: `the hooks ${name} needs in ~/.codex/hooks.json can't be read from its keel-plugin.json (userHooks.codex)` }
  const event = e => String(e ?? '').replace(/_/g, '').toLowerCase()
  for (const n of needs) {
    const there = hooks.filter(h => !h.pluginId && h.command === n.command && event(h.eventName) === event(n.event))
    // A hook switched off in /hooks still says trusted.
    if (there.some(h => ['trusted', 'managed'].includes(h.trustStatus) && h.enabled !== false)) continue
    if (!there.length) return { fix: n.setup.replace(/\s+/g, ' ').trim().slice(0, 500), text: `a hook ${name} needs, maybe a guard, is not in ~/.codex/hooks.json` }
    const off = there.some(h => ['trusted', 'managed'].includes(h.trustStatus))
    return { approve: true, text: `Codex skips a hook ${name} needs, maybe a guard, ${off ? 'because it is switched off in /hooks' : 'until you approve it'}: ${n.command.replace(/\s+/g, ' ')}` }
  }
  return null
}
/** Why the hooks of plugin <id> would not all run, given what hooks/list said where it is on; null when they would. */
function hooksProblem(id, hooks) {
  const v = codexHas(id)?.version
  const mine = hooks.filter(h => h.pluginId === id)
  const open = mine.filter(h => !['trusted', 'managed'].includes(h.trustStatus)).length
  if (open) return { approve: true, text: `Codex skips ${open} of ${nameOf(id)}'s ${mine.length} hooks until you approve them, its guards too (Codex asks again after each release of the plugin)` }
  const said = v ? hooksDeclared(copyOf(id, v)) : 'no'
  if (said === 'yes' && !mine.length) return { text: `Codex loads none of ${nameOf(id)}'s hooks, its guards too, though the plugin names them: its hooks file has something Codex doesn't take` }
  if (said === 'unnamed') return { text: `Codex loads none of ${nameOf(id)}'s hooks, its guards too: the plugin.json at its root doesn't name them (extensions."com.openai".hooks)` }
  return v ? userHooksProblem(nameOf(id), userHooksOf(copyOf(id, v)), hooks) : null
}
/** Whether plugin <id>, at Codex's version of it, has hooks that must be approved: its own, or entries it needs in the person's file. */
const needsHooks = (id, v) => hooksDeclared(copyOf(id, v)) !== 'no' || userHooksOf(copyOf(id, v)).length > 0
/** The `bin/` folders of the other marketplaces' plugins a folder switches on, joined as PATH has them: Claude Code puts a plugin's bin/ on PATH, Codex doesn't. */
function bins(arg) {
  const dirs = othersOn(git(resolve(arg), 'rev-parse', '--show-toplevel') ?? resolve(arg)).map(id => rootOf(nameOf(id))).filter(Boolean).map(r => join(r, 'bin')).filter(d => existsSync(d) && !d.includes(':'))
  if (dirs.length) console.log(dirs.join(':'))
  return 0
}
const approveIn = dir => `In a terminal: cd ${JSON.stringify(dir)} && codex, then type /hooks, approve what waits there (or switch it on) and quit. Keel can't do that for you.`
/** Every plugin that isn't of the keel marketplace a folder's Keel config switches on. */
const switchedOn = dir => { const text = read(join(dir, '.codex', 'config.toml')) ?? ''; return text.startsWith(MARK) ? enabledPlugins(text).filter(isOther) : [] }
/** Plugins that don't build on Keel (`keel setup external`, lib/external.ts): their ids in Codex, all or one project's as switched on here. */
const externalState = () => json(join(pluginDir('keel', 'data', HOME), 'external.json')) ?? {}
const externalIds = () => new Set(Object.values(externalState().plugins ?? {}).map(p => p?.codex).filter(isOther))
const externalOn = id => (externalState().applied?.[id]?.codex ?? []).filter(isOther)
/** The projects' own plugins a folder switches on: without the outside ones, which never stop a session from starting. */
const othersOn = dir => { const out = externalIds(); return switchedOn(dir).filter(i => !out.has(i)) }

/** One folder of a project (a checkout or worktree) where plugins that aren't Keel's are on in Codex, or undefined. */
const folderWithOthers = p => (p?.keelPluginsApplied ?? []).some(isOther) || externalOn(p?.id).length
  ? (p.roots ?? []).map(expandHome).filter(r => existsSync(r)).flatMap(r => (git(r, 'worktree', 'list', '--porcelain') ?? '').split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9))).find(d => switchedOn(d).length)
  : undefined

/** Whether a project's master on this Mac runs (or last ran) in Codex: its session.json says so. */
function codexMasterHere() {
  const root = boardFiles(boardDataDir()).master
  try { return readdirSync(root).some(id => json(join(root, id, 'session.json'))?.app === 'codex') } catch { return false }
}
/** Whether Codex should have plugin <name>: keel; keel-master while a master here runs in Codex (it is on no list, and never installed in Claude Code); one a shared list names; else, while a list here is still to be applied, one Claude Code has installed. */
function isWanted(name, installs, listed, has) {
  if (name === 'keel-master') return codexMasterHere()
  if (name === 'keel' || listed.names.has(name)) return true
  if (listed.all) return false
  return installs ? claudeHasInstalled(name, installs) : has.has(name)
}
/**
 * The plugins Codex should have: keel, each one its keel list offers that a project's shared list names, and
 * (while a list here is still to be applied, or with no project yet) each one Claude Code has installed. name → its version here. When Claude Code's
 * list can't be read (installs null): what Codex has installed already counts, so nothing is dropped on a bad read.
 */
function wanted(installs, listed = listedForCodex()) {
  const has = installs ? null : new Set(codexInstalledNames() ?? [])
  return Object.fromEntries([...offered(installs)].filter(n => isWanted(n, installs, listed, has)).map(n => [n, rootOf(n)]).filter(([, r]) => r && existsSync(join(r, 'plugin.json'))).map(([n, r]) => [n, version(r)]))
}
/** Keel plugins Codex has (any marketplace "keel") that no project wants any more. Never keel itself; none when that can't be told (no list, and Claude Code's installs unreadable). */
function staleInCodex(installs, listed = listedForCodex()) {
  if (!installs && !listed.all) return []
  return (codexInstalledNames() ?? []).filter(n => !isWanted(n, installs, listed, new Set()))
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
  const listed = listedForCodex()
  if ((!installs && !listed.all) || isWanted('keel-messaging', installs, listed, new Set()) || !(read(MESSAGING_RULES) ?? '').startsWith(OURS)) return null
  return { say: `remove ${tilde(MESSAGING_RULES)}: no project uses keel-messaging`, do: () => unlinkSync(MESSAGING_RULES) }
}
/** keel-master in Codex at this Keel's version, off for the user: keel master start --app codex, before its first start. */
function masterPlugin() {
  const v = version(rootOf('keel-master') ?? ''), has = codexHas('keel-master')
  if (has?.version && has.version === v) { if (has.enabled) switchOff('keel-master@keel'); return 0 }
  try { updatePlugin('keel-master') } catch (e) { console.error(`keel: ${e.message}`); return 1 }
  if (codexHas('keel-master')) return 0
  console.error("keel: Codex's plugin list has no keel-master: keel update")
  return 1
}
/** What Codex has of a plugin (a keel one by its name, any by its id): { version, enabled }, from `codex plugin list --json` when it knows it, else its cache. */
function codexHas(plugin) {
  const id = idOf(plugin), name = nameOf(id), market = marketOf(id)
  const listed = codexList(market)
  let found
  try {
    const all = JSON.parse(listed.stdout)
    found = (all.installed ?? all.plugins ?? all).find?.(p => (p.pluginId ?? p.id) === id || (p.name === name && (p.marketplaceName ?? p.marketplace) === market))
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
/** Where Codex reads a marketplace's plugin list from now ([marketplaces.<name>] `source`), or null when it has none. */
function marketplaceNow(market = 'keel') {
  let here = false, found = null
  for (const line of (read(CONFIG) ?? '').split('\n')) {
    if (/^\s*\[/.test(line)) { here = [`[marketplaces.${market}]`, `[marketplaces."${market}"]`].includes(line.replace(/#.*$/, '').trim()); if (here) found ??= '' }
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
function isStale(plugin, v, from) {
  const name = nameOf(plugin), market = marketOf(plugin)
  let sub = join('plugins', name)
  if (market !== 'keel') {
    // Only a folder can move on under one version; its own list says where the plugin is in it.
    const file = ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json'].map(f => join(from ?? '', f)).find(f => existsSync(f))
    const src = from && file ? json(file)?.plugins?.find(p => p.name === name)?.source : null
    sub = typeof src === 'string' ? src : src?.path
    if (typeof sub !== 'string') return false
  }
  const now = join(from, sub), copy = join(CODEX_HOME, 'plugins/cache', market, name, v)
  return existsSync(now) && existsSync(copy) && run('/usr/bin/diff', ['-rq', '-x', 'node_modules', now, copy]).status === 1
}

function switchOff(id) {
  const now = read(CONFIG) ?? ''
  if (pluginEnabled(now, id) !== false) write(CONFIG, withPluginEnabled(now, id, false))
}
/** `on`: the person has it on for all of Codex, which stays so. */
function addPlugin(plugin, on = false) {
  const id = idOf(plugin)
  const r = run(CODEX, ['plugin', 'add', id])
  listChanged()
  // Off again even when the add failed half way: it may have switched it on.
  if (existsSync(CONFIG)) {
    if (!on) switchOff(id)
    else if (pluginEnabled(read(CONFIG) ?? '', id) !== true) write(CONFIG, withPluginEnabled(read(CONFIG) ?? '', id, true))
  }
  if (r.status !== 0) throw new Error(`codex plugin add ${id}: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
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
/** Whether keel-messaging is installed for Claude Code (an auto run then asks the master with `keel-messaging send master`): only then is that command something to mention. */
const messagingOn = () => isWanted('keel-messaging', claudeInstalls(), listedForCodex(), new Set(codexInstalledNames() ?? []))

/** The `.git` folders of the main checkouts a Codex ticket works in: this folder's, and each listed project's. Without a permission profile only. */
function mainGitDirs() {
  const dirs = new Set()
  const here = git(process.cwd(), 'rev-parse', '--show-toplevel')
  if (here) dirs.add(join(mainOf(here), '.git'))
  for (const p of Object.values(json(join(configDir(), 'projects.json'))?.projects ?? {})) {
    for (const r of p?.roots ?? []) { const d = expandHome(r); if (existsSync(d)) dirs.add(join(mainOf(d), '.git')) }
  }
  return dirs
}
const normHome = (p, home) => { const e = p.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/\/+$/, ''); try { return realpathSync(e) } catch { return e } }
/** Whether this config text makes one of `dirs` writable: a `"<dir>" = "write"` entry or a path in a one-line writable_roots. The legacy sandbox (no permission profile). */
export function legacyGitWritable(cfg, dirs, home = HOME) {
  const norm = p => normHome(p, home)
  const want = new Set([...dirs].map(norm))
  for (const line of cfg.split('\n')) {
    const entry = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*=\s*["']write["']/.exec(line)
    if (entry && want.has(norm(entry[1] ?? entry[2]))) return true
    if (/^\s*writable_roots\s*=/.test(line) && [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].some(m => want.has(norm(m[1] ?? m[2])))) return true
  }
  return false
}
/**
 * Whether the default permission profile has a `"<folder>" = "write"` entry in its own `filesystem` table for every one of `folders`
 * (a writable root, a read entry, another profile's or another table's line doesn't count). false for a profile Keel can't read
 * (an inline table, a built-in profile, none): see profileOf.
 */
export function mainGitWritable(cfg, folders, home = HOME) {
  const p = profileOf(cfg)
  if (!p.plain) return false
  const have = new Set([...p.fsEntries.values()].filter(e => e.value === 'write').map(e => normHome(e.key, home)))
  return [...folders].every(f => have.has(normHome(f, home)))
}
/** A checkout's git common dir (absolute, realpath), or null: the main checkout's `.git` for a worktree, and a separate git dir's own path. */
const commonDirOf = dir => { const c = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'); try { return c ? realpathSync(c) : null } catch { return null } }
/** Each listed project's git common dir, once: { mains: [{ common, label }], skipped: [text] } (a project root with none is skipped). */
function mainCommons() {
  const seen = new Map(), skipped = []
  for (const p of Object.values(json(join(configDir(), 'projects.json'))?.projects ?? {})) {
    const root = (p?.roots ?? []).map(expandHome).find(r => existsSync(r))
    if (!root) continue
    const label = p.name ?? p.id ?? root, common = commonDirOf(root)
    if (!common) skipped.push(`${label}: ${tilde(root)} has no git common dir, so its worktrees' git folders were left out`)
    else if (!seen.has(common)) seen.set(common, label)
  }
  return { mains: [...seen].map(([common, label]) => ({ common, label })), skipped }
}
/**
 * What a worktree's git add and git commit write in the main checkout's git dir, as profile entries: the objects, the branch (refs) and
 * its reflog, where each is a directory (a reftable repository keeps its refs in `reftable`, offered when it is there). Never a glob (Codex refuses one with `write`), and nothing else under .git: hooks, config and
 * info stay as they are, since what is written there runs the next time git runs outside the sandbox.
 */
export const mainGitFolders = (common, label) => ['objects', 'refs', 'logs', 'reftable'].filter(n => { try { return statSync(join(common, n)).isDirectory() } catch { return false } })
  .map(n => ({ path: join(common, n), mode: 'write', why: `${label}'s worktrees: git add and git commit write the objects and the branch there` }))
/** `(line) => decision` (each line asked once) over the rules files of `rulesDir`: Codex's own `execpolicy check` of the command line, 'allow' | 'prompt' | 'forbidden', or null when it says nothing. */
function decisionFor(rulesDir) {
  const files = existsSync(rulesDir) ? readdirSync(rulesDir).filter(f => f.endsWith('.rules')).flatMap(f => ['--rules', join(rulesDir, f)]) : []
  const seen = new Map()
  return line => {
    if (seen.has(line)) return seen.get(line)
    const r = run(CODEX, ['execpolicy', 'check', '--resolve-host-executables', ...files, ...line.split(' ')])
    let d = null
    try { d = JSON.parse(r.stdout).decision ?? null } catch { /* no decision */ }
    seen.set(line, d)
    return d
  }
}
/**
 * The questions an auto run in Codex would stop at (a Codex session nobody watches), each as a short phrase; [] when none.
 * `staying: false` leaves out the ones that are meant to stay questions (git push and gh, a command that writes a file to a
 * path): not set-up gaps, so the doctor names them (staysText) without failing on them for ever. `decision`: the execpolicy check
 * (decisionFor), replaceable so a test needs no Codex.
 */
export function autoStops(cfg = read(CONFIG) ?? '', rulesDir = join(CODEX_HOME, 'rules'), { staying = true, decision = decisionFor(rulesDir) } = {}) {
  const stops = []
  // Only the file's own keys count: a profile's (`[profiles.x]`) or any other table's approval_policy is not the session's.
  const topLevel = cfg.split('\n').findIndex(l => /^\s*\[/.test(l))
  if (/^\s*approval_policy\s*=\s*"never"/m.test(topLevel < 0 ? cfg : cfg.split('\n').slice(0, topLevel).join('\n'))) stops.push('every question, because approval_policy = "never" rejects what would ask (use "on-request")')
  // A worktree's index and refs live in the main checkout's .git. Under a permission profile every command stays sandboxed, a rule that allows
  // it too (deny entries), so the profile must have the objects, refs and logs of every main checkout setup would offer (not any one of them).
  // Without deny entries a rule can take plain git calls out, but other command shapes stay in, so the profile needs them still.
  // Without a profile (the legacy sandbox): a rule that allows git add and git commit, or a writable root on the .git folder.
  // Only a project's main checkout counts: the knowledge base's own `.git` line (setup's sandbox offer) leaves this stop in place.
  if (profileOf(cfg).none) {
    if (decision('git commit -m x') !== 'allow' && !legacyGitWritable(cfg, mainGitDirs())) {
      const git = onPath('git') ?? '<the path of git>'
      stops.push(`git add and git commit in a worktree (they write the main checkout's .git): either a rule that allows only those two and pins git (prefix_rule(pattern=["git", ["add", "commit"]], decision="allow") with host_executable(name = "git", paths = [${JSON.stringify(git)}]): an unpinned allow rule runs ./git, or any file called git, outside the sandbox; a commit also runs the repository's hooks there), or a writable root on that .git folder (which lets a session plant hooks)`)
    }
  } else {
    const lacking = mainCommons().mains.filter(m => { const f = mainGitFolders(m.common, m.label).map(x => x.path); return f.length && !mainGitWritable(cfg, f) })
    if (lacking.length) {
      const p = profileOf(cfg)
      const kept = profileDenies(cfg)
      const what = kept
        ? `git add and git commit in a ticket worktree (they write the main checkout's .git, and your permission profile has deny entries, or a shape Keel can't read so it assumes it does: either keeps every command sandboxed, one a rule allows too): the profile lacks write for the objects, refs and logs folders of ${lacking.map(m => m.label).join(', ')}`
        : `git add and git commit in a ticket worktree (they write the main checkout's .git; a rule allowing git takes plain \`git -C <dir> add\` and \`git -C <dir> commit -m "…"\` out of the sandbox, but a heredoc or \`$(…)\` message, \`cd x && git\` or \`VAR=x git\` stays in, so the profile still needs the main checkouts' objects, refs and logs): the profile lacks write for the objects, refs and logs folders of ${lacking.map(m => m.label).join(', ')}`
      const fix = p.builtin ? `a built-in profile (${profileDefault(cfg)}) can't hold those entries, so a worktree gets none: make a profile of your own (a [permissions.<name>] table with extends = ":workspace") the default_permissions, then keel setup codex adds them`
        : !p.plain ? `Keel can't write your profile, because ${p.why}. Add by hand: ${handLines(lacking.flatMap(m => mainGitFolders(m.common, m.label)), profileName(cfg) ?? '<profile>')}`
        : 'keel setup codex (its sandbox offer) adds them'
      stops.push(`${what}: ${fix}`)
    }
  }
  // Network and credentials: never advised as an allow rule (any command line of git push or gh api, or a --body-file of gh, would leave the sandbox with them).
  const { deny, cmds } = pushGhAsks(cfg, decision)
  if (staying && cmds.length) stops.push(deny
    ? 'git push, gh pr create, gh pr comment, gh api (your permission profile has deny entries, or a shape Keel can\'t read so it assumes it does: an allowed command stays in the sandbox then, where your GitHub sign-in can\'t be read, so each asks: the person answers them, and an auto run says so in its Inbox report)'
    : `${cmds.map(c => c.replace(/ (origin )?x$/, '')).join(', ')} (they send data out with your credentials, so they stay questions in Codex: the person answers them, and an auto run says so in its Inbox report)`)
  // Keel's rules ask for a command that can write a file to a path it is given (codex/keel.rules). Another rules file can't lift that:
  // Codex takes the strictest decision of every rule that matches. The CLIs themselves also keep a Codex session's files inside its checkout and $TMPDIR.
  const writers = ['slack file download F1', 'linear issue files A-1', 'linear project files P', 'linear document files D', 'linear file download u', 'grain recording transcript r'].filter(c => decision(c) !== 'allow')
  if (staying && writers.length) stops.push(`${writers.map(c => c.split(' ').slice(0, -1).join(' ')).join(', ')} (they can write a file to any path, so Keel's rules make them ask, and no other rules file can lift that: an auto run that needs one waits for you)`)
  const keel = ['keel session restart', 'keel board auto status', ...(messagingOn() ? ['keel-messaging send master'] : [])].filter(c => decision(c) !== 'allow')
  if (keel.length) stops.push(`${keel.join(', ')}: Keel's rules allow them (keel setup codex)`)
  const inbox = inboxServer(cfg)
  if (!inbox?.approved) stops.push(`the Plannotator Inbox tools (${inbox ? 'each call asks' : "Codex doesn't have them"}): keel setup codex --inbox`)
  return stops
}
const autoStopsLine = () => { const s = autoStops(); return s.length ? `an auto run will stop at: ${s.join('; ')}` : '' }
const PUSH_GH = ['git push origin x', 'gh pr create', 'gh pr comment', 'gh api x']
/** The push/gh command lines an auto run would be asked at: all four under a profile that keeps allowed commands in the sandbox (profileDenies), else the ones no rule allows. */
export function pushGhAsks(cfg, decision) { const deny = profileDenies(cfg); return { deny, cmds: deny ? PUSH_GH : PUSH_GH.filter(c => decision(c) !== 'allow') } }
/** What the doctor says stays a question by design: the file writers always, push/gh only while they would ask (a deny-free profile whose rules allow them has no such question). */
export function staysText(cfg, decision) {
  const writers = 'the commands that write a file to a path (slack file download, linear … files, grain recording transcript)'
  const { deny, cmds } = pushGhAsks(cfg, decision)
  if (!cmds.length) return `${writers} stay questions in Codex, so a Codex auto run waits for you there`
  return `git push, gh pr create, gh pr comment, gh api${deny ? ' (your permission profile has deny entries, or a shape Keel can\'t read so it assumes it does: an allowed command stays in the sandbox then)' : ''} and ${writers} stay questions in Codex, so a Codex auto run waits for you there`
}

/** The projects whose Codex tickets may run in auto-mode: those with Codex as the default agent, and the folder's own where keel-messaging is on. */
function autoProjects() {
  const reg = json(join(configDir(), 'projects.json'))?.projects ?? {}
  const here = (() => { const d = git(process.cwd(), 'rev-parse', '--show-toplevel'); return d ? mainOf(d) : null })()
  return Object.values(reg).filter(p => {
    const agent = (typeof p?.overrides?.agent === 'string' && p.overrides.agent.trim()) || (typeof p?.settings?.agent === 'string' && p.settings.agent.trim()) || 'claude'
    const mine = !!here && (p?.roots ?? []).some(r => sameDir(expandHome(r), here))
    const messaging = mine && pluginsOn(here).includes('keel-messaging')
    return agent === 'codex' || messaging
  })
}

// ── the sandbox: what Keel's commands need inside a Codex permission profile ──
//
// A person's profile (`default_permissions = "<name>"`, `[permissions.<name>]`) with a deny entry keeps every command
// inside the sandbox, the ones a rule allows too (docs/codex-sandbox-fixes-plan.md, "Why"). So the profile has to name
// the folders Keel's commands write (sandboxNeeds). The file is the person's: it is edited only as a line-based insertion
// into a plain profile (see profileOf), every other byte stays, and only keys that are missing are added.

/** One TOML key part (bare, "basic" or 'literal') at the start of `s`: { key, rest }, or null. */
function keyPart(s) {
  s = s.replace(/^[ \t]+/, '')
  if (s[0] === '"') {
    const m = /^"(?:[^"\\]|\\.)*"/.exec(s)
    if (!m) return null
    try { return { key: JSON.parse(m[0]), rest: s.slice(m[0].length) } } catch { return null }
  }
  if (s[0] === "'") { const m = /^'([^']*)'/.exec(s); return m ? { key: m[1], rest: s.slice(m[0].length) } : null }
  const m = /^[A-Za-z0-9_-]+/.exec(s)
  return m ? { key: m[0], rest: s.slice(m[0].length) } : null
}
/** A dotted key at the start of `s`: { parts, rest }, or null. */
function dottedKey(s) {
  const parts = []
  for (;;) {
    const k = keyPart(s)
    if (!k) return null
    parts.push(k.key)
    s = k.rest
    const dot = /^[ \t]*\./.exec(s)
    if (!dot) return { parts, rest: s }
    s = s.slice(dot[0].length)
  }
}
/** `[a.b."c"]` → { parts }; `[[a]]` → { array: true, parts: [] }; any other line → null. */
function headerOf(line) {
  const open = /^[ \t]*\[/.exec(line)
  if (!open) return null
  if (line[open[0].length] === '[') return /^[ \t]*\[\[/.test(line) ? { array: true, parts: [] } : null
  const k = dottedKey(line.slice(open[0].length))
  if (!k || !/^[ \t]*\][ \t]*(#.*)?\r?$/.test(k.rest)) return null
  return { parts: k.parts }
}
/** The value of `key = "…"` as a string (the text after the `=`), or null when it is anything else. */
function stringValue(rest) {
  const m = /^[ \t]*(?:("(?:[^"\\]|\\.)*")|'([^']*)')[ \t]*(?:#.*)?\r?$/.exec(rest)
  if (!m) return null
  if (m[2] !== undefined) return m[2]
  try { return JSON.parse(m[1]) } catch { return null }
}
/** The tables of a config text: the top level first (head -1), then one per header line, each with its lines [start, end). */
function sectionsOf(lines) {
  const secs = [{ parts: [], array: false, head: -1, start: 0 }]
  lines.forEach((line, i) => { const h = headerOf(line); if (h) secs.push({ parts: h.parts, array: !!h.array, head: i, start: i + 1 }) })
  secs.forEach((s, k) => { s.end = k + 1 < secs.length ? secs[k + 1].head : lines.length })
  return secs
}
/** The lines of a table that hold something (not blank, not only a comment). */
const contentOf = (lines, sec) => { const out = []; for (let i = sec.start; i < sec.end; i++) if (lines[i].trim() && !/^\s*#/.test(lines[i])) out.push(i); return out }
/** Where a line goes to land after a table's last entry (after its header when it has none). */
const afterContent = (lines, sec) => { const c = contentOf(lines, sec); return (c.length ? c[c.length - 1] : sec.head) + 1 }
const tomlKey = k => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))
const normPath = (p, home) => { const e = String(p).replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/\/+$/, ''); return e || '/' }

/**
 * The permission profile the config names, when it is plain enough to add lines to:
 *   { plain: true, name, ... }   `default_permissions = "<name>"` at the top level, a `[permissions.<name>]` table, and its
 *                                folders in `[permissions.<name>.filesystem]` with `"key" = "value"` lines (or not there yet);
 *   { plain: false, none: true } no default_permissions (a session runs under Codex's default sandbox);
 *   { plain: false, why }        anything else: folders in an inline table or dotted keys, no table for the profile, a built-in profile.
 * Nothing is written for the last two kinds.
 */
export function profileOf(toml) {
  const lines = toml.split('\n'), secs = sectionsOf(lines)
  let name = null
  for (const i of contentOf(lines, secs[0])) {
    const k = dottedKey(lines[i])
    const eq = k && /^[ \t]*=/.exec(k.rest)
    if (!eq) continue
    if (k.parts[0] === 'permissions') return { plain: false, why: 'it writes `permissions` as an inline table or with dotted keys' }
    if (k.parts.length === 1 && k.parts[0] === 'default_permissions') {
      name = stringValue(k.rest.slice(eq[0].length))
      if (name === null) return { plain: false, why: 'its `default_permissions` is not a plain string' }
    }
  }
  if (name === null) return { plain: false, none: true, why: 'it has no `default_permissions`' }
  const mine = secs.filter(s => !s.array && s.parts[0] === 'permissions' && s.parts[1] === name)
  const exact = (...tail) => mine.filter(s => s.parts.length === 2 + tail.length && tail.every((t, k) => s.parts[2 + k] === t))
  const one = (...tail) => { const f = exact(...tail); return f.length > 1 ? 'dup' : f[0] ?? null }
  if (secs.some(s => !s.array && s.parts.length === 1 && s.parts[0] === 'permissions' && contentOf(lines, s).length)) return { plain: false, why: 'it writes its profiles inside a `[permissions]` table' }
  const base = one(), fs = one('filesystem')
  if (!base) return { plain: false, builtin: name.startsWith(':'), why: `there is no [permissions.${tomlKey(name)}] table${name.startsWith(':') ? ' (a built-in profile)' : ''}` }
  if ([base, fs].includes('dup')) return { plain: false, why: 'a table of the profile is there twice' }
  const odd = (sec, bad) => contentOf(lines, sec).some(i => { const k = dottedKey(lines[i]); return !k || bad(k.parts) })
  if (odd(base, p => p[0] === 'filesystem')) return { plain: false, why: 'its `filesystem` is an inline table or dotted keys' }
  const entries = sec => {
    const map = new Map()
    if (!sec) return map
    for (const i of contentOf(lines, sec)) {
      const k = dottedKey(lines[i]), eq = k && /^[ \t]*=/.exec(k.rest), v = eq && k.parts.length === 1 ? stringValue(k.rest.slice(eq[0].length)) : null
      if (v === null) return null
      map.set(k.parts[0], { key: k.parts[0], value: v })
    }
    return map
  }
  const fsEntries = entries(fs)
  if (!fsEntries) return { plain: false, why: 'its `filesystem` table has an entry that is not `"key" = "value"` on one line' }
  const last = mine.reduce((a, s) => (s.head > a.head ? s : a), mine[0])
  return { plain: true, name, lines, fs, last, fsEntries }
}

/**
 * The values a profile may hold without keeping an allowed command in the sandbox, measured with the real Codex
 * (codex-test/codex.test.mjs, "which part of a permission profile keeps an allowed command …"): no entries, `write` entries, `read`
 * entries (global, and in the project layer as a worktree's .codex/config.toml holds them) and allowed local domains let it out; a
 * `deny` entry, a deny glob in ":workspace_roots" and `"none"` keep it in.
 */
const KEEPS_OUT = new Set(['write', 'allow', 'read'])
/**
 * Whether the config's default permission profile may keep a command a rule allows INSIDE the sandbox (so git push and gh, which need
 * a sign-in the sandbox can't read, would ask however the rules read). true unless proven otherwise (it fails closed, so a profile
 * Keel can't read counts as one that keeps it in): false only for no profile at all (the legacy sandbox: an allowed command runs
 * outside), or a plain profile that `extends = ":workspace"` (the one built-in measured; a missing `extends`, another built-in or
 * a profile of the person's own: true), holds only `write`/`allow`/`read` string values (booleans and numbers in `network`, `enabled`,
 * `allow_local_binding`, are fine; deny, none, unknown strings, inline tables, arrays: true), and has no way to switch to another
 * profile: no top-level `profile = "…"`, no `profiles` key or table that sets `default_permissions` (`codex -p x` could pick it), no
 * array table (`[[…]]`) under `permissions` or `profiles`. Only this file's own text counts: a managed layer (/etc/codex,
 * managed_config.toml, requirements.toml) is not read, nor a worktree's .codex/config.toml (residual).
 */
export function profileDenies(toml) {
  const p = profileOf(toml)
  if (p.none) return false
  if (!p.plain) return true
  const lines = p.lines, secs = sectionsOf(lines)
  for (const i of contentOf(lines, secs[0])) { const k = dottedKey(lines[i]); if (k && (k.parts[0] === 'profile' || k.parts[0] === 'profiles')) return true }
  for (const s of secs) {
    if (s.array) { if (/^[ \t]*\[\[[ \t]*["']?(permissions|profiles)\b/.test(lines[s.head])) return true; continue }
    if (s.parts[0] !== 'profiles') continue
    if (s.parts.length === 1 && contentOf(lines, s).length) return true
    for (const i of contentOf(lines, s)) { const k = dottedKey(lines[i]); if (!k || k.parts.includes('default_permissions')) return true }
  }
  let extendsOk = false
  for (const s of secs.filter(s => !s.array && s.parts[0] === 'permissions' && s.parts[1] === p.name)) {
    for (const i of contentOf(lines, s)) {
      const k = dottedKey(lines[i]), eq = k && /^[ \t]*=/.exec(k.rest)
      if (!eq || k.parts.length !== 1) return true
      const rest = k.rest.slice(eq[0].length), v = stringValue(rest)
      if (s.parts.length === 2 && k.parts[0] === 'extends') { if (v !== ':workspace') return true; extendsOk = true; continue }
      if (v === null) { if (s.parts.length === 3 && s.parts[2] === 'network' && /^[ \t]*(true|false|-?\d+)[ \t]*(#.*)?\r?$/.test(rest)) continue; return true }
      if (!KEEPS_OUT.has(v)) return true
    }
  }
  return !extendsOk
}

/**
 * What to add to a config text so a plain profile has `folders` ([{ path, mode, why }], an absolute path each); only what is missing:
 *   { plain, name, add, kept, toml }
 * `add`: the missing folders. `kept`: an existing key with another value, left as it is ({ key, have, want }). `toml` is the new
 * text (the old one when nothing is added): untouched lines stay byte for byte; a new line goes after the last entry of the
 * filesystem table, a new one after the profile's last table. Paths are written as `~/…` under `home`.
 */
export function planSandbox(toml, folders = [], { home = HOME } = {}) {
  const p = profileOf(toml)
  if (!p.plain) return { ...p, add: [], kept: [], toml }
  const tilde = x => (x === home ? '~' : x.startsWith(home + '/') ? '~' + x.slice(home.length) : x)
  const have = new Map([...p.fsEntries.values()].map(e => [normPath(e.key, home), e]))
  const add = [], kept = []
  for (const f of folders) {
    const e = have.get(normPath(f.path, home))
    if (!e) add.push(f)
    else if (e.value !== f.mode) kept.push({ key: tilde(f.path), have: e.value, want: f.mode })
  }
  if (!add.length) return { plain: true, name: p.name, add, kept, toml }
  const lines = [...p.lines]
  const header = p.fs ? [] : ['', `[permissions.${tomlKey(p.name)}.filesystem]`]
  lines.splice(afterContent(lines, p.fs ?? p.last), 0, ...header, ...add.map(f => `${JSON.stringify(tilde(f.path))} = ${JSON.stringify(f.mode)}`))
  return { plain: true, name: p.name, add, kept, toml: lines.join('\n') }
}

/** The name of the profile Keel makes where there is none. */
const NEW_PROFILE = 'keel'
/**
 * For a config with no permission profile: the same text with one of Keel's making, `keel`, which is Codex's own `:workspace` and
 * nothing else, and the default. planSandbox then adds the folders to it. { toml } or { why } when the config already chooses its
 * sandbox the older way (`sandbox_mode`, `[sandbox_workspace_write]`, a `[profiles.x]` or `profile` that may), or has profiles that aren't the
 * default: the person's own set-up, never mixed with a profile. Untouched lines stay byte for byte.
 */
export function withProfile(toml) {
  const lines = toml.split('\n'), secs = sectionsOf(lines)
  const own = { sandbox_mode: 1, sandbox_workspace_write: 1, permissions: 1, profile: 1, profiles: 1 }
  const first = s => s.parts[0] ?? null
  const top = contentOf(lines, secs[0]).map(i => dottedKey(lines[i])?.parts[0])
  const found = [...top, ...secs.slice(1).map(s => (s.array ? dottedKey(lines[s.head].replace(/^[ \t]*\[\[/, ''))?.parts[0] : first(s)))].find(k => k && Object.hasOwn(own, k))
  if (found) return { why: `it sets \`${found}\` itself` }
  const at = contentOf(lines, secs[0]).length ? afterContent(lines, secs[0]) : 0
  lines.splice(at, 0, `default_permissions = "${NEW_PROFILE}"`, ...(at === secs[0].end && secs.length > 1 ? [''] : []))
  return { toml: `${lines.join('\n').replace(/\n*$/, '\n')}\n[permissions.${NEW_PROFILE}]\nextends = ":workspace"\n` }
}

/** Plugin names switched on in the project at a main checkout (its shared list as applied here: lib/plugin-list.mjs), keel always. */
function enabledNames(main) {
  return new Set(pluginsOn(main))
}
/**
 * What this Mac's Keel commands need inside a Codex permission profile:
 *   folders [{ path, mode, why }]       each listed project's main checkout: the git common dir's objects, refs and logs (write: a
 *                                       worktree's git add and git commit), once per common dir; and its knowledge.path (after this
 *                                       Mac's override) where it exists, with its `.git` (write; hooks, config and config.worktree
 *                                       read), and the shared memory clone where it exists; and the `sandbox.write` of each
 *                                       plugin switched on in a listed project (keel-plugin.json): folders of its own Keel
 *                                       folder its commands write, made here when missing, so a profile can name them
 *   notes   [text]                      what was left out (a `sandbox.write` entry outside the plugin's own folder)
 *   skipped [text]                      a project left out of the git folders (no git common dir): information, not a fault
 */
export function sandboxNeeds() {
  const folders = new Map(), notes = []
  const addFolder = (path, mode, why) => { if (!folders.has(path)) folders.set(path, { path, mode, why }) }
  const declared = new Map()
  const writesOf = plugin => {
    if (!declared.has(plugin)) {
      const root = rootOf(plugin), write = root ? json(join(root, 'keel-plugin.json'))?.sandbox?.write : null
      declared.set(plugin, Array.isArray(write) ? write : [])
    }
    return declared.get(plugin)
  }
  /** A `sandbox.write` entry: `data/<sub…>` or `config/<sub…>`, inside the plugin's own Keel folder, never above it. */
  const addPluginFolder = (plugin, entry) => {
    const m = typeof entry === 'string' ? /^(data|config)\/([A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*)$/.exec(entry) : null
    if (!m) { notes.push(`${plugin} names "${entry}" in sandbox.write, which is not data/<folder> or config/<folder> inside its own Keel folder: left out`); return }
    const path = join(pluginDir(plugin, m[1], HOME), m[2])
    try { mkdirSync(path, { recursive: true }) } catch { /* named anyway: the profile may still take it */ }
    addFolder(path, 'write', `${plugin}: its commands write there (keel-plugin.json sandbox.write)`)
  }
  const mains = new Set()
  const commons = mainCommons()
  for (const m of commons.mains) for (const f of mainGitFolders(m.common, m.label)) addFolder(f.path, f.mode, f.why)
  for (const p of Object.values(json(join(configDir(), 'projects.json'))?.projects ?? {})) {
    const root = (p?.roots ?? []).map(expandHome).find(r => existsSync(r))
    if (!root) continue
    const main = mainOf(root)
    const label = p.name ?? p.id ?? root
    if (!mains.has(main)) {
      mains.add(main)
      for (const plugin of enabledNames(main)) for (const w of writesOf(plugin)) addPluginFolder(plugin, w)
    }
    let kb = null
    try { kb = JSON.parse(run(join(SCRIPTS, 'keel-project'), ['profile', '--json'], { cwd: root }).stdout)?.profile?.knowledge?.path ?? null } catch { /* no profile */ }
    kb = kb ? expandHome(kb) : null
    if (!kb || !existsSync(kb)) continue
    addFolder(kb, 'write', `the knowledge base of ${label}`)
    if (existsSync(join(kb, '.git'))) {
      addFolder(join(kb, '.git'), 'write', `${label}'s knowledge base: its git pull and commit write there`)
      addFolder(join(kb, '.git', 'hooks'), 'read', `${label}'s knowledge base: hooks stay read-only (a hook runs outside the sandbox)`)
      addFolder(join(kb, '.git', 'config'), 'read', `${label}'s knowledge base: its git config stays read-only`)
      addFolder(join(kb, '.git', 'config.worktree'), 'read', `${label}'s knowledge base: a config.worktree made there would run outside the sandbox`)
    }
  }
  let memory = process.env.KEEL_MEMORY_DIR || null
  if (!memory) { const r = run(join(SCRIPTS, 'keel-config'), ['get', 'keel.KEEL_MEMORY_DIR']); memory = r.status === 0 ? r.stdout.trim() : null }
  memory = memory ? expandHome(memory) : null
  if (memory && existsSync(memory)) addFolder(memory, 'write', 'the shared memory clone')
  return { folders: [...folders.values()], notes, skipped: commons.skipped }
}

/** The lines to add by hand, as one sentence: for a profile Keel doesn't write. */
export function handLines(folders, name = '<profile>') {
  return `in [permissions.${name}.filesystem]: ${folders.map(f => `"${f.path.startsWith(HOME + '/') ? '~' + f.path.slice(HOME.length) : f.path}" = "${f.mode}"`).join(', ')}`
}

/**
 * Writes the plan's text into config.toml: a backup first (<config>.keel-bak-<YYYYMMDD-HHMMSS>, a new one each time, never
 * over an earlier one), then the file, then Codex must read it back; when it can't, the old text is put back.
 * { ok: true, backup } or { ok: false, broken, backup }.
 */
export function applySandbox(plan, { config = CONFIG, check = configError, now = new Date() } = {}) {
  const before = read(config) ?? ''
  const stamp = now.toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-')
  const backup = `${config}.keel-bak-${stamp}`
  write(backup, before)
  write(config, plan.toml)
  const broken = check()
  if (broken) { write(config, before); return { ok: false, broken, backup } }
  return { ok: true, backup }
}

/** The question about the profile (--sandbox answers yes): what is shown, what is written, and what is left alone. */
async function offerSandbox() {
  const needs = sandboxNeeds()
  for (const n of [...needs.notes, ...needs.skipped]) console.log(`keel: ${n}`)
  if (!needs.folders.length) return 0
  const toml = read(CONFIG) ?? ''
  const was = planSandbox(toml, needs.folders)
  const made = was.none ? withProfile(toml) : null
  if (made?.why) return 0 // a sandbox of the person's own, without a profile: the doctor says what it would need
  const plan = made ? planSandbox(made.toml, needs.folders) : was
  if (!plan.plain) {
    if (!plan.none) console.log(`\nNot done: Keel can't add what its commands need to your Codex permission profile, because ${plan.why}. Add by hand: ${handLines(needs.folders)}`)
    return 0
  }
  for (const k of plan.kept) console.log(`\nLeft as it is: ${k.key} is "${k.have}"; Keel's commands want "${k.want}".`)
  if (!plan.add.length) return 0
  const tilde2 = x => (x.startsWith(HOME + '/') ? '~' + x.slice(HOME.length) : x)
  const what = made ? `make a Codex permission profile "${plan.name}" with what Keel's commands need (${tilde(CONFIG)})` : `add what Keel's commands need to your Codex permission profile "${plan.name}" (${tilde(CONFIG)})`
  const details = [
    ...(made ? [
      '  Codex has no profile here, so a ticket\'s git add and git commit stop and ask. The new one is Codex\'s own ":workspace" (a session writes in its folder and the temporary folders, no network) plus the folders below.',
      '  One thing changes elsewhere: in a folder you have not marked as trusted in Codex, a session could only read; with a default profile it can write there too.',
    ] : []),
    `  folders, in [permissions.${tomlKey(plan.name)}.filesystem]:`,
    ...plan.add.map(f => `    ${tilde2(f.path)} = "${f.mode}"  (${f.why})`),
    'Only these lines are added; the rest of the file stays as it is, and a copy is kept next to it (config.toml.keel-bak-<date and time>). Codex reads the file again afterwards and the change is undone if it can\'t.',
    'The profile is Mac-wide: these folders are open to EVERY command in EVERY Codex session on this Mac, not only Keel\'s.',
  ].join('\n')
  if (!process.argv.includes('--sandbox')) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) { console.log(`\nNot done: ${what}.\n${details}\nTo do it: keel setup codex --sandbox`); return 0 }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const a = await rl.question(`\nAlso ${what}?\n${details} [y/N] `)
    rl.close()
    if (!/^y(es)?$/i.test(a.trim())) { console.log(made ? 'No permission profile was made.' : 'The permission profile was left as it is.'); return 0 }
  }
  const r = applySandbox(plan)
  if (!r.ok) { console.log(`\nCodex can't read ${tilde(CONFIG)} with those lines (${r.broken}), so it was put back as it was (a copy: ${tilde(r.backup)}). Add them by hand: ${handLines(plan.add, tomlKey(plan.name))}`); return 1 }
  if (made) console.log(`done: made the profile "${plan.name}" and its default_permissions line`)
  console.log(`done: added ${plan.add.map(f => tilde2(f.path)).join(', ')} to the profile "${plan.name}" (a copy of the old file: ${tilde(r.backup)})`)
  return 0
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
  if (listNow !== null && !moved) for (const name of staleInCodex(installs)) list.push({ say: `remove the plugin ${name} from Codex: no project uses it (its shared list, or Claude Code's installs)`, do: () => removePlugin(name) })
  for (const [id, v] of Object.entries(wantedOthers())) { const c = otherChange(id, v); if (c && !c.held) list.push(c) }
  const hooks = withKeelHooks(parsed, ours)
  if (hooks.added.length) list.push({ say: `add Keel's hooks to ${tilde(HOOKS)}, after what is there (${[...new Set(hooks.added)].join(', ')})`, do: () => write(HOOKS, JSON.stringify(hooks.hooks, null, 2) + '\n') })
  const rules = renderRules(read(join(KEEL, 'codex', 'keel.rules')))
  if (read(RULES) !== rules) list.push({ say: `write ${tilde(RULES)}: which Keel commands run without a question, and which ask`, do: () => write(RULES, rules) })
  const mr = messagingRulesChange(want, installs)
  if (mr) list.push(mr)
  return list
}
const refreshed = new Set()
/** Git marketplaces only; a local one is read in place and refuses, which is fine. Once per run: a newly listed plugin isn't found before it. */
function refreshMarketplace(market = 'keel') {
  // A git list can hang on a bad network: not as long as the 2 minutes of an add.
  if (!refreshed.has(market)) run(CODEX, ['plugin', 'marketplace', 'upgrade', market], { timeout: 30_000 })
  refreshed.add(market)
  listChanged()
}
function updatePlugin(plugin) {
  const market = marketOf(plugin)
  if (market !== 'keel') ensureMarketplace(market)
  refreshMarketplace(market)
  addPlugin(plugin)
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
  const code = await offerSandbox()
  const state = await ask(process.cwd())
  if (!state) console.log('Codex did not answer, so the hooks\' approval was not checked: keel doctor')
  else if (unapproved(state.hooks).length) console.log(`\nOne step is yours. ${APPROVE}`)
  return code
}

// ── doctor, update ──

const isSetUp = () => existsSync(RULES) || (read(HOOKS) ?? '').includes('/.local/bin/keel\\" hook ')

/** The `codex:sandbox` doctor line: what Keel's commands need in the person's permission profile, and whether it is there. */
function sandboxLine(line) {
  const needs = sandboxNeeds()
  for (const n of needs.notes) line('codex:sandbox', 'warn', false, n, 'fix the plugin\'s keel-plugin.json (sandbox.write)')
  for (const n of needs.skipped) line('codex:sandbox', 'info', true, n)
  if (!needs.folders.length) return
  const toml = read(CONFIG) ?? ''
  const plan = planSandbox(toml, needs.folders)
  if (plan.none) {
    const { why } = withProfile(toml)
    return why
      ? line('codex:sandbox', 'info', true, `Codex has no permission profile (default_permissions), and Keel makes none because ${why}. Inside one, Keel's commands would need ${handLines(needs.folders)}`)
      : line('codex:sandbox', 'info', false, 'Codex has no permission profile (default_permissions), so a ticket\'s git add and git commit may stop and ask', 'keel setup codex (it asks first), or --sandbox: makes one with the folders Keel needs')
  }
  if (!plan.plain) return line('codex:sandbox', 'warn', false, `Keel can't add what its commands need to your Codex permission profile, because ${plan.why}. Add by hand: ${handLines(needs.folders)}`, `edit ${tilde(CONFIG)} yourself`)
  const missing = plan.add.map(f => `${tilde(f.path)} = "${f.mode}"`)
  const parts = [
    missing.length ? `the Codex permission profile "${plan.name}" lacks what Keel's commands need: ${missing.join(', ')}` : '',
    plan.kept.length ? `your own values are kept: ${plan.kept.map(k => `${k.key} is "${k.have}", Keel's commands want "${k.want}"`).join('; ')}` : '',
  ].filter(Boolean)
  if (!parts.length) return line('codex:sandbox', 'warn', true, `the Codex permission profile "${plan.name}" has the folders Keel's commands need`)
  line('codex:sandbox', 'warn', !missing.length && !plan.kept.length, parts.join('; '), missing.length ? 'keel setup codex (it asks first), or --sandbox' : `edit ${tilde(CONFIG)} yourself`)
}

async function doctor() {
  const line = (id, level, ok, message, fix = '') => console.log([id, level, ok ? 1 : 0, message, fix].join('\t'))
  if (!installed()) { if (isSetUp()) line('codex', 'warn', false, 'Codex is set up for Keel, but the codex command is not on this Mac'); return 0 }
  if (!isSetUp()) {
    // The only app here: not optional any more.
    if (!appBin('claude')) line('codex', 'warn', false, 'Codex is the only app on this Mac, and it is not set up for Keel yet', 'keel setup codex')
    else line('codex', 'info', true, 'optional: Keel can also run tickets in Codex (keel setup codex)')
    return 0
  }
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
  for (const [id, v] of Object.entries(wantedOthers())) { const held = otherChange(id, v)?.held; if (held) line('codex:plugin-update', 'info', true, held) }
  // A project's own plugin: its hooks show only where it is on, so one worktree of each project is asked.
  for (const p of projectEntries()) {
    const dir = folderWithOthers(p)
    const there = dir ? await ask(dir) : null
    if (!there) continue
    for (const id of othersOn(dir)) {
      const bad = hooksProblem(id, there.hooks)
      line('codex:plugin-hooks', 'warn', !bad, bad ? `${p.name ?? p.id}: ${bad.text}; no Codex session starts there until then` : `${p.name ?? p.id}: the hooks of ${nameOf(id)} run in Codex`, bad?.approve ? approveIn(dir) : bad?.fix ?? '')
    }
  }
  sandboxLine(line)
  // Only where a Codex ticket may run in auto-mode (a project with Codex as its default agent, or this folder's with keel-messaging on).
  const auto = autoProjects()
  if (auto.length) {
    const decision = decisionFor(join(CODEX_HOME, 'rules'))
    const stops = autoStops(undefined, undefined, { staying: false, decision })
    const STAYS = staysText(read(CONFIG) ?? '', decision)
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

/** The projects' own plugins in Codex brought to the version this Mac runs (an update that has to wait says so); what was done, a line each. */
function levelOthers() {
  if (!isSetUp() || !installed()) return 0
  let code = 0
  for (const [id, v] of Object.entries(wantedOthers())) {
    try {
      const c = otherChange(id, v)
      if (!c) continue
      if (c.held) { console.log(`Codex: not yet: ${c.held}`); continue }
      c.do()
      const after = codexHas(id)?.version
      if (c.behind && after === c.has) { console.log(`Codex's ${id} is still ${after}, not ${v}: its plugin list has no newer one yet`); code = 1; continue }
      console.log(`Codex: ${c.say}`)
      if (c.files && hooksDeclared(copyOf(id, after ?? '')) === 'yes') console.log(`Codex wants the hooks of ${id} approved (/hooks): the next session in its project says how`)
    } catch (e) { console.log(`Codex: ${id}: ${e.message}`); code = 1 }
  }
  return code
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
    try { removePlugin(name); console.log(`Codex: removed ${name}: no project uses it`) } catch (e) { console.log(e.message); code = 1 }
  }
  if (levelOthers() !== 0) code = 1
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

/** The `default_permissions` string of a config (a built-in one too), or null. */
const profileDefault = toml => {
  const lines = toml.split('\n'), secs = sectionsOf(lines)
  for (const i of contentOf(lines, secs[0])) {
    const k = dottedKey(lines[i]), eq = k && /^[ \t]*=/.exec(k.rest)
    if (eq && k.parts.length === 1 && k.parts[0] === 'default_permissions') return stringValue(k.rest.slice(eq[0].length))
  }
  return null
}
/** The name of the permission profile a config makes the default, or null: none, a built-in one (`:workspace`) or one that isn't a plain string. */
export function profileName(toml) {
  const lines = toml.split('\n'), secs = sectionsOf(lines)
  for (const i of contentOf(lines, secs[0])) {
    const k = dottedKey(lines[i]), eq = k && /^[ \t]*=/.exec(k.rest)
    if (!eq || k.parts.length !== 1 || k.parts[0] !== 'default_permissions') continue
    const name = stringValue(k.rest.slice(eq[0].length))
    return name && !name.startsWith(':') ? name : null
  }
  return null
}

/**
 * plugins: the names to switch on besides keel; others: the same for other marketplaces' plugins, by id; mcp: the tables mcpTables made; gitDir + profile: a linked worktree's own git dir
 * (realpath) and the permission profile to name it in; hasTasks: keel-tasks' server is in `mcp`. A session writes the worktree's index and HEAD there, but not its
 * commondir, gitdir or config.worktree (they decide which config git reads outside the sandbox). Codex keeps `.codex/` read-only
 * in the sandbox, so a session can't widen this.
 */
export function worktreeConfig({ plugins = [], others = [], mcp = [], writable = [], gitDir = null, profile = null, hasTasks = false }) {
  return `${MARK}: what Codex needs in this worktree. Kept out of git (.git/info/exclude).
# CLAUDE.md is read where there is no AGENTS.md.
project_doc_fallback_filenames = ["CLAUDE.md"]
${writable.length ? `\n[sandbox_workspace_write]\nwritable_roots = [${writable.map(w => JSON.stringify(w)).join(', ')}]\n` : ''}${gitDir && profile ? `
# This worktree's own git dir: git add and git commit write its index and HEAD there (the main checkout's objects, refs and logs are in the profile).
[permissions.${tomlKey(profile)}.filesystem]
${[[gitDir, 'write'], [`${gitDir}/commondir`, 'read'], [`${gitDir}/gitdir`, 'read'], [`${gitDir}/config.worktree`, 'read']].map(([p, m]) => `${JSON.stringify(p)} = "${m}"`).join('\n')}
` : ''}
# ${hasTasks ? "Codex's own plan list is off: keel-tasks' is the one list." : "Codex's own plan list, off by default: the skills keep one."}
[tools.update_plan]
enabled = ${!hasTasks}

[plugins."keel@keel"]
enabled = true
${[...plugins.filter(n => n !== 'keel').map(idOf), ...others].map(id => `\n[plugins."${id}"]\nenabled = true\n`).join('')}${mcp.map(m => `\n${m}`).join('')}`
}

/** The way out of a start in Codex that can't go on: Claude Code, named only where this Mac has it. Ends the sentence. */
const inClaude = lead => (appBin('claude') ? `${lead} with --app claude.` : lead.startsWith(' ') ? '' : '.')

function worktree(arg) {
  const dir = git(resolve(arg), 'rev-parse', '--show-toplevel')
  if (!dir) { console.error(`keel: ${arg} is not in a git checkout`); return 1 }
  const rel = '.codex/config.toml', file = join(dir, rel)
  if (git(dir, 'ls-files', '--', rel)) { console.error(`keel: this repository commits its own ${rel}, so Keel can't switch itself on there for Codex.${inClaude(' Start')}`); return 1 }
  const now = read(file)
  if (now !== null && !now.startsWith(MARK)) { console.error(`keel: ${tilde(file)} is there and not Keel's, so it was left alone. Move it away${inClaude(', or start')}`); return 1 }
  const main = mainOf(dir)
  // Switched on in the project: its shared list as applied here (lib/plugin-list.mjs, the twin of lib/project.sh ksp_plugin_on).
  const onNames = new Set(pluginsOn(main))
  const on = id => onNames.has(id.replace(/@.*$/, ''))
  let kb = null
  try { kb = JSON.parse(run(join(SCRIPTS, 'keel-project'), ['profile', '--json'], { cwd: dir }).stdout)?.profile?.knowledge?.path ?? null } catch { /* no profile */ }
  if (kb) kb = expandHome(kb)
  // Keel, and each plugin Codex has (or should) that is switched on in this project. When Claude Code's list of installs can't be read, wanted() keeps what Codex has.
  const plugins = Object.keys(wanted(claudeInstalls())).filter(n => n === 'keel' || on(n))
  // The project's own plugins come whole, connections included: Codex starts those itself.
  const entry = projectEntries().find(p => (p?.roots ?? []).some(r => sameDir(expandHome(r), main)))
  const others = [...new Set([...(listedPlugins(main) ?? []).filter(isOther).filter(hasForm), ...externalOn(entry?.id)])]
  const seen = new Set()
  const tables = Object.fromEntries(plugins.map(n => { const root = rootOf(n); return [n, root ? mcpTables(n, root, dir, process.env, seen) : []] }))
  const mcp = Object.values(tables).flat(), hasTasks = !!tables['keel-tasks']?.length
  // A linked worktree (its git dir is not the common one) under a named permission profile gets its own git dir in that profile.
  const own = git(dir, 'rev-parse', '--absolute-git-dir'), shared = commonDirOf(dir)
  const gitDir = (() => { try { return own && shared && realpathSync(own) !== shared ? realpathSync(own) : null } catch { return null } })()
  write(file, worktreeConfig({ plugins, others, mcp, writable: kb && existsSync(kb) ? [kb] : [], gitDir, profile: gitDir ? profileName(read(CONFIG) ?? '') : null, hasTasks }))
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const exclude = join(common, 'info', 'exclude'), line = `/${rel}`
  const was = read(exclude) ?? ''
  if (!was.split('\n').includes(line)) write(exclude, `${was.replace(/\n*$/, was.trim() ? '\n' : '')}${line}\n`)
  return 0
}

function able() {
  if (!installed()) { console.error(`keel: the \`codex\` command is not on this Mac. Install Codex, then keel setup codex${inClaude('; or start')}`); return 1 }
  if (!isSetUp()) { console.error(`keel: Codex is not set up for Keel on this Mac: keel setup codex${inClaude('; or start')}`); return 1 }
  return 0
}

async function ready(arg) {
  const dir = resolve(arg)
  if (able() !== 0) return 1
  const state = await ask(dir)
  if (!state) { console.error(`keel: Codex did not answer, so Keel can't tell what it would load. Try again${inClaude(', or start')}`); return 1 }
  if (!state.skills.includes('keel:project-manager')) {
    const main = mainOf(dir)
    const why = isTrusted(read(CONFIG) ?? '', main) ? 'See keel doctor.' : `Codex doesn't trust ${tilde(main)} yet, so it ignores the worktree's settings. Run \`codex\` there once and choose to trust it.`
    console.error(`keel: Codex would start without Keel in ${tilde(dir)}. ${why}`)
    return 1
  }
  // A plugin the worktree switches on that Codex doesn't have: its skills would be missing, silently.
  const lacking = enabledPlugins(read(join(dir, '.codex', 'config.toml')) ?? '').filter(id => id !== 'keel@keel' && !codexHas(id))
  if (lacking.length) console.error(`keel: warning: this worktree switches on ${lacking.map(nameOf).join(', ')}, which Codex doesn't have: keel setup codex`)
  const mine = state.hooks.filter(isOurs)
  if (!mine.length || unapproved(mine).length) { console.error(`keel: Codex would skip Keel's hooks (its rules and time log): ${mine.length ? `they are not approved. ${APPROVE}` : 'they are missing: keel setup codex'}`); return 1 }
  // A project's own plugin brings its connections and the guard on them together: never the one without the other.
  for (const id of othersOn(dir).filter(i => !lacking.includes(i))) {
    const bad = hooksProblem(id, state.hooks)
    if (bad) { console.error(`keel: Codex was not started: ${bad.text}. ${bad.approve ? `${approveIn(dir)} Then start again.` : bad.fix ? `${bad.fix.replace(/[.\s]*$/, '.')} Then start again.` : `The plugin has to be fixed first${inClaude('; or start')}`}`); return 1 }
  }
  return 0
}

// ── for keel setup sync (plugin-sync.ts) ──

/** What sync needs of Codex, as JSON: whether it is here and set up for Keel, the plugins it has and those with a Codex form (ids; other marketplaces' only as far as a project here lists them), and each given worktree's switches (only where the config is Keel's). */
function syncState(dirs) {
  const here = installed(), setUp = here && isSetUp()
  const out = { codex: here, setUp, has: null, manifests: [], worktrees: {} }
  if (!setUp) return out
  const others = [...new Set(projectEntries().flatMap(p => [p?.settings?.keelPlugins, p?.keelPluginsApplied].flatMap(l => (Array.isArray(l) ? l : []))))].filter(isOther)
  const has = codexInstalledNames()
  out.has = has && [...has.map(idOf), ...others.filter(id => marketplaceNow(marketOf(id)) !== null && codexHas(id))]
  out.manifests = [...[...offered(claudeInstalls())].map(idOf), ...others].filter(hasForm)
  for (const d of dirs) {
    const text = read(join(d, '.codex', 'config.toml'))
    if (text === null || !text.startsWith(MARK)) continue
    const on = {}
    for (const line of text.split('\n')) { const m = /^\[plugins\."([^"]+)"\]$/.exec(line.replace(/#.*$/, '').trim()); if (m) on[m[1]] = pluginEnabled(text, m[1]) === true }
    out.worktrees[d] = on
  }
  return out
}
/** What Codex has of keel and every plugin a project here lists, as JSON (lib/plugin-status.ts CodexStatus). Codex itself is asked for the hooks: a second or two. */
async function pluginStatus() {
  const here = installed(), setUp = here && isSetUp()
  const out = { codex: here, setUp, plugins: {}, hooks: {} }
  if (!setUp) return out
  const listed = p => ['keel@keel', ...(Array.isArray(p?.settings?.keelPlugins) ? p.settings.keelPlugins : [])].filter(k => typeof k === 'string')
  for (const id of new Set(['keel@keel', ...projectEntries().flatMap(listed)])) {
    const has = isOther(id) && marketplaceNow(marketOf(id)) === null ? null : codexHas(id)
    const held = has && isOther(id) ? otherChange(id, version(rootOf(nameOf(id)) ?? ''))?.held : null
    out.plugins[id] = { version: has ? has.version ?? '?' : null, form: hasForm(id), ...(held ? { held } : {}) }
  }
  for (const id of externalIds()) {
    const has = marketplaceNow(marketOf(id)) === null ? null : codexHas(id)
    out.plugins[id] = { version: has ? has.version ?? '?' : null, form: true }
  }
  let keels // Keel's own hooks are the user's, the same in every folder.
  for (const p of projectEntries()) {
    if (!p?.id || !(p.roots ?? []).map(expandHome).some(r => existsSync(r))) continue
    const dir = folderWithOthers(p)
    const there = dir ? await ask(dir) : null
    const bad = {}
    // Not known is said, not taken for approved.
    const silent = 'Codex did not say whether its hooks are approved'
    for (const id of [...listed(p).filter(isOther), ...externalOn(p.id)].filter(i => out.plugins[i]?.version)) {
      const h = there && switchedOn(dir).includes(id) ? hooksProblem(id, there.hooks) : undefined
      if (h) bad[id] = { why: h.text, approve: !!h.approve, ...(h.approve ? { fix: approveIn(dir) } : h.fix ? { fix: h.fix } : {}) }
      else if (h === undefined && needsHooks(id, out.plugins[id].version)) bad[id] = { unknown: true, why: dir ? silent : 'whether its hooks are approved shows once the project has a Codex worktree here' }
    }
    if (keels === undefined) keels = (there ?? await ask(HOME))?.hooks ?? null
    const mine = keels?.filter(isOurs) ?? [], open = unapproved(mine).length
    if (!keels) bad['keel@keel'] = { unknown: true, why: silent }
    else if (!mine.length) bad['keel@keel'] = { why: "Codex has none of Keel's hooks", approve: false, fix: 'keel setup codex' }
    else if (open) bad['keel@keel'] = { why: `Codex skips ${open} of Keel's ${mine.length} hooks until you approve them`, approve: true, fix: APPROVE }
    out.hooks[p.id] = bad
  }
  if (keels) out.userHooks = keels.filter(h => !h.pluginId && !isOurs(h) && h.command).map(h => ({ command: h.command, approved: ['trusted', 'managed'].includes(h.trustStatus) }))
  return out
}
/**
 * A plugin that doesn't build on Keel, from its repository: installed when Codex lacks it, off for the user (one the
 * person had already keeps their switch); with
 * --update brought to its newest, which waits while a session with its hooks is open (otherChange). Prints { did?, held? }.
 */
function external(id, from, update) {
  const source = marketplaceArg(parsed(from))
  if (!id || !isOther(id) || !source) { console.error('usage: codex-setup.mjs external <plugin>@<marketplace> <source as JSON> [--update]'); return 2 }
  const market = marketOf(id), tries = [source.arg, source.https].filter(Boolean)
  const now = marketplaceNow(market)
  if (now !== null && !existsSync(now) && !tries.some(t => sameRepo(t, now))) { console.error(`Codex's marketplace ${market} is ${now} on this Mac, not ${tries[0]}`); return 1 }
  ensureMarketplace(market, tries)
  const has = codexHas(id)
  const out = {}
  if (!has || update) {
    const open = has && hooksDeclared(copyOf(id, has.version ?? '')) === 'yes' ? openSessions(id) : 0
    if (open) out.held = `its update waits until ${open === 1 ? 'the open Codex session that uses it ends' : `the ${open} open Codex sessions that use it end`}`
    else {
      refreshMarketplace(market)
      addPlugin(id, !!has?.enabled)
      const after = codexHas(id)
      if (!after) { console.error(`Codex's marketplace ${market} has no plugin ${nameOf(id)}`); return 1 }
      if (!has) out.did = `${after.version ?? ''} installed (off for the user)`.trim()
      else if (after.version !== has.version) out.did = `${has.version} → ${after.version}`
    }
  }
  console.log(JSON.stringify(out))
  return 0
}
const parsed = text => { try { return JSON.parse(text) } catch { return null } }
/** One repository, whatever way it is written (`owner/repo` is GitHub's). */
const sameRepo = (a, b) => { const key = s => repoKey(/^[\w.-]+\/[\w.-]+$/.test(s) ? `https://github.com/${s}` : s); return key(a) === key(b) }

/** Patch only the [plugins."<id>"] tables of a worktree's Keel config (`<id>=true|false` each); the rest, its MCP servers and their env_vars, stays as the launcher wrote it. */
function syncSwitch(dir, sets) {
  const file = join(dir, '.codex', 'config.toml')
  let text = read(file)
  if (text === null || !text.startsWith(MARK)) { console.error(`keel: ${tilde(file)} is not Keel's: left alone`); return 1 }
  for (const s of sets) {
    const m = /^([\w.-]+@[\w.-]+)=(true|false)$/.exec(s)
    if (!m) { console.error(`keel: not <id>=true|false: ${s}`); return 2 }
    text = withPluginEnabled(text, m[1], m[2] === 'true')
  }
  write(file, text)
  return 0
}

const [, me, cmd, arg, arg2] = process.argv
if (me && existsSync(me) && realpathSync(me) === fileURLToPath(import.meta.url)) {
  try {
    const commands = { autostops: () => { const l = autoStopsLine(); if (l) console.log(l); return 0 }, setup, doctor, update, 'update-others': levelOthers, able, worktree: () => worktree(arg ?? '.'), ready: () => ready(arg ?? '.'), bins: () => bins(arg ?? '.'), 'master-plugin': masterPlugin, name: () => name(arg, arg2), 'sync-state': () => { console.log(JSON.stringify(syncState(process.argv.slice(3)))); return 0 }, 'plugin-status': async () => { console.log(JSON.stringify(await pluginStatus())); return 0 }, 'sync-add': () => { if (!arg) return 2; updatePlugin(arg); return 0 }, 'sync-switch': () => syncSwitch(arg, process.argv.slice(4)), external: () => external(arg, arg2, process.argv.includes('--update')), has: () => (isOther(arg) && marketplaceNow(marketOf(arg)) !== null && codexHas(arg) ? 0 : 1) }
    if (!commands[cmd]) { console.error('usage: codex-setup.mjs setup|doctor|update|update-others|able|autostops|worktree <dir>|ready <dir>|bins <dir>|master-plugin|name <session> <name>|sync-state [<dir>…]|plugin-status|sync-add <plugin>|sync-switch <dir> <id>=true|false…|external <plugin> <source> [--update]|has <plugin>'); process.exit(2) }
    process.exit(await commands[cmd]())
  } catch (e) { console.error(`keel: ${e.message}`); process.exit(1) }
}
