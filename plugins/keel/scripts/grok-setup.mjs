#!/usr/bin/env node
// grok-setup.mjs — Grok Build on this Mac. Having its command isn't a wish to use Keel with it, so Keel counts it only
// after `keel setup grok`, which notes `grok.on` in ~/.keel/config/apps.json and sets Keel's status line in Grok's own
// settings, the only place Grok takes one from. One that is there is replaced only after a yes at the terminal, kept in
// `grok.statusLineBefore`, and put back by --remove. Grok's own window title goes off the same way (`grok.titleBefore`):
// it covers the session's name, which Keel's hook then writes there (lib/hook-apps.sh kha_title). Nothing else of Grok's or Claude Code's changes: what a session
// loads is written into its worktree at each start (grok-files.mjs; docs/grok-v1-plan.md).
//
//   grok-setup.mjs setup [--yes | --remove]   (keel setup grok)
//   grok-setup.mjs found                      exit 0 when the command is here and Keel doesn't use it yet
//   grok-setup.mjs doctor                     lines for keel doctor: id TAB level TAB ok TAB message TAB fix
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { appBin, commandOf } from './lib/apps.mjs'
import { statusLineIn, titleIn, withStatusLine, withTitleBack, withTitleOff, withoutStatusLine } from './lib/grok-config.mjs'
import { configDir } from './lib/keel-home.mjs'
import { inspect, isTrusted, modeOf, trustCommand } from './grok-files.mjs'

const HOME = process.env.HOME || homedir(), FILE = join(configDir(process.env, HOME), 'apps.json')
/** The version everything here was measured with. */
const KNOWN = [2, 0, 31]
const INSTALL = 'install Grok Build, then: keel setup grok'

const json = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
/** @param {{ on?: boolean, statusLineBefore?: string, titleBefore?: string }} more a key that is undefined goes */
function note(more) {
  const all = existsSync(FILE) ? json(FILE) : {}
  if (!all || typeof all !== 'object' || Array.isArray(all)) throw new Error(`${FILE} is not a JSON object: left alone`)
  mkdirSync(dirname(FILE), { recursive: true })
  const tmp = `${FILE}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ ...all, grok: { ...all.grok, ...more } }, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, FILE)
}

const CONFIG = join(process.env.GROK_HOME || join(HOME, '.grok'), 'config.toml')
const configText = () => (existsSync(CONFIG) ? readFileSync(CONFIG, 'utf8') : '')
/** Replaces Grok's settings file (the file itself when it is a link), its mode kept. @param {string} text */
function writeConfig(text) {
  mkdirSync(dirname(CONFIG), { recursive: true })
  const file = existsSync(CONFIG) ? realpathSync(CONFIG) : CONFIG, tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, { mode: existsSync(file) ? statSync(file).mode & 0o777 : 0o600 })
  renameSync(tmp, file)
}
/** @param {string} question */
async function yes(question) {
  const ask = createInterface({ input: process.stdin, output: process.stdout }), a = await ask.question(question)
  ask.close()
  return /^y/i.test(a)
}
const MANUAL = `${CONFIG} sets a status line in a way Keel can't change safely. For Keel's, put this there yourself:
    [ui.status_line]
    type = "command"
    command = "~/.local/bin/keel grok-statusline"`
/** Keel's status line in Grok's settings: added where there is none; another one only after a yes. @returns {Promise<string>} what to say */
async function setStatusLine() {
  const text = configText(), { kind, section } = statusLineIn(text)
  if (kind === 'keel') return 'Status line: Keel\'s is on.'
  if (kind === 'unclear') return MANUAL
  if (kind === 'other') {
    const shown = section.split('\n').map(l => `    ${l}`).join('\n')
    if (!process.stdin.isTTY) return `Status line: ${CONFIG} has your own, left alone:\n${shown}\n  To replace it with Keel's, run keel setup grok in your own terminal.`
    console.log(`Grok Build already has a status line (${CONFIG}):\n${shown}\nKeel's shows the session, model, context, branch, ticket and phase, and nothing outside Keel's projects. Yours is kept and comes back with keel setup grok --remove.`)
    if (!await yes("Replace it with Keel's? [y/N]: ")) return 'Status line: yours is left alone.'
  }
  const problem = change(text, withStatusLine(text))
  if (problem) return `Status line: not set, Grok Build didn't take it (${problem}). ${CONFIG} is as it was.`
  note({ statusLineBefore: kind === 'other' ? section : undefined })
  return `Status line: Keel's is set in ${CONFIG}. Sessions that are open show it after a restart of Grok Build.`
}
/** Grok's own window title off, so that the session's name stays there. @returns {Promise<string>} what to say */
async function setTitle() {
  const text = configText(), { kind } = titleIn(text)
  if (kind === 'off') return "Window title: Grok Build's own is off; Keel's sessions show their name."
  const manual = `To see the session's name in the window title, put enabled = false under [ui.notifications.title] in ${CONFIG}.`
  if (kind === 'unclear') return `Window title: set in a way Keel can't change safely. ${manual}`
  if (kind === 'on') {
    if (!process.stdin.isTTY) return `Window title: you switched Grok Build's own on, left alone. ${manual}`
    if (!await yes("Your settings switch Grok Build's own window title on, which covers the session's name. Switch it off, for all its sessions? [y/N]: ")) return 'Window title: left as it is.'
  }
  const off = withTitleOff(text), problem = change(text, off.text)
  if (problem) return `Window title: not changed, Grok Build didn't take it (${problem}). ${CONFIG} is as it was.`
  note({ titleBefore: off.undo })
  return "Window title: Grok Build's own is off, for all its sessions (no spinner or \"Action required\" there); Keel's show their name. Open ones after a restart of Grok Build."
}
/** Writes Grok's settings, and the old ones back when Grok doesn't take the new. @returns {string | null} why not */
function change(was, now) {
  writeConfig(now)
  let problem
  try { problem = configProblem() } catch (e) { problem = e.message }
  if (problem) writeConfig(was)
  return problem
}
/** What Grok says is wrong with its status line setting or its file, or null. Not the title's: inspect calls
 * `ui.notifications`, which its guide has and its window follows, an unrecognized key (2.0.31, measured). */
function configProblem() {
  const seen = inspect(HOME), all = JSON.stringify(seen.configWarnings ?? [])
  return /status_line|could not be read|parse error/i.test(all) ? all.slice(0, 300) : null
}
const versionOf = bin => { try { return execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }) } catch { return '' } }
/** Whether a version line names an older one than Keel was tried with; null when it can't be read. @param {string} line */
function isOlder(line) {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(line)?.slice(1).map(Number)
  if (!v) return null
  const at = v.findIndex((n, i) => n !== KNOWN[i])
  return at >= 0 && v[at] < KNOWN[at]
}
/** The listed projects with a checkout here. @returns {{ id: string, name: string, root: string }[]} */
function projects() {
  const list = json(join(configDir(process.env, HOME), 'projects.json'))?.projects ?? {}
  return Object.entries(list).flatMap(([id, p]) => {
    const root = (p?.roots ?? []).map(r => String(r).replace(/^~(?=\/|$)/, HOME)).find(r => existsSync(r))
    return root ? [{ id, name: p.name || id, root }] : []
  })
}
const trustFix = root => `in your own terminal: ${trustCommand(root)}, and quit`

async function setup(args) {
  const bin = commandOf('grok')
  if (args.includes('--remove')) {
    const { statusLineBefore: before, titleBefore } = json(FILE)?.grok ?? {}, text = configText(), isOurs = statusLineIn(text).kind === 'keel'
    const back = titleBefore ? withTitleBack(text, titleBefore) : text, now = isOurs ? withoutStatusLine(back, before) : back
    if (now !== text) writeConfig(now)
    note({ on: false, statusLineBefore: undefined, titleBefore: undefined })
    console.log(`Keel no longer uses Grok Build on this Mac.${isOurs ? ` Its status line is out of ${CONFIG}${before ? ', and yours is back' : ''}.` : ''}${back !== text ? ' Its own window title is back.' : ''} Grok itself is unchanged.`)
    return 0
  }
  if (!bin) { console.error(`keel setup grok: the command grok is not on this Mac: ${INSTALL}`); return 1 }
  if (json(FILE)?.grok?.on !== true) {
    console.log(`Keel would use Grok Build on this Mac (${bin}): tickets and sessions can start in it with --app grok, and a
project can have it as its default agent. Keel notes that in its own settings, and changes two things in Grok's (${CONFIG}),
which Grok takes only for all projects: Keel's status line, which shows nothing outside Keel's projects, and Grok's own
window title off, which covers the session's name and shows its spinner and "Action required". In a session's worktree Keel writes its skills, hooks and permission rules into .grok/.
Not in Grok Build yet: auto-mode, messages to other sessions, a project's master.`)
    if (!args.includes('--yes')) {
      if (!process.stdin.isTTY) { console.log('Nothing changed. To do it: keel setup grok --yes'); return 0 }
      if (!await yes('Use it? [y/N]: ')) { console.log('Nothing changed.'); return 0 }
    }
    note({ on: true })
  }
  console.log('Grok Build is set up for Keel on this Mac.')
  try { console.log(`  ${await setStatusLine()}`) } catch (e) { console.log(`  Status line: not set: ${e.message}`) }
  try { console.log(`  ${await setTitle()}`) } catch (e) { console.log(`  Window title: not changed: ${e.message}`) }
  for (const l of doctorLines()) if (!l.ok) console.log(`  ${l.msg}${l.fix ? `\n    → ${l.fix}` : ''}`)
  return 0
}

/** @returns {{ id: string, level: 'error' | 'warn' | 'info', ok: boolean, msg: string, fix?: string }[]} */
function doctorLines() {
  if (process.env.KEEL_APPS === undefined && json(FILE)?.grok?.on !== true) return []
  const bin = appBin('grok')
  if (!bin) return process.env.KEEL_APPS === undefined ? [{ id: 'grok:command', level: 'warn', ok: false, msg: 'Grok Build is set up for Keel, but its command grok is not on this Mac', fix: `${INSTALL} (or: keel setup grok --remove)` }] : []
  const version = versionOf(bin), old = isOlder(version), shown = /\d+\.\d+\.\d+/.exec(version)?.[0] ?? 'of an unknown version'
  /** @type {ReturnType<typeof doctorLines>} */
  const out = [old === false ? { id: 'grok:command', level: 'info', ok: true, msg: `Grok Build ${shown}, set up for Keel` }
    : { id: 'grok:command', level: 'warn', ok: false, msg: `Grok Build ${shown}: Keel was tried with ${KNOWN.join('.')} and newer`, fix: 'grok update' }]
  let user = null
  for (const p of projects()) {
    let seen
    try { seen = inspect(p.root) } catch (e) { out.push({ id: 'grok:inspect', level: 'warn', ok: false, msg: e.message }); break }
    user ??= seen
    out.push(isTrusted(seen, p.root) ? { id: `grok:trust:${p.id}`, level: 'info', ok: true, msg: `${p.name}: Grok Build trusts it, so its worktrees load Keel` }
      : { id: `grok:trust:${p.id}`, level: 'info', ok: false, msg: `${p.name}: Grok Build doesn't trust it yet, so no ticket there can start in it`, fix: trustFix(p.root) })
  }
  if (user) {
    if ((user.plugins ?? []).some(p => p.name === 'keel' && p.enabled)) out.push({ id: 'grok:keel-twice', level: 'warn', ok: false, msg: "Keel is on for every project in Claude Code, and Grok Build loads that copy too, with Claude Code's hooks: no Keel session starts in Grok Build like that", fix: 'keel setup claude-installs' })
    const own = (user.hooks ?? []).filter(h => h.source?.vendor === 'claude' || h.vendor === 'claude').filter(h => h.source?.type === 'user')
    if (own.length) out.push({ id: 'grok:own-hooks', level: 'info', ok: true, msg: `your own hooks in Claude Code's settings run in Grok Build too (${[...new Set(own.map(h => h.event))].join(', ')})` })
  }
  const line = statusLineIn(configText()).kind
  out.push(line === 'keel' ? { id: 'grok:statusline', level: 'info', ok: true, msg: 'Keel status line on in Grok Build' }
    : { id: 'grok:statusline', level: 'info', ok: false, msg: line === 'none' ? 'no status line in Grok Build; the Keel one is optional' : 'Grok Build has another status line; the Keel one is optional', fix: 'in your own terminal: keel setup grok' })
  const title = titleIn(configText()).kind
  out.push(title === 'off' ? { id: 'grok:title', level: 'info', ok: true, msg: 'window titles in Grok Build show the session name' }
    : { id: 'grok:title', level: 'info', ok: false, msg: 'Grok Build writes its own window title over the session name', fix: 'in your own terminal: keel setup grok' })
  const mode = modeOf(HOME)
  if (mode.isAll) out.push({ id: 'grok:mode', level: 'info', ok: true, msg: `Grok Build runs in "allow everything" (from ${mode.from}): it asks only before gcloud, vercel and the Keel commands that change something` })
  return out
}

const [cmd, ...rest] = process.argv.slice(2)
if (cmd === 'doctor') for (const l of doctorLines()) console.log([l.id, l.level, l.ok ? 1 : 0, l.msg, l.fix ?? ''].join('\t').replaceAll('\n', ' '))
else if (cmd === 'found') process.exitCode = commandOf('grok') && !appBin('grok') ? 0 : 1
else if (cmd === 'setup' && rest.every(a => a === '--yes' || a === '--remove')) {
  try { process.exitCode = await setup(rest) } catch (e) { console.error(`keel setup grok: ${e.message}`); process.exitCode = 1 }
} else { console.error('usage: keel setup grok [--yes | --remove]'); process.exitCode = 2 }
