#!/usr/bin/env node
// codex-master.mjs — a project's master in Codex, seen from Keel's hooks (scripts/keel-hook).
// Claude Code's master has keel-master's module for this (plugins/keel-master/hooks/register.ts).
//
//   codex-master.mjs context <cwd>       the master's instructions, filled in, with the project's own
//                                        master rules: what SessionStart adds to the context
//   codex-master.mjs claim <session id>  session.json names this thread and its process
//
// Codex picks a thread's id itself, so the launcher (keel master start) writes a launch id into
// session.json (`launch`) and the environment (KEEL_MASTER_LAUNCH). Every thread of that Codex
// process carries it, also one /new or a resume starts: the newest to claim the record is the master.
// A process whose launch id is not in the file is an older master shutting down: it changes nothing.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { pluginDir } from './lib/keel-home.mjs'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const read = f => { try { return readFileSync(f, 'utf8') } catch { return null } }
const json = f => { try { return JSON.parse(read(f) ?? '') } catch { return null } }

/** What is different for a master in Codex; the instructions themselves name no app. */
const PAGE = `# This master runs in Codex

- There is no Remote Control here: other sessions reach you, and you reach them, through
  \`keel-messaging send\`, where that plugin is on in the project.
- The keel-board daemon puts the wake-ups into this session (\`codex queue\`) when it is idle.
- A skill the text calls \`/keel-master:<name>\` is \`$keel-master:<name>\`.
- Outside this checkout you can write only your handoffs folder.
- \`keel master restart\` and \`keel master stop\` run as they are, inside the sandbox: never ask for them to run
  outside it, nobody may be there to answer. Here they only leave a note in that folder; the daemon ends this
  session and opens the next window about a minute later. The \`keel-board briefing\` commands need no question either.`

/** For a window that comes up after another master was started: it must not work beside it. */
const REPLACED = `# This session is not the master any more

Another master of this project was started after this one. Do nothing: open no skill, read and write
nothing. Tell the user that this window can be closed, and end your turn.`

/** instructions.md with this launch's values (the module's instructionsSection in keel-master/hooks/master.ts). */
export function fill(template, env, cwd) {
  const name = env.KEEL_MASTER_PROJECT_NAME ?? env.KEEL_MASTER_PROJECT ?? ''
  const values = { MASTER_DIR: env.KEEL_MASTER_DIR, HANDOFFS_DIR: env.KEEL_MASTER_HANDOFFS, CWD: cwd, PROJECT: env.KEEL_MASTER_PROJECT, PROJECT_NAME: name, MASTER_NAME: env.KEEL_MASTER_NAME }
  return Object.entries(values).reduce((t, [k, v]) => t.replaceAll(`{{${k}}}`, () => v ?? ''), template)
}

export function context(cwd, env = process.env) {
  const record = json(join(env.KEEL_MASTER_DIR ?? '', 'session.json'))
  if (record && record.launch !== env.KEEL_MASTER_LAUNCH) return REPLACED
  const r = spawnSync(join(SCRIPTS, 'keel-root'), ['keel-master', '--live'], { encoding: 'utf8', env })
  const template = r.status === 0 ? read(join(r.stdout.trim(), 'instructions.md')) : null
  const rules = (env.KEEL_MASTER_RULES ?? '').split('\n').filter(Boolean).map(read).filter(Boolean)
  return [PAGE, template && fill(template, env, cwd), ...rules].filter(Boolean).map(t => t.trim()).join('\n\n')
}

/** session.json after this thread took it, or null when it is another launch's (or can't be read). */
export function claimed(record, launch, session, pid) {
  if (!record || !launch || record.launch !== launch) return null
  return { ...record, sessionId: session, pid: pid ?? null }
}

function claim(session, env = process.env) {
  const file = join(env.KEEL_MASTER_DIR ?? '', 'session.json')
  const live = json(join(pluginDir('keel', 'data'), 'codex-sessions', `${session}.live.json`))
  const was = json(file), next = claimed(was, env.KEEL_MASTER_LAUNCH, session, live?.pid)
  if (!next || (next.sessionId === was.sessionId && next.pid === was.pid)) return
  const tmp = `${file}.tmp.${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`)
  renameSync(tmp, file)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, arg] = process.argv.slice(2)
  if (cmd === 'context') console.log(context(arg ?? process.cwd()))
  else if (cmd === 'claim' && /^[\w-]+$/.test(arg ?? '')) claim(arg)
  else { console.error('usage: codex-master.mjs context <cwd> | claim <session id>'); process.exit(2) }
}
