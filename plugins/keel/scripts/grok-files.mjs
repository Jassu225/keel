#!/usr/bin/env node
// grok-files.mjs — what Grok Build loads of Keel in one worktree, written into its own .grok/ folder at every
// start (docs/grok-v1-plan.md, "How it fits together"). No plugin: Grok follows Claude Code's switches, where
// Keel is off for the user, and that stops a plugin of the same name without a word.
//
//   grok-files.mjs write <dir>    .grok/skills/<plugin>-<name>/ for each plugin on in the project, and
//                                 .grok/hooks/keel.json. 1 with the reason when they can't be written safely
//
// The skills are real copies (Grok follows no link out of the project), only their `name` changed: it takes
// lowercase letters, digits and hyphens. A plugin that isn't Keel's counts only when its keel-plugin.json
// says `"apps": […, "grok"]`; its own hooks are then its grok/hooks.json. Each written name is kept out of
// `git status` by itself, so a file someone else adds to .grok/ still shows. What was written last time
// is in keel-grok.json in the worktree's git folder; a name that is there but not in it is not touched.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listedPlugins } from './lib/plugin-list.mjs'

const SCRIPTS = dirname(fileURLToPath(import.meta.url)), KEEL = dirname(SCRIPTS)
const HOOKS = '.grok/hooks', SKILLS = '.grok/skills'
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
  const record = join(own, 'keel-grok.json'), before = (json(record)?.names ?? []).filter(n => typeof n === 'string' && /^\.grok\/(skills|hooks)\/[A-Za-z0-9._-]+$/.test(n) && !n.endsWith('/..'))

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

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, dir] = process.argv.slice(2)
  if (cmd !== 'write' || !dir) { console.error('usage: grok-files.mjs write <dir>'); process.exit(2) }
  try {
    const { left } = writeGrokFiles(dir)
    if (left.length) console.error(`keel: not loaded in Grok Build: ${left.join(', ')}`)
  } catch (e) { console.error(`keel: ${e.message}`); process.exit(1) }
}
