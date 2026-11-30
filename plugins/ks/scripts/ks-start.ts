/**
 * ks-start: start a unit of work in the project this folder is in.
 *
 *   ks-start <what to do, in your own words>
 *   ks-start --backlog <entry title | #n>     an entry of the project's backlog file
 *   ks-start <item of one of the project's sources>   e.g. a ticket id, when the
 *                                             project's profile describes that source
 *   options: --name <title>  --id <unit id>  --no-launch  --list-backlog
 *
 * Five steps, none of which names a product: find the project, name the unit,
 * write its state.yaml (workflow/<user>/units/<id>/), make its worktree, start
 * the session. It asks nothing on the terminal, so another session can call it;
 * with --no-launch it prints KS_WORKTREE= and KS_PROMPT= instead of starting
 * Claude. See lib/unit.ts and docs/multi-project-design.md (sections 2b, 2c).
 *
 * Where the item comes from:
 *   - a source the project's profile describes (profile.json `sources`) that
 *     recognises the argument and has its own `start` command: that command is
 *     run with the argument (KarmaSuite: a Linear ticket goes to ks-start-ticket);
 *   - the backlog file, when --backlog is given or the words are an entry's title;
 *   - otherwise the words themselves.
 */
import chalk from 'chalk';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { loadEnv, SCRIPTS_DIR } from './lib/env.js';
import { findProfile } from './lib/profile.js';
import { resolveProject } from './lib/project.js';
import {
  findBacklogEntry,
  formatUnitYaml,
  freshUnitState,
  newUnitId,
  parseBacklog,
  readUnitState,
  slugify,
  takenUnitIds,
  titleOf,
  workflowUser,
  type UnitSource,
} from './lib/unit.js';
import { claimTicketDevice, createWorktreeAndLaunchClaude, findExistingWorktree } from './lib/worktree.js';

loadEnv();

const USAGE = `ks-start: start a unit of work in this folder's project

  ks-start <what to do, in your own words>
  ks-start --backlog <entry title | #n>   an entry of the project's backlog (docs/backlog.md)
  ks-start <item>                         an item of a source the project's profile describes

  --name <title>    the unit's title (default: the first sentence of your words)
  --id <unit id>    the unit's id: its folder, worktree and branch name (default: from the title)
  --no-launch       prepare everything, print KS_WORKTREE= and KS_PROMPT=, do not start Claude
  --list-backlog    print the backlog's entries and stop
`;

function fail(message: string, code = 1): never {
  console.error(chalk.red(`ks-start: ${message}`));
  process.exit(code);
}

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

interface Args {
  words: string;
  backlog?: string;
  name?: string;
  id?: string;
  listBacklog: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { words: '', listBacklog: false };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value.\n\n${USAGE}`, 2);
      return v;
    };
    if (a === '--no-launch') process.env.KS_NO_LAUNCH = '1';
    else if (a === '--list-backlog') out.listBacklog = true;
    else if (a === '--backlog') out.backlog = value();
    else if (a === '--name') out.name = value();
    else if (a === '--id') out.id = value();
    else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (a.startsWith('--')) fail(`unknown option ${a}\n\n${USAGE}`, 2);
    else words.push(a);
  }
  out.words = words.join(' ').trim();
  return out;
}

/** The sources a profile describes: `"linear"` or `{ name, use, can, recognises, start, backlog }`. */
interface DescribedSource {
  name?: string;
  recognises?: string;
  start?: string;
  backlog?: string;
}

function describedSources(profile: Record<string, unknown> | undefined): DescribedSource[] {
  const list = Array.isArray(profile?.sources) ? (profile?.sources as unknown[]) : [];
  return list.flatMap((s) => (s && typeof s === 'object' ? [s as DescribedSource] : typeof s === 'string' ? [{ name: s }] : []));
}

/**
 * What the workflow writes into a checkout must not show up as changes in the
 * project: each unit's state (workflow/) and the worktree's own Claude settings
 * (its task list). Where the repository does not ignore them, they are ignored
 * locally, in .git/info/exclude, which every worktree shares; the repository's
 * own files are not touched.
 */
function ignoreLocally(root: string, commonDir: string): void {
  const wanted = [
    { pattern: 'workflow/', probe: 'workflow/state.yaml' },
    { pattern: '.claude/settings.local.json', probe: '.claude/settings.local.json' },
  ].filter((w) => git(root, 'check-ignore', '-q', w.probe) === null);
  if (wanted.length === 0) return;
  const exclude = path.join(commonDir, 'info', 'exclude');
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const had = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  const lines = wanted.map((w) => w.pattern).join('\n');
  fs.writeFileSync(exclude, `${had}${had && !had.endsWith('\n') ? '\n' : ''}# written by the ks workflow (ks-start)\n${lines}\n`);
  console.log(chalk.gray(`  ${wanted.map((w) => w.pattern).join(' and ')} now ignored in this repository only (${path.relative(root, exclude)}).`));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cwd = process.env.KS_ORIGINAL_DIR || process.cwd();

  // 1. The project.
  const here = resolveProject(cwd);
  if (!here) fail('this folder is not in a project on this Mac. Add it first, in its folder:  ks-project add');
  const root = here.root;
  const profile = findProfile(here.project);
  const sources = describedSources(profile?.profile);
  const backlogFile = path.join(root, sources.find((s) => s.backlog)?.backlog ?? 'docs/backlog.md');
  const backlog = fs.existsSync(backlogFile) ? parseBacklog(fs.readFileSync(backlogFile, 'utf8')) : [];

  if (args.listBacklog) {
    if (backlog.length === 0) console.log(`No entries in ${path.relative(root, backlogFile)}.`);
    backlog.forEach((e, i) => console.log(`#${i + 1}  ${e.title}${e.section ? chalk.gray(`  (${e.section})`) : ''}`));
    return;
  }
  if (!args.words && !args.backlog) fail(`say what to work on.\n\n${USAGE}`, 2);

  // 2. Where the item comes from. A source of the profile that recognises it and
  // starts its own items takes over from here.
  if (!args.backlog) {
    for (const s of sources) {
      if (!s.recognises || !s.start) continue;
      let matches = false;
      try {
        matches = new RegExp(s.recognises).test(args.words);
      } catch {
        fail(`the profile's source ${s.name ?? '?'} has a "recognises" that is not a regular expression.`);
      }
      if (!matches) continue;
      console.log(chalk.gray(`${args.words} is an item of ${s.name ?? 'a source of this project'}: ${s.start}`));
      const extra = process.env.KS_NO_LAUNCH === '1' ? ['--no-launch'] : [];
      const res = spawnSync('bash', ['-c', `${s.start} "$@"`, '--', args.words, ...extra], {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, KS_PROFILE_DIR: profile?.dir ?? '' },
      });
      process.exit(res.status ?? 1);
    }
  }

  let source: UnitSource;
  let title: string;
  let description: string;
  const entry = args.backlog ? findBacklogEntry(backlog, args.backlog) : findBacklogEntry(backlog, args.words);
  if (args.backlog && !entry) {
    const titles = backlog.map((e, i) => `  #${i + 1}  ${e.title}`).join('\n');
    fail(`no single backlog entry matches "${args.backlog}" in ${path.relative(root, backlogFile)}.\n${titles || '  (the file has no entries)'}`);
  }
  if (entry) {
    source = { kind: 'backlog', ref: `${path.relative(root, backlogFile)}: ${entry.title}`, url: null };
    title = args.name ?? entry.title;
    description = entry.text;
  } else {
    source = { kind: 'prompt', ref: null, url: null };
    title = args.name ?? titleOf(args.words);
    description = args.words;
  }

  // 3. The unit: an id nobody has, or the unit of the same name started before.
  const username = workflowUser(root, git(root, 'config', 'user.name') || process.env.USER || 'me');
  const unitsDir = path.join(root, 'workflow', username, 'units');
  const stateOf = (id: string) => path.join(unitsDir, id, 'state.yaml');
  // lib/worktree.ts works from the project's main checkout.
  process.env.KS_ORIGINAL_DIR = root;
  /**
   * The state of a unit started before. Phases advance in the unit's own
   * session, so while its worktree is on disk the worktree's state.yaml is the
   * live one and the main checkout's copy is stale (the rule ks-start-ticket
   * follows too). `file` is where it was read.
   */
  const startedBefore = (id: string) => {
    const worktree = findExistingWorktree(id);
    const inWorktree = worktree ? path.join(worktree, path.relative(root, stateOf(id))) : null;
    const live = inWorktree ? readUnitState(inWorktree) : null;
    if (live && inWorktree) return { state: live, file: inWorktree };
    const main = readUnitState(stateOf(id));
    return main ? { state: main, file: stateOf(id) } : null;
  };
  let id: string;
  let existing: ReturnType<typeof startedBefore> = null;
  if (args.id) {
    id = slugify(args.id, 60);
    if (!id) fail(`"${args.id}" is not a usable id (letters, digits and "-").`, 2);
    existing = startedBefore(id);
  } else {
    const same = startedBefore(slugify(title));
    if (same && same.state.unit.name === title) {
      id = same.state.unit.identifier;
      existing = same;
    } else {
      const taken = takenUnitIds(root);
      for (const b of (git(root, 'branch', '--list', '--format=%(refname:short)') ?? '').split('\n')) taken.add(b.toLowerCase());
      id = newUnitId(title, taken);
    }
  }

  console.log(chalk.bold(`\n${existing ? 'Resuming' : 'Starting'} ${id}: ${title}`));
  console.log(chalk.gray(`  project ${here.project.id}  ·  from ${source.kind}${source.ref ? ` (${source.ref})` : ''}`));

  // 4. Its state. Starting a unit again is not a reset: phases, PRs and time
  // stay. A state that is already there is never written again from here: the
  // live copy is carried into the main checkout as the file it is, so nothing
  // the session wrote into it can be lost.
  ignoreLocally(root, here.commonDir);
  const outputPath = stateOf(id);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (!existing) {
    const state = freshUnitState({ identifier: id, name: title, description, source, username });
    fs.writeFileSync(outputPath, formatUnitYaml(state, path.join(SCRIPTS_DIR, 'unit-state.schema.json')), 'utf8');
  } else if (existing.file !== outputPath) {
    fs.copyFileSync(existing.file, outputPath);
  }
  const workflowRelPath = path.relative(root, path.dirname(outputPath));
  console.log(chalk.cyan(`  Workflow: ./${workflowRelPath}/`));

  // 5. Its worktree and its session, from the project's main checkout.
  claimTicketDevice(id);
  await createWorktreeAndLaunchClaude(id, workflowRelPath, outputPath);
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
