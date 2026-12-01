/**
 * keel-project: the projects the Keel plugins work in on this Mac.
 *
 *   keel-project add [--name <name>] [--id <id>] [--prefix <P>] [--no-board] [--no-backup] [--yes]
 *   keel-project remove [<id>] [--yes]
 *   keel-project reid <old> <new>   this Mac's project <old> takes the id <new> (run by keel-board's daemon)
 *   keel-project set <id> board|backup on|off   one switch of a project (the board's "Stop showing on this Mac")
 *   keel-project prefix <P> [--project <id>] [--from-store]   the prefix of this project's unit ids (AGW-1, AGW-2, …);
 *                                             --from-store: the store has it already, only this Mac's list takes it
 *   keel-project list [--json]
 *   keel-project show [--json]      the project this folder is in
 *   keel-project id | root          one value, for scripts
 *   keel-project profile [--json]   the project's profile (lib/profile.ts), if it has one
 *   keel-project profile --set <folder> | --unset [--yes]   give it one by hand, or take it away
 *   keel-project is                 exit 0 inside a project, 1 outside (no output)
 *
 * A folder becomes a project only through `add`, run by a person: it asks
 * before writing, and refuses without --yes when there is no terminal to ask on.
 * When keel-board is set up, `add` first asks its store whether the repository is a
 * project already (same remote) and joins that id. `reid` and `set` ask nothing:
 * the daemon and the board run them without a terminal.
 * `add` also settles the project's unit prefix (lib/unit-prefix.ts): the rule's
 * choice when nothing clashes with another project or a ticket key, else it asks
 * (at a terminal; `--prefix` gives it; with no terminal the project is added
 * without one and `keel-project prefix` sets it later).
 * See lib/project.ts and docs/multi-project-design.md (sections 1 and 1a), and
 * docs/ks-flow-multi-project-spec.md (8.10).
 */
import { Command } from 'commander';
import { createInterface } from 'readline';

import { loadEnv } from './lib/env.js';
import { findStoreProject } from './lib/flow-projects.js';
import { askPrefix, askStore, clashFor, decidePrefix, saveToStore } from './lib/unit-prefix-io.js';
import { normalizePrefix, prefixConflict, prefixProblem } from './lib/unit-prefix.js';
import { brokenProfiles, findProfile } from './lib/profile.js';
import { moveProjectLogs, renameSessionCache, timeLogDir } from './lib/time-log-files.js';
import {
  planAdd,
  planImportLegacy,
  planReid,
  planRemove,
  expandStored,
  planSet,
  planSetPrefix,
  planSetProfile,
  readRegistry,
  registryPath,
  resolveProject,
  rootExists,
  writeRegistry,
  type ProjectEntry,
} from './lib/project.js';

const cwd = process.env.KEEL_ORIGINAL_DIR || process.cwd();

function fail(message: string, code = 2): never {
  console.error(`keel-project: ${message}`);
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
    p.unitPrefix ? `  prefix   ${p.unitPrefix}  (unit ids ${p.unitPrefix}-1, ${p.unitPrefix}-2, …)` : '  prefix   none yet (keel-start makes one, or: keel-project prefix <up to 4 letters or digits>)',
    ...(p.profile ? [`  profile  ${p.profile}`] : []),
  ];
  return lines.join('\n');
}

const program = new Command();
program.name('keel-project').description('The projects the Keel plugins work in on this Mac');

program
  .command('add')
  .description('Make the repository this folder is in a project on this Mac')
  .option('--name <name>', 'what to call it (default: the folder name)')
  .option('--id <id>', "join the project that has this id on another Mac")
  .option('--prefix <prefix>', 'the prefix of its unit ids (default: made from the repository name; asked when that clashes)')
  .option('--no-board', 'keep it off the keel-board board')
  .option('--no-backup', 'do not back its transcripts up to the bucket')
  .option('--yes', 'do not ask (only after a person agreed)')
  .option('--json', 'print the project as JSON')
  .action((o: { name?: string; id?: string; prefix?: string; board: boolean; backup: boolean; yes?: boolean; json?: boolean }) =>
    run(async () => {
      // commander sets board/backup to true unless --no-… was given; pass a value
      // only when the flag was typed, so `add` on a known project keeps its switches.
      const typed = (flag: string) => process.argv.includes(flag);
      const switches = { board: typed('--no-board') ? false : undefined, backup: typed('--no-backup') ? false : undefined };
      let result = planAdd(cwd, { name: o.name, id: o.id, ...switches });
      // A new project on a Mac with keel-board: the board's store may know it already
      // (another Mac added it). Join that id instead of making a second one.
      let storeNote = '';
      if (result.outcome === 'added' && o.id === undefined) {
        const found = findStoreProject(result.project.remotes);
        if (found.kind === 'row') {
          result = planAdd(cwd, { name: o.name ?? (found.name || undefined), id: found.id, ...switches });
          storeNote = `The board's store has this project already ("${found.name || found.id}"): joining it with its id ${found.id}.`;
        } else if (found.kind === 'unavailable') {
          storeNote =
            "The board's store could not be asked; the daemon realigns the id later (keel-project reid). " +
            `(${found.reason})`;
        }
      }
      const { outcome, project, root } = result;
      // The unit prefix: kept when nothing clashes, asked when something does.
      let prefixNote = '';
      let prefixToStore: string | null = null;
      if (outcome !== 'already' && !project.unitPrefix) {
        const store = askStore();
        if (store.note) prefixNote = store.note;
        const clash = () => clashFor(project, root, result.registry, store.rows);
        if (o.prefix !== undefined) {
          const given = normalizePrefix(o.prefix);
          const problem = prefixProblem(given) ?? prefixConflict(given, clash());
          if (problem) fail(`--prefix ${o.prefix}: ${problem}.`);
          project.unitPrefix = given;
          prefixToStore = given;
        } else {
          const dec = decidePrefix(project, root, result.registry, store.rows);
          if (dec.kind === 'store' || dec.kind === 'computed') {
            project.unitPrefix = dec.prefix;
            if (dec.kind === 'computed') prefixToStore = dec.prefix;
          } else if (dec.kind === 'conflict') {
            const taken = dec.computed ? `"${dec.computed}" is taken (${dec.reason})` : dec.reason;
            const why = `Unit ids are <PREFIX>-1, <PREFIX>-2, … This project's prefix cannot be made from its name: ${taken}.`;
            const chosen = process.stdin.isTTY && !o.json ? await askPrefix(why, clash) : null;
            if (chosen) {
              project.unitPrefix = chosen;
              prefixToStore = chosen;
            } else {
              prefixNote = `${prefixNote ? prefixNote + '\n' : ''}No unit prefix yet: ${taken}. Set one: keel-project prefix <up to 4 letters or digits>`;
            }
          }
        }
      } else if (o.prefix !== undefined && outcome === 'already') {
        fail(`this folder is already a project (${project.id}); to change its prefix: keel-project prefix ${o.prefix}`);
      }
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
        if (prefixNote) {
          console.log(prefixNote);
          console.log('');
        }
        console.log('From then on, in this folder and its worktrees:');
        console.log('  - the Keel hooks run: a time log per unit of work and the session title;');
        console.log(
          project.board
            ? '  - its cards and session records go to the keel-board board store set up on this Mac;'
            : '  - nothing goes to the keel-board board;',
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
      // The store checks the prefix across every Mac's projects before it is kept.
      if (prefixToStore) {
        let kept;
        try {
          kept = saveToStore(project, prefixToStore);
        } catch (e) {
          fail(`${(e as Error).message}. Nothing was added; choose another: keel-project add --prefix <up to 4 letters or digits>`);
        }
        if (kept.note && !o.json) console.log(kept.note);
      }
      save(result.registry);
      if (o.json) console.log(JSON.stringify(project, null, 2));
      else {
        console.log(`Added. Undo with: keel-project remove${outcome === 'joined' ? '' : ' ' + project.id}`);
      }
    }),
  );

program
  .command('prefix <prefix>')
  .description("Set the prefix of this project's unit ids (AGW → AGW-1, AGW-2, …); units already made keep their ids")
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .option('--from-store', "the board's store has this prefix for the project already (changed on another Mac): only this Mac's list takes it (keel-board's daemon runs it)")
  .action((raw: string, o: { project?: string; fromStore?: boolean }) =>
    run(() => {
      const prefix = normalizePrefix(raw);
      const problem = prefixProblem(prefix);
      if (problem) fail(`${problem}.`);
      const result = planSetPrefix(cwd, prefix, o.project);
      const { project } = result;
      if (o.fromStore) {
        // The store checked it against every Mac's projects when it was set; this Mac's list was checked by the plan.
        if (result.changed) save(result.registry);
        console.log(`Project ${project.id}: unit ids are ${prefix}-1, ${prefix}-2, … (the board's store's prefix).`);
        return;
      }
      // A clash with the board's projects and with this project's ticket keys; this Mac's list was checked by the plan.
      const store = askStore();
      if (store.note) console.log(store.note);
      const root = expandStored(project.roots.find((r) => rootExists(r)) ?? project.roots[0]);
      const clash = prefixConflict(prefix, clashFor(project, root, result.registry, store.rows));
      if (clash) fail(`${prefix} is taken (${clash}). Choose another.`);
      const kept = saveToStore(project, prefix);
      save(result.registry);
      console.log(`Project ${project.id}: unit ids are now ${prefix}-1, ${prefix}-2, … (units already made keep their ids).`);
      if (kept.note) console.log(kept.note);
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
  .description("Give this Mac's project <old> the id <new> (the one the board's store has); keel-board's daemon runs it")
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
        console.error(`keel-project: the project is renamed, but its time logs could not be moved: ${e instanceof Error ? e.message : String(e)}`);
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
  .description('Once per Mac: bring the checkout named by KEEL_PROJECT_ROOT_PATH onto the list (run by setup and the hooks)')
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
      if (projects.length === 0) return console.log('No projects on this Mac. Add one: run `keel-project add` in its folder.');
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
      if (!r) fail('this folder is not a project on this Mac. Add it: keel-project add', 1);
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
          console.log('The commands in that file are run by the Keel hooks in this project (format, lint,');
          console.log('worktree setup, deploy), outside the sandbox. Use only a profile you wrote or read.');
        }
        if (!(await confirm('Save?', Boolean(o.yes)))) fail('not changed.', 1);
        save(result.registry);
        console.log('Saved.');
        return;
      }
      const r = here();
      if (!r) fail('this folder is not a project on this Mac. Add it: keel-project add', 1);
      const found = findProfile(r.project);
      if (o.json) return console.log(JSON.stringify(found ?? {}, null, 2));
      if (!found) {
        for (const problem of brokenProfiles(r.project)) console.error(`keel-project: ${problem}`);
        console.log(`Project ${r.project.id} has no profile: nothing of its own to run.`);
        console.log('A profile is a profile.json in a profile plugin that names one of its remotes:');
        console.log(`  ${r.project.remotes.length ? r.project.remotes.join(', ') : '(this project has no remote)'}`);
        console.log('or one in a folder of your own, outside the project:  keel-project profile --set <folder>');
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
