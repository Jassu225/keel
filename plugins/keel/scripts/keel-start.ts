/**
 * keel start: start a unit of work in the project this folder is in.
 *
 *   keel start <what to do, in your own words>
 *   keel start --backlog <entry title | #n>     an entry of the project's backlog file
 *   keel start <item of one of the project's sources>   e.g. a ticket id, when the
 *                                             project's profile describes that source
 *   options: --name <title>  --id <unit id>  --no-launch  --list-backlog
 *   last: -- <args>                           the agent's own arguments, passed on as they are
 *
 * A new unit's id is `<PREFIX>-<n>` (AGW-1, AGW-2, …: the identifier, upper case as
 * a ticket's; its folder, worktree and branch are lower case, as a ticket's; lib/unit-prefix.ts,
 * docs/ks-flow-multi-project-spec.md 8.10): the project's unit prefix, kept in
 * its registry entry and on the board's store row, and the next number, handed
 * out by the store (never below the highest one seen in this project's unit
 * folders and branches, local and remote; never one whose card exists). When the
 * store's row has a prefix other than this Mac's list's, the store's wins and the
 * list takes it. A project without a prefix gets the rule's one when
 * nothing clashes; when it clashes this stops and says to run `keel project prefix`
 * once in a terminal (it never asks).
 *
 * Five steps, none of which names a product: find the project, name the unit,
 * write its state.yaml (workflow/<user>/units/<id in lower case>/), make its worktree, start
 * the session. It asks nothing on the terminal, so another session can call it;
 * with --no-launch it prints KEEL_WORKTREE= and KEEL_PROMPT= instead of starting
 * Claude. See lib/unit.ts and docs/multi-project-design.md (sections 2b, 2c).
 *
 * Where the item comes from:
 *   - a source the project's profile describes (profile.json `sources`) that
 *     recognises the argument and has its own `start` command: that command is
 *     run with the argument (KarmaSuite: a Linear ticket goes to keel start);
 *   - the backlog file, when --backlog is given or the words are an entry's title;
 *   - otherwise the words themselves.
 */
import chalk from 'chalk';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { envWithoutLoaded, loadEnv, SCRIPTS_DIR } from './lib/env.js';
import { resolveCommandRef, unappliedList } from './lib/plugin-refs.js';
import { findProfile } from './lib/profile.js';
import { nextStoreUnit, storeCardUnits } from './lib/flow-projects.js';
import { planSetPrefix, readRegistry, resolveProject, writeRegistry } from './lib/project.js';
import {
  findBacklogEntry,
  findUnit,
  formatUnitYaml,
  freshUnitState,
  parseBacklog,
  readUnitState,
  slugify,
  titleOf,
  unitFoldersIn,
  workflowUser,
  type UnitSource,
} from './lib/unit.js';
import { askStore, decidePrefix, pickUnitNumber, remoteBranchNames, saveToStore, storePrefixWins } from './lib/unit-prefix-io.js';
import { highestNumber } from './lib/unit-prefix.js';
import { schemaFile, WORKFLOW_VERSION } from './lib/workflow-types.js';
import { autoReadyFor } from './lib/auto-ready.mjs';
import { DEFAULT_AGENT, appOf, badAgent, defaultsFor, isAgent, isAutoOn, lockNote, pickAgent, pickNote, setTicketApp } from './lib/agents.mjs';
import { claimTicketDevice, createWorktreeAndLaunchClaude, findExistingWorktree, requireAgent } from './lib/worktree.js';

loadEnv();

const USAGE = `keel start: start a unit of work in this folder's project

  keel start <what to do, in your own words>
  keel start --backlog <entry title | #n>   an entry of the project's backlog (docs/backlog.md)
  keel start <item>                         an item of a source the project's profile describes (a ticket: KAR-123)

  --name <title>    the unit's title (default: the first sentence of your words)
  --id <unit id>    the unit's id (default: <PREFIX>-<next number>); shown upper case, its folder, worktree and branch are lower case
  --auto            an item of a source only: start it in auto-mode (passed to the source's start)
  --app <agent>     the agent to start in: codex or claude (default: the unit's own, else this Mac's or the
                    project's default, keel project agent)
  --no-launch       prepare everything, print KEEL_WORKTREE= and KEEL_PROMPT=, do not start a session
  --list-backlog    print the backlog's entries and stop
  -- <args…>        last: everything after it goes to the agent's own command as it is (-- --model <name>)
`;

function fail(message: string, code = 1): never {
  console.error(chalk.red(`keel start: ${message}`));
  process.exit(code);
}

function git(cwd: string, ...args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * A legacy profile's `start` (shell text, e.g. `keel start`): a first word
 * that names one of keel's own scripts runs that script by its path (keel's old
 * command names leave PATH in keel 2.14.0); any other first word must be on PATH,
 * or the start stops here, saying its plugin is not installed on this Mac.
 */
function legacyStartCommand(text: string): string {
  const m = /^(\s*)(\S+)([\s\S]*)$/.exec(text);
  if (!m) return text;
  const [, lead, word, rest] = m;
  // Only a plain command name: shell syntax (`(cd …`, `"$X/…"`, `for …`) is left to bash.
  if (!/^[A-Za-z0-9_.-]+$/.test(word)) return text;
  {
    const own = path.join(SCRIPTS_DIR, word);
    try {
      fs.accessSync(own, fs.constants.X_OK);
      if (fs.statSync(own).isFile()) return `${lead}'${own.replace(/'/g, `'\\''`)}'${rest}`;
    } catch {
      // not one of keel's scripts
    }
  }
  const found = spawnSync('bash', ['-c', 'command -v -- "$1"', '--', word], { stdio: 'ignore' });
  if (found.status !== 0) fail(`the profile's start runs ${word}, which is not found on this Mac: the plugin that has it is not installed here.`);
  return text;
}

/** The refusal text to the letter (the agent that called us relays it), without the usual prefix. */
function failExact(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

/** The checkout and its linked worktrees (`git worktree list`), main first. */
function checkoutsOf(root: string): string[] {
  const out = git(root, 'worktree', 'list', '--porcelain') ?? '';
  const paths = out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  return [root, ...paths.filter((p) => p !== root)];
}

interface Args {
  words: string;
  backlog?: string;
  name?: string;
  id?: string;
  listBacklog: boolean;
  auto: boolean;
  app?: string;
  agentArgs: string[];
}

function parseArgs(argv: string[]): Args {
  const out: Args = { words: '', listBacklog: false, auto: false, agentArgs: [] };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value.\n\n${USAGE}`, 2);
      return v;
    };
    if (a === '--') {
      out.agentArgs = argv.slice(i + 1);
      break;
    }
    if (a === '--no-launch') process.env.KEEL_NO_LAUNCH = '1';
    else if (a === '--list-backlog') out.listBacklog = true;
    else if (a === '--auto') out.auto = true;
    else if (a === '--backlog') out.backlog = value();
    else if (a === '--name') out.name = value();
    else if (a === '--id') out.id = value();
    else if (a === '--app' || a.startsWith('--app=')) {
      out.app = a === '--app' ? value() : a.slice('--app='.length);
      if (!isAgent(out.app)) fail(badAgent(out.app), 2);
    }
    else if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (a.startsWith('--')) fail(`unknown option ${a}\n\n${USAGE}`, 2);
    else words.push(a);
  }
  out.words = words.join(' ').trim();
  if (out.agentArgs.length > 0 && process.env.KEEL_NO_LAUNCH === '1') fail('-- goes with a launch: with --no-launch, give those arguments to keel session start instead.', 2);
  // No terminal (an agent's Bash tool, a script) and a launch asked for: a foreground
  // claude would answer one turn on stdout and end. Prepare only, then open the session
  // in its own window.
  if (!out.listBacklog && process.env.KEEL_NO_LAUNCH !== '1' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    fail(
      'no terminal here to run the session in. From an agent or a script: run the same keel start with --no-launch, ' +
        'then keel session start --dir <its KEEL_WORKTREE> "<its KEEL_PROMPT>" (a new terminal window). keel start with a launch is for your own terminal.',
      2,
    );
  }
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
  fs.writeFileSync(exclude, `${had}${had && !had.endsWith('\n') ? '\n' : ''}# written by the keel workflow (keel start)\n${lines}\n`);
  console.log(chalk.gray(`  ${wanted.map((w) => w.pattern).join(' and ')} now ignored in this repository only (${path.relative(root, exclude)}).`));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cwd = process.env.KEEL_ORIGINAL_DIR || process.cwd();

  // 1. The project.
  const here = resolveProject(cwd);
  if (!here) fail('this folder is not in a project on this Mac. Add it first, in its folder:  keel project add');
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

  const unapplied = unappliedList(root);
  if (unapplied) fail(unapplied);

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
      const extra = [...(process.env.KEEL_NO_LAUNCH === '1' ? ['--no-launch'] : []), ...(args.auto ? ['--auto'] : []), ...(args.app ? ['--app', args.app] : []), ...(args.agentArgs.length > 0 ? ['--', ...args.agentArgs] : [])];
      if (profile?.kind === 'new') {
        // A profile of the new shape: `start` is `<plugin>:<command>`, a command the
        // plugin declares in its keel-plugin.json; run as that file, no shell.
        const command = resolveCommandRef(s.start, root);
        if (!command) fail(`the profile's source ${s.name ?? '?'} starts with ${s.start}, which does not resolve here (its plugin is not switched on in this project, or does not declare that command).`);
        // A source's own start command loads the config it needs itself: it gets none of the tokens loadEnv fetched for this process.
        const res = spawnSync(command, [args.words, ...extra], { cwd: root, stdio: 'inherit', env: envWithoutLoaded() });
        process.exit(res.status ?? 1);
      }
      const res = spawnSync('bash', ['-c', `${legacyStartCommand(s.start)} "$@"`, '--', args.words, ...extra], {
        cwd: root,
        stdio: 'inherit',
        env: { ...envWithoutLoaded(), KEEL_PROFILE_DIR: profile?.dir ?? '' },
      });
      process.exit(res.status ?? 1);
    }
  }
  if (args.auto) fail('--auto goes with an item of a source (a ticket); turn auto-mode on for this unit in its session with /keel:auto on.', 2);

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
  // A unit's identifier is upper case (AGW-1), as a ticket's is; its folder, worktree and branch are lower case (agw-1), as a ticket's are.
  const stateOf = (id: string) => path.join(unitsDir, id.toLowerCase(), 'state.yaml');
  // lib/worktree.ts works from the project's main checkout.
  process.env.KEEL_ORIGINAL_DIR = root;
  /**
   * The state of a unit started before. Phases advance in the unit's own
   * session, so while its worktree is on disk the worktree's state.yaml is the
   * live one and the main checkout's copy is stale (the rule keel start
   * follows too). `file` is where it was read.
   */
  const startedBefore = (id: string) => {
    const worktree = findExistingWorktree(id.toLowerCase());
    const inWorktree = worktree ? path.join(worktree, path.relative(root, stateOf(id))) : null;
    const live = inWorktree ? readUnitState(inWorktree) : null;
    if (live && inWorktree) return { state: live, file: inWorktree };
    const main = readUnitState(stateOf(id));
    return main ? { state: main, file: stateOf(id) } : null;
  };
  /**
   * `<PREFIX>-<n>`: the project's unit prefix (made and kept now when it has
   * none and nothing clashes), and the next number: the store's, never below
   * the highest one in this project's unit folders (main checkout and
   * worktrees) and local branches plus one; without the store, that plus one.
   */
  const newPrefixedId = (): string => {
    let prefix = here.project.unitPrefix;
    const board = here.project.board !== false;
    const store = board || !prefix ? askStore() : { rows: null, note: '' };
    /** Keep `p` in this Mac's list (the registry). */
    const keep = (p: string, line: string): void => {
      try {
        writeRegistry(planSetPrefix(root, p, here.project.id).registry);
        console.log(chalk.gray(`  ${line}`));
      } catch (e) {
        // A sandboxed shell cannot write the list: the store (or the same rule) gives the same prefix next time.
        console.log(chalk.yellow(`  Could not keep the unit prefix ${p} in this Mac's list (${e instanceof Error ? e.message : String(e)}); run: keel project prefix ${p}`));
      }
    };
    // The store's prefix wins over this Mac's list (changed on another Mac, L11).
    const theirs = storePrefixWins(prefix, store.rows, here.project.id);
    if (theirs) {
      keep(theirs, `This project's unit ids are ${theirs}-1, ${theirs}-2, … (the board's store's prefix${prefix ? `; this Mac had ${prefix}` : ''}).`);
      prefix = theirs;
    }
    if (!prefix) {
      const registry = readRegistry();
      const dec = decidePrefix(here.project, root, registry, store.rows);
      if (dec.kind === 'conflict') {
        failExact(
          dec.computed
            ? `This project has no unit prefix yet, and "${dec.computed}" is taken (${dec.reason}). Ask the user for one (1 to 4 letters or digits, starting with a letter), then run: keel project prefix <P>`
            : `This project has no unit prefix yet, and ${dec.reason}. Ask the user for one (1 to 4 letters or digits, starting with a letter), then run: keel project prefix <P>`,
        );
      }
      prefix = dec.prefix;
      if (dec.kind === 'computed') {
        try {
          const kept = saveToStore(here.project, prefix);
          if (kept.note) console.log(chalk.gray(`  ${kept.note}`));
        } catch (e) {
          failExact(`This project has no unit prefix yet, and "${prefix}" is taken (${(e as Error).message}). Ask the user for one (1 to 4 letters or digits, starting with a letter), then run: keel project prefix <P>`);
        }
      }
      if (dec.kind !== 'have') keep(prefix, `This project's unit ids are ${prefix}-1, ${prefix}-2, … (change it: keel project prefix <P>).`);
    }
    // This Mac's unit folders (main checkout and worktrees), its branches and the
    // remote ones it knows (another Mac's units pushed), compared ignoring case.
    const names = [
      ...checkouts.flatMap((c) => unitFoldersIn(c).map((u) => u.id)),
      ...(git(root, 'branch', '--list', '--format=%(refname:short)') ?? '').split('\n').filter(Boolean),
      ...remoteBranchNames(git(root, 'branch', '-r', '--list', '--format=%(refname:short)') ?? ''),
    ];
    const localNext = highestNumber(prefix, names) + 1;
    let n = localNext;
    if (board) {
      const picked = pickUnitNumber(prefix, localNext, nextStoreUnit(here.project.id, localNext), () => storeCardUnits(here.project.id));
      n = picked.n;
      if (picked.note) console.log(chalk.gray(`  ${picked.note}`));
    }
    return `${prefix}-${n}`;
  };
  let id: string;
  let existing: ReturnType<typeof startedBefore> = null;
  const checkouts = checkoutsOf(root);
  if (args.id) {
    // A unit made before (its identifier in any case) keeps its own id; a new one is the given text as a slug, upper case.
    const known = findUnit(checkouts, { id: args.id });
    id = known ? known.identifier : slugify(args.id, 60).toUpperCase();
    if (!id) fail(`"${args.id}" is not a usable id (letters, digits and "-").`, 2);
    existing = startedBefore(id);
  } else {
    // The unit of the same title started before (any id, a slug from before prefixes too), else a new one.
    const same = findUnit(checkouts, { title });
    const legacy = same ? null : startedBefore(slugify(title));
    if (same || (legacy && legacy.state.unit.name === title)) {
      id = same ? same.identifier : legacy!.state.unit.identifier;
      existing = startedBefore(id);
    } else {
      id = newPrefixedId();
    }
  }

  console.log(chalk.bold(`\n${existing ? 'Resuming' : 'Starting'} ${id}: ${title}`));
  console.log(chalk.gray(`  project ${here.project.id}  ·  from ${source.kind}${source.ref ? ` (${source.ref})` : ''}`));

  // The agent, settled before anything is written or made.
  const unitApp = existing ? appOf(fs.readFileSync(existing.file, 'utf8')) : undefined;
  const locked = lockNote(args.app, unitApp);
  if (locked) fail(locked);
  const picked = pickAgent({ flag: args.app, ticket: unitApp, ...(args.app || existing ? {} : defaultsFor(root)), isTyped: true });
  const note = pickNote(picked);
  if (note) console.log(chalk.yellow(`  ${note}`));
  if (!isAgent(picked.id)) fail(`this unit runs in "${picked.id}", which this version of Keel doesn't know: keel update`);
  if (picked.id !== DEFAULT_AGENT && existing && isAutoOn(fs.readFileSync(existing.file, 'utf8'))) {
    const ready = autoReadyFor(picked.id, root);
    if (!ready.ok) fail(`${ready.reason} Or turn auto-mode off first (the AUTO switch on its card).`);
  }
  requireAgent(picked.id, !!existing);

  // 4. Its state. Starting a unit again is not a reset: phases, PRs and time
  // stay. A state that is already there is never written again from here: the
  // live copy is carried into the main checkout as the file it is, so nothing
  // the session wrote into it can be lost.
  ignoreLocally(root, here.commonDir);
  const outputPath = stateOf(id);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (!existing) {
    const state = freshUnitState({ identifier: id, name: title, description, source, username });
    fs.writeFileSync(outputPath, formatUnitYaml(state, path.join(SCRIPTS_DIR, schemaFile('unit', WORKFLOW_VERSION))), 'utf8');
  } else if (existing.file !== outputPath) {
    fs.copyFileSync(existing.file, outputPath);
  }
  setTicketApp(outputPath, picked.id);
  const workflowRelPath = path.relative(root, path.dirname(outputPath));
  console.log(chalk.cyan(`  Workflow: ./${workflowRelPath}/`));

  // 5. Its worktree and its session, from the project's main checkout.
  claimTicketDevice(id);
  await createWorktreeAndLaunchClaude(id.toLowerCase(), workflowRelPath, outputPath, undefined, { app: picked.id, agentArgs: args.agentArgs });
}

main().catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
