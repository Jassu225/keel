import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { execSync, spawn, spawnSync, type SpawnSyncReturns } from 'child_process';
import { DEFAULT_AGENT, absentFix, absentNote, agentName, launcherOf, notReadyNote } from './agents.mjs';
import { appsPresent } from './apps.mjs';
import * as readline from 'readline';
import { envWithoutLoaded, SCRIPTS_DIR } from './env.js';
import { livePluginRoot } from './plugin-refs.js';
import { flowDataDir, resolveProject, type ResolveOptions } from './project.js';

/** Seconds the reuse notice stays on screen before launching on its own. */
const REUSE_NOTICE_SECONDS = 10;

/**
 * Replace absolute home path prefix with ~
 */
export function tildeify(absolutePath: string): string {
  const home = process.env.HOME || '';
  return home && absolutePath.startsWith(home) ? '~' + absolutePath.slice(home.length) : absolutePath;
}

/**
 * Update the worktree_dir field in a state.yaml file.
 *
 * A state.yaml written before the field existed has no line to replace; add it
 * above the top-level `ticket:` / `project:` key (where keel start writes
 * it). Leaving it out made `keel worktree remove` refuse the worktree and keel-board
 * unable to tell which unit the worktree belongs to.
 */
export function updateWorktreeDir(outputPath: string, worktreePath: string): void {
  const content = fs.readFileSync(outputPath, 'utf-8');
  const line = `worktree_dir: "${tildeify(worktreePath)}"`;
  const updated = /^worktree_dir:.*$/m.test(content)
    ? content.replace(/^worktree_dir:.*$/m, line)
    : content.replace(
        /^(ticket|project|unit):/m,
        `# Git worktree directory (updated after worktree creation)\n${line}\n$1:`,
      );
  fs.writeFileSync(outputPath, updated, 'utf-8');
}

/**
 * Where `create-worktree` would put a worktree of this name: asked of the
 * script itself (`--print-path`), which reads the project's profile for the
 * folder. Returns null when the caller is not inside a git repo, so the callers
 * fall through to `create-worktree` and let it report the problem.
 */
export function resolveWorktreePath(worktreeName: string): string | null {
  const targetDir = process.env.KEEL_ORIGINAL_DIR || process.cwd();
  const res = spawnSync(path.join(SCRIPTS_DIR, 'create-worktree'), ['--print-path', worktreeName], {
    cwd: targetDir,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: envWithoutLoaded(),
  });
  const out = (res.stdout || '').trim();
  return res.status === 0 && out ? out : null;
}

/** The worktree for this name, if it is already on disk. */
export function findExistingWorktree(worktreeName: string): string | null {
  const candidate = resolveWorktreePath(worktreeName);
  return candidate && fs.existsSync(candidate) ? candidate : null;
}

/**
 * Hold for `seconds`, or until the user presses ENTER.
 *
 * Nothing is being decided here -- the launch happens either way. The pause
 * only gives the notice above it time to be read.
 */
function waitOrEnter(seconds: number): Promise<void> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const interactive = Boolean(stdin.isTTY);
    let remaining = seconds;

    const render = () => {
      const hint = interactive ? ' — press ENTER to launch now' : '';
      process.stdout.write(`\r  ${chalk.cyan(`Launching in ${remaining}s${hint}...`)}   `);
    };

    const finish = () => {
      clearInterval(timer);
      if (interactive) {
        stdin.removeListener('data', onData);
        stdin.pause();
      }
      process.stdout.write('\r\x1b[K');
      resolve();
    };

    const onData = (chunk: Buffer) => {
      if (chunk.includes('\n') || chunk.includes('\r')) finish();
    };

    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        finish();
        return;
      }
      render();
    }, 1000);

    render();

    if (interactive) {
      stdin.resume();
      stdin.on('data', onData);
    }
  });
}

/**
 * Put the freshly written state.yaml into the worktree too.
 *
 * `create-worktree` copies `workflow/` on creation; on reuse nothing has
 * copied it, so the worktree would otherwise keep the state from the last
 * session -- without the refreshed ticket data.
 */
function syncStateIntoWorktree(outputPath: string, worktreePath: string, workflowRelPath: string): void {
  updateWorktreeDir(outputPath, worktreePath);

  const worktreeStatePath = path.join(worktreePath, workflowRelPath, 'state.yaml');
  if (path.resolve(worktreeStatePath) === path.resolve(outputPath)) return;

  fs.mkdirSync(path.dirname(worktreeStatePath), { recursive: true });
  fs.copyFileSync(outputPath, worktreeStatePath);
}

/** Ask a yes/no question; ENTER means yes. Without a terminal, the answer is no. */
function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(!/^n/i.test(answer.trim()));
    });
  });
}

/** keel-board's data folder on this Mac (lib/project.ts, which needs it for the last good copy of the project list). */
export { flowDataDir } from './project.js';

/**
 * The project ids keel-board's daemon follows, from <data dir>/tracked.json
 * (`{ "<commonDir>": {id, name, root, backup} }`, one entry per followed root).
 * Empty when the file is missing or unreadable: keel-board is not set up here, or
 * its daemon has not written it yet.
 */
export function flowTrackedIds(dataDir: string = flowDataDir()): Set<string> {
  const ids = new Set<string>();
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'tracked.json'), 'utf8')) as unknown;
    if (data && typeof data === 'object') {
      for (const e of Object.values(data as Record<string, unknown>)) {
        const id = e && typeof e === 'object' ? (e as { id?: unknown }).id : undefined;
        if (typeof id === 'string' && id) ids.add(id);
      }
    }
  } catch {
    /* none */
  }
  return ids;
}

/**
 * Whether keel-board may be handed this folder's project, for `board` (its card)
 * or `backup` (its sessions and workflow in the bucket): the folder is in a
 * listed project, that project's `what` switch is on, and keel-board's tracked.json
 * lists the project's id (keel-board is set up on this Mac and follows it).
 * Same rule as `ksp_flow_follows` + `ksp_switch` in lib/project.sh.
 */
export function flowServes(
  cwd: string,
  what: 'board' | 'backup',
  opts: { dataDir?: string; resolve?: ResolveOptions } = {},
): boolean {
  let here: ReturnType<typeof resolveProject>;
  try {
    here = resolveProject(cwd, opts.resolve);
  } catch {
    return false;
  }
  if (!here || here.project[what] === false) return false;
  return flowTrackedIds(opts.dataDir).has(here.project.id);
}

/** keel-board's CLI in its plugin folder on this Mac, or null when keel-board is not installed here. */
function keelBoardBin(cwd: string): string | null {
  const root = livePluginRoot('keel-board', cwd);
  const bin = root ? path.join(root, 'bin', 'keel-board') : null;
  return bin && fs.existsSync(bin) ? bin : null;
}

/** Runs keel-board only when it is installed; otherwise an `error` result, which every caller treats as "move on". */
const keelBoard = (args: string[], cwd: string, inherit = false): SpawnSyncReturns<string> => {
  const bin = keelBoardBin(cwd);
  if (!bin) return { pid: 0, output: [], stdout: '', stderr: '', status: null, signal: null, error: new Error('keel-board is not installed on this Mac') };
  return spawnSync(bin, args, {
    cwd,
    encoding: 'utf-8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    timeout: inherit ? undefined : 120_000,
  });
};

/**
 * One keel-board board for several devices: a ticket is worked on one device.
 * Before starting it here, ask keel-board which device its card is on
 * (`keel board card-owner <unit> --json`):
 *
 * - on another device that still has its worktree or a live session: refuse
 *   (throws "KAR-123 is on <name>: remove it there first");
 * - on another device that no longer has it: move the card here
 *   (`keel board card-move`) and say so -- the only way a card changes device;
 * - on this device, or no card yet: nothing to do.
 *
 * Only when keel-board is installed and its store answers: otherwise (no
 * keel-board, an older one without card-owner, the store unreachable) it moves on
 * as before.
 */
export function claimTicketDevice(unitId: string): void {
  const cwd = process.env.KEEL_ORIGINAL_DIR || process.cwd();
  if (!flowServes(cwd, 'board')) return;
  const res = keelBoard(['card-owner', unitId, '--json'], cwd);
  if (res.error || res.status !== 0) return;
  let info: { decision?: string; message?: string };
  try {
    info = JSON.parse(res.stdout || '{}');
  } catch {
    return;
  }
  if (info.decision === 'refuse') throw new Error(info.message ?? `${unitId} is on another device: remove it there first`);
  if (info.decision !== 'move') return;
  console.log(chalk.yellow(`\n${info.message}`));
  const move = keelBoard(['card-move', unitId, '--json'], cwd);
  if (move.error || move.status !== 0) {
    let why = (move.stderr || '').trim();
    try {
      why = JSON.parse(move.stdout || '{}').message ?? why;
    } catch {
      /* keep stderr */
    }
    throw new Error(`could not move ${unitId} to this device${why ? `: ${why}` : ''}`);
  }
}

/**
 * Offer to bring back a ticket's missing workflow files and sessions from
 * keel-board's cloud backup, when that backup is switched on (`keel-board
 * backup-enabled`: gcsArchive.enabled in the board settings). One question
 * covers both, but they are restored at different times:
 *
 * - The workflow folder NOW, into `workflowDir`, before keel start reads or
 *   writes state.yaml. Restore only fills in missing files, so a state.yaml
 *   written first would shadow the backed-up one -- its phases, PRs and
 *   time_spent -- and the next backup would upload the fresh one over it.
 * - The sessions and the time log LATER (restoreCloudSessions), once the
 *   worktree exists, so keel-board resolves it as the unit's live one and the
 *   sessions land where `--resume` in it will list them.
 *
 * Returns whether the user said yes, i.e. whether to run the second half once
 * the worktree is ready. It runs even with no sessions missing: it also merges
 * the cloud time log, as the single restore before the split did.
 *
 * Best effort: no keel-board, backup off, nothing missing, or the bucket
 * unreachable -- each just moves on. Starting a ticket never fails here.
 */
export async function offerCloudRestore(unitId: string, workflowDir: string): Promise<boolean> {
  const cwd = process.env.KEEL_ORIGINAL_DIR || process.cwd();
  if (!flowServes(cwd, 'backup')) return false;
  const enabled = keelBoard(['backup-enabled'], cwd);
  if (enabled.error || enabled.status !== 0) return false; // not installed, or cloud backup off

  console.log(chalk.gray(`\nChecking keel-board cloud backup for ${unitId}...`));
  const wfArgs = ['--workflow', '--workflow-dir', workflowDir];
  const probe = keelBoard(['restore', '--unit', unitId, ...wfArgs, '--dry-run', '--json'], cwd);
  let plan: { ok?: boolean; error?: string; restored?: string[]; workflow?: { restored: number } | null };
  try {
    plan = JSON.parse((probe.stdout || '').trim().split('\n').pop() || '{}');
  } catch {
    console.log(chalk.yellow('  Could not read the cloud backup — skipping restore.'));
    return false;
  }
  if (plan.error) {
    console.log(chalk.gray(`  ${plan.error}`));
    return false;
  }
  const sessions = plan.restored?.length ?? 0;
  const workflowFiles = plan.workflow?.restored ?? 0;
  if (sessions === 0 && workflowFiles === 0) {
    console.log(chalk.gray('  Nothing missing locally.'));
    return false;
  }

  const what = [
    sessions ? `${sessions} session(s)` : '',
    workflowFiles ? `${workflowFiles} workflow file(s)` : '',
  ]
    .filter(Boolean)
    .join(' + ');
  if (!(await confirm(chalk.cyan(`  Cloud backup has ${what} missing on this machine. Restore? [Y/n] `)))) {
    console.log(chalk.gray(`  Skipped. Later: keel board restore --unit ${unitId} --workflow`));
    return false;
  }
  if (workflowFiles > 0) {
    const res = keelBoard(['restore', '--unit', unitId, '--workflow-only', '--workflow-dir', workflowDir], cwd, true);
    if (res.status !== 0) {
      console.log(chalk.yellow(`  Workflow restore did not finish cleanly — retry with: keel board restore --unit ${unitId} --workflow`));
    }
  }
  return true;
}

/** The second half of offerCloudRestore, already confirmed: sessions + time log, once the worktree exists. */
function restoreCloudSessions(unitId: string, worktreePath: string): void {
  console.log(chalk.gray(`\nRestoring ${unitId}'s sessions and time log from the cloud backup...`));
  const res = keelBoard(['restore', '--unit', unitId], worktreePath, true);
  if (res.status !== 0) {
    console.log(chalk.yellow(`  Session restore did not finish cleanly — retry with: keel board restore --unit ${unitId}`));
  }
}

/**
 * Extra launcher arguments and environment for a session started under
 * auto-mode. Remote Control goes in as KEEL_REMOTE_CONTROL=1, which
 * keel-claude reads before its setting (what `keel session start --rc` sets too): a
 * bare `--rc` in front of the first-message prompt would take the prompt as its name.
 * Only Claude Code has Remote Control: another agent gets nothing here (it reaches the
 * master another way, lib/auto-ready.mjs).
 */
export function autoLaunch(auto: boolean, app: string = DEFAULT_AGENT): { args: string[]; env: Record<string, string> } {
  if (!auto || app !== DEFAULT_AGENT) return { args: [], env: {} };
  return { args: [], env: { KEEL_REMOTE_CONTROL: '1' } };
}

/** For a start in auto-mode in Codex: the questions an unattended run would stop at (codex-setup.mjs autostops), said, never refused. */
export function warnAutoStops(app: string): void {
  if (app !== 'codex') return;
  const res = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, 'codex-setup.mjs'), 'autostops'], { encoding: 'utf8', timeout: 60_000 });
  const line = (res.stdout ?? '').trim();
  if (line) console.log(chalk.yellow(`  ${line}`));
}

/** Stops a start whose agent can't run here, before anything is made: Codex missing, or not set up for Keel. Says why. */
export function requireAgent(app: string, started = false): void {
  const notReady = notReadyNote(app);
  if (notReady) {
    console.error(`keel start: ${notReady}`);
    process.exit(1);
  }
  const absent = absentNote(app, appsPresent());
  if (absent) {
    console.error(`keel start: ${absent}: ${absentFix(started)}`);
    process.exit(1);
  }
  // Codex: not set up for Keel. Grok Build: it doesn't trust the project yet, so it would load nothing of Keel.
  const check = app === 'codex' ? ['codex-setup.mjs', 'able'] : app === 'grok' ? ['grok-files.mjs', 'able', '.'] : null;
  if (!check) return;
  const res = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, check[0]), ...check.slice(1)], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (res.status !== 0) process.exit(1);
}

/**
 * Launch the session in `worktreePath`: Codex via `keel-codex`, Grok Build via `keel-grok`, Claude Code via `keel-claude` (scripts/keel-claude).
 *
 * With the plugins installed that is a plain `claude`: the plugins, rules,
 * task list (the worktree's settings.local.json, written by create-worktree)
 * and tokens come from the plugin system. Before that (the old clone setup)
 * keel-claude does the legacy launch: keel + KEEL_EXTRA_PLUGINS (keel-board: session
 * tracking and notifications) + the rules. Either way the session is named
 * after the ticket (keel-claude's --name from the checkout's workflow unit).
 */
function launchSession(worktreePath: string, workflowRelPath: string, auto = false, app: string = DEFAULT_AGENT, agentArgs: string[] = []): void {
  const initialPrompt = `/keel:project-manager Let's work on ./${workflowRelPath}/ project`;
  // --no-launch (the /keel:start-ticket skill): report where to start, don't start.
  if (process.env.KEEL_NO_LAUNCH === '1') {
    console.log(`\nKEEL_WORKTREE=${worktreePath}`);
    console.log(`KEEL_PROMPT=${initialPrompt}`);
    // Auto-mode: a Claude Code session needs Remote Control (autoLaunch).
    if (auto) console.log('KEEL_AUTO=1');
    process.exit(0);
  }
  console.log(chalk.blue(`\nLaunching ${agentName(app)} in worktree...`));
  console.log(chalk.yellow(`\n💡 Start your conversation with:`));
  console.log(chalk.bold(`   /keel:project-manager Let's work on ./${workflowRelPath}/ project\n`));
  process.chdir(worktreePath);

  const script = launcherOf(app);
  if (!script) throw new Error(`no launcher for ${app}`); // requireAgent refused it already
  const launcher = path.join(SCRIPTS_DIR, script);
  const launch = autoLaunch(auto, app);
  const claude = spawn(launcher, app === DEFAULT_AGENT ? [...launch.args, initialPrompt, ...agentArgs] : [...agentArgs, initialPrompt], {
    stdio: 'inherit',
    env: { ...envWithoutLoaded(), ...launch.env },
  });

  claude.on('error', (err) => {
    console.error(chalk.red(`Failed to launch ${agentName(app)}: ${err.message}`));
    process.exit(1);
  });

  claude.on('close', (code) => {
    process.exit(code || 0);
  });
}

/**
 * Create a git worktree and launch Claude with the Keel plugin.
 *
 * A worktree already on disk for this name is worked in as it stands: a
 * reopened ticket keeps its branch and its uncommitted work, and
 * `create-worktree` -- which refuses an existing worktree or branch -- is
 * never reached.
 *
 * @param worktreeName - Branch or slug name for the worktree
 * @param workflowRelPath - Relative path to the workflow directory
 * @param outputPath - Absolute path to the state.yaml file
 * @param restoreSessionsOf - A ticket whose cloud-backup sessions to restore once
 *   the worktree exists (the user already said yes in offerCloudRestore)
 * @param options.auto - Start the session under auto-mode (autoLaunch)
 * @param options.app - The agent to start (lib/agents.mjs); default Claude Code
 * @param options.agentArgs - What was typed after `--`: the agent's own arguments, as they are
 */
export async function createWorktreeAndLaunchClaude(
  worktreeName: string,
  workflowRelPath: string,
  outputPath: string,
  restoreSessionsOf?: string,
  options: { auto?: boolean; app?: string; agentArgs?: string[] } = {},
): Promise<void> {
  const existingWorktree = findExistingWorktree(worktreeName);

  if (existingWorktree) {
    console.log(chalk.green(`\n✓ Worktree already exists — working in it instead of creating one`));
    console.log(chalk.gray(`  Path:   ${tildeify(existingWorktree)}`));
    console.log(chalk.gray(`  Branch: ${worktreeName} (kept as-is, along with any uncommitted work)`));

    syncStateIntoWorktree(outputPath, existingWorktree, workflowRelPath);
    if (restoreSessionsOf) restoreCloudSessions(restoreSessionsOf, existingWorktree);

    // The pause only gives the notice time to be read; nobody reads it with --no-launch.
    if (process.env.KEEL_NO_LAUNCH !== '1') await waitOrEnter(REUSE_NOTICE_SECONDS);
    launchSession(existingWorktree, workflowRelPath, options.auto, options.app, options.agentArgs);
    return;
  }

  const createWorktreeScript = path.join(SCRIPTS_DIR, 'create-worktree');

  console.log(chalk.blue('\nCreating git worktree...'));

  try {
    const targetDir = process.env.KEEL_ORIGINAL_DIR || process.cwd();
    let output: string;
    let setupFailed = false;
    try {
      output = execSync(`"${createWorktreeScript}" "${worktreeName}"`, {
        encoding: 'utf-8',
        stdio: ['inherit', 'pipe', 'inherit'],
        cwd: targetDir,
        // create-worktree runs the plugins' worktree-setup events: no token this process loaded.
        env: envWithoutLoaded(),
      });
    } catch (e) {
      // create-worktree prints WORKTREE_PATH= as soon as the worktree exists.
      // A later step that failed (a setup command of the profile) still leaves
      // the worktree: record it and go on, so the card and the session find
      // it, and say what to finish by hand.
      const partial = String((e as { stdout?: unknown }).stdout ?? '').match(/WORKTREE_PATH=(.+)/);
      if (!partial || !fs.existsSync(partial[1].trim())) throw e;
      output = String((e as { stdout?: unknown }).stdout);
      setupFailed = true;
    }

    const worktreePathMatch = output.match(/WORKTREE_PATH=(.+)/);
    if (!worktreePathMatch) {
      throw new Error('Could not determine worktree path from create-worktree output');
    }

    const worktreePath = worktreePathMatch[1].trim();
    if (setupFailed) {
      console.error(chalk.yellow(`\n⚠ The worktree was created, but its setup did not finish (see the error above).`));
      console.error(chalk.yellow(`  Finish it by hand in "${worktreePath}": the setup commands of the project's profile (keel project profile).`));
      // For the /keel:start-ticket skill (--no-launch): tell the user.
      console.log(`KEEL_WARNING=worktree setup did not finish; in "${worktreePath}", run the setup commands of the project's profile (keel project profile)`);
    }

    // Update state file with worktree directory (original repo copy)
    updateWorktreeDir(outputPath, worktreePath);

    // Also update the worktree copy (create-worktree copies workflow/ into the worktree)
    const worktreeStatePath = path.join(worktreePath, workflowRelPath, 'state.yaml');
    if (fs.existsSync(worktreeStatePath)) {
      updateWorktreeDir(worktreeStatePath, worktreePath);
    }

    if (restoreSessionsOf) restoreCloudSessions(restoreSessionsOf, worktreePath);
    launchSession(worktreePath, workflowRelPath, options.auto, options.app, options.agentArgs);
  } catch (error) {
    if (error instanceof Error && 'status' in error) {
      console.error(chalk.red(`\n✗ Failed to create worktree`));
      process.exit(1);
    }
    throw error;
  }
}
