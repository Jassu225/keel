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
//
// What is Keel's in Codex (docs/codex-v1-plan.md):
//   - the plugins keel, keel-linear and keel-messaging (keel-linear where this Mac has it,
//     keel-messaging only where Claude Code has it installed too), installed and OFF for the user: a worktree's
//     own .codex/config.toml switches them on. `codex plugin add` switches a plugin on
//     each time, so it is switched off again after every add.
//   - ~/.codex/hooks.json: codex/hooks.json's entries, added after what is there and never
//     rewritten. Codex ties its approval to an entry's place and to every field of it.
//     Approving is the person's (`/hooks` in Codex); nothing here does it for them.
//   - ~/.codex/rules/keel.rules: Keel's own file, replaced when it changes; and
//     ~/.codex/rules/keel-messaging.rules, keel-messaging's (its codex/keel-messaging.rules),
//     only while Codex should have that plugin, removed once it shouldn't.
// Its status line is in none of these: keel-codex passes it on the command line.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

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
function write(p, text) {
  mkdirSync(dirname(p), { recursive: true })
  const target = existsSync(p) ? realpathSync(p) : p
  const tmp = `${target}.keel-tmp-${process.pid}`
  writeFileSync(tmp, text, { mode: existsSync(target) ? statSync(target).mode & 0o777 : 0o600 })
  renameSync(tmp, target)
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, ...opts })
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
/** True when Claude Code has installed <name> (from any marketplace): an entry in its installed_plugins.json. A folder keel root finds is not enough: a clone's marketplace always has every plugin. */
const claudeHasInstalled = name => {
  const plugins = json(join(process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude'), 'plugins', 'installed_plugins.json'))?.plugins
  return !!plugins && Object.keys(plugins).some(k => k.startsWith(`${name}@`) && [].concat(plugins[k]).some(e => e && typeof e === 'object'))
}
/** The plugins Codex should have: keel; keel-linear where this Mac has it; keel-messaging only where it is installed for Claude Code too. name → its version here. */
const wanted = () => Object.fromEntries(['keel', 'keel-linear', 'keel-messaging'].filter(n => n !== 'keel-messaging' || claudeHasInstalled(n)).map(n => [n, rootOf(n)]).filter(([, r]) => r && existsSync(join(r, 'plugin.json'))).map(([n, r]) => [n, version(r)]))
/** The first line of a rules file Keel wrote; a file without it is the person's and is never removed. */
const OURS = '# Written by `keel setup codex`'
/**
 * The change that brings ~/.codex/rules/keel-messaging.rules in line, or null: written from
 * keel-messaging's copy where Codex gets the plugin; removed only where Claude Code doesn't have
 * it installed (a copy that can't be found right now removes nothing), and only when Keel wrote it.
 */
function messagingRulesChange(want) {
  if ('keel-messaging' in want) {
    const text = read(join(rootOf('keel-messaging'), 'codex', 'keel-messaging.rules'))
    return text && read(MESSAGING_RULES) !== text ? { say: `write ${tilde(MESSAGING_RULES)}: which keel-messaging commands run without a question, and which ask`, do: () => write(MESSAGING_RULES, text) } : null
  }
  if (claudeHasInstalled('keel-messaging') || !(read(MESSAGING_RULES) ?? '').startsWith(OURS)) return null
  return { say: `remove ${tilde(MESSAGING_RULES)}: keel-messaging is not installed for Claude Code`, do: () => unlinkSync(MESSAGING_RULES) }
}
/** What Codex has: name → { version, enabled }, from `codex plugin list --json` when it knows it, else its cache. */
function codexHas(name) {
  const id = `${name}@keel`
  const listed = run(CODEX, ['plugin', 'list', '--json'])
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

/** Codex copies a plugin and keeps the copy while the version is the same. A folder it reads from (a clone) may have moved on since. */
function isStale(name, v, from) {
  const now = join(from, 'plugins', name, 'skills'), copy = join(CODEX_HOME, 'plugins/cache/keel', name, v, 'skills')
  return existsSync(now) && existsSync(copy) && run('/usr/bin/diff', ['-rq', now, copy]).status === 1
}

function switchOff(id) {
  const now = read(CONFIG) ?? ''
  if (pluginEnabled(now, id) !== false) write(CONFIG, withPluginEnabled(now, id, false))
}
function addPlugin(name) {
  const r = run(CODEX, ['plugin', 'add', `${name}@keel`])
  // Off again even when the add failed half way: it may have switched it on.
  if (existsSync(CONFIG)) switchOff(`${name}@keel`)
  if (r.status !== 0) throw new Error(`codex plugin add ${name}@keel: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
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
      if (r.status !== 0) throw new Error(`codex plugin marketplace add: ${(r.stderr || r.stdout || '').trim().split('\n').pop()}`)
    } })
  }
  const want = wanted()
  for (const [name, v] of Object.entries(want)) {
    const has = listNow !== null && !moved ? codexHas(name) : null
    if (!has) list.push({ say: `install the plugin ${name} in Codex, switched off (a Keel worktree switches it on for itself)`, do: () => addPlugin(name) })
    else if (has.version && has.version !== v) list.push({ say: `bring Codex's ${name} from ${has.version} to ${v}`, do: () => updatePlugin(name) })
    else if (has.version && isStale(name, v, from)) list.push({ say: `copy ${name}'s skills into Codex again: they changed in ${tilde(from)}`, do: () => addPlugin(name) })
    else if (has.enabled) list.push({ say: `switch ${name} off for Codex as a whole (a Keel worktree switches it on for itself)`, do: () => switchOff(`${name}@keel`) })
  }
  const hooks = withKeelHooks(parsed, ours)
  if (hooks.added.length) list.push({ say: `add Keel's hooks to ${tilde(HOOKS)}, after what is there (${[...new Set(hooks.added)].join(', ')})`, do: () => write(HOOKS, JSON.stringify(hooks.hooks, null, 2) + '\n') })
  const rules = read(join(KEEL, 'codex', 'keel.rules'))
  if (read(RULES) !== rules) list.push({ say: `write ${tilde(RULES)}: which Keel commands run without a question, and which ask`, do: () => write(RULES, rules) })
  const mr = messagingRulesChange(want)
  if (mr) list.push(mr)
  return list
}
let refreshed = false
function updatePlugin(name) {
  // Git marketplaces only; a local one is read in place and refuses, which is fine.
  if (!refreshed) run(CODEX, ['plugin', 'marketplace', 'upgrade', 'keel'])
  refreshed = true
  addPlugin(name)
}

const APPROVE = 'In Codex, type /hooks and approve Keel\'s hooks. Keel can\'t do that for you.'

async function setup() {
  if (!installed()) { console.error('keel setup codex: the `codex` command is not on this Mac. Install Codex first, then run this again.'); return 1 }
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
  return 0
}

function update() {
  if (!isSetUp() || !installed()) return 0
  let code = 0
  const want = wanted()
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
  const rules = read(join(KEEL, 'codex', 'keel.rules'))
  if (existsSync(RULES) && read(RULES) !== rules) { write(RULES, rules); console.log('Codex: keel.rules rewritten') }
  const mr = messagingRulesChange(want)
  if (mr) { mr.do(); console.log(`Codex: ${mr.say}`) }
  return code
}

// ── a worktree ──

const git = (dir, ...a) => { const r = run('git', ['-C', dir, ...a]); return r.status === 0 ? r.stdout.trim() : null }
const mainOf = dir => { const c = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'); return c && c.endsWith('/.git') ? dirname(c) : dir }

export function worktreeConfig({ linear = false, messaging = false, writable = [] }) {
  return `${MARK}: what Codex needs in this worktree. Kept out of git (.git/info/exclude).
# CLAUDE.md is read where there is no AGENTS.md.
project_doc_fallback_filenames = ["CLAUDE.md"]
${writable.length ? `\n[sandbox_workspace_write]\nwritable_roots = [${writable.map(w => JSON.stringify(w)).join(', ')}]\n` : ''}
# Its own plan list, off by default: the skills keep one.
[tools.update_plan]
enabled = true

[plugins."keel@keel"]
enabled = true
${linear ? '\n[plugins."keel-linear@keel"]\nenabled = true\n' : ''}${messaging ? '\n[plugins."keel-messaging@keel"]\nenabled = true\n' : ''}`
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
  if (kb) kb = kb.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, HOME)
  write(file, worktreeConfig({ linear: on('keel-linear@keel'), messaging: on('keel-messaging@keel'), writable: kb && existsSync(kb) ? [kb] : [] }))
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
  const mine = state.hooks.filter(isOurs)
  if (!mine.length || unapproved(mine).length) { console.error(`keel: Codex would skip Keel's hooks (its rules and time log): ${mine.length ? `they are not approved. ${APPROVE}` : 'they are missing: keel setup codex'}`); return 1 }
  return 0
}

const [, me, cmd, arg, arg2] = process.argv
if (me && existsSync(me) && realpathSync(me) === fileURLToPath(import.meta.url)) {
  try {
    const commands = { setup, doctor, update, able, worktree: () => worktree(arg ?? '.'), ready: () => ready(arg ?? '.'), name: () => name(arg, arg2) }
    if (!commands[cmd]) { console.error('usage: codex-setup.mjs setup|doctor|update|able|worktree <dir>|ready <dir>|name <session> <name>'); process.exit(2) }
    process.exit(await commands[cmd]())
  } catch (e) { console.error(`keel: ${e.message}`); process.exit(1) }
}
