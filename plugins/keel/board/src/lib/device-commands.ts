// lib/device-commands.ts — the message board: commands for one device's daemon.
//
// Something (the master, an agent, `keel board device-run`) posts a
// `deviceCommands/{uid}` doc naming a device (`to`), a command from the fixed
// list below and its arguments. That device's daemon follows its own commands
// with one listener (lib/live-sources.ts), checks each one, takes it
// (queued → running, atomically, so it runs once), runs it and writes the
// outcome back onto the doc: status, a one-line message, the end of the output.
// The board's Commands page lists them; the device that ran a command deletes
// it 30 days later.
//
// Never a shell command: each command maps to one Keel script (or this daemon's
// own backup CLI) with checked arguments, passed as argv. A folder must be a
// followed project's checkout or one of its live worktrees. A command about a
// project (start-ticket, restart-session, backup; new-session optionally) may
// name it (`args.project`, a registry id): needed only when this Mac follows
// several (docs/ks-flow-multi-project-spec.md D13). And no free text: anyone
// who can write the store (the service-account key) must not be able to give a
// Claude session its first message, so a new session starts with the fixed
// project-manager prompt keel start prints, or with none. Any other
// argument refuses the command.
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { DeviceCommandDoc, DeviceCommandName, DeviceCommandStatus, DeviceStore } from './db/types.js';
import { childEnv } from './child-env.js';
import { isProjectId } from './projects.js';
import { tryMode } from './trymode.js';

/** A queued command older than this is not run (its asker has moved on). */
export const EXPIRE_MS = 15 * 60_000;
/**
 * A `restart-session` that carries `session` (a Codex thread) is not run once it is older than this when the daemon takes it:
 * its caller waits 30 s, then tells the person to type the line, so a late run would leave two sessions.
 */
export const SESSION_RESTART_MAX_MS = 90_000;
/** Finished commands are kept this long (the Commands page), then deleted. */
export const KEEP_MS = 30 * 86_400_000;
/** The end of the output kept on the doc. */
export const OUTPUT_MAX = 8000;

export const COMMANDS: Record<DeviceCommandName, string> = {
  ping: 'Check that the device answers: its Keel version.',
  'start-ticket': 'Start a ticket: prepare its worktree (keel start) and open a session there in a new window (keel session start --dir) (with --auto: in auto-mode, with Remote Control where the app has it; with --app claude|codex: in that agent, else the project\'s default).',
  'new-session': "Open a new Claude session in a folder (keel session start --dir) (a followed project's checkout or one of its worktrees), in a new window, with no first message.",
  'restart-session': "Replace a ticket's running session with a fresh one (keel session restart), in a new window.",
  backup: "Back up the device's sessions now (one ticket's with a unit), as the daily sweep does.",
  auto: "Turn auto-mode on or off for a ticket or unit: the daemon writes `auto` into the unit's live state.yaml itself.",
  'sync-plugins': "Apply the shared plugin lists now (keel setup sync; one project's with --project): what the device does by itself, without waiting for its next try.",
};

export function isCommandName(v: unknown): v is DeviceCommandName {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(COMMANDS, v);
}

const TICKET = /^[A-Za-z]+-\d+$/;
const LINEAR_URL = /^https:\/\/linear\.app\/[^\s/]+\/issue\/[A-Za-z]+-\d+(?:\/[^\s]*)?$/;
const UNIT = /^[A-Za-z0-9._-]+$/;
/** A unit id restart-session may name: UNIT, but starting with a letter or digit (it is an argument of a script, never an option). */
const RESTART_UNIT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** A Codex thread id (restart-session's `session`). */
const CODEX_SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** The only arguments a command may carry. */
const ARGS = new Set(['ticket', 'dir', 'unit', 'project', 'auto', 'on', 'app', 'session']);
/** The agents a start-ticket may name (keel's scripts/lib/agents.mjs AGENTS; keel itself refuses one it doesn't know). */
export const APPS: readonly string[] = ['claude', 'codex', 'grok'];
/** The commands that may name a project (D13). */
const TAKES_PROJECT = new Set<DeviceCommandName>(['start-ticket', 'new-session', 'restart-session', 'backup', 'auto', 'sync-plugins']);

/**
 * Who asked, as the `auto` block's `by` and keel start's KEEL_AUTO_BY take it: the
 * command's `from.by` cut down to plain characters (it lands in a state.yaml and is an
 * environment value, never a shell string), never starting with a dash; `device-run` when nothing is left.
 */
export function askedBy(from: { by?: unknown } | undefined): string {
  const by = typeof from?.by === 'string' ? from.by : '';
  return by.replace(/[^\w .:@-]/g, '').replace(/^[-\s]+/, '').trim().slice(0, 64) || 'device-run';
}

/** The variables try mode needs from this process to stay in try mode (the daemon's plist sets them). */
export const TRY_REQUIRED = ['KEEL_BOARD_DATA', 'KEEL_CONFIG_DIR', 'KEEL_ROOT_KEEL', 'KEEL_ROOT_KEEL_BOARD'] as const;
/** The commands that open a Claude session in a new window. */
const OPENS_SESSION = new Set<DeviceCommandName>(['start-ticket', 'new-session', 'restart-session']);

/**
 * Try mode (KEEL_TRY=1) carried into a session a command opens in a new window
 * (docs/ks-flow-multi-project-spec.md 8.14 M3): the same list as
 * plugins/keel/scripts/lib/try-guard.sh (`ktg_try_env_args`), which keel session start,
 * keel session start --dir and keel session restart put into the command they build, because
 * a new window never gets this process's KEEL_* variables
 * (lib/terminal.sh). `null` outside try mode; `{error}` when this process lacks a
 * variable it would have to carry (the command is then refused, never run
 * without it).
 */
export function tryCarry(env: NodeJS.ProcessEnv = process.env): { env: Record<string, string>; prefix: string } | { error: string } | null {
  if (!tryMode(env)) return null;
  const missing = TRY_REQUIRED.filter((k) => !env[k]);
  if (missing.length) {
    return { error: `try mode (KEEL_TRY=1) but this daemon lacks ${missing.join(', ')}: not opening a session that could not stay in try mode (it would run against the live ~/.keel/config)` };
  }
  const board = env.KEEL_TRY_BOARD_PORT || '4318';
  const store = env.KEEL_TRY_STORE_PORT || '8091';
  const carried: Record<string, string> = {
    KEEL_TRY: '1',
    KEEL_BOARD_DATA: env.KEEL_BOARD_DATA!,
    KEEL_CONFIG_DIR: env.KEEL_CONFIG_DIR!,
    KEEL_ROOT_KEEL: env.KEEL_ROOT_KEEL!,
    KEEL_ROOT_KEEL_BOARD: env.KEEL_ROOT_KEEL_BOARD!,
    KEEL_TRY_BOARD_PORT: board,
    KEEL_TRY_STORE_PORT: store,
    CLAUDE_PLUGIN_OPTION_board_port: board,
    CLAUDE_PLUGIN_OPTION_store_port: store,
    CLAUDE_PLUGIN_OPTION_db_provider: 'local',
    KEEL_PROJECT_ROOT_PATH: '',
    KEEL_MEMORY_DIR: '',
  };
  const quote = (v: string): string => (v === '' ? "''" : `'${v.replace(/'/g, `'\\''`)}'`);
  return { env: carried, prefix: `env ${Object.entries(carried).map(([k, v]) => `${k}=${quote(v)}`).join(' ')} ` };
}

/** One project this device follows, as a command sees it. */
export interface CommandProject {
  id: string;
  name: string;
  /** Its main checkouts on this Mac (absolute paths; the first is where a ticket starts). */
  roots: string[];
  /** Its live worktrees (absolute paths). */
  worktrees: string[];
}

export interface CommandContext {
  /** The projects this device follows now (the daemon's contexts). */
  projects: () => CommandProject[];
  /**
   * The `auto` command: write `auto: { on, since, by }` into the unit's live state.yaml
   * (lib/auto-state.ts), the card's worktree copy. Resolves to a one-line outcome; throws
   * with the reason when there is no such card on this device or the write fails.
   */
  setAuto?: (projectId: string, unit: string, on: boolean, by: string) => Promise<{ message: string }>;
}

/**
 * The project a command runs in: `args.project` when given (it must be one this
 * device follows), else the only one. `{error}` when there is none to choose.
 */
export function pickProject(project: unknown, ctx: CommandContext): CommandProject | { error: string } {
  const all = ctx.projects();
  if (project != null) {
    if (!isProjectId(project)) return { error: 'project must be a project id (keel project list)' };
    const p = all.find((x) => x.id === project);
    return p ?? { error: `this device does not follow project ${project}${all.length ? ` (it follows: ${all.map((x) => x.id).join(', ')})` : ''}` };
  }
  if (all.length === 1) return all[0];
  return {
    error: all.length === 0 ? 'this device follows no project (keel project add)' : 'this Mac follows several projects: name one with --project',
  };
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** Why a command can't run here, or null when it can. `env`: this process's (try mode is read from it). */
export function refusal(doc: Pick<DeviceCommandDoc, 'command' | 'args'>, ctx: CommandContext, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isCommandName(doc.command)) return `unknown command "${String(doc.command)}" (one of: ${Object.keys(COMMANDS).join(', ')})`;
  const a = doc.args ?? {};
  const extra = Object.keys(a).filter((k) => !ARGS.has(k));
  if (extra.length) return `unknown argument${extra.length > 1 ? 's' : ''} ${extra.join(', ')} (commands carry no free text: a session's first message is never taken from a command)`;
  if (a.project != null && !TAKES_PROJECT.has(doc.command)) return `${doc.command} takes no project`;
  if (a.auto !== undefined && doc.command !== 'start-ticket') return `${doc.command} takes no auto flag (only start-ticket does)`;
  if (a.auto !== undefined && typeof a.auto !== 'boolean') return 'auto must be true or false';
  if (a.app !== undefined && doc.command !== 'start-ticket') return `${doc.command} takes no app (only start-ticket does)`;
  if (a.app !== undefined && (typeof a.app !== 'string' || !APPS.includes(a.app))) return `app must be one of: ${APPS.join(', ')}`;
  if (a.session !== undefined && doc.command !== 'restart-session') return `${doc.command} takes no session (only restart-session does)`;
  if (a.session !== undefined && (typeof a.session !== 'string' || !CODEX_SESSION.test(a.session))) return 'session must be a Codex session id (letters, digits, - and _)';
  if (a.on !== undefined && doc.command !== 'auto') return `${doc.command} takes no on flag (only auto does)`;
  if (a.project != null && !isProjectId(a.project)) return 'project must be a project id (keel project list)';
  // Try mode: a session opened in a new window must carry the try variables, or it runs against the live setup.
  if (OPENS_SESSION.has(doc.command)) {
    const carry = tryCarry(env);
    if (carry && 'error' in carry) return carry.error;
  }
  const chosen = (): string | null => {
    const p = pickProject(a.project, ctx);
    return 'error' in p ? p.error : null;
  };
  switch (doc.command) {
    case 'ping':
      return null;
    case 'start-ticket':
      if (typeof a.ticket !== 'string' || !(TICKET.test(a.ticket.trim()) || LINEAR_URL.test(a.ticket.trim()))) {
        return 'start-ticket needs a ticket: KAR-123 or its Linear URL';
      }
      return chosen();
    case 'new-session': {
      if (typeof a.dir !== 'string' || !isAbsolute(a.dir)) return 'new-session needs an absolute folder (dir)';
      // Any followed project's checkout or worktree; with a project named, that project's only.
      let projects = ctx.projects();
      if (a.project != null) {
        const p = pickProject(a.project, ctx);
        if ('error' in p) return p.error;
        projects = [p];
      }
      const allowed = new Set(projects.flatMap((p) => [...p.roots, ...p.worktrees]).map(real));
      return allowed.has(real(a.dir)) ? null : `${a.dir} is not a followed project's checkout or one of its worktrees on this device`;
    }
    case 'restart-session':
      return typeof a.ticket === 'string' && RESTART_UNIT.test(a.ticket.trim()) ? chosen() : 'restart-session needs a ticket or unit id: KAR-123';
    case 'backup':
      return a.unit == null || (typeof a.unit === 'string' && UNIT.test(a.unit)) ? chosen() : 'backup: unit must be a ticket or unit id';
    case 'auto':
      if (typeof a.unit !== 'string' || !UNIT.test(a.unit)) return 'auto needs a unit: a ticket or unit id';
      if (typeof a.on !== 'boolean') return 'auto needs on: true or false';
      return chosen();
    case 'sync-plugins':
      // Without a project: every list this device applies.
      return a.project == null ? null : chosen();
  }
}

/** One program to run: a Keel script by name (plugins/keel/scripts), or this daemon's backup CLI. */
export interface Step {
  kind: 'keel' | 'backup';
  name: string;
  args: string[];
  cwd?: string;
  /** Extra environment for the program (try mode: the variables a new window must carry; the scripts also put them into the window's command). */
  env?: Record<string, string>;
}

/**
 * The environment a step's process gets: the daemon's without what it loaded for itself (tokens, store
 * settings: lib/child-env.ts), since a step opens Claude Code and Codex sessions and a session's commands
 * could read them; `step.env` (try mode's variables) on top. The step's own Keel scripts fetch the tokens
 * they need themselves.
 */
export function stepEnv(step: Pick<Step, 'env'>, nodeDir: string, base: NodeJS.ProcessEnv = childEnv()): NodeJS.ProcessEnv {
  return { ...base, ...(step.env ?? {}), KEEL_BOARD_NODE_DIR: nodeDir, KEEL_COMMAND: '1' };
}

export interface StepResult {
  code: number | null;
  output: string;
}

export interface Outcome {
  status: Extract<DeviceCommandStatus, 'ok' | 'failed'>;
  message: string;
  output: string;
  exitCode: number | null;
}

/** The value of a `KEY=value` line keel start --no-launch prints, or null. */
export function printed(output: string, key: string): string | null {
  const line = output.split('\n').reverse().find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim() || null : null;
}

function lastLine(output: string): string {
  return (
    output
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? ''
  );
}

export function tail(output: string): string {
  return output.length > OUTPUT_MAX ? `…${output.slice(-OUTPUT_MAX)}` : output;
}

/**
 * Run a checked command through `exec` (the daemon: the login shell's PATH, its
 * own node). `about`: this daemon's version and device name, for `ping`.
 */
export async function runCommand(
  doc: Pick<DeviceCommandDoc, 'command' | 'args'> & Partial<Pick<DeviceCommandDoc, 'from'>>,
  ctx: CommandContext,
  exec: (step: Step) => Promise<StepResult>,
  about: { version: string; device: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<Outcome> {
  const a = doc.args ?? {};
  // Try mode: the steps that open a session carry the try variables (a second check after refusal()).
  const carry = tryCarry(env);
  if (carry && 'error' in carry && OPENS_SESSION.has(doc.command)) {
    return { status: 'failed', message: carry.error, output: '', exitCode: null };
  }
  const tryEnv = carry && !('error' in carry) ? { env: carry.env } : {};
  // refusal() has checked that a project can be chosen for the commands about one.
  const proj = (): CommandProject => {
    const p = pickProject(a.project, ctx);
    if ('error' in p) throw new Error(p.error);
    return p;
  };
  const one = async (step: Step, ok: (r: StepResult) => string): Promise<Outcome> => {
    const r = await exec(step);
    return r.code === 0
      ? { status: 'ok', message: ok(r), output: tail(r.output), exitCode: 0 }
      : { status: 'failed', message: `${step.name} exited ${r.code ?? 'by a signal'}: ${lastLine(r.output) || 'no output'}`, output: tail(r.output), exitCode: r.code };
  };
  switch (doc.command) {
    case 'ping':
      return { status: 'ok', message: `Keel ${about.version} on ${about.device} answers`, output: '', exitCode: 0 };
    case 'start-ticket': {
      const ticket = a.ticket!.trim();
      // --auto: the ticket starts in auto-mode (KEEL_AUTO_BY: who asked) and its session opens with Remote Control, as keel start --auto would launch it.
      const auto = a.auto === true;
      const prep = await exec({
        kind: 'keel',
        name: 'keel-start-ticket',
        args: [ticket, '--no-launch', ...(auto ? ['--auto'] : []), ...(typeof a.app === 'string' ? ['--app', a.app] : [])],
        cwd: proj().roots[0],
        ...(auto ? { env: { KEEL_AUTO_BY: askedBy(doc.from) } } : {}),
      });
      const worktree = printed(prep.output, 'KEEL_WORKTREE');
      const prompt = printed(prep.output, 'KEEL_PROMPT');
      if (!worktree || !prompt) {
        return {
          status: 'failed',
          message: `keel start ${ticket} did not get as far as the worktree (exit ${prep.code ?? 'signal'}): ${lastLine(prep.output) || 'no output'}`,
          output: tail(prep.output),
          exitCode: prep.code,
        };
      }
      const open = await exec({ kind: 'keel', name: 'claude-keel-start', args: [worktree, ...(auto ? ['--rc'] : []), prompt], ...tryEnv });
      const both = `${prep.output}\n── keel session start --dir\n${open.output}`;
      return open.code === 0
        ? { status: 'ok', message: `${ticket}: a new session${auto ? ' (auto-mode)' : ''} in its worktree ${worktree}, in a new window${prep.code ? ` (keel start exited ${prep.code}: ${lastLine(prep.output)})` : ''}`, output: tail(both), exitCode: 0 }
        : { status: 'failed', message: `the worktree is ready (${worktree}), but keel session start --dir exited ${open.code ?? 'by a signal'}: ${lastLine(open.output) || 'no output'}`, output: tail(both), exitCode: open.code };
    }
    case 'new-session':
      return one({ kind: 'keel', name: 'claude-keel-start', args: [a.dir!], ...tryEnv }, () => `a new session in ${a.dir}, in a new window`);
    case 'restart-session':
    {
      // A ticket id is upper case, a unit id (a slug) is kept as it is. With `session` (a Codex thread id) the script replaces
      // that Codex session, from its live record, and never a Claude one.
      const t = a.ticket!.trim();
      const unit = TICKET.test(t) ? t.toUpperCase() : t;
      return one({ kind: 'keel', name: 'claude-keel-restart', args: [unit, ...(a.session ? ['--codex-session', a.session] : [])], cwd: proj().roots[0], ...tryEnv }, (r) => lastLine(r.output) || `${a.ticket} restarted`);
    }
    case 'auto': {
      const on = a.on === true;
      if (!ctx.setAuto) return { status: 'failed', message: 'this daemon cannot write auto-mode', output: '', exitCode: null };
      try {
        const by = askedBy(doc.from);
        const r = await ctx.setAuto(proj().id, a.unit!, on, by);
        return { status: 'ok', message: r.message, output: '', exitCode: 0 };
      } catch (e) {
        return { status: 'failed', message: `auto-mode not changed: ${(e as Error).message}`, output: '', exitCode: null };
      }
    }
    case 'backup': {
      // The backup CLI takes the project from its folder (and --project, from P3 on).
      const p = proj();
      return one(
        { kind: 'backup', name: 'transcript-backup', args: [...(a.unit ? ['--unit', a.unit] : []), '--project', p.id], cwd: p.roots[0] },
        (r) => lastLine(r.output) || 'backed up',
      );
    }
    case 'sync-plugins': {
      const p = a.project == null ? null : proj();
      return one({ kind: 'keel', name: 'keel-setup', args: ['sync', ...(p ? ['--project', p.id] : [])], ...(p ? { cwd: p.roots[0] } : {}) }, () => `the shared plugin list${p ? ` of ${p.name} is` : 's are'} applied here`);
    }
  }
}

/**
 * This device's commands as the listener delivers them: run each queued one
 * once (in order, one at a time), expire stale ones, mark ones left `running`
 * by an earlier daemon as interrupted, and delete finished ones after 30 days.
 */
export class DeviceCommandQueue {
  /** uids handled (or being handled) by this daemon. */
  private seen = new Set<string>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private store: Pick<DeviceStore, 'claimDeviceCommand' | 'updateDeviceCommand' | 'deleteDeviceCommand'>,
    private run: (doc: DeviceCommandDoc) => Promise<Outcome>,
    private refuse: (doc: DeviceCommandDoc) => string | null,
    private log: (msg: string) => void,
    private now: () => number = Date.now,
  ) {}

  take(list: DeviceCommandDoc[]): Promise<unknown> {
    const next = this.chain.then(() => this.pass(list));
    this.chain = next.catch(() => {});
    return next;
  }

  private async pass(list: DeviceCommandDoc[]): Promise<void> {
    const now = this.now();
    const iso = (): string => new Date(this.now()).toISOString();
    for (const doc of [...list].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
      if (!doc.uid) continue;
      const age = now - Date.parse(doc.createdAt);
      if (doc.status !== 'queued' && doc.status !== 'running') {
        const done = Date.parse(doc.endedAt ?? doc.createdAt);
        if (Number.isFinite(done) && now - done > KEEP_MS) await this.store.deleteDeviceCommand?.(doc.uid).catch(() => {});
        continue;
      }
      if (this.seen.has(doc.uid)) continue;
      this.seen.add(doc.uid);
      if (doc.status === 'running') {
        // Not this daemon's (it would be in `seen`): an earlier daemon died while it ran.
        await this.finish(doc, { status: 'failed', message: 'interrupted: keel-board restarted while it ran; its outcome is unknown', output: '', exitCode: null }, iso());
        continue;
      }
      if (!(age <= EXPIRE_MS)) {
        await this.store.updateDeviceCommand?.(doc.uid, { status: 'expired', endedAt: iso(), message: `not run: asked ${Number.isFinite(age) ? Math.round(age / 60_000) : '?'} min ago (commands expire after 15 min)` });
        this.log(`commands: ${doc.command} from ${doc.from?.by ?? '?'} expired`);
        continue;
      }
      if (doc.command === 'restart-session' && doc.args?.session && !(age <= SESSION_RESTART_MAX_MS)) {
        const why = `not run: asked ${Number.isFinite(age) ? Math.round(age / 1000) : '?'} s ago, and a restart of a Codex session is not taken after ${SESSION_RESTART_MAX_MS / 1000} s (its caller has given up and told the person to start the next session by hand; running it now could leave two)`;
        await this.store.updateDeviceCommand?.(doc.uid, { status: 'refused', endedAt: iso(), message: why });
        this.log(`commands: ${doc.command} from ${doc.from?.by ?? '?'} refused: ${why}`);
        continue;
      }
      const why = this.refuse(doc);
      if (why) {
        await this.store.updateDeviceCommand?.(doc.uid, { status: 'refused', endedAt: iso(), message: why });
        this.log(`commands: ${doc.command} from ${doc.from?.by ?? '?'} refused: ${why}`);
        continue;
      }
      const claimed = this.store.claimDeviceCommand ? await this.store.claimDeviceCommand(doc.uid, iso()).catch(() => false) : true;
      if (!claimed) continue; // another run of this daemon took it, or it changed meanwhile
      this.log(`commands: running ${doc.command} ${JSON.stringify(doc.args ?? {})} from ${doc.from?.by ?? '?'}`);
      let out: Outcome;
      try {
        out = await this.run(doc);
      } catch (e) {
        out = { status: 'failed', message: `could not run: ${(e as Error)?.message ?? e}`, output: '', exitCode: null };
      }
      await this.finish(doc, out, iso());
      this.log(`commands: ${doc.command} ${out.status}: ${out.message}`);
    }
  }

  private async finish(doc: DeviceCommandDoc, out: Outcome, endedAt: string): Promise<void> {
    await this.store
      .updateDeviceCommand?.(doc.uid, { status: out.status, endedAt, message: out.message, output: out.output || null, exitCode: out.exitCode })
      .catch((e) => this.log(`commands: outcome of ${doc.uid} not written (${(e as Error)?.message})`));
  }
}
