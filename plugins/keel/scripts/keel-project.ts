/**
 * keel project: the projects the Keel plugins work in on this Mac.
 *
 *   keel project add [--name <name>] [--id <id>] [--prefix <P>] [--no-board] [--no-backup] [--yes]
 *   keel project remove [<id>] [--yes]
 *   keel project reid <old> <new>   this Mac's project <old> takes the id <new> (run by keel-board's daemon)
 *   keel project set <id> board|backup on|off   one switch of a project (the board's "Stop showing on this Mac")
 *   keel project prefix <P> [--project <id>] [--from-store]   the prefix of this project's unit ids (AGW-1, AGW-2, …);
 *                                             --from-store: the store has it already, only this Mac's list takes it
 *   keel project list [--json]
 *   keel project show [--json]      the project this folder is in
 *   keel project id | root          one value, for scripts
 *   keel project profile [--json]   the project's profile (lib/profile.ts), if it has one
 *   keel project profile --set <folder> | --unset [--yes]   give it one by hand, or take it away
 *   keel project profile show [--json]            the effective profile and its kind (new or legacy)
 *   keel project profile check [--json]           the entry's keelProfile against the checks, references resolved; exit 1 on problems
 *   keel project browser [<name>|none] [--browser <id>] [--sign-in]   the test profile browser tests use on this Mac (lib/test-profiles.ts)
 *   keel project profile import [--from <plugin folder>] [--dry-run]   the legacy profile.json as a keelProfile
 *   keel project profile set <dotted.path> <json value> | unset <dotted.path>   edit the keelProfile (refused when it brings a problem)
 *   keel project profile replace [--project <id>]   the whole keelProfile from the JSON object on stdin (refused when it brings a problem)
 *   keel project override set <key> <value> | unset <key> | list [--json]   this Mac's own values:
 *                                             worktree.dir, knowledge.path, plugins.<plugin>.<key…>
 *   keel project plugins [list|add <owner/repo>|add <plugin>@<marketplace>|remove <plugin>|updates <plugin> on|off|seed] [--json]   the shared plugin
 *                                             list, settings.keelPlugins (docs/app-neutral-setup-plan.md)
 *   keel project sync-write         INTERNAL (keel-board's daemon): JSON on stdin {id, keelProfile?,
 *                                             keelProfileUpdatedAt?, keelProfileUpdatedBy?, settings?,
 *                                             expectKeelProfile?} merged into that entry; prints the entry.
 *                                             Does not check the profile. expectKeelProfile (object or null =
 *                                             "absent"): written only while the entry's keelProfile is still
 *                                             that; else nothing is written, exit 3 "stale".
 *   keel project is                 exit 0 inside a project, 1 outside (no output)
 *   (profile and override commands take --project <id> instead of the current folder's project.)
 *
 * Every write takes the list's lock and writes only what it changes (lib/project.ts,
 * docs/project-layers-contract.md, section 1). A list that is not valid JSON is read from
 * keel-board's last good copy and is never written over.
 *
 * A folder becomes a project only through `add`, run by a person: it asks
 * before writing, and refuses without --yes when there is no terminal to ask on.
 * When keel-board is set up, `add` first asks its store whether the repository is a
 * project already (same remote) and joins that id. `reid` and `set` ask nothing:
 * the daemon and the board run them without a terminal.
 * `add` also settles the project's unit prefix (lib/unit-prefix.ts): the rule's
 * choice when nothing clashes with another project or a ticket key, else it asks
 * (at a terminal; `--prefix` gives it; with no terminal the project is added
 * without one and `keel project prefix` sets it later).
 * See lib/project.ts and docs/multi-project-design.md (sections 1 and 1a), and
 * docs/ks-flow-multi-project-spec.md (8.10).
 */
import { Command } from 'commander';
import { spawnSync } from 'child_process';
import { readFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';
import { isDeepStrictEqual } from 'util';

import { loadEnv } from './lib/env.js';
import { findStoreProject } from './lib/flow-projects.js';
import { askPrefix, askStore, clashFor, decidePrefix, saveToStore } from './lib/unit-prefix-io.js';
import { normalizePrefix, prefixConflict, prefixProblem } from './lib/unit-prefix.js';
import { checkProfile } from './lib/profile-check.js';
import { checkOverrideKey, convertLegacyProfile, parseReplace, parseSyncWrite, parseValue, setAt, unsetAt } from './lib/profile-edit.js';
import { appsPresent } from './lib/apps.mjs';
import { AGENTS, DEFAULT_AGENT, agentName, badAgent, isAgent } from './lib/agents.mjs';
import { brokenProfiles, findProfile, legacyProfile, profileFileProblem } from './lib/profile.js';
import { moveProjectLogs, renameSessionCache, timeLogDir } from './lib/time-log-files.js';
import { KEEL_MARKET, KEY_RE, dependsOnKeel, keyProblem, neededBy, seedFromClaude, type Seed, withDependencies, withPlugin, withoutPlugin } from './lib/plugin-list-edit.js';
import { BROWSERS, TEST_PROFILE_KEY, browsersHere, createProfile, isProfileName, openSignIn, testProfiles, type TestProfile } from './lib/test-profiles.js';
import { marketplacesDir } from './lib/keel-home.mjs';
import { cloneUrl, repoKey, sourceFromText } from './lib/market-source.mjs';
import { externalPlugins } from './lib/external.js';
import { readRepo } from './lib/external-repo.js';
import { OPTIONAL_PLUGINS, optionalPlugin, stepLines, withSource, withoutSource } from './lib/optional-plugins.js';
import { setupDone } from './lib/setup-done.js';
import { livePluginRoot, pluginsOn } from './lib/plugin-refs.js';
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
  readRegistryDetailed,
  registryPath,
  resolveProject,
  rootExists,
  updateProject,
  writeRegistry,
  type KeelProfile,
  type ProjectEntry,
} from './lib/project.js';

const cwd = process.env.KEEL_ORIGINAL_DIR || process.cwd();

function fail(message: string, code = 2): never {
  console.error(`keel project: ${message}`);
  process.exit(code);
}

/** An edit that was refused: the problems, one per line (exit 1). Thrown, never exited from, so a lock is let go. */
class ProblemsError extends Error {
  constructor(
    readonly heading: string,
    readonly problems: string[],
  ) {
    super(`${heading}\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

/** The entry changed between what the caller looked at and the lock: nothing was written (exit 3). */
class StaleError extends Error {
  constructor(what: string) {
    super(`stale: ${what}; nothing was written`);
  }
}

/**
 * Writes `next` as the keelProfile of project `id` under the lock, only when the entry's keelProfile is still `seen`: what
 * the caller checked (references resolved, which spawns `keel root` and so is never done under the lock). A project removed
 * meanwhile, or one whose profile another writer changed, is stale (exit 3).
 */
function writeChecked(id: string, seen: unknown, next: KeelProfile): void {
  updateProject(id, (e) => {
    if (!isDeepStrictEqual(e.keelProfile ?? null, seen ?? null)) throw new StaleError(`the keelProfile of ${id} changed while it was being checked`);
    e.keelProfile = next;
  });
}

/** Runs a command body; any error becomes one line on stderr and exit 2 (a refused edit: its problems, exit 1; a stale one, exit 3). */
function run(body: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(body)
    .catch((e: unknown) => {
      if (e instanceof ProblemsError) {
        console.error(`keel project: ${e.message}`);
        process.exit(1);
      }
      if (e instanceof StaleError) {
        console.error(`keel project: ${e.message}`);
        process.exit(3);
      }
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') {
        fail(`cannot write ${registryPath()} from here (a sandboxed shell?). Run the command yourself in a terminal.`);
      }
      fail(e instanceof Error ? e.message : String(e));
    });
}

/** A project list that does not parse: say so once, and which copy is being read instead. */
function noteBrokenList(): void {
  try {
    const r = readRegistryDetailed();
    if (r.source === 'last-good') console.error(`keel project: ${r.problem}; reading keel-board's last good copy (${r.lastGood}) until it is fixed.`);
  } catch {
    // the command itself reports it
  }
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
    const dropped = writeRegistry(registry);
    if (dropped.length > 0) fail(`stale: project ${dropped.join(', ')} was removed by another writer while this ran; your change to it was not written.`, 3);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      fail(`cannot write ${registryPath()} from here (a sandboxed shell?). Run the command yourself in a terminal.`);
    }
    throw e;
  }
}

/** The test profile keel-browser uses for the project on this Mac: its name, or '' for none. */
function chosenTestProfile(p: ProjectEntry): string {
  const v = isObject(p.overrides) ? p.overrides[TEST_PROFILE_KEY] : undefined;
  return typeof v === 'string' ? v : '';
}

function describe(p: ProjectEntry): string {
  const lines = [
    `  id       ${p.id}`,
    `  name     ${p.name}`,
    ...p.roots.map((r, i) => `  ${i === 0 ? 'folder  ' : '        '} ${r}${rootExists(r) ? '' : '  (not on disk)'}`),
    `  remotes  ${p.remotes.length ? p.remotes.join(', ') : 'none: other Macs join with --id ' + p.id}`,
    `  board    ${p.board ? 'on' : 'off'}`,
    `  backup   ${p.backup ? 'on' : 'off'}`,
    p.unitPrefix ? `  prefix   ${p.unitPrefix}  (unit ids ${p.unitPrefix}-1, ${p.unitPrefix}-2, …)` : '  prefix   none yet (keel start makes one, or: keel project prefix <up to 4 letters or digits>)',
    ...(p.profile ? [`  profile  ${p.profile}`] : []),
    ...(p.keelProfile ? [`  profile  keelProfile in the list${p.keelProfileUpdatedAt ? ` (updated ${p.keelProfileUpdatedAt})` : ''}`] : []),
    ...(chosenTestProfile(p) ? [`  browser  tests use the test profile "${chosenTestProfile(p)}" (this Mac only)`] : []),
    ...(p.overrides && Object.keys(p.overrides).length ? [`  overrides ${Object.keys(p.overrides).join(', ')}`] : []),
  ];
  return lines.join('\n');
}

/** Reading plugins' manifests from their folders on this Mac, as the project at `root` finds them. */
function manifestsOf(root: string): { manifestOf: (key: string) => unknown; isTracked: (key: string) => boolean } {
  /** A plugin's manifest; null when it isn't here. */
  const manifestOf = (key: string): unknown => {
    const dir = livePluginRoot(key.replace(/@.*$/, ''), root);
    if (!dir) return null;
    try {
      return JSON.parse(readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8'));
    } catch {
      return null;
    }
  };
  return { manifestOf, isTracked: (key) => key.endsWith(`@${KEEL_MARKET}`) || dependsOnKeel(manifestOf(key)) };
}

/** What a project's shared plugin list starts as: the Keel plugins Claude Code has on in the checkout at `root`, with what they need. */
function firstList(root: string): Seed & { added: string[] } {
  const { manifestOf, isTracked } = manifestsOf(root);
  const seed = seedFromClaude(root, { pluginRoot: (name) => livePluginRoot(name, root) });
  const closed = withDependencies(seed.plugins, manifestOf, isTracked);
  return { ...seed, plugins: closed.list, added: closed.added };
}

const program = new Command();
program.name('keel-project').description('The projects the Keel plugins work in on this Mac').enablePositionalOptions();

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
      let storeAsked = true;
      if (result.outcome === 'added' && o.id === undefined) {
        const found = findStoreProject(result.project.remotes);
        if (found.kind === 'row') {
          result = planAdd(cwd, { name: o.name ?? (found.name || undefined), id: found.id, ...switches });
          storeNote = `The board's store has this project already ("${found.name || found.id}"): joining it with its id ${found.id}.`;
        } else if (found.kind === 'unavailable') {
          storeAsked = false;
          storeNote =
            "The board's store could not be asked; the daemon realigns the id later (keel project reid). " +
            `(${found.reason})`;
        }
      }
      const { outcome, project, root } = result;
      // A project's plugin list decides what is on in it, so a new one starts with what Claude Code has on here.
      // Not for a project another Mac may have a list for: that one arrives through the board's store.
      const isNew = outcome === 'added' && o.id === undefined && !storeNote;
      const settings = isObject(project.settings) ? project.settings : {};
      const first = isNew && !Array.isArray(settings.keelPlugins) ? firstList(root) : null;
      if (first?.plugins.length) {
        project.settings = { ...settings, keelPlugins: first.plugins, ...(Object.keys(first.marketplaces).length ? { keelMarketplaces: first.marketplaces } : {}) };
      }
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
              prefixNote = `${prefixNote ? prefixNote + '\n' : ''}No unit prefix yet: ${taken}. Set one: keel project prefix <up to 4 letters or digits>`;
            }
          }
        }
      } else if (o.prefix !== undefined && outcome === 'already') {
        fail(`this folder is already a project (${project.id}); to change its prefix: keel project prefix ${o.prefix}`);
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
        if (first) {
          console.log(`  - these Keel plugins are on, beside keel (its shared plugin list): ${first.plugins.length ? first.plugins.join(', ') : 'none yet (keel project plugins add <plugin>@keel)'};`);
          for (const s of first.skipped) console.log(`      left out: ${s.key}: ${s.why}`);
        } else if (!Array.isArray(settings.keelPlugins)) {
          console.log(
            outcome === 'joined'
              ? '  - only keel is on: this project has no shared plugin list yet (keel project plugins seed);'
              : storeAsked
              ? "  - the plugins of its shared list are on, once keel-board has brought the list to this Mac;"
              : "  - only keel is on, until its shared list arrives through the board (new to the board too: keel project plugins seed);",
          );
        }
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
          fail(`${(e as Error).message}. Nothing was added; choose another: keel project add --prefix <up to 4 letters or digits>`);
        }
        if (kept.note && !o.json) console.log(kept.note);
      }
      save(result.registry);
      if (o.json) console.log(JSON.stringify(project, null, 2));
      else {
        console.log(`Added. Undo with: keel project remove${outcome === 'joined' ? '' : ' ' + project.id}`);
        if (first?.plugins.length) console.log('Its plugin list still has to be applied on this Mac: keel setup sync (keel-board does it by itself, within a minute).');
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
        console.error(`keel project: the project is renamed, but its time logs could not be moved: ${e instanceof Error ? e.message : String(e)}`);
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
      noteBrokenList();
      const projects = Object.values(readRegistry().projects);
      if (o.json) return console.log(JSON.stringify(projects, null, 2));
      if (projects.length === 0) return console.log('No projects on this Mac. Add one: run `keel project add` in its folder.');
      console.log(projects.map(describe).join('\n\n'));
    }),
  );

function here() {
  return resolveProject(cwd);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The project a profile or override command is about: `--project <id>`, else the one this folder is in; with its main checkout (the first folder on disk for an id). */
function target(id?: string): { project: ProjectEntry; root: string } {
  if (id === undefined) {
    const r = here();
    if (!r) fail('this folder is not a project on this Mac. Add it: keel project add (or name one: --project <id>)', 1);
    return { project: r.project, root: r.root };
  }
  const project = readRegistry().projects[id];
  if (!project) fail(`No project ${id} on this Mac.`, 1);
  const stored = project.roots.find((r) => rootExists(r)) ?? project.roots[0];
  if (!stored) fail(`Project ${id} has no folder on this Mac.`, 1);
  const abs = expandStored(stored);
  let root = abs;
  try {
    root = realpathSync(abs);
  } catch {
    // not on disk: references cannot resolve, and say so
  }
  return { project, root };
}

/** The checks of a profile of the new shape, with its references resolved against the project at `root`. */
const checkAt = (profile: unknown, root: string): string[] => checkProfile(profile, { root, resolveRefs: true });

program
  .command('show')
  .description('The project this folder is in')
  .option('--json', 'as JSON')
  .action((o: { json?: boolean }) =>
    run(() => {
      const r = here();
      if (!r) fail('this folder is not a project on this Mac. Add it: keel project add', 1);
      if (o.json) return console.log(JSON.stringify({ ...r.project, root: r.root, commonDir: r.commonDir }, null, 2));
      console.log(describe(r.project));
    }),
  );

const profileCmd = program
  .command('profile')
  .enablePositionalOptions()
  .description("The profile of this folder's project: its own format, lint, worktree and deploy commands and rules")
  .option('--json', 'as JSON: {dir, file, profile, kind: "legacy"} or {kind: "new", profile}; {} when the project has none')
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
      if (!r) fail('this folder is not a project on this Mac. Add it: keel project add', 1);
      const found = findProfile(r.project);
      if (o.json) {
        // legacy: {kind, dir, file, profile} (the readers of before read dir, file and profile); new: {kind, profile}
        const out = !found
          ? {}
          : found.kind === 'new'
            ? { kind: found.kind, profile: found.profile }
            : { dir: found.dir, file: found.file, profile: found.profile, kind: found.kind };
        return console.log(JSON.stringify(out, null, 2));
      }
      if (!found) {
        for (const problem of brokenProfiles(r.project)) console.error(`keel project: ${problem}`);
        console.log(`Project ${r.project.id} has no profile: nothing of its own to run.`);
        console.log('A profile is a profile.json in a profile plugin that names one of its remotes:');
        console.log(`  ${r.project.remotes.length ? r.project.remotes.join(', ') : '(this project has no remote)'}`);
        console.log('or one in a folder of your own, outside the project:  keel project profile --set <folder>');
        process.exit(1);
      }
      console.log(`${found.kind === 'new' ? `${registryPath()} (keelProfile of ${r.project.id})` : found.file}\n`);
      console.log(JSON.stringify(found.profile, null, 2));
    }),
  );

profileCmd
  .command('show')
  .description("The effective profile (this Mac's overrides on top) and its kind: new (keelProfile in the list) or legacy (a plugin's profile.json)")
  .option('--json', 'as JSON: {kind, profile} (a legacy one also dir and file); {} when the project has none')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((o: { json?: boolean; project?: string }) =>
    run(() => {
      noteBrokenList();
      const { project } = target(o.project);
      const found = findProfile(project);
      if (!found) {
        if (o.json) return console.log('{}');
        console.log(`Project ${project.id} has no profile.`);
        process.exit(1);
      }
      if (o.json) {
        return console.log(
          JSON.stringify(found.kind === 'new' ? { kind: found.kind, profile: found.profile } : { kind: found.kind, dir: found.dir, file: found.file, profile: found.profile }, null, 2),
        );
      }
      console.log(`${found.kind}: ${found.kind === 'new' ? `keelProfile of ${project.id} in ${registryPath()}` : found.file}\n`);
      console.log(JSON.stringify(found.profile, null, 2));
    }),
  );

profileCmd
  .command('check')
  .description("Check the entry's keelProfile (its shape and that every reference resolves on this Mac); exit 1 on problems")
  .option('--json', 'as JSON: {ok, problems}')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((o: { json?: boolean; project?: string }) =>
    run(() => {
      noteBrokenList();
      const { project, root } = target(o.project);
      if (project.keelProfile === undefined) {
        if (o.json) return console.log(JSON.stringify({ ok: true, problems: [] }));
        return console.log(`Project ${project.id} has no keelProfile: nothing to check.`);
      }
      const problems = checkAt(project.keelProfile, root);
      if (o.json) console.log(JSON.stringify({ ok: problems.length === 0, problems }, null, 2));
      else if (problems.length === 0) console.log(`The keelProfile of ${project.id} is good.`);
      else for (const p of problems) console.log(p);
      if (problems.length > 0) process.exit(1);
    }),
  );

profileCmd
  .command('import')
  .description("Turn this project's legacy profile.json into its keelProfile (the new shape); refuses until every reference resolves")
  .option('--from <folder>', "the profile plugin's folder (default: the one found for the project the old way)")
  .option('--dry-run', 'print the keelProfile that would be written, and write nothing')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((o: { from?: string; dryRun?: boolean; project?: string }) =>
    run(() => {
      const { project, root } = target(o.project);
      if (isObject(project.keelProfile)) fail(`project ${project.id} has a keelProfile already; nothing to import.`, 1);
      let dir: string;
      if (o.from !== undefined) {
        try {
          dir = realpathSync(path.resolve(cwd, expandStored(o.from)));
        } catch {
          fail(`${o.from} is not a folder.`, 1);
        }
      } else {
        const found = legacyProfile(project);
        if (!found?.dir) fail(`project ${project.id} has no legacy profile.json to import (name its folder with --from).`, 1);
        dir = found.dir;
      }
      // Like the lookup: never a profile from inside the project itself.
      const inside = (p: string) => p === root || p.startsWith(root + path.sep);
      if (inside(dir)) fail('a profile cannot be read from inside the project itself.', 1);
      const file = path.join(dir, 'profile.json');
      const broken = profileFileProblem(file);
      if (broken) fail(broken, 1);
      const result = convertLegacyProfile(JSON.parse(readFileSync(file, 'utf8')) as unknown, dir, root);
      if (o.dryRun) {
        console.log(JSON.stringify(result.profile, null, 2));
        if (result.problems.length > 0) {
          console.error(`keel project: ${file} cannot be imported yet:\n${result.problems.map((p) => `  - ${p}`).join('\n')}`);
          process.exit(1);
        }
        return;
      }
      if (result.problems.length > 0) throw new ProblemsError(`${file} cannot be imported yet; nothing was written:`, result.problems);
      updateProject(project.id, (e) => {
        if (isObject(e.keelProfile)) throw new Error(`project ${project.id} got a keelProfile while this ran; nothing was written.`);
        e.keelProfile = result.profile;
      });
      console.log(`Imported ${file} as the keelProfile of ${project.id} (references into plugin ${result.plugin}). The profile.json is not changed.`);
    }),
  );

profileCmd
  .command('set <path> <value>')
  .description('Set a field of the keelProfile: a dotted path (worktree.dir, sources.0.start) and a JSON value (text that is not JSON is taken as a string); refused when the result has any problem')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((dotted: string, value: string, o: { project?: string }) =>
    run(() => {
      const { project, root } = target(o.project);
      const parsed = parseValue(value);
      // Checked before the lock is taken (resolving a reference starts `keel root`); the write then fails as stale if the entry changed meanwhile.
      const seen = structuredClone(project.keelProfile);
      if (seen !== undefined && !isObject(seen)) throw new Error(`the keelProfile of ${project.id} is not an object; fix it by hand in ${registryPath()}.`);
      // A project still on a profile.json would silently switch shape (and lose its rules and setup): import first.
      if (seen === undefined && legacyProfile(project)) {
        throw new Error(`project ${project.id} still uses a profile.json; a first field would switch it to the new shape and drop what that file holds. Run: keel project profile import`);
      }
      const after = setAt((seen ?? {}) as KeelProfile, dotted, parsed);
      const problems = checkAt(after, root);
      if (problems.length > 0) throw new ProblemsError(`${dotted} = ${JSON.stringify(parsed)}: the profile would fail its checks; nothing was written:`, problems);
      writeChecked(project.id, seen, after);
      console.log(`${dotted} is set in the keelProfile of ${project.id}.`);
    }),
  );

profileCmd
  .command('unset <path>')
  .description('Remove a field of the keelProfile (a dotted path); refused when it brings a problem')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((dotted: string, o: { project?: string }) =>
    run(() => {
      const { project, root } = target(o.project);
      const seen = structuredClone(project.keelProfile);
      if (!isObject(seen)) throw new Error(`project ${project.id} has no keelProfile.`);
      const res = unsetAt(seen as KeelProfile, dotted);
      const removed = res.removed;
      if (removed) {
        // Checked before the lock (see `profile set`).
        const problems = checkAt(res.profile, root);
        if (problems.length > 0) throw new ProblemsError(`without ${dotted} the profile would fail its checks; nothing was written:`, problems);
        writeChecked(project.id, seen, res.profile);
      }
      console.log(removed ? `${dotted} is removed from the keelProfile of ${project.id}.` : `${dotted} is not set in the keelProfile of ${project.id}; nothing to do.`);
    }),
  );

profileCmd
  .command('replace')
  .description('Replace the whole keelProfile with the JSON object read on stdin; refused (exit 1, problems listed) when it fails the checks, references resolved; a project still on a profile.json is sent to import')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((o: { project?: string }) =>
    run(() => {
      const { project, root } = target(o.project);
      const next = parseReplace(readFileSync(0, 'utf8'));
      const seen = structuredClone(project.keelProfile);
      if (seen === undefined && legacyProfile(project)) {
        throw new Error(`project ${project.id} still uses a profile.json; replacing would switch it to the new shape and drop what that file holds. Run: keel project profile import`);
      }
      // Checked before the lock (see `profile set`).
      const problems = checkAt(next, root);
      if (problems.length > 0) throw new ProblemsError('the profile would fail its checks; nothing was written:', problems);
      writeChecked(project.id, seen, next);
      console.log(`The keelProfile of ${project.id} is replaced.`);
    }),
  );

program
  .command('agent [agent]')
  .description(`The agent (AI app) new work starts in: ${AGENTS.map((a) => a.id).join(' or ')}. For the project on every Mac, or with --this-mac for this one only; without a value, what is set`)
  .option('--this-mac', "this Mac's own choice, which wins over the project's (`default` removes it)")
  .option('--json', 'what is set, as JSON')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((value: string | undefined, o: { thisMac?: boolean; json?: boolean; project?: string }) =>
    run(() => {
      const { project } = target(o.project);
      if (value === undefined) {
        const mac = isObject(project.overrides) ? project.overrides.agent : undefined;
        const shared = isObject(project.settings) ? (project.settings.agent as string | undefined) : undefined;
        if (o.json) return console.log(JSON.stringify({ project: shared ?? null, mac: mac ?? null, agents: AGENTS }, null, 2));
        console.log(`The project ${project.id}: ${shared ? agentName(shared) : `not set (${agentName(DEFAULT_AGENT)})`}. This Mac: ${mac ? agentName(mac) : 'the same'}.`);
        return;
      }
      const unset = value === 'default';
      if (!unset && !isAgent(value)) fail(`${badAgent(value)}, or default`, 1);
      const key = o.thisMac ? 'overrides' : 'settings';
      updateProject(project.id, (e) => {
        const next: Record<string, unknown> = { ...(isObject(e[key]) ? e[key] : {}) };
        if (unset) delete next.agent;
        else next.agent = value;
        if (o.thisMac && Object.keys(next).length === 0) delete e.overrides;
        else Object.assign(e, { [key]: next });
      });
      const what = o.thisMac ? `on this Mac, for ${project.id}` : `for ${project.id}, on every Mac that shares its board`;
      console.log(unset ? `The default agent is not set any more ${what}.` : `New work starts in ${agentName(value)} ${what}. Another one for one ticket: keel start … --app <agent>.`);
    }),
  );

program
  .command('browser [profile]')
  .description(
    'Browser tests (keel-browser) signed in: the test profile this project uses on this Mac. A new name makes one and opens it, for you to sign in once; `none` for a clean browser. Without a value, the profiles and the choice',
  )
  .option('--browser <id>', `a new profile's browser: ${BROWSERS.map((b) => b.id).join(', ')} (default: the first of them here)`)
  .option('--sign-in', "open the profile's window again, to sign in")
  .option('--json', 'the choice, the profiles and the browsers here, as JSON')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((value: string | undefined, o: { browser?: string; signIn?: boolean; json?: boolean; project?: string }) =>
    run(() => {
      const { project, root } = target(o.project);
      const list = testProfiles();
      const here = browsersHere();
      const chosen = chosenTestProfile(project);
      const openWindow = (p: TestProfile): void => {
        const problem = openSignIn(p);
        if (problem) fail(problem, 1);
        console.log(`${p.browser} opens on the test profile "${p.name}". Sign in there to the sites the tests need, not to the browser itself (no sync), then quit it with Cmd-Q: tests can't use the profile while it is open.`);
      };
      if (value === undefined && o.signIn) {
        const p = list.find((x) => x.name === chosen);
        if (!p) return fail('no test profile is chosen for this project: keel project browser <name>', 1);
        return openWindow(p);
      }
      if (value === undefined) {
        const isOn = pluginsOn(root).some((p) => p.replace(/@.*$/, '') === 'keel-browser');
        if (o.json) return console.log(JSON.stringify({ project: project.id, chosen: chosen || null, isOn, profiles: list, browsers: here }, null, 2));
        const gone = chosen !== '' && !list.some((p) => p.name === chosen) ? ', which is not here any more: a clean browser is used' : '';
        console.log(`Browser tests in ${project.id} on this Mac: ${chosen ? `the test profile "${chosen}"${gone}` : 'a clean browser, signed in nowhere'}.`);
        if (!isOn) console.log('keel-browser is not on for this project: keel project plugins add keel-browser@keel');
        if (list.length) console.log('\nTest profiles on this Mac:');
        for (const p of list) console.log(`  ${p.name === chosen ? '✓' : ' '} ${p.name.padEnd(16)} ${p.browser || '(no browser noted: choose it once more)'}`);
        console.log(`\nChoose one, or make one: keel project browser <name> [--browser ${here.map((b) => b.id).join('|') || BROWSERS[0].id}]`);
        console.log('Sign in again: keel project browser --sign-in   None: keel project browser none');
        return;
      }
      const isNone = value === 'none';
      if (!isNone && !isProfileName(value)) fail(`"${value}" can't be a test profile's name: lowercase letters, digits and dashes, e.g. personal`, 1);
      let profile = list.find((p) => p.name === value);
      const isNew = !isNone && !profile;
      const browser = o.browser ? BROWSERS.find((b) => b.id === o.browser) : here[0];
      if (!isNone && o.browser && !browser) fail(`--browser is one of: ${BROWSERS.map((b) => b.id).join(', ')}`, 1);
      if (profile?.browser && o.browser && profile.browser !== browser?.app) fail(`the test profile "${value}" is ${profile.browser}'s. Make another one, with another name`, 1);
      if (!isNone && !profile?.browser) {
        if (!browser || !here.includes(browser)) return fail(browser ? `${browser.app} isn't installed on this Mac` : `none of these browsers is on this Mac: ${BROWSERS.map((b) => b.app).join(', ')}`, 1);
        profile = createProfile(value, browser);
      }
      updateProject(project.id, (e) => {
        const next: Record<string, unknown> = { ...(isObject(e.overrides) ? e.overrides : {}) };
        if (isNone) delete next[TEST_PROFILE_KEY];
        else next[TEST_PROFILE_KEY] = value;
        if (Object.keys(next).length === 0) delete e.overrides;
        else Object.assign(e, { overrides: next });
      });
      if (!profile) return console.log(`Browser tests in ${project.id} use a clean browser on this Mac, from the next session.`);
      console.log(`Browser tests in ${project.id} use the test profile "${profile.name}" (${profile.browser}) on this Mac, from the next session.`);
      if (isNew) console.log('An agent testing there can use every account you sign in to in it, mail included.');
      if (isNew || o.signIn) openWindow(profile);
    }),
  );

program
  .command('plugins [action] [plugin] [value]')
  .description(
    "The project's shared plugins (synced to every Mac and app): list (default), add <owner/repo or git URL> [--plugin <name>] or <plugin>@<marketplace> [--from <owner/repo or git URL>], remove <plugin>, updates <plugin> on|off (a plugin that isn't Keel's: whether every Mac updates it), seed (start Keel's list from Claude Code's switches here; only when there is none)",
  )
  .option('--json', 'the list, as JSON')
  .option('--plugin <name>', 'add <owner/repo>: which one, when the repository has several')
  .option('--from <source>', 'add: where the plugin\'s marketplace comes from (a git URL or owner/repo), when the list does not name it yet')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((action: string | undefined, plugin: string | undefined, value: string | undefined, o: { json?: boolean; project?: string; from?: string; plugin?: string }) =>
    run(() => {
      const { project, root } = target(o.project);
      const settings = isObject(project.settings) ? project.settings : {};
      let list = Array.isArray(settings.keelPlugins) ? (settings.keelPlugins as unknown[]).filter((x): x is string => typeof x === 'string') : null;
      const markets = isObject(settings.keelMarketplaces) ? settings.keelMarketplaces : {};
      const { manifestOf, isTracked } = manifestsOf(root);
      /** Tracked plugins Claude Code switches on in this checkout now. */
      const trackedOnHere = (dir: string): string[] => {
        const on = new Set<string>();
        for (const f of ['settings.json', 'settings.local.json']) {
          try {
            const ep = JSON.parse(readFileSync(path.join(dir, '.claude', f), 'utf8'))?.enabledPlugins;
            if (isObject(ep)) for (const [k, v] of Object.entries(ep)) if (v === true) on.add(k); else on.delete(k);
          } catch {
            /* no file */
          }
        }
        return [...on].filter((k) => !/^(keel|keel-master)@/.test(k) && isTracked(k)).sort();
      };
      /** `off`: the plugin a person takes off now. Kept in settings.keelPluginsOff, so keel-board never puts it back by itself (keel-messaging); adding it clears that. */
      const write = (next: string[], addMarkets: Record<string, unknown> = {}, off?: string, profile?: (now: unknown) => KeelProfile | null) =>
        updateProject(project.id, (e) => {
          const changed = profile?.(e.keelProfile);
          if (changed) e.keelProfile = changed;
          const st: Record<string, unknown> = { ...(isObject(e.settings) ? e.settings : {}) };
          st.keelPlugins = next;
          const was = Array.isArray(st.keelPluginsOff) ? st.keelPluginsOff.filter((x): x is string => typeof x === 'string') : null;
          // An empty list, not a missing key: a key taken out comes back from the store.
          if (was || off) st.keelPluginsOff = [...new Set([...(was ?? []), ...(off ? [off] : [])])].filter((k) => !next.includes(k)).sort();
          const m = { ...(isObject(st.keelMarketplaces) ? st.keelMarketplaces : {}), ...addMarkets };
          const used = new Set(next.map((k) => k.replace(/^[^@]*@/, '')));
          for (const k of Object.keys(m)) if (!used.has(k)) delete m[k];
          if (Object.keys(m).length) st.keelMarketplaces = m;
          else delete st.keelMarketplaces;
          e.settings = st;
        });
      /** The plugins that aren't Keel's (lib/external.ts), apart from the list above. An empty object, not a missing key, once there was one. */
      const outside = externalPlugins(settings);
      const writeOutside = (change: (x: Record<string, unknown>) => void) =>
        updateProject(project.id, (e) => {
          const st: Record<string, unknown> = { ...(isObject(e.settings) ? e.settings : {}) };
          const next = { ...(isObject(st.externalPlugins) ? st.externalPlugins : {}) };
          change(next);
          st.externalPlugins = next;
          e.settings = st;
        });
      const addOutside = (key: string, from: Record<string, unknown>, codexId?: string | null) => {
        writeOutside((x) => (x[key] = { ...(isObject(x[key]) ? x[key] : {}), from }));
        console.log(`${key} is on in ${project.id}, on every Mac that shares its board${codexId === null ? ' (Claude Code only: it has no Codex form)' : ', in every app'}.`);
        console.log('  Each Mac installs and updates it by itself (now: keel setup external).');
      };
      const findOutside = (name: string) => outside.filter((x) => x.key === name || x.key.replace(/@.*$/, '') === name);
      switch (action ?? 'list') {
        case 'list': {
          const appliedRaw = (project as { keelPluginsApplied?: unknown }).keelPluginsApplied;
          const applied = Array.isArray(appliedRaw) ? appliedRaw.filter((x): x is string => typeof x === 'string') : null;
          const on = pluginsOn(root).filter((n) => n !== 'keel');
          if (o.json) return console.log(JSON.stringify({ project: project.id, plugins: list, marketplaces: markets, applied, on, external: outside, optional: OPTIONAL_PLUGINS, setup: setupDone() }, null, 2));
          console.log(`Shared list of ${project.id}: ${list ? (list.length ? list.join(', ') : 'empty') : 'none yet (start one: keel project plugins seed)'}`);
          console.log(`Applied on this Mac: ${applied ? (applied.length ? applied.join(', ') : 'empty') : 'not yet, so only keel is on here (keel setup sync applies it)'}`);
          console.log(`On here now (keel always): ${on.length ? on.join(', ') : 'only keel'}`);
          for (const x of outside) console.log(`Not Keel's: ${x.key}, from ${cloneUrl(x.from)}${x.updates ? '' : ' (not updated)'}`);
          const more = OPTIONAL_PLUGINS.filter((p) => !list?.includes(p.key));
          if (more.length) console.log(`Can be added (keel project plugins add <plugin>): ${more.map((p) => p.key).join(', ')}`);
          return;
        }
        case 'add': {
          if (!plugin) fail('usage: keel project plugins add <owner/repo or git URL> | <plugin>@<marketplace>', 1);
          const repo = KEY_RE.test(plugin) ? null : sourceFromText(plugin);
          if (repo) {
            const found = readRepo(repo, o.plugin);
            if ('problem' in found) fail(`${plugin}: ${found.problem}`, 1);
            const { names, plugin: pick } = found;
            if (!pick) fail(`${plugin} has ${o.plugin ? `no plugin ${o.plugin}` : 'several plugins'}: add --plugin ${names.slice(0, 30).join(' | ')}${names.length > 30 ? ' | …' : ''}`, 1);
            if (!pick.onKeel) {
              if (pick.key.endsWith(`@${KEEL_MARKET}`)) fail(`${pick.key}: only Keel's own marketplace is called ${KEEL_MARKET}`, 1);
              return addOutside(pick.key, repo, pick.codex);
            }
            // One that builds on keel goes on Keel's own list, below.
            plugin = pick.key;
            o.from = o.from ?? cloneUrl(repo) ?? undefined;
          }
          const bad = keyProblem(plugin);
          if (bad) fail(bad, 1);
          const market = plugin.replace(/^[^@]*@/, '');
          if (market !== KEEL_MARKET) {
            const m = manifestOf(plugin);
            if (m && !dependsOnKeel(m)) {
              const from = (o.from ? sourceFromText(o.from) : null) ?? knownMarketplaceSource(market);
              if (!from || !cloneUrl(from)) fail(`${plugin} is not on GitHub or another git address as far as this Mac knows; add --from <owner/repo or git URL>`, 1);
              return addOutside(plugin, from);
            }
          }
          // No list yet: it starts from what Claude Code has on here, or adding one plugin would switch the others off.
          let first: Seed | null = null;
          if (!list) {
            first = firstList(root);
            list = first.plugins;
            Object.assign(markets, first.marketplaces);
          }
          // A source plugin works only in a project whose profile names its source, so the add does both.
          const mine = optionalPlugin(plugin);
          const source = mine?.source;
          const oldShape = !!source && project.keelProfile === undefined && !!legacyProfile(project);
          const named = !!source && !oldShape && withSource(project.keelProfile, source) !== null;
          const profile = source && !oldShape ? (now: unknown) => withSource(now, source) : undefined;
          const closed = withDependencies(withPlugin(list, plugin), manifestOf, isTracked);
          const typed = o.from === undefined ? null : sourceFromText(o.from);
          if (o.from !== undefined && market === KEEL_MARKET) fail('--from is for another marketplace; the keel one is known', 1);
          if (o.from !== undefined && !typed) fail(`"${o.from}" is not a git URL (https:// or user@host:…) or owner/repo`, 1);
          const listedUrl = cloneUrl(markets[market]);
          if (typed && isObject(markets[market]) && repoKey(listedUrl ?? '') !== repoKey(cloneUrl(typed) ?? '')) {
            fail(`this list has marketplace ${market} from ${listedUrl ?? 'another place'} already; every Mac follows that one`, 1);
          }
          if (market !== KEEL_MARKET && !isObject(markets[market])) {
            const src = typed ?? knownMarketplaceSource(market) ?? listedMarketplaceSource(market) ?? keelCloneSource(market);
            if (!src) fail(`nothing here says where marketplace ${market} comes from; add --from <git URL or owner/repo>`, 1);
            write(closed.list, { ...first?.marketplaces, [market]: src });
          } else write(closed.list, first?.marketplaces, undefined, profile);
          console.log(`${plugin} is on in ${project.id}, on every Mac that shares its board.`);
          let added = closed.added;
          if (market !== KEEL_MARKET && !manifestOf(plugin)) {
            // Not on this Mac yet, so what it needs isn't known. Without Claude Code Keel copies it now; a list without
            // its dependencies would be refused on the Macs with Claude Code (lib/plugin-sync-plan.ts listIssues).
            if (!appsPresent().includes('claude') && process.env.KEEL_TRY !== '1') spawnSync(process.execPath, [fileURLToPath(new URL('keel-copies.mjs', import.meta.url)), 'update', '--only', 'others'], { stdio: ['ignore', 'ignore', 'inherit'] });
            if (manifestOf(plugin)) {
              const again = withDependencies(closed.list, manifestOf, isTracked);
              if (again.added.length) write(again.list);
              added = again.added;
            } else console.log(`  its files are not on this Mac yet, so the plugins it needs could not be checked: once they are, run this again (keel doctor says why)`);
          }
          if (added.length) console.log(`  with what it needs: ${added.join(', ')}`);
          if (first?.plugins.length) console.log(`  its plugin list starts with what is on here: ${first.plugins.join(', ')}`);
          if (named) console.log(`  ${source!.name} is one of the project's sources now. ${mine!.account}`);
          if (oldShape) console.log(`  its profile is still a profile.json, so ${source!.name} was not added to its sources: add it there`);
          if (mine) {
            const todo = stepLines(mine, setupDone());
            console.log(todo.length ? `Then, on this Mac:\n${todo.join('\n')}` : 'This Mac has everything it needs.');
            console.log("What another Mac still needs is in the board's Settings → Plugins.");
          }
          return;
        }
        case 'remove': {
          if (!plugin) fail('usage: keel project plugins remove <plugin>', 1);
          const mine = list?.some((k) => k === plugin || k.replace(/@.*$/, '') === plugin) ? [] : findOutside(plugin);
          if (mine.length > 1) fail(`which one: ${mine.map((x) => x.key).join(', ')}?`, 1);
          if (mine.length) {
            writeOutside((x) => delete x[mine[0].key]);
            console.log(`${mine[0].key} goes off in ${project.id}, on every Mac that shares its board (nothing is uninstalled).`);
            return;
          }
          if (!list) fail(`${project.id} has no shared plugin list; nothing to remove`, 1);
          const next = withoutPlugin(list, plugin);
          if (next.length === list.length) fail(`${plugin} is not on the list of ${project.id}`, 1);
          const needs = neededBy(next, plugin, manifestOf);
          if (needs.length) fail(`${needs.join(', ')} ${needs.length > 1 ? 'need' : 'needs'} ${plugin.replace(/@.*$/, '')}: take ${needs.length > 1 ? 'them' : 'it'} off first`, 1);
          const gone = list.find((k) => !next.includes(k))!;
          const source = optionalPlugin(gone)?.source;
          const unnamed = !!source && withoutSource(project.keelProfile, source.name) !== null;
          write(next, {}, gone, source ? (now) => withoutSource(now, source.name) : undefined);
          if (unnamed) console.log(`${source.name} is not one of the project's sources any more.`);
          console.log(`${plugin.replace(/@.*$/, '')} goes off in ${project.id}, on every Mac that shares its board (each Mac switches it off; nothing is uninstalled).`);
          return;
        }
        case 'updates': {
          const mine = plugin ? findOutside(plugin) : [];
          if (mine.length !== 1 || (value !== 'on' && value !== 'off')) fail(plugin && !mine.length ? `${plugin} is not one of this project's plugins that aren't Keel's` : 'usage: keel project plugins updates <plugin> on|off', 1);
          writeOutside((x) => {
            const { updates: _, ...rest } = x[mine[0].key] as Record<string, unknown>;
            x[mine[0].key] = value === 'off' ? { ...rest, updates: false } : rest;
          });
          console.log(`${mine[0].key}: every Mac ${value === 'on' ? 'keeps it updated' : 'leaves it at the version it has'}.`);
          return;
        }
        case 'seed': {
          if (list) fail(`${project.id} has a shared plugin list already; change it with add and remove`, 1);
          const seed = firstList(root);
          write(seed.plugins, seed.marketplaces);
          if (o.json) return console.log(JSON.stringify({ project: project.id, ...seed }, null, 2));
          console.log(`The shared plugin list of ${project.id} starts as: ${seed.plugins.length ? seed.plugins.join(', ') : 'nothing (only keel)'}.`);
          if (seed.added.length) console.log(`  added, as plugins on it need them: ${seed.added.join(', ')}`);
          for (const s of seed.skipped) console.log(`  left out: ${s.key}: ${s.why}`);
          const offHere = trackedOnHere(root).filter((k) => !seed.plugins.includes(k));
          if (offHere.length) console.log(`  goes off (on here now, not on the list): ${offHere.join(', ')}`);
          console.log('Every Mac sharing the board applies it (keel setup sync; keel-board does it by itself).');
          return;
        }
        default:
          fail(`unknown action ${action}: list, add, remove, updates or seed`, 1);
      }
    }),
  );

/** Where Claude Code says marketplace `name` comes from, or null. */
function knownMarketplaceSource(name: string): Record<string, unknown> | null {
  try {
    const known = JSON.parse(readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), 'plugins', 'known_marketplaces.json'), 'utf8'));
    return isObject(known?.[name]?.source) ? known[name].source : null;
  } catch {
    return null;
  }
}

/** Where another project on this Mac says marketplace `name` comes from, or null. */
function listedMarketplaceSource(name: string): Record<string, unknown> | null {
  for (const e of Object.values(readRegistry().projects)) {
    const src = isObject(e.settings) && isObject(e.settings.keelMarketplaces) ? e.settings.keelMarketplaces[name] : null;
    if (isObject(src) && cloneUrl(src)) return src;
  }
  return null;
}

/** The repository Keel's own clone of marketplace `name` follows, or null (docs/app-neutral-setup-plan.md, "Step 5b"). */
function keelCloneSource(name: string): Record<string, unknown> | null {
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: path.join(marketplacesDir(), `${name}.git`), encoding: 'utf8' });
  return r.status === 0 ? sourceFromText(r.stdout.trim()) : null;
}

const overrideCmd = program.command('override').description("This Mac's own values for a project (never shared): worktree.dir, knowledge.path, agent, plugins.<plugin>.<key…>");

overrideCmd
  .command('set <key> <value>')
  .description('Set an override')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((key: string, value: string, o: { project?: string }) =>
    run(() => {
      const bad = checkOverrideKey(key) ?? (key === 'agent' && !isAgent(value) ? badAgent(value) : null) ?? (key === TEST_PROFILE_KEY && !isProfileName(value) ? 'not the name of a test profile: `keel project browser` lists them' : null);
      if (bad) fail(bad, 1);
      if (value === '') fail('an override needs a value; to remove one: keel project override unset <key>', 1);
      const { project } = target(o.project);
      updateProject(project.id, (e) => {
        e.overrides = { ...(isObject(e.overrides) ? e.overrides : {}), [key]: value };
      });
      console.log(`${key} = ${value} (an override on this Mac for ${project.id}).`);
    }),
  );

overrideCmd
  .command('unset <key>')
  .description('Remove an override')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((key: string, o: { project?: string }) =>
    run(() => {
      const bad = checkOverrideKey(key);
      if (bad) fail(bad, 1);
      const { project } = target(o.project);
      updateProject(project.id, (e) => {
        if (!isObject(e.overrides) || !(key in e.overrides)) return;
        const next = { ...e.overrides };
        delete next[key];
        if (Object.keys(next).length === 0) delete e.overrides;
        else e.overrides = next;
      });
      console.log(`${key} is not overridden for ${project.id} on this Mac.`);
    }),
  );

overrideCmd
  .command('list')
  .description("This project's overrides, and what they change in the profile")
  .option('--json', 'as JSON: {key: value}')
  .option('--project <id>', 'the project (default: the one this folder is in)')
  .action((o: { json?: boolean; project?: string }) =>
    run(() => {
      noteBrokenList();
      const { project } = target(o.project);
      const overrides = isObject(project.overrides) ? project.overrides : {};
      if (o.json) return console.log(JSON.stringify(overrides, null, 2));
      const keys = Object.keys(overrides);
      if (keys.length === 0) return console.log(`No overrides for ${project.id} on this Mac.`);
      const own = isObject(project.keelProfile) ? (project.keelProfile as KeelProfile) : null;
      for (const k of keys) {
        const was = k === 'worktree.dir' ? own?.worktree?.dir : k === 'knowledge.path' ? own?.knowledge?.path : undefined;
        console.log(`${k} = ${overrides[k]}${was !== undefined ? `   (the profile says ${was})` : ''}`);
      }
    }),
  );

program
  .command('sync-write')
  .description("INTERNAL, for keel-board's daemon: read JSON on stdin {id, keelProfile?, keelProfileUpdatedAt?, keelProfileUpdatedBy?, settings?, expectKeelProfile?}, merge those fields into that entry under the lock and print the entry. With expectKeelProfile (an object, or null for \"absent\") nothing is written, and the exit is 3 (\"stale\"), unless the entry's keelProfile is still that. The profile is not checked.")
  .action(() =>
    run(() => {
      const { id, fields, expect } = parseSyncWrite(readFileSync(0, 'utf8'));
      const entry = updateProject(id, (e) => {
        if (expect && !isDeepStrictEqual(e.keelProfile ?? null, expect.keelProfile)) {
          throw new StaleError(`the keelProfile of ${id} is not the one that was compared`);
        }
        Object.assign(e, fields);
      });
      console.log(JSON.stringify(entry, null, 2));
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
