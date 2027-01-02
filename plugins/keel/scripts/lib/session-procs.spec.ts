// Run: node --import tsx --test lib/session-procs.spec.ts
// What a session left running (session-procs.mjs): which processes are its own, on
// made-up process tables; and the stop itself, on real processes with a stand-in ps.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SCRIPTS_DIR } from './env.js'
// @ts-expect-error plain JavaScript, no types
import { below, orphans, parseMarked, parsePs, plainCommand, shellAbove } from '../session-procs.mjs'

const AT = 'Wed Dec 16 10:00:00 2026'
const SHELL = "/bin/zsh -c source /Users/u/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'npm run dev' < /dev/null && pwd -P"
const table = (rows: [number, number, string][]) => parsePs(rows.map(([pid, ppid, args]) => `${pid} ${ppid} ${AT} ${args}`).join('\n'))
const pids = (l: { pid: number }[]) => l.map((p) => p.pid).sort((a, b) => a - b)

test('below: all a session started, marked as shell work or not; shared tools and their children are left out', () => {
  const t = table([
    [100, 1, 'claude --name x'],
    [101, 100, SHELL],
    [102, 101, 'node dev'],
    [103, 100, 'node mcp-server.js'],
    [104, 101, 'tmux new'],
    [105, 104, 'zsh'],
    [106, 100, 'node /x/agent-browser/daemon.js'],
    [107, 101, '/Applications/Ghostty.app/Contents/MacOS/ghostty'],
    [108, 101, '/opt/homebrew/Cellar/python/Python.app/Contents/MacOS/Python -m http.server'],
    [200, 1, 'claude --name other'],
    [201, 200, 'node dev'],
  ])
  const found = below(t, 100)
  assert.deepEqual(pids(found), [101, 102, 103, 108])
  assert.deepEqual(pids(found.filter((p: { shell: boolean }) => p.shell)), [101, 102, 108], 'the MCP server is not shell work')
  assert.deepEqual(pids(below(t, 100, new Set([101]))), [103])
})

test('orphans: climbs to the process under launchd; never one under a terminal, tmux, another Claude, or the board', () => {
  const t = table([
    [10, 1, '/bin/zsh -c npm run dev'],
    [11, 10, 'node dev'],
    [12, 11, 'esbuild'],
    [20, 1, '/Applications/Ghostty.app/Contents/MacOS/ghostty'],
    [21, 20, '/usr/bin/login -flp u'],
    [22, 21, 'node mine'],
    [30, 1, 'tmux new-session'],
    [31, 30, 'node in-tmux'],
    [40, 1, '/Users/u/.local/bin/claude --rc'],
    [41, 40, 'node theirs'],
    [50, 1, 'node /x/keel-board/web/server.js'],
  ])
  assert.deepEqual(pids(orphans(t, [11, 22, 31, 41, 50, 999])), [10, 11, 12])
})

test('parseMarked: the exact pid in the environment, and only from the Bash tool', () => {
  assert.deepEqual(parseMarked(' 11 node a CLAUDE_PID=100 X=1\n12 node b CLAUDE_PID=1001\n13 node c CLAUDE_PID=100\n14 python hook.py CLAUDE_PLUGIN_ROOT=/p CLAUDE_PID=100\n15 sh x CLAUDE_PID=100 CLAUDE_PROJECT_DIR=/r', 100), [11, 13], 'not what a hook started')
})

test("plainCommand: the agent's command without the Bash tool's wrapper", () => {
  assert.equal(plainCommand(SHELL), 'npm run dev')
  assert.equal(plainCommand('node server.js'), 'node server.js')
})

test('shellAbove: the shell it was typed in, the old tmux pane, or the window Keel opened', () => {
  const t = table([
    [5, 1, '/Applications/Ghostty.app/Contents/MacOS/ghostty'],
    [10, 5, '-/bin/zsh'],
    [11, 10, 'claude'],
    [20, 5, '/bin/bash /k/scripts/keel-window /wt /k/scripts/claude-keel'],
    [21, 20, 'claude'],
    [30, 1, 'tmux'],
    [31, 30, "/bin/zsh -lc cd /wt && /k/scripts/keel-claude hi ; exec /bin/zsh -l"],
    [32, 31, 'claude'],
    [40, 10, 'node /k/keel-start.ts KAR-1'],
    [41, 40, 'claude'],
    [50, 11, SHELL],
    [51, 50, 'claude'],
    [60, 10, 'bash deploy.sh'],
    [61, 5, 'zsh -i -l'],
    [62, 61, 'claude'],
  ])
  const of = (pid: number) => { const s = shellAbove(t, pid); return s && [s.pid, s.typed] }
  assert.deepEqual(of(11), [10, true])
  assert.deepEqual(of(21), [20, false])
  assert.deepEqual(of(32), [31, false])
  assert.deepEqual(of(41), [10, true], 'through keel start')
  assert.equal(of(51), null, 'a Claude inside another session: not that session\'s terminal')
  assert.deepEqual(of(62), [61, true])
})

/** A stand-in ps that lists `rows`, dropping the pids that are gone. */
function fakePs(rows: string[]) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-procs-'))
  writeFileSync(join(dir, 'ps'), `#!/bin/bash
case "$*" in *-E*) exit 0 ;; esac
while read -r pid rest; do kill -0 "$pid" 2>/dev/null && echo "$pid $rest"; done <<'EOF'
${rows.join('\n')}
EOF
`)
  chmodSync(join(dir, 'ps'), 0o755)
  return { PATH: `${dir}:${process.env.PATH}`, HOME: dir, KEEL_SESSION_PROCS_DIR: dir, KEEL_SESSION_WATCH_MS: '200' }
}
const sleeper = () => spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' })
const gone = (c: ReturnType<typeof sleeper>) => new Promise<boolean>((r) => { if (c.signalCode || c.exitCode !== null) r(true); else { c.once('exit', () => r(true)); setTimeout(() => r(false), 8000) } })

test('stop-shells stops shell work and leaves the session; end stops the session; neither stops its MCP server or a plugin\'s job', async () => {
  const [claude, dev, mcp] = [sleeper(), sleeper(), sleeper()]
  const env = fakePs([`${claude.pid} 1 ${AT} claude`, `${dev.pid} ${claude.pid} ${AT} ${SHELL}`, `${mcp.pid} ${claude.pid} ${AT} node mcp.js`])
  const run = (cmd: string) => spawnSync(process.execPath, [join(SCRIPTS_DIR, 'session-procs.mjs'), cmd, String(claude.pid)], { env, encoding: 'utf8', timeout: 30_000 })
  assert.match(run('list').stdout, /still running:\n- `npm run dev`/)
  const s = run('stop-shells')
  assert.match(s.stdout, /Was running.*\n- `npm run dev`.*\(pid \d+\)/)
  assert.ok(await gone(dev))
  assert.equal(claude.exitCode ?? claude.signalCode, null)
  assert.equal(mcp.exitCode ?? mcp.signalCode, null)
  assert.match(run('list').stdout, /Nothing/)
  assert.equal(run('end').status, 0)
  assert.ok(await gone(claude))
  assert.equal(mcp.exitCode ?? mcp.signalCode, null)
  mcp.kill()
})

test('end closes a window Keel opened, without --close-shell too', async () => {
  const [win, claude] = [sleeper(), sleeper()]
  const env = fakePs([`${win.pid} 1 ${AT} /bin/bash /k/scripts/keel-window /wt /k/claude-keel`, `${claude.pid} ${win.pid} ${AT} claude`])
  assert.equal(spawnSync(process.execPath, [join(SCRIPTS_DIR, 'session-procs.mjs'), 'end', String(claude.pid)], { env, encoding: 'utf8', timeout: 30_000 }).status, 0)
  assert.ok(await gone(win))
  assert.equal(win.signalCode, 'SIGHUP')
})

for (const [name, command] of [['Codex', '/Users/u/.local/bin/codex --no-daemon go'], ['Grok Build', '/Users/u/.grok/bin/grok --rules # Keel go']]) test(`end on a ${name} session stops all it started: its shells carry no mark`, async () => {
  const [codex, dev, inbox] = [sleeper(), sleeper(), sleeper()]
  const env = fakePs([`${codex.pid} 1 ${AT} ${command}`, `${dev.pid} ${codex.pid} ${AT} node dev`, `${inbox.pid} ${codex.pid} ${AT} plannotator serve`])
  const r = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'session-procs.mjs'), 'end', String(codex.pid)], { env, encoding: 'utf8', timeout: 30_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(await gone(codex))
  assert.ok(await gone(dev))
  assert.match(r.stdout, /left running:\n- `node dev`/)
  assert.equal(inbox.exitCode ?? inbox.signalCode, null)
  inbox.kill()
})

test("a Grok Build session's detached commands are known by its id and its subagents'; a hook's are not", () => {
  const line = (pid: number, env: string) => `  ${pid} node dev ${env} GROK_AGENT=1`
  const text = [line(10, 'GROK_SESSION_ID=g-1'), line(11, 'GROK_SESSION_ID=child'), line(12, 'GROK_SESSION_ID=g-10'), line(13, 'CLAUDE_PROJECT_DIR=/wt GROK_SESSION_ID=g-1')].join('\n')
  assert.deepEqual(parseMarked(text, 4242, ['g-1', 'child']), [10, 11])
  assert.deepEqual(parseMarked(text, 4242), [])
})

test('end closes the shell the session was typed in only with --close-shell', async () => {
  for (const close of [false, true]) {
    const [shell, claude] = [sleeper(), sleeper()]
    const env = fakePs([`${shell.pid} 1 ${AT} -zsh`, `${claude.pid} ${shell.pid} ${AT} claude`])
    const r = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'session-procs.mjs'), 'end', String(claude.pid), ...(close ? ['--close-shell'] : [])], { env, encoding: 'utf8', timeout: 30_000 })
    assert.equal(r.status, 0, r.stderr)
    assert.ok(await gone(claude))
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(shell.signalCode, close ? 'SIGHUP' : null)
    shell.kill()
  }
})

test('watch: once the session is gone, what was seen below it is stopped and the record removed', async () => {
  const [claude, dev] = [sleeper(), sleeper()]
  const env = fakePs([`${claude.pid} 1 ${AT} claude`, `${dev.pid} ${claude.pid} ${AT} ${SHELL}`])
  const w = spawn(process.execPath, [join(SCRIPTS_DIR, 'session-procs.mjs'), 'watch', String(claude.pid)], { env, stdio: 'ignore' })
  const record = join(env.HOME, `${claude.pid}.json`)
  for (let i = 0; i < 50 && !existsSync(record); i++) await new Promise((r) => setTimeout(r, 100))
  assert.ok(existsSync(record))
  assert.equal(dev.exitCode ?? dev.signalCode, null, 'nothing is stopped while the session lives')
  claude.kill()
  assert.ok(await gone(dev))
  assert.ok(await gone(w))
  assert.ok(!existsSync(record))
})
