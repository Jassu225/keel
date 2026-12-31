// briefing-cli.ts — `keel board briefing …`: the master session's only way to read
// and write the Briefing (docs/briefing.md). The work is in lib/briefing/cli.ts;
// this file parses argv, reads JSON input and prints.
//
//   context [--json]                         what the master needs for a pass (always JSON)
//   find --group <groupKey> | --thread <threadUrl|messageUrl|ts> | --key <key>   (always JSON)
//   add <file.json | ->                      upsert one item or an array (stamped with the current folder's project)
//   evidence <uid> --text <t> [--url <u>]    append one "looks done" hint
//   run start --trigger <t> [--slot HH:MM]
//   run finish <runUid> --cursor <iso> | --keep-cursor --added <n> --updated <n> [--summary <s>] [--failed <error>]
//   daily set <YYYY-MM-DD> --part log-in|log-off <file.json | ->
//   daily get [<YYYY-MM-DD>]
//
// add, context and find work on the project of the current folder (keel's
// project-context) and refuse outside a listed project; evidence takes any uid.
// There is no archive, delete or un-archive: the person does that on the board.
// Exit: 0 done (an archived item skipped counts as done); 1 the item or run
// named doesn't exist, or the run already finished; 2 usage, bad input, or the
// store can't answer.
import { readFileSync } from 'node:fs';
import { briefingSettings } from './lib/boardsettings.js';
import {
  add,
  boardSummary,
  context,
  dailyGet,
  dailySet,
  evidence,
  find,
  InputError,
  NotFoundError,
  parseInput,
  runFinish,
  runStart,
  type BriefingEnv,
  type FindBy,
} from './lib/briefing/cli.js';
import { loadConfig } from './lib/config.js';
import { ANY_PROJECT } from './lib/projects.js';
import { createProvider } from './lib/db/index.js';
import { currentProject } from './lib/project-sources.js';
import { DeskRefError, formatDeskRef, itemsOfRef, projectOfRef } from './lib/briefing/show.js';
import { cardRef } from './lib/briefing/refs.js';
import { effectiveMasterProject } from './lib/master-device.js';
import { loadContexts } from './lib/projects.js';

const USAGE = `usage: keel board briefing <command>
  context [--json]
  show <reference> [--json]               a Desk card (KS-D7) or item (KS-D7.2), from any folder
  find --group <groupKey> | --thread <threadUrl|messageUrl|ts> | --key <key>
  add <file.json | ->
  evidence <uid> --text <t> [--url <u>]
  run start --trigger schedule|button|catchup|log-in|log-off|manual [--slot HH:MM]
  run finish <runUid> --cursor <iso> | --keep-cursor --added <n> --updated <n> [--summary <s>] [--failed <error>]
                                           (--keep-cursor: a pass over an older window, e.g. one source from a
                                           given date; it succeeds without moving where the next pass starts)
  daily set <YYYY-MM-DD> --part log-in|log-off <file.json | ->
  daily get [<YYYY-MM-DD>]
Add --json to any command for JSON output (context and find always print JSON).`;

function fail(code: number, msg: string): never {
  console.error(`keel board briefing: ${msg}`);
  process.exit(code);
}

/** Positionals and `--flag value` pairs; `--json`, `--keep-cursor` and `--help` are bare. A lone
 * `-` is a positional (stdin). */
function parseArgs(argv: string[]): { pos: string[]; flags: Map<string, string>; json: boolean } {
  const pos: string[] = [];
  const flags = new Map<string, string>();
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--keep-cursor') flags.set('keep-cursor', '');
    else if (a === '--help' || a === '-h') flags.set('help', '');
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else {
        const v = argv[i + 1];
        if (v === undefined) throw new InputError(`${a} needs a value`);
        flags.set(a.slice(2), v);
        i++;
      }
    } else pos.push(a);
  }
  return { pos, flags, json };
}

function readJson(path: string | undefined): unknown {
  if (!path) throw new InputError('give a JSON file, or - for stdin');
  let raw: string;
  try {
    raw = readFileSync(path === '-' ? 0 : path, 'utf8');
  } catch (e) {
    throw new InputError(`can't read ${path === '-' ? 'stdin' : path}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    // Where, never what: the parser's message quotes the file, and Codex's rules let this command read any file.
    const at = /position \d+(?: \(line \d+ column \d+\))?/.exec((e as Error).message)?.[0];
    throw new InputError(`${path === '-' ? 'stdin' : path}: not JSON${at ? ` (${at})` : ''}`);
  }
}

/**
 * In a Codex session, only a project's master writes the Briefing: Keel's Codex rules let these commands run with no
 * question, in every session on the Mac. The launcher sets KEEL_MASTER_LAUNCH; a session that sets it itself on the
 * command line no longer matches the rule.
 */
function refuseCodexWrite(cmd: string, sub: string | undefined): void {
  const inCodex = !!process.env.CODEX_THREAD_ID && !process.env.CLAUDE_PID;
  const writes = cmd === 'add' || cmd === 'evidence' || cmd === 'run' || (cmd === 'daily' && sub === 'set');
  if (inCodex && writes && !process.env.KEEL_MASTER_LAUNCH)
    throw new InputError(`briefing ${cmd}: in Codex only the project's master writes to the Desk; the person adds items on the board (+ Add)`);
}

function count(flags: Map<string, string>, name: string): number {
  const v = flags.get(name);
  if (v === undefined) throw new InputError(`--${name} is required`);
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new InputError(`--${name}: a whole number ≥ 0`);
  return n;
}

/**
 * The project a run with no projectId belongs to (the one master before projects
 * had their own): settings.masterProjectId, else the automatic pick (the followed
 * project whose folder is KEEL_PROJECT_ROOT_PATH, else the first). Null when it
 * can't be told — the runs then count for no project.
 */
async function legacyProjectOf(provider: ReturnType<typeof createProvider>): Promise<string | null> {
  try {
    const [settings, rows] = await Promise.all([provider.devices().getSettings(), provider.devices().getProjects()]);
    let followed: { id: string; name: string; roots: string[] }[] = [];
    try {
      followed = loadContexts().map((c) => ({ id: c.id, name: c.name, roots: c.roots.map((r) => r.root) }));
    } catch {
      // keel project not readable: the rows decide
    }
    return effectiveMasterProject({
      masterProjectId: settings?.masterProjectId,
      rootPath: process.env.KEEL_PROJECT_ROOT_PATH ?? null,
      followed,
      rows,
    });
  } catch {
    return null;
  }
}

const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

async function main(): Promise<void> {
  const { pos, flags, json } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = pos;
  if (!cmd || cmd === 'help' || flags.has('help')) {
    console.log(USAGE);
    process.exit(cmd ? 0 : 2);
  }

  refuseCodexWrite(cmd, rest[0]);
  const provider = createProvider(loadConfig());
  // The collections are flat (no project key in the store); an item carries its
  // `projectId`, and add / context / find work on the current folder's project.
  const current = currentProject(process.cwd());
  const here = current?.id ?? null;
  const store = provider.briefing();
  let prefixRead: Promise<string | null> | undefined;
  const unitPrefix = (): Promise<string | null> =>
    (prefixRead ??= provider.devices().getProjects().then((rows) => rows.find((r) => r.uid === here)?.unitPrefix ?? null));
  const env: BriefingEnv = {
    store,
    projectId: ANY_PROJECT,
    project: here,
    // The current folder's project's Briefing settings (lib/projectsettings.ts).
    settings: briefingSettings(here),
    profileSources: current?.sources ?? [],
    // Desk references at creation: the card number from projects/<id>.nextDesk (a transaction).
    newCard: async () => {
      const prefix = here ? await unitPrefix() : null;
      return prefix && here ? cardRef(prefix, await provider.devices().nextDeskNumber(here, 1)) : null;
    },
    ...(store.claimDeskRefs
      ? {
          claimRefs: async (uid: string) => {
            const prefix = here ? await unitPrefix() : null;
            return prefix && here ? store.claimDeskRefs!(ANY_PROJECT, uid, { counterProject: here, prefix, atLeast: 1 }) : null;
          },
        }
      : {}),
    now: () => new Date(),
  };
  // Only the commands that read runs need the legacy rule (an old run has no projectId).
  if (cmd === 'context' || (cmd === 'run' && rest[0] === 'start')) env.legacyProject = await legacyProjectOf(provider);

  switch (cmd) {
    case 'context': {
      const source = provider.source();
      const [devices, project, units] = await Promise.all([
        provider.devices().getDevices(),
        source.getProject(ANY_PROJECT),
        source.getWorkUnits(ANY_PROJECT),
      ]);
      out(await context(env, boardSummary(devices, units, project)));
      return;
    }

    case 'show': {
      // A Desk reference (KS-D7, KS-D7.2), from any folder: the prefix names the project.
      const ref = rest[0];
      if (!ref) throw new InputError('show <reference>: a Desk card (KS-D7) or item (KS-D7.2)');
      let target: ReturnType<typeof projectOfRef>;
      try {
        target = projectOfRef(ref, await provider.devices().getProjects());
      } catch (e) {
        if (e instanceof DeskRefError) throw new InputError(e.message);
        throw e;
      }
      const items = itemsOfRef(await env.store.getBriefingItems(ANY_PROJECT), target.project.uid, target.groupRef, target.itemRef);
      if (!items.length)
        throw new NotFoundError(`no Desk ${target.itemRef ? 'item' : 'card'} ${target.itemRef ?? target.groupRef} in ${target.project.name ?? target.project.uid} (not given yet, or archived before Desk references existed)`);
      if (json) out({ ref: target.itemRef ?? target.groupRef, project: { id: target.project.uid, name: target.project.name }, items });
      else console.log(formatDeskRef(target.itemRef ?? target.groupRef, target.project, items, new Date()));
      return;
    }

    case 'find': {
      const by: FindBy[] = [];
      if (flags.has('group')) by.push({ group: flags.get('group')! });
      if (flags.has('thread')) by.push({ thread: flags.get('thread')! });
      if (flags.has('key')) by.push({ key: flags.get('key')! });
      if (by.length !== 1) throw new InputError('find takes exactly one of --group, --thread, --key');
      out(await find(env, by[0]));
      return;
    }

    case 'add': {
      const body = readJson(rest[0]);
      const inputs = Array.isArray(body) ? body.map((v, i) => parseInput(v, `item[${i}]`)) : [parseInput(body)];
      const results = await add(env, inputs);
      if (json) out(Array.isArray(body) ? results : results[0]);
      else
        for (const r of results)
          console.log('skipped' in r ? `skipped (${r.skipped === 'archived' ? 'archived' : r.reason})  ${r.uid}` : `${r.action.padEnd(9)} ${r.uid}  due ${r.dueAt}${r.dueKept ? '  (due kept: set by you)' : ''}`);
      return;
    }

    case 'evidence': {
      const uid = rest[0];
      if (!uid) throw new InputError('evidence <uid> --text <t> [--url <u>]');
      const text = flags.get('text');
      if (!text) throw new InputError('--text is required');
      const r = await evidence(env, uid, text, flags.get('url'));
      if (json) out(r);
      else console.log('skipped' in r ? `skipped (archived)  ${uid}` : `${uid}: ${r.evidence.length} evidence line(s)`);
      return;
    }

    case 'run': {
      const [sub, runUid] = rest;
      if (sub === 'start') {
        const trigger = flags.get('trigger');
        if (!trigger) throw new InputError('--trigger is required');
        const run = await runStart(env, trigger, flags.get('slot') ?? null);
        if (json) out(run);
        else console.log(`${run.uid}  previous cursor ${run.previousCursor ?? '(none)'}`);
        return;
      }
      if (sub === 'finish') {
        if (!runUid) throw new InputError('run finish <runUid> --cursor <iso> | --keep-cursor --added <n> --updated <n>');
        const run = await runFinish(env, runUid, {
          cursor: flags.get('cursor'),
          keepCursor: flags.has('keep-cursor'),
          added: count(flags, 'added'),
          updated: count(flags, 'updated'),
          summary: flags.get('summary'),
          failed: flags.get('failed'),
        });
        if (json) out(run);
        else console.log(`${run.uid}  ${run.status}  cursor ${run.slackCursor ?? '(unchanged)'}`);
        return;
      }
      throw new InputError('run start | run finish');
    }

    case 'daily': {
      const [sub, date] = rest;
      if (sub === 'set') {
        if (!date) throw new InputError('daily set <YYYY-MM-DD> --part log-in|log-off <file.json | ->');
        const part = flags.get('part');
        if (!part) throw new InputError('--part is required');
        const doc = await dailySet(env, date, part, readJson(rest[2]));
        if (json) out(doc);
        else console.log(`${doc.date}: ${part} written`);
        return;
      }
      if (sub === 'get') {
        const doc = await dailyGet(env, date);
        if (json || doc) out(doc);
        else console.log(`no daily log for ${date ?? 'today'}`);
        return;
      }
      throw new InputError('daily set | daily get');
    }

    default:
      throw new InputError(`unknown command ${JSON.stringify(cmd)}\n${USAGE}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    if (e instanceof InputError) fail(2, e.message);
    if (e instanceof NotFoundError) fail(1, e.message);
    fail(2, `${(e as Error).message} — is the daemon running? \`keel board start\``);
  });
