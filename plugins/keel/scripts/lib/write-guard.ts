/**
 * Where a Codex session's CLI may write a file it was told the path of.
 *
 * `slack file download`, `linear … files`, `linear file download` and `grain recording transcript`
 * take a path (--out / -o / --output / --dir). Keel's Codex rules make every such command ask
 * (codex/keel.rules), but a person (or their own rules file) may allow one, and a command that
 * runs outside Codex's sandbox could then overwrite ~/.local/bin/keel, drop a file into
 * ~/.codex/rules or plant a hook. So the CLIs refuse, themselves, a path outside the current
 * folder's checkout and $TMPDIR when they run in Codex ($CODEX_THREAD_ID is set in every shell
 * Codex starts). The path is resolved first (the deepest existing part through its symlinks,
 * the rest as written), so a link inside the checkout that points out of it does not get
 * through. A path with a `.git` or `.codex` folder in it is refused as well: a hook or a rules
 * file written there is run or read later, outside any sandbox.
 *
 * Claude Code sessions are not limited here (their own sandbox and permissions apply). One copy
 * for the keel-slack, keel-linear and keel-grain CLIs: each loads it from the keel plugin's
 * folder at run time (lib/keel.ts).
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

/** Why a Codex session may not write to `path`, or null when it may (also whenever this is not a Codex session). */
export function outputRefusal(path: string, opts: GuardOptions = {}): string | null {
  const env = opts.env ?? process.env;
  if (!env.CODEX_THREAD_ID) return null;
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
  for (const t of [env.TMPDIR, tmpdir()]) {
    if (!t) continue;
    try {
      const r = real(t);
      if (!within(home, r) && !roots.includes(r)) roots.push(r);
    } catch {
      // no such folder
    }
  }
  const named = roots.length ? roots.join(' or ') : '(none here)';
  const root = roots.find((r) => within(target, r));
  if (!root) {
    return `a Codex session may write files only inside its checkout or $TMPDIR (${named}); ${target} is outside them. Choose a folder there, or leave the path out for the default in $TMPDIR.`;
  }
  // Only what is below the root counts: a checkout may itself sit under a folder called .codex.
  if (target.slice(root.length).split(sep).some((part) => part === '.git' || part === '.codex')) {
    return `a Codex session may not write into a .git or .codex folder (${target}).`;
  }
  return null;
}

/** For a CLI's start (once its options are read): stop with the reason when `path` is not one a Codex session may write. */
export function guardOutput(path: string | undefined | null, flag: string = '--out', opts: GuardOptions = {}): void {
  if (!path) return;
  const why = outputRefusal(path, opts);
  if (!why) return;
  console.error(`${flag} ${path}: refused: ${why}`);
  process.exit(1);
}
