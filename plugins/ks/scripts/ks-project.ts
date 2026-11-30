/**
 * ks-project: the projects the KS plugins work in on this Mac.
 *
 *   ks-project add [--name <name>] [--id <id>] [--no-board] [--no-backup] [--yes]
 *   ks-project remove [<id>] [--yes]
 *   ks-project reid <old> <new>   this Mac's project <old> takes the id <new> (run by ks-flow's daemon)
 *   ks-project set <id> board|backup on|off   one switch of a project (the board's "Stop showing on this Mac")
 *   ks-project list [--json]
 *   ks-project show [--json]      the project this folder is in
 *   ks-project id | root          one value, for scripts
 *   ks-project profile [--json]   the project's profile (lib/profile.ts), if it has one
 *   ks-project profile --set <folder> | --unset [--yes]   give it one by hand, or take it away
 *   ks-project is                 exit 0 inside a project, 1 outside (no output)
 *
 * A folder becomes a project only through `add`, run by a person: it asks
 * before writing, and refuses without --yes when there is no terminal to ask on.
 * When ks-flow is set up, `add` first asks its store whether the repository is a
 * project already (same remote) and joins that id. `reid` and `set` ask nothing:
 * the daemon and the board run them without a terminal.
 * See lib/project.ts and docs/multi-project-design.md (sections 1 and 1a).
 */
import { Command } from 'commander';
import { createInterface } from 'readline';

import { loadEnv } from './lib/env.js';
import { findStoreProject } from './lib/flow-projects.js';
import { brokenProfiles, findProfile } from './lib/profile.js';
import { moveProjectLogs, renameSessionCache, timeLogDir } from './lib/time-log-files.js';
import {
  planAdd,
  planImportLegacy,
  planReid,
  planRemove,
  planSet,
  planSetProfile,
  readRegistry,
  registryPath,
  resolveProject,
  rootExists,
  writeRegistry,
  type ProjectEntry,
} from './lib/project.js';

const cwd = process.env.KS_ORIGINAL_DIR || process.cwd();

function fail(message: string, code = 2): never {
  console.error(`ks-project: ${message}`);
  process.exit(code);
}

/** Runs a command body; any error becomes one line on stderr and exit 2. */
function run(body: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(body)
    .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
}

async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    fail('this needs a yes from a person. Run it in a terminal, or pass --yes after they agreed.');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => rl.question(`${question} [y/N] `, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function save(registry: Parameters<typeof writeRegistry>[0]): void {
  try {
    writeRegistry(registry);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      fail(`cannot write ${registryPath()} from here (a sandboxed shell?). Run the command yourself in a terminal.`);
    }
    throw e;
  }
}

function describe(p: ProjectEntry): string {
  const lines = [
    `  id       ${p.id}`,
    `  name     ${p.name}`,
    ...p.roots.map((r, i) => `  ${i === 0 ? 'folder  ' : '        '} ${r}${rootExists(r) ? '' : '  (not on disk)'}`),
    `  remotes  ${p.remotes.length ? p.remotes.join(', ') : 'none: other Macs join with --id ' + p.id}`,
    `  board    ${p.board ? 'on' : 'off'}`,
    `  backup   ${p.backup ? 'on' : 'off'}`,
    ...(p.profile ? [`  profile  ${p.profile}`] : []),
  ];
  return lines.join('\n');
}

const program = new Command();
program.name('ks-project').description('The projects the KS plugins work in on this Mac');

program
  .command('add')
  .description('Make the repository this folder is in a project on this Mac')
  .option('--name <name>', 'what to call it (default: the folder name)')
  .option('--id <id>', "join the project that has this id on another Mac")
  .option('--no-board', 'keep it off the ks-flow board')
  .option('--no-backup', 'do not back its transcripts up to the bucket')
  .option('--yes', 'do not ask (only after a person agreed)')
  .option('--json', 'print the project as JSON')
  .action((o: { name?: string; id?: string; board: boolean; backup: boolean; yes?: boolean; json?: boolean }) =>
    run(async () => {
      // commander sets board/backup to true unless --no-… was given; pass a value
      // only when the flag was typed, so `add` on a known project keeps its switches.
      const typed = (flag: string) => process.argv.includes(flag);
      const switches = { board: typed('--no-board') ? false : undefined, backup: typed('--no-backup') ? false : undefined };
      let result = planAdd(cwd, { name: o.name, id: o.id, ...switches });
      // A new project on a Mac with ks-flow: the board's store may know it already
      // (another Mac added it). Join that id instead of making a second one.
      let storeNote = '';
      if (result.outcome === 'added' && o.id === undefined) {
        const found = findStoreProject(result.project.remotes);
        if (found.kind === 'row') {
          result = planAdd(cwd, { name: o.name ?? (found.name || undefined), id: found.id, ...switches });
          storeNote = `The board's store has this project already ("${found.name || found.id}"): joining it with its id ${found.id}.`;
        } else if (found.kind === 'unavailable') {
          storeNote =
            "The board's store could not be asked; the daemon realigns the id later (ks-project reid). " +
            `(${found.reason})`;
        }
      }
      const { outcome, project, root } = result;
      if (outcome === 'already') {
        save(result.registry);
        if (o.json) console.log(JSON.stringify(project, null, 2));
        else console.log(`Already a project on this Mac:\n${describe(project)}`);
        return;
      }
      if (!o.json) {
        console.log(
          outcome === 'joined'
            ? `${root} is another folder of a project this Mac already has:`
            : `${root} becomes a project on this Mac:`,
        );
        console.log(describe(project));
        console.log('');
        if (storeNote) {
          console.log(storeNote);
          console.log('');
        }
        console.log('From then on, in this folder and its worktrees:');
        console.log('  - the KS hooks run: a time log per unit of work and the session title;');
        console.log(
          project.board
            ? '  - its cards and session records go to the ks-flow board store set up on this Mac;'
            : '  - nothing goes to the ks-flow board;',
        );
        const bucket = process.env.GCS_BUCKET;
        console.log(
          project.backup
            ? `  - its session transcripts are backed up to ${bucket ? `the bucket ${bucket}` : 'the backup bucket, once one is set'}.`
            : '  - its session transcripts are not backed up.',
        );
        console.log('');
      }
      if (!(await confirm('Add it?', Boolean(o.yes)))) fail('not added.', 1);
      save(result.registry);
      if (o.json) console.log(JSON.stringify(project, null, 2));
      else {
        console.log(`Added. Undo with: ks-project remove${outcome === 'joined' ? '' : ' ' + project.id}`);
      }
    }),
  );

program
  .command('remove [id]')
  .description('Stop tracking a project on this Mac (default: the one this folder is in)')
  .option('--yes', 'do not ask (only after a person agreed)')
  .action((id: string | undefined, o: { yes?: boolean }) =>
    run(async () => {
      const result = planRemove(cwd, id);
      const what =
        result.outcome === 'project'
          ? `project ${result.project.id} (${result.project.name})`
          : `this folder from project ${result.project.id} (${result.project.name}); its other folders stay`;
      console.log(`Removes ${what} on this Mac. Cards and backups already stored are not touched.`);
      if (!(await confirm('Remove it?', Boolean(o.yes)))) fail('not removed.', 1);
      save(result.registry);
      console.log('Removed.');
    }),
  );

program
  .command('reid <old> <new>')
  .description("Give this Mac's project <old> the id <new> (the one the board's store has); ks-flow's daemon runs it")
  .action((oldId: string, newId: string) =>
    run(() => {
      const result = planReid(oldId, newId);
      if (result.outcome !== 'already') save(result.registry);
      // The time logs follow the id (also after an earlier run that stopped before this step).
      let logs = '';
      try {
        const moved = moveProjectLogs(timeLogDir(), oldId, newId);
        if (moved.how === 'renamed') logs = ` Its time logs moved to ${newId}/.`;
        else if (moved.how === 'merged') {
          logs = ` Its time logs were merged into ${newId}/ (${moved.moved.length} moved${moved.kept.length ? `, ${moved.kept.length} left in ${oldId}/ because ${newId}/ has that name` : ''}).`;
        }
        // Running sessions cache their project id: they follow too.
        const cached = renameSessionCache(timeLogDir(), oldId, newId);
        if (cached > 0) logs += ` ${cached} running session(s) now log under ${newId}.`;
      } catch (e) {
        console.error(`ks-project: the project is renamed, but its time logs could not be moved: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (result.outcome === 'renamed') console.log(`Project ${oldId} is now ${newId}.${logs}`);
      else if (result.outcome === 'merged') console.log(`Project ${oldId} was folded into ${newId} (same remotes): roots merged.${logs}`);
      else console.log(`Nothing to do: ${newId} is already a project on this Mac and ${oldId} is not.${logs}`);
    }),
  );

program
  .command('set <id> <switch> <value>')
  .description('Turn a switch of a project on or off: board or backup, on or off (no question asked)')
  .action((id: string, key: string, value: string) =>
    run(() => {
      const result = planSet(id, key, value);
      save(result.registry);
      console.log(`Project ${id}: board ${result.project.board ? 'on' : 'off'}, backup ${result.project.backup ? 'on' : 'off'}.`);
    }),
  );

program
  .command('import-legacy <folder>', { hidden: true })
  .description('Once per Mac: bring the checkout named by KS_PROJECT_ROOT_PATH onto the list (run by setup and the hooks)')
  .action((folder: string) =>
    run(() => {
      const result = planImportLegacy(folder);
      if (result.outcome === 'done') return;
      save(result.registry);
      if (result.outcome === 'imported' && result.project) {
        console.log(`${result.project.roots[result.project.roots.length - 1]} is now project ${result.project.id} on this Mac.`);
      }
    }),
  );

program
  .command('list')
  .description('Every project on this Mac')
  .option('--json', 'as JSON')
  .action((o: { json?: boolean }) =>
    run(() => {
      const projects = Object.values(readRegistry().projects);
      if (o.json) return console.log(JSON.stringify(projects, null, 2));
      if (projects.length === 0) return console.log('No projects on this Mac. Add one: run `ks-project add` in its folder.');
      console.log(projects.map(describe).join('\n\n'));
    }),
  );

function here() {
  return resolveProject(cwd);
}

program
  .command('show')
  .description('The project this folder is in')
  .option('--json', 'as JSON')
  .action((o: { json?: boolean }) =>
    run(() => {
      const r = here();
      if (!r) fail('this folder is not a project on this Mac. Add it: ks-project add', 1);
      if (o.json) return console.log(JSON.stringify({ ...r.project, root: r.root, commonDir: r.commonDir }, null, 2));
      console.log(describe(r.project));
    }),
  );

program
  .command('profile')
  .description("The profile of this folder's project: its own format, lint, worktree and deploy commands and rules")
  .option('--json', 'as JSON: {dir, file, profile}; {} when the project has none')
  .option('--set <folder>', 'use the profile.json in this folder (a folder outside the project)')
  .option('--unset', 'forget the folder given with --set')
  .option('--yes', 'do not ask (only after a person agreed)')
  .action((o: { json?: boolean; set?: string; unset?: boolean; yes?: boolean }) =>
    run(async () => {
      if (o.set !== undefined || o.unset) {
        const result = planSetProfile(cwd, o.unset ? null : (o.set as string));
        if (o.unset) console.log(`Project ${result.project.id} goes back to the profile found by its remotes, if any.`);
        else {
          console.log(`Project ${result.project.id} will use ${result.project.profile}/profile.json.`);
          console.log('The commands in that file are run by the KS hooks in this project (format, lint,');
          console.log('worktree setup, deploy), outside the sandbox. Use only a profile you wrote or read.');
        }
        if (!(await confirm('Save?', Boolean(o.yes)))) fail('not changed.', 1);
        save(result.registry);
        console.log('Saved.');
        return;
      }
      const r = here();
      if (!r) fail('this folder is not a project on this Mac. Add it: ks-project add', 1);
      const found = findProfile(r.project);
      if (o.json) return console.log(JSON.stringify(found ?? {}, null, 2));
      if (!found) {
        for (const problem of brokenProfiles(r.project)) console.error(`ks-project: ${problem}`);
        console.log(`Project ${r.project.id} has no profile: nothing of its own to run.`);
        console.log('A profile is a profile.json in a profile plugin that names one of its remotes:');
        console.log(`  ${r.project.remotes.length ? r.project.remotes.join(', ') : '(this project has no remote)'}`);
        console.log('or one in a folder of your own, outside the project:  ks-project profile --set <folder>');
        process.exit(1);
      }
      console.log(`${found.file}\n`);
      console.log(JSON.stringify(found.profile, null, 2));
    }),
  );

program
  .command('id')
  .description("This folder's project id")
  .action(() =>
    run(() => {
      const r = here();
      if (!r) process.exit(1);
      console.log(r.project.id);
    }),
  );

program
  .command('root')
  .description("This folder's main checkout")
  .action(() =>
    run(() => {
      const r = here();
      if (!r) process.exit(1);
      console.log(r.root);
    }),
  );

program
  .command('is')
  .description('Exit 0 inside a project, 1 outside')
  .action(() => run(() => process.exit(here() ? 0 : 1)));

// Only `add` shows a config value (the backup bucket); the rest never need the store.
if (process.argv[2] === 'add') loadEnv();
program.parseAsync(process.argv);
