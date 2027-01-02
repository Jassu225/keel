#!/usr/bin/env node
// session-procs — the processes a Claude session started and left running
// (a dev server, a watcher, a polling loop): list them, stop them, and stop them
// when the session ends. Plain Node, no dependencies.
//
//   session-procs.mjs list <claude-pid>         what its shells left running (the session lives on)
//   session-procs.mjs stop-shells <claude-pid>  stop those, and print each one for the handoff
//   session-procs.mjs end <claude-pid> [--close-shell]
//                                               end the session, then everything it left running;
//                                               a window Keel opened for it closes;
//                                               --close-shell: and the shell it was typed in, which
//                                               closes that tab or pane (a restart), no other one
//   session-procs.mjs watch-start <claude-pid>  start the watcher below, detached, and return
//   session-procs.mjs detach <cmd> [args…]      run a command outside this session, and return
//   session-procs.mjs watch <claude-pid>        wait for the session to end, then stop what it left
//
// Only what its Bash tool's shells started: MCP servers, and the jobs other plugins'
// hooks leave running on purpose (some start one as the session ends), are not its to
// stop. A process is the session's when any of these says so:
//   1. it is below one of those shells now;
//   2. the watcher saw it there earlier (the record file). A command started with `&`
//      whose shell has exited is handed to launchd (parent 1): the link is gone;
//   3. its environment has CLAUDE_PID=<claude-pid>, which every command a session
//      runs inherits, and no app, terminal, tmux or other Claude is above it. macOS
//      hides the environment of its own programs (/bin/sleep, /bin/zsh), hence 2.
// A Grok Build session's commands have GROK_SESSION_ID=<its id> instead (a subagent's: the subagent's id). Keel's own
// records say which ids belong to the window's process (keel-hook).
// A pid counts only with the start time it was seen with, so a newer process that
// reused the number is never touched. Never touched either: the caller's own
// processes, and what outlives a session on purpose (KEEP).
//
// Every `claude` that scripts/keel-claude starts gets a watcher, so closing the
// window, /exit and a crash clean up too. A /clear keeps the process, so nothing stops.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginDir } from './lib/keel-home.mjs';

/** Shared or long-lived on purpose: these, and whatever they started, are left alone. */
const KEEP = [
  /^(\S*\/)?tmux(\s|:|$)/,
  /^(\S*\/)?screen(\s|$)/i, // holds a session started without a window (lib/terminal.sh); its own process shows as SCREEN
  /agent-browser/, // keel-browser's browser: the next session in the checkout uses it
  /plannotator/, // the Inbox serves every session
  /\/keel-grok(\s|$)/, // the launcher's own look, a minute after the start, whether its hooks run; it ends by itself
  /keel-board|keel-setup/, // the board, its daemon, an update in progress
  /^(\S*\/)?(watchman|ssh-agent|gpg-agent)(\s|$)/,
  /^(\/System|\/Users\/[^/]+)?\/Applications\/(?!Xcode)[^\n]*?\.app\/Contents\//, // an app someone opened
];
/** Above an orphan, these mean it is a person's own (a terminal) or another session's. */
const FOREIGN = [/^(\S*\/)?claude(\s|$)/, /^(\S*\/)?grok --rules(\s|$)/, /^(\S*\/)?login(\s|$)/, /\/claude\/versions\//];
/** A Codex or Grok Build session of Keel's (scripts/keel-codex, keel-grok): its shells carry no mark of their own, so all below it counts as its own. */
const CODEX = /^(\S*\/)?(codex --no-daemon|grok --rules)(\s|$)/;
const GROK = /^(\S*\/)?grok --rules(\s|$)/;
/** The Bash tool's shells source this snapshot; MCP servers don't. */
const TOOL_SHELL = /\.claude\/shell-snapshots\//;

const WATCH_MS = Number(process.env.KEEL_SESSION_WATCH_MS) || 10_000;
const TERM_WAIT_MS = 5_000;
const CLAUDE_WAIT_MS = 10_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, LC_ALL: 'C', PATH: `${process.env.PATH ?? ''}:/bin:/usr/bin:/usr/sbin` };

function out(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    return typeof e.stdout === 'string' ? e.stdout : '';
  }
}

/** Every process now: pid → { pid, ppid, start, args }. Empty when ps can't run (a sandbox). */
export function parsePs(text) {
  const procs = new Map();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), start: m[3].replace(/\s+/g, ' '), args: m[4] });
  }
  return procs;
}
const snapshot = () => parsePs(out('ps', ['-A', '-ww', '-o', 'pid=,ppid=,lstart=,args=']));

/** The pids whose environment names this session, as a Bash tool's command has it (a hook's also has the plugin or project folder). */
export function parseMarked(text, claudePid, grokIds = []) {
  const re = new RegExp(`\\s(${[`CLAUDE_PID=${claudePid}`, ...grokIds.map((id) => `GROK_SESSION_ID=${id}`)].join('|')})(\\s|$)`);
  return text.split('\n').filter((l) => re.test(l) && !/\sCLAUDE_(PLUGIN_ROOT|PROJECT_DIR)=/.test(l)).map((l) => Number.parseInt(l, 10)).filter((n) => n > 1);
}
const marked = (claudePid, grokIds) => parseMarked(out('ps', ['-A', '-E', '-ww', '-o', 'pid=,command=']), claudePid, grokIds);

/** The ids of the Grok Build sessions that ran in process `pid` (one window can hold several, one after another), and of their subagents. */
function grokSessions(pid) {
  const dir = join(pluginDir('keel', 'data'), 'grok-sessions');
  const read = (d, f) => { try { return readFileSync(join(d, f), 'utf8'); } catch { return ''; } };
  const list = (d) => { try { return readdirSync(d); } catch { return []; } };
  const squash = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
  const start = squash(out('env', ['TZ=UTC', 'ps', '-p', String(pid), '-o', 'lstart=']));
  const ids = new Set();
  for (const f of start ? list(dir) : []) {
    if (!f.endsWith('.live.json')) continue;
    try {
      const r = JSON.parse(read(dir, f));
      if (Number(r.pid) === pid && squash(r.procStart) === start) ids.add(r.sessionId);
    } catch { /* not a record */ }
  }
  for (const f of ids.size ? list(join(dir, 'parents')) : []) if (ids.has(read(join(dir, 'parents'), f).trim())) ids.add(f);
  return [...ids].filter((id) => /^[A-Za-z0-9_-]+$/.test(id));
}

const kept = (p) => KEEP.some((re) => re.test(p.args));

/** Everything below `root` (not root itself), parents first; `skip` pids and KEEP are left out with all below them. */
export function below(procs, root, skip = new Set()) {
  const kids = new Map();
  for (const p of procs.values()) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const found = [];
  const walk = (pid, shell) => {
    for (const c of kids.get(pid) ?? []) {
      if (c.pid === pid || skip.has(c.pid) || kept(c)) continue;
      const inShell = shell || TOOL_SHELL.test(c.args);
      found.push({ ...c, shell: inShell });
      walk(c.pid, inShell);
    }
  };
  walk(root, false);
  return found;
}

/** The orphans among `pids`: each one's topmost process under launchd, and all below it. */
export function orphans(procs, pids, skip = new Set()) {
  const found = new Map();
  for (const pid of pids) {
    let p = procs.get(pid);
    const seen = new Set();
    while (p && !seen.has(p.pid)) {
      seen.add(p.pid);
      if (skip.has(p.pid) || kept(p) || FOREIGN.some((re) => re.test(p.args))) { p = null; break; }
      if (p.ppid <= 1) break;
      p = procs.get(p.ppid);
    }
    if (!p || p.ppid > 1) continue;
    for (const q of [{ ...p, shell: true }, ...below(procs, p.pid, skip).map((c) => ({ ...c, shell: true }))]) found.set(q.pid, q);
  }
  return [...found.values()];
}

const SHELL = String.raw`-?(?:\S*/)?(?:zsh|bash|fish|ksh|sh)`;
/** A shell someone types in: options only, no script and no -c. */
const TYPED_SHELL = new RegExp(`^${SHELL}(?:\\s+-(?!\\S*c)\\S+)*$`);
/** The tmux pane Keel opened before 2.19: it would turn into a login shell once Claude ends. */
const OLD_PANE = new RegExp(`^${SHELL} -lc [\\s\\S]*keel-claude[\\s\\S]*; exec \\S+ -l$`);

/**
 * The shell the session was started from: the first one above it. Null when there is
 * none. `typed`: a person's own; not typed: a window Keel opened (keel-window, which
 * would turn into the person's shell once the session ends).
 */
export function shellAbove(procs, claudePid) {
  let p = procs.get(procs.get(claudePid)?.ppid);
  for (let n = 0; p && p.pid > 1 && n < 20; n++) {
    if (OLD_PANE.test(p.args)) return { ...p, typed: false };
    if (TYPED_SHELL.test(p.args)) return { ...p, typed: true };
    if (/\/keel-window\s/.test(p.args)) return { ...p, typed: false };
    if (kept(p) || FOREIGN.some((re) => re.test(p.args))) return null;
    p = procs.get(p.ppid);
  }
  return null;
}

/** End that shell (SIGHUP, as closing its tab does). */
function closeShell(shell) {
  if (snapshot().get(shell.pid)?.start !== shell.start) return;
  try { process.kill(shell.pid, 'SIGHUP'); } catch { /* gone */ }
}

/** This process and the ones above it, up to the session: never a target. */
function ownChain(procs, claudePid) {
  const own = new Set([process.pid]);
  let p = procs.get(process.pid);
  while (p && p.ppid > 1 && p.ppid !== claudePid && !own.has(p.ppid)) {
    own.add(p.ppid);
    p = procs.get(p.ppid);
  }
  return own;
}

// ── the record: what the watcher saw below the session ──────────────────────
const recordFile = (pid) => join(process.env.KEEL_SESSION_PROCS_DIR || join(homedir(), '.cache', 'keel', 'session-procs'), `${pid}.json`);
function readRecord(pid, start) {
  try {
    const r = JSON.parse(readFileSync(recordFile(pid), 'utf8'));
    return (!start || r.start === start) && Array.isArray(r.procs) ? r.procs : [];
  } catch {
    return [];
  }
}
function writeRecord(pid, start, procs) {
  const file = recordFile(pid);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ start, procs }));
  renameSync(`${file}.tmp`, file);
}
const alive = (procs, list) => list.filter((p) => procs.get(p.pid)?.start === p.start);

/** What the session's shells have running now, by all three rules. */
function collect(claudePid, start, procs = snapshot(), grokIds = []) {
  const skip = ownChain(procs, claudePid);
  const found = new Map();
  const recorded = alive(procs, readRecord(claudePid, start)).filter((p) => !skip.has(p.pid) && !kept(procs.get(p.pid)));
  for (const p of [...recorded, ...orphans(procs, marked(claudePid, grokIds), skip), ...below(procs, claudePid, skip)]) {
    found.set(p.pid, { ...p, shell: p.shell || found.get(p.pid)?.shell === true });
  }
  return [...found.values()].filter((p) => p.shell);
}

/** SIGTERM, then SIGKILL after 5 s, for the listed processes still running and what they started since. */
async function stop(list) {
  const procs = snapshot();
  const skip = ownChain(procs, 0);
  const targets = new Map();
  for (const p of alive(procs, list)) for (const q of [p, ...below(procs, p.pid, skip)]) if (!skip.has(q.pid)) targets.set(q.pid, q);
  const signal = (ps, sig) => ps.forEach((p) => { try { process.kill(p.pid, sig); } catch { /* gone */ } });
  signal([...targets.values()], 'SIGTERM');
  for (let t = 0; t < TERM_WAIT_MS; t += 250) {
    await sleep(250);
    if (!alive(snapshot(), [...targets.values()]).length) return;
  }
  signal(alive(snapshot(), [...targets.values()]), 'SIGKILL');
}

// ── printing ────────────────────────────────────────────────────────────────
/** The command as the agent ran it, without the Bash tool's wrapper around it. */
export function plainCommand(args) {
  const m = TOOL_SHELL.test(args) ? /\beval '([\s\S]*?)'(?= (?:\\?<|&&|$))/.exec(args) ?? /\beval ([\s\S]*?)(?= (?:\\?<|&& pwd))/.exec(args) : null;
  const s = (m ? m[1].replace(/'\\''|'"'"'/g, "'") : args).replace(/\s+/g, ' ').trim();
  return s.length > 200 ? `${s.slice(0, 197)}...` : s;
}

/** One line per started command (not per process): command, folder, ports, pid. */
function describe(list) {
  const pids = new Set(list.map((p) => p.pid));
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const rootOf = (p) => { while (pids.has(p.ppid)) p = byPid.get(p.ppid); return p.pid; };
  const ids = [...pids].join(',');
  const cwd = new Map();
  const ports = new Map();
  let pid = 0;
  for (const l of ids ? out('lsof', ['-nP', '-a', '-p', ids, '-d', 'cwd', '-Fpn']).split('\n') : []) {
    if (l[0] === 'p') pid = Number(l.slice(1));
    else if (l[0] === 'n') cwd.set(pid, l.slice(1));
  }
  for (const l of ids ? out('lsof', ['-nP', '-a', '-p', ids, '-iTCP', '-sTCP:LISTEN', '-Fpn']).split('\n') : []) {
    if (l[0] === 'p') pid = Number(l.slice(1));
    else if (l[0] === 'n' && byPid.has(pid)) {
      const root = rootOf(byPid.get(pid));
      ports.set(root, new Set([...(ports.get(root) ?? []), l.slice(l.lastIndexOf(':') + 1)]));
    }
  }
  return list
    .filter((p) => !pids.has(p.ppid))
    .map((p) => `- \`${plainCommand(p.args)}\`${cwd.has(p.pid) ? `, in ${cwd.get(p.pid)}` : ''}${ports.has(p.pid) ? `, port ${[...ports.get(p.pid)].join(', ')}` : ''} (pid ${p.pid})`);
}

// ── commands ────────────────────────────────────────────────────────────────
async function watch(claudePid) {
  const first = snapshot().get(claudePid);
  if (!first) return;
  let written = null;
  for (;;) {
    const procs = snapshot();
    if (!procs.size) return; // ps can't run here
    if (procs.get(claudePid)?.start !== first.start) break;
    const seen = new Map(alive(procs, readRecord(claudePid, first.start)).map((p) => [p.pid, p]));
    for (const p of below(procs, claudePid)) seen.set(p.pid, p);
    const list = [...seen.values()];
    const key = list.map((p) => p.pid).join(' ');
    if (key !== written) writeRecord(claudePid, first.start, list);
    written = key;
    await sleep(WATCH_MS);
  }
  await stop(collect(claudePid, first.start));
  rmSync(recordFile(claudePid), { force: true });
}

async function end(claudePid, closeTyped) {
  const before = snapshot();
  const claude = before.get(claudePid);
  const shell = shellAbove(before, claudePid);
  const grokIds = claude && GROK.test(claude.args) ? grokSessions(claudePid) : [];
  const left = collect(claudePid, claude?.start, before, grokIds);
  if (claude && CODEX.test(claude.args)) left.push(...below(before, claudePid, ownChain(before, claudePid)));
  if (claude) {
    const running = () => snapshot().get(claudePid)?.start === claude.start;
    try { process.kill(claudePid, 'SIGTERM'); } catch { /* gone */ }
    for (let t = 0; t < CLAUDE_WAIT_MS && running(); t += 500) await sleep(500);
    if (running()) {
      console.log(`pid ${claudePid} ignored SIGTERM for 10 s; sending SIGKILL`);
      try { process.kill(claudePid, 'SIGKILL'); } catch { /* gone */ }
      await sleep(500);
    }
  }
  // After the session is gone, not before: a background shell that ends while it runs starts a new turn.
  const now = new Map([...left, ...collect(claudePid, claude?.start, snapshot(), grokIds)].map((p) => [p.pid, p]));
  const rest = alive(snapshot(), [...now.values()]);
  if (rest.length) {
    console.log('Stopping what the old session left running:');
    for (const l of describe(rest)) console.log(l);
    await stop(rest);
  }
  // Never the shell this runs in.
  if (shell && (closeTyped || !shell.typed) && !ownChain(snapshot(), 0).has(shell.pid)) closeShell(shell);
}

/**
 * Start a command in a session of its own (setsid), without this Claude session's
 * variables: closing the terminal doesn't reach it, ending the session doesn't
 * either, and it never counts as something the session left running.
 */
function detach(cmd, args, strip) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !strip.test(k)));
  spawn(cmd, args, { cwd: '/', detached: true, stdio: 'ignore', env: clean }).unref();
}

async function main([cmd, arg, ...rest]) {
  if (cmd === 'detach' && arg) { detach(arg, rest, /^CLAUDE(CODE$|_PID$|_CODE_)/); return 0; }
  const pid = Number(arg);
  if (!['list', 'stop-shells', 'end', 'watch', 'watch-start'].includes(cmd) || !(pid > 1)) {
    console.error('usage: session-procs.mjs list|stop-shells|end|watch|watch-start <claude-pid>');
    return 2;
  }
  if (cmd === 'watch-start') {
    detach(process.execPath, [fileURLToPath(import.meta.url), 'watch', String(pid)], /^CLAUDE/);
    return 0;
  }
  if (cmd === 'watch') { await watch(pid); return 0; }
  const procs = snapshot();
  if (!procs.size) {
    console.error("can't run ps here (sandboxed): run the keel command as the first word, nothing chained");
    return 1;
  }
  if (cmd === 'end') { await end(pid, rest.includes('--close-shell')); return 0; }
  const shells = collect(pid, procs.get(pid)?.start, procs);
  if (!shells.length) { console.log('Nothing this session started is still running.'); return 0; }
  console.log(cmd === 'list' ? 'Started by this session and still running:' : 'Stopped (list these in the handoff under "Was running"):');
  for (const l of describe(shells)) console.log(l);
  if (cmd === 'stop-shells') await stop(shells);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import('node:fs')).realpathSync(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
