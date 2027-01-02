/**
 * Where an agent session's CLI may write a file it was told the path of.
 *
 * `slack file download`, `linear … files`, `linear file download` and `grain recording transcript`
 * take a path (--out / -o / --output / --dir). They run outside the app's sandbox (Claude Code: Keel's
 * sandbox exclusion; Codex: an allowed or approved command), so a path could overwrite
 * ~/.local/bin/keel, drop a file into ~/.codex/rules or plant a hook. So the CLIs refuse, themselves, a
 * path outside the session's own places: the current folder's checkout and $TMPDIR; in Claude Code also
 * its scratch folder, Grain's storage folder and ~/Downloads. The session is known by what its app sets
 * in every shell it starts ($CODEX_THREAD_ID, $CLAUDECODE, $GROK_AGENT; a `!` command has it too in the first
 * two); a person's own terminal has none and is not limited. The path is resolved first (the deepest existing part
 * through its symlinks, the rest as written), so a link inside the checkout that points out of it does
 * not get through. A path with a `.git`, `.claude`, `.codex` or `.grok` folder in it is refused as well: a hook,
 * a setting or a rules file written there is run or read later, outside any sandbox.
 *
 * A guard for these commands, not a wall. One copy for the keel-slack, keel-linear and keel-grain CLIs:
 * each loads it from the keel plugin's folder at run time (lib/keel.ts).
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

const real = (p: string): string => realpathSync.native(p);

/** `p` made absolute with every symlink resolved, also where the file (and some folders above it) don't exist yet. */
export function resolveReal(p: string, cwd: string = process.cwd()): string {
  let head = resolve(cwd, p);
  const tail: string[] = [];
  for (let hops = 0; hops < 64; ) {
    try {
      return join(real(head), ...tail.reverse());
    } catch {
      // not there, or a link that points nowhere: below
    }
    let link: string | null = null;
    try {
      if (lstatSync(head).isSymbolicLink()) link = resolve(dirname(head), readlinkSync(head));
    } catch {
      // nothing at `head` itself
    }
    if (link) {
      head = link; // a dangling link is followed: writing to it creates its target
      hops++;
      continue;
    }
    const up = dirname(head);
    if (up === head) break;
    tail.push(basename(head));
    head = up;
  }
  throw new Error(`cannot resolve ${p}`);
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root === sep ? root : root + sep);

/** The checkout `cwd` is in (git's top folder), or null. */
function checkoutOf(cwd: string): string | null {
  try {
    const top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
    return top ? real(top) : null;
  } catch {
    return null;
  }
}

export interface GuardOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** Folders below an allowed one that hold what an app or git runs or obeys. */
const NEVER = ['.git', '.claude', '.codex', '.grok'];

/** Why an agent session may not write to `path`, or null when it may (also whenever this is not a session's shell). */
export function outputRefusal(path: string, opts: GuardOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const codex = !!env.CODEX_THREAD_ID;
  const claude = !codex && !!env.CLAUDECODE;
  if (!codex && !claude && !env.GROK_AGENT) return null;
  const who = codex ? 'a Codex session' : claude ? 'a Claude Code session' : 'a Grok Build session';
  const cwd = opts.cwd ?? process.cwd();
  let home: string;
  try {
    home = real(opts.home ?? homedir());
  } catch {
    home = opts.home ?? homedir();
  }
  let target: string;
  try {
    target = resolveReal(path, cwd);
  } catch {
    return `cannot tell where ${path} is`;
  }
  const roots: string[] = [];
  const checkout = checkoutOf(cwd);
  // Never the home folder or what holds it (a folder that is not a checkout counts for nothing).
  if (checkout && !within(home, checkout)) roots.push(checkout);
  const grain = env.GRAIN_STORAGE_DIR?.replace(/^~(?=\/|$)/, home) || join(home, 'Documents', 'Grain');
  // Claude Code's scratch folder is not $TMPDIR for a command outside its sandbox.
  const more = !claude ? [] : [env.CLAUDE_CODE_TMPDIR, `/tmp/claude-${process.getuid?.() ?? ''}`, grain, join(home, 'Downloads')];
  for (const t of [env.TMPDIR, tmpdir(), ...more]) {
    if (!t) continue;
    try {
      const r = more.includes(t) ? resolveReal(t) : real(t); // these may not be there yet
      if (!within(home, r) && !roots.includes(r)) roots.push(r);
    } catch {
      // no such folder
    }
  }
  const named = roots.length ? roots.join(' or ') : '(none here)';
  const root = roots.find((r) => within(target, r));
  if (!root) {
    return `${who} may write files only inside its checkout or $TMPDIR (${named}); ${target} is outside them. Choose a folder there, or leave the path out for the default one.`;
  }
  // Only what is below the root counts: a checkout may itself sit under one (.claude/worktrees/x).
  if (target.slice(root.length).split(sep).some((part) => NEVER.includes(part.toLowerCase()))) {
    return `${who} may not write into a .git, .claude, .codex or .grok folder (${target}).`;
  }
  return null;
}

/** For a CLI's start (once its options are read): stop with the reason when `path` is not one this session may write. */
export function guardOutput(path: string | undefined | null, flag: string = '--out', opts: GuardOptions = {}): void {
  if (!path) return;
  const why = outputRefusal(path, opts);
  if (!why) return;
  console.error(`${flag} ${path}: refused: ${why}`);
  process.exit(1);
}
