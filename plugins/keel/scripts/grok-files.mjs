#!/usr/bin/env node
// grok-files.mjs — what Grok Build loads of Keel in one worktree, written into its own .grok/ folder at every
// start (docs/grok-v1-plan.md, "How it fits together"). No plugin: Grok follows Claude Code's switches, where
// Keel is off for the user, and that stops a plugin of the same name without a word.
//
//   grok-files.mjs write <dir>    .grok/skills/<plugin>-<name>/ for each plugin on in the project, and
//                                 .grok/hooks/keel.json, and .grok/config.toml (permission rules, MCP
//                                 servers). 1 with the reason when they can't be written safely
//   grok-files.mjs ready <dir>    asks Grok what it would load there: 1 with the reason when anything of Keel's
//                                 is missing, since Grok itself starts without a word
//   grok-files.mjs able <dir>     before a worktree is made: 1 when Grok doesn't trust the project yet
//
// The skills are real copies (Grok follows no link out of the project), only their `name` changed: it takes
// lowercase letters, digits and hyphens. A plugin that isn't Keel's counts only when its keel-plugin.json
// says `"apps": […, "grok"]`; its own hooks are then its grok/hooks.json. Each written name is kept out of
// `git status` by itself, so a file someone else adds to .grok/ still shows. What was written last time
// is in keel-grok.json in the worktree's git folder; a name that is there but not in it is not touched.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appBin } from './lib/apps.mjs'
import { grokRules } from './lib/grok-permissions.mjs'
import { pluginServers } from './lib/mcp-servers.mjs'
import { listedPlugins } from './lib/plugin-list.mjs'

const SCRIPTS = dirname(fileURLToPath(import.meta.url)), KEEL = dirname(SCRIPTS)
const HOOKS = '.grok/hooks', SKILLS = '.grok/skills', CONFIG = '.grok/config.toml'
const read = p => { try { return readFileSync(p, 'utf8') } catch { return null } }
const json = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const git = (cwd, ...args) => { try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }
const rootOf = name => {
  if (name === 'keel') return KEEL
  try { return execFileSync(join(SCRIPTS, 'keel-root'), [name, '--live'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null } catch { return null }
}

/** The name Grok gets for a plugin's skill. @param {string} plugin @param {string} skill */
export const grokName = (plugin, skill) => `${plugin}-${skill}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
/** A SKILL.md with its `name` changed, nothing else. @param {string} text @param {string} name */
export function withName(text, name) {
  const head = /^---\n([\s\S]*?)\n---(?=\n|$)/.exec(text)
  if (!head) return `---\nname: ${name}\n---\n${text}`
  const body = /^name:.*$/m.test(head[1]) ? head[1].replace(/^name:.*$/m, `name: ${name}`) : `name: ${name}\n${head[1]}`
  return `---\n${body}\n---${text.slice(head[0].length)}`
}

/**
 * The plugins whose files go to Grok, of the project's applied list, and those left out.
 * @param {string[]} listed `<plugin>@<marketplace>` entries @param {(name: string) => string | null} [find]
 */
export function grokPlugins(listed, find = rootOf) {
  /** @type {{ name: string, root: string }[]} */
  const on = []
  /** @type {string[]} */
  const left = []
  for (const id of ['keel@keel', ...listed.filter(x => x.replace(/@.*$/, '') !== 'keel')]) {
    const [name, market = 'keel'] = id.split('@'), root = find(name)
    const apps = root ? json(join(root, 'keel-plugin.json'))?.apps : undefined
    if (root && (Array.isArray(apps) ? apps.includes('grok') : market === 'keel')) on.push({ name, root })
    else left.push(name)
  }
  return { on, left }
}

const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
/**
 * Every file to write, by its path in the worktree, and the names they stand under (a skill's folder, a hooks file).
 * @param {{ name: string, root: string }[]} plugins
 */
export function wantedFiles(plugins) {
  /** @type {Map<string, { text: Buffer | string, mode: number }>} */
  const files = new Map()
  const names = new Set()
  for (const { name, root } of plugins) {
    const hooks = read(join(root, 'grok/hooks.json'))
    if (hooks) { names.add(`${HOOKS}/${name}.json`); files.set(`${HOOKS}/${name}.json`, { text: hooks, mode: 0o644 }) }
    const skills = join(root, 'skills')
    for (const skill of existsSync(skills) ? readdirSync(skills).sort() : []) {
      if (!existsSync(join(skills, skill, 'SKILL.md'))) continue
      const as = grokName(name, skill), to = `${SKILLS}/${as}`
      if (names.has(to)) throw new Error(`two skills would be called ${as} in Grok`)
      names.add(to)
      for (const f of walk(join(skills, skill))) {
        const rel = relative(join(skills, skill), f)
        files.set(`${to}/${rel}`, { text: rel === 'SKILL.md' ? withName(readFileSync(f, 'utf8'), as) : readFileSync(f), mode: statSync(f).mode & 0o777 })
      }
    }
  }
  return { files, names: [...names] }
}

const toml = v => JSON.stringify(v), key = k => (/^[\w-]+$/.test(k) ? k : JSON.stringify(k))
/**
 * The worktree's .grok/config.toml. A session's variables are named for a server, never written with their values.
 * @param {{ name: string, root: string }[]} plugins @param {Record<string, string | undefined>} [environ]
 */
export function configText(plugins, environ = process.env) {
  const seen = new Set(), servers = plugins.flatMap(p => pluginServers(p.name, p.root, environ, seen, CONFIG))
  const rules = grokRules(servers.map(s => s.name))
  const list = k => `${k} = [\n${rules[k].map(r => `  ${toml(r)},\n`).join('')}]\n`
  const tables = servers.map(({ name, script, vars, env }) => {
    const pairs = [...vars.map(v => `${v} = ${toml(`\${${v}:-}`)}`), ...env.map(([k, v]) => `${key(k)} = ${toml(v)}`)]
    return `\n[mcp_servers.${key(name)}]\ncommand = "/bin/bash"\nargs = ["-c", ${toml(script)}]\nstartup_timeout_sec = 60\n${pairs.length ? `env = { ${pairs.join(', ')} }\n` : ''}`
  })
  return `# Written by Keel at each start of a session here (grok-files.mjs); a change is lost.\n[permission]\n${list('allow')}${list('ask')}${list('deny')}${tables.join('')}`
}

const isLink = p => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }
const put = (file, text, mode) => {
  const now = existsSync(file) ? readFileSync(file) : null
  if (now?.equals(Buffer.from(text)) && (statSync(file).mode & 0o777) === mode) return
  mkdirSync(dirname(file), { recursive: true })
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`)
  writeFileSync(tmp, text); chmodSync(tmp, mode); renameSync(tmp, file)
}

/** Writes the worktree's files. @param {string} arg @returns {{ left: string[] }} what was left out; throws the reason */
export function writeGrokFiles(arg) {
  const dir = git(resolve(arg), 'rev-parse', '--show-toplevel')
  if (!dir) throw new Error(`${arg} is not in a git checkout`)
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'), own = git(dir, 'rev-parse', '--absolute-git-dir')
  const { on, left } = grokPlugins(listedPlugins(dirname(common)) ?? [])
  const { files, names } = wantedFiles(on)
  names.push(CONFIG)
  files.set(CONFIG, { text: configText(on), mode: 0o644 })
  const record = join(own, 'keel-grok.json'), before = (json(record)?.names ?? []).filter(n => typeof n === 'string' && (n === CONFIG || (/^\.grok\/(skills|hooks)\/[A-Za-z0-9._-]+$/.test(n) && !n.endsWith('/..'))))

  // Everything is checked before anything changes.
  for (const p of ['.grok', HOOKS, SKILLS, ...names]) if (isLink(join(dir, p))) throw new Error(`${p} is a link there, so Keel can't write its files for Grok Build through it. Move it away`)
  const tracked = git(dir, 'ls-files', '--', ...names)
  if (tracked) throw new Error(`this repository commits files under Keel's own names (${tracked.split('\n')[0]}), so Keel can't switch itself on there for Grok Build`)
  const foreign = names.find(n => !before.includes(n) && existsSync(join(dir, n)))
  if (foreign) throw new Error(`${foreign} is there and not Keel's, so it was left alone. Move it away`)
  const known = new Set((git(dir, 'ls-files', '--', HOOKS) ?? '').split('\n'))
  const stray = existsSync(join(dir, HOOKS)) ? readdirSync(join(dir, HOOKS)).map(f => `${HOOKS}/${f}`).find(f => !known.has(f) && !names.includes(f) && !before.includes(f)) : undefined
  if (stray) throw new Error(`${stray} is there, not committed and not Keel's: Grok Build would run it as a hook. Look at it, then commit it or move it away`)

  // The record first, with both lists: a run cut short leaves nothing it doesn't know.
  writeFileSync(record, JSON.stringify({ names: [...new Set([...before, ...names])] }))
  const exclude = join(common, 'info', 'exclude'), was = read(exclude) ?? '', lines = was.split('\n')
  const more = names.map(n => `/${n}`).filter(l => !lines.includes(l))
  if (more.length) { mkdirSync(dirname(exclude), { recursive: true }); writeFileSync(exclude, `${was.replace(/\n*$/, was.trim() ? '\n' : '')}${more.join('\n')}\n`) }
  for (const n of before) if (!names.includes(n)) rmSync(join(dir, n), { recursive: true, force: true })
  for (const n of names) if (n.startsWith(SKILLS) && existsSync(join(dir, n))) for (const f of walk(join(dir, n))) if (!files.has(relative(dir, f))) rmSync(f, { force: true })
  for (const [rel, f] of files) put(join(dir, rel), f.text, f.mode)
  writeFileSync(record, JSON.stringify({ names }))
  return { left }
}

/** Not plain `grok`, which asks only where the checkout has something to trust (measured). @param {string} root */
export const trustCommand = root => `cd ${JSON.stringify(root)} && grok --trust`

/**
 * Whether the person trusted this main checkout in Grok, so that its worktrees load Keel. Grok also says
 * `projectTrusted` of a checkout without anything to trust (no AGENTS.md, .claude, .grok), and then not of its
 * worktrees, which have Keel's files. So its own list decides (its guide, page 10), one entry per repository;
 * without one, a scratch checkout with an AGENTS.md tells whether the person switched folder trust off.
 * @param {any} seen `inspect(root)` @param {string} root
 */
export function isTrusted(seen, root) {
  if (!seen?.projectTrusted) return false
  const list = read(join(process.env.GROK_HOME || join(process.env.HOME || homedir(), '.grok'), 'trusted_folders.toml')) ?? ''
  const at = list.split(/^(?=\[)/m).find(t => t.startsWith(`[folders.${JSON.stringify(realpathSync(root))}]`))
  if (at) return /^trusted\s*=\s*true\b/m.test(at)
  const dir = mkdtempSync(join(tmpdir(), 'keel-grok-trust-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' })
    writeFileSync(join(dir, 'AGENTS.md'), 'x\n')
    return !!inspect(dir).projectTrusted
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const snake = event => event.replace(/(?<=[a-z])[A-Z]/g, c => `_${c}`).toLowerCase()
/** @param {string} dir */
function untrusted(dir) {
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  return `Grok Build doesn't trust this project yet, so it would load nothing of Keel. Once per project, in your own terminal: ${trustCommand(common ? dirname(common) : dir)}, and quit. Then start again`
}
/**
 * What is missing in what Grok says it would load (`grok inspect --json`), or null.
 * @param {any} seen @param {string} dir the checkout's real path
 * @param {{ files: Map<string, { text: Buffer | string }>, names: string[] }} wanted with the config file as it is there
 */
export function inspectProblem(seen, dir, wanted) {
  if (!seen?.projectTrusted) return untrusted(dir)
  const user = (seen.plugins ?? []).find(p => p.name === 'keel' && p.enabled)
  if (user) return `Grok Build would also load the Keel that Claude Code has on for every project (${user.path}), with Claude Code's hooks. Switch it off there: keel setup claude-installs`
  const isHere = p => typeof p === 'string' && p.startsWith(`${dir}/`)
  for (const n of wanted.names.filter(n => n.startsWith(`${SKILLS}/`))) {
    const name = n.slice(SKILLS.length + 1), got = (seen.skills ?? []).filter(s => s.name === name)
    if (!got.some(s => isHere(s.source?.path))) return `Grok Build doesn't load Keel's skill ${name}${got.length ? ` (it takes ${got[0].source?.path})` : ''}`
  }
  const hooks = (seen.hooks ?? []).filter(h => h.source?.path === join(dir, HOOKS))
  for (const n of wanted.names.filter(n => n.startsWith(`${HOOKS}/`))) {
    for (const [event, groups] of Object.entries(JSON.parse(String(wanted.files.get(n)?.text)).hooks ?? {})) for (const h of groups.flatMap(g => g.hooks ?? [])) {
      if (!hooks.some(x => x.event === snake(event) && x.target === h.command)) return `Grok Build doesn't run Keel's hook for ${event} (${n})`
    }
  }
  const config = join(dir, CONFIG), bad = (seen.permissions?.skipped ?? []).find(s => String(s.rule).includes(config))
  if (bad) return `Grok Build leaves out one of Keel's permission rules: ${bad.rule} (${bad.reason})`
  if (!(seen.permissions?.sources ?? []).some(s => String(s).startsWith(config))) return `Grok Build doesn't read Keel's permission rules (${CONFIG})`
  for (const [, name] of String(wanted.files.get(CONFIG)?.text ?? '').matchAll(/^\[mcp_servers\.([\w-]+)\]$/gm)) {
    if (!(seen.mcpServers ?? []).some(s => s.name === name && isHere(s.source?.path))) return `Grok Build doesn't load the MCP server ${name}`
  }
  return null
}
/** What Grok would load in a folder; throws when it doesn't say. @param {string} dir */
export function inspect(dir) {
  const bin = appBin('grok')
  if (!bin) throw new Error('Grok Build is not set up for Keel on this Mac: keel setup grok')
  let out = ''
  try { out = execFileSync(bin, ['inspect', '--json'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }) } catch { throw new Error("grok inspect failed, so Keel can't tell what Grok Build would load. Try it by hand: grok inspect") }
  try { return JSON.parse(out) } catch { throw new Error("grok inspect --json gave no JSON, so Keel can't tell what Grok Build would load: grok update") }
}
/**
 * Whether Grok starts in "allow everything": its own config's word, else Claude Code's default mode, which it takes
 * over (its guide, page 22). @param {string} [home] @returns {{ isAll: boolean, from: string }}
 */
export function modeOf(home = process.env.HOME || homedir(), grokHome = process.env.GROK_HOME || join(home, '.grok')) {
  let section = '', own = ''
  for (const line of (read(join(grokHome, 'config.toml')) ?? '').split('\n')) {
    const head = /^\s*\[([^\]]+)\]/.exec(line)
    if (head) section = head[1].trim()
    else if (section === 'ui') own = /^\s*permission_mode\s*=\s*["']([\w-]+)["']/.exec(line)?.[1] ?? own
  }
  if (own) return { isAll: /^(always-approve|bypassPermissions)$/.test(own), from: 'its own settings' }
  return { isAll: ['settings.json', 'settings.local.json'].some(f => json(join(home, '.claude', f))?.permissions?.defaultMode === 'bypassPermissions'), from: "Claude Code's settings" }
}
/** Throws the reason when Grok wouldn't load all of Keel's here. @param {string} arg */
function ready(arg) {
  const dir = git(resolve(arg), 'rev-parse', '--show-toplevel')
  if (!dir) throw new Error(`${arg} is not in a git checkout`)
  const common = git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  const { on } = grokPlugins(listedPlugins(dirname(common)) ?? []), { files, names } = wantedFiles(on)
  const why = inspectProblem(inspect(dir), realpathSync(dir), { names, files: new Map([...files, [CONFIG, { text: read(join(dir, CONFIG)) ?? '', mode: 0o644 }]]) })
  if (why) throw new Error(why)
  const mode = modeOf()
  if (mode.isAll) console.error(`keel: Grok Build runs in "allow everything" here (from ${mode.from}): it asks only before git push, gh, gcloud, vercel and the Keel commands that change something`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, dir] = process.argv.slice(2)
  if (!['write', 'ready', 'able'].includes(cmd) || !dir) { console.error('usage: grok-files.mjs write|ready|able <dir>'); process.exit(2) }
  try {
    if (cmd === 'ready') { ready(dir); process.exit(0) }
    if (cmd === 'able') {
      const top = git(resolve(dir), 'rev-parse', '--show-toplevel') ?? resolve(dir)
      if (!isTrusted(inspect(top), top)) throw new Error(untrusted(top))
      process.exit(0)
    }
    const { left } = writeGrokFiles(dir)
    if (left.length) console.error(`keel: not loaded in Grok Build: ${left.join(', ')}`)
  } catch (e) { console.error(`keel: ${e.message}`); process.exit(1) }
}
