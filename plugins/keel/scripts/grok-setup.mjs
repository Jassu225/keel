#!/usr/bin/env node
// grok-setup.mjs — Grok Build on this Mac. Having its command isn't a wish to use Keel with it, so Keel counts it only
// after `keel setup grok`, which writes one word of Keel's own: `grok.on` in ~/.keel/config/apps.json. Nothing is
// installed and no setting of Grok's or Claude Code's changes: what a session loads is written into its worktree at
// each start (grok-files.mjs; docs/grok-v1-plan.md).
//
//   grok-setup.mjs setup [--yes | --remove]   (keel setup grok)
//   grok-setup.mjs found                      exit 0 when the command is here and Keel doesn't use it yet
//   grok-setup.mjs doctor                     lines for keel doctor: id TAB level TAB ok TAB message TAB fix
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { appBin, commandOf } from './lib/apps.mjs'
import { configDir } from './lib/keel-home.mjs'
import { inspect, modeOf } from './grok-files.mjs'

const HOME = process.env.HOME || homedir(), FILE = join(configDir(process.env, HOME), 'apps.json')
/** The version everything here was measured with. */
const KNOWN = [2, 0, 31]
const INSTALL = 'install Grok Build, then: keel setup grok'

const json = p => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
/** @param {boolean} on */
function setOn(on) {
  const all = existsSync(FILE) ? json(FILE) : {}
  if (!all || typeof all !== 'object' || Array.isArray(all)) throw new Error(`${FILE} is not a JSON object: left alone`)
  mkdirSync(dirname(FILE), { recursive: true })
  const tmp = `${FILE}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ ...all, grok: { ...all.grok, on } }, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, FILE)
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
const trustFix = root => `in your own terminal: cd ${JSON.stringify(root)} && grok, answer yes when it asks about the folder, and quit`

async function setup(args) {
  const bin = commandOf('grok')
  if (args.includes('--remove')) { setOn(false); console.log('Keel no longer uses Grok Build on this Mac. Grok itself is unchanged.'); return 0 }
  if (!bin) { console.error(`keel setup grok: the command grok is not on this Mac: ${INSTALL}`); return 1 }
  if (json(FILE)?.grok?.on !== true) {
    console.log(`Keel would use Grok Build on this Mac (${bin}): tickets and sessions can start in it with --app grok, and a
project can have it as its default agent. Keel notes that in its own settings. Nothing is installed, and none of Grok's
or Claude Code's settings change. In a session's worktree Keel writes its skills, hooks and permission rules into .grok/.
Not in Grok Build yet: auto-mode, messages to other sessions, a project's master.`)
    if (!args.includes('--yes')) {
      if (!process.stdin.isTTY) { console.log('Nothing changed. To do it: keel setup grok --yes'); return 0 }
      const ask = createInterface({ input: process.stdin, output: process.stdout }), a = await ask.question('Use it? [y/N]: ')
      ask.close()
      if (!/^y/i.test(a)) { console.log('Nothing changed.'); return 0 }
    }
    setOn(true)
  }
  console.log('Grok Build is set up for Keel on this Mac.')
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
    out.push(seen.projectTrusted ? { id: `grok:trust:${p.id}`, level: 'info', ok: true, msg: `${p.name}: Grok Build trusts it, so its worktrees load Keel` }
      : { id: `grok:trust:${p.id}`, level: 'info', ok: false, msg: `${p.name}: Grok Build doesn't trust it yet, so no ticket there can start in it`, fix: trustFix(p.root) })
  }
  if (user) {
    if ((user.plugins ?? []).some(p => p.name === 'keel' && p.enabled)) out.push({ id: 'grok:keel-twice', level: 'warn', ok: false, msg: "Keel is on for every project in Claude Code, and Grok Build loads that copy too, with Claude Code's hooks: no Keel session starts in Grok Build like that", fix: 'keel setup claude-installs' })
    const own = (user.hooks ?? []).filter(h => h.source?.vendor === 'claude' || h.vendor === 'claude').filter(h => h.source?.type === 'user')
    if (own.length) out.push({ id: 'grok:own-hooks', level: 'info', ok: true, msg: `your own hooks in Claude Code's settings run in Grok Build too (${[...new Set(own.map(h => h.event))].join(', ')})` })
  }
  const mode = modeOf(HOME)
  if (mode.isAll) out.push({ id: 'grok:mode', level: 'info', ok: true, msg: `Grok Build runs in "allow everything" (from ${mode.from}): it asks only before git push, gh, gcloud, vercel and the Keel commands that change something` })
  return out
}

const [cmd, ...rest] = process.argv.slice(2)
if (cmd === 'doctor') for (const l of doctorLines()) console.log([l.id, l.level, l.ok ? 1 : 0, l.msg, l.fix ?? ''].join('\t').replaceAll('\n', ' '))
else if (cmd === 'found') process.exitCode = commandOf('grok') && !appBin('grok') ? 0 : 1
else if (cmd === 'setup' && rest.every(a => a === '--yes' || a === '--remove')) {
  try { process.exitCode = await setup(rest) } catch (e) { console.error(`keel setup grok: ${e.message}`); process.exitCode = 1 }
} else { console.error('usage: keel setup grok [--yes | --remove]'); process.exitCode = 2 }
