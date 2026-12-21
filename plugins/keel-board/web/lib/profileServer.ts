// lib/profileServer.ts — SERVER-only: what the board's /api/profile routes do with `keel project`
// (Settings → "Profile and this Mac"). The board never writes projects.json itself: every read of
// the entry and every edit is a `keel project` run in the project's folder, which holds the file
// lock, runs the profile's checks and refuses a bad edit (docs/project-layers-contract.md, section 1).
//
//   loadProfileView   `show --json` (the entry: raw keelProfile, overrides, roots, the time and
//                     device of the file's profile), `profile show --json` (shape: new or legacy)
//                     and `profile check --json` (the problems on this Mac)
//   applyEdit         `profile set|unset` and `override set|unset`, each with `--project <id> --`
//   applyRestore      a saved version put back with one `profile replace --project <id>`: the whole
//                     profile on its stdin (checked and written, or refused, as one)
//
// The commands run through the login shell (the board's own PATH has no ~/.local/bin) with the
// arguments as the shell's own argument list (`exec "$@"`) and any data on its stdin: nothing the page
// sends is ever part of a command line that is parsed.
import { liveRoot, rootContext } from './ksroot';
import { spawn } from 'node:child_process';
import { childEnv } from './child-env';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { SHELL } from './shellrun';
import { editArgs, isObject, parseFailure, type EditRequest, type Failure, type Json } from './profileModel';

export interface KeelProjectResult {
  /** null: killed (timeout) or could not start. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The login shell's setup, as lib/shellrun.ts shellArgs does it, but with its stdout discarded as well as
 * its stderr: a profile that prints something (a prompt theme's notice) must not end up in the output
 * that is parsed as JSON.
 */
const PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; [ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } >/dev/null 2>&1; ' +
  'export PATH="$HOME/.local/bin:$PATH"; ';

/** Runs `keel project <args>`, with `input` (when given) on its stdin. The routes pass `spawnRunner(root)`; the tests pass a fake. */
export type Runner = (args: string[], input?: string) => Promise<KeelProjectResult>;

/** A runner that spawns `keel project` in `cwd` through the login shell. */
export function spawnRunner(cwd: string, timeoutMs = 30_000): Runner {
  return (args, input) =>
    new Promise((resolve) => {
      // keel-project by path (its file name is the same in every keel version; no shim needed). `$0` is a
      // dummy name; "$@" is the script and its arguments, passed on whole.
      const keel = liveRoot('keel', rootContext());
      if (!keel) return resolve({ code: 1, stdout: '', stderr: 'keel project: the keel plugin was not found on this Mac\n' });
      const child = spawn(SHELL, ['-c', `${PRELUDE}exec "$@"`, 'keel', `${keel}/scripts/keel-project`, ...args], { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      };
      const timer = setTimeout(() => {
        stderr += `\nkeel-project: timed out after ${Math.round(timeoutMs / 1000)} s\n`;
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
        done(null);
      }, timeoutMs);
      // No input: stdin is closed at once (the child reads end of file). A child that exits before it reads
      // everything closes the pipe: that is its answer, not an error here.
      child.stdin.on('error', () => {});
      child.stdin.end(input ?? '');
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      child.on('error', (e) => {
        stderr += `\nkeel-project: could not start ${SHELL}: ${e.message}\n`;
        done(null);
      });
      child.on('close', (code) => done(code));
    });
}

// ── reading ─────────────────────────────────────────────────────────────────

export interface ProfileView {
  /** new: a keelProfile in the list; legacy: a plugin's profile.json; none: neither. */
  kind: 'new' | 'legacy' | 'none';
  /** new: the entry's keelProfile as stored (overrides not applied); legacy: the profile.json's content; none: null. */
  profile: Json | null;
  /** The plugin folder and file a legacy profile is read from. */
  legacy: { plugin: string; file: string } | null;
  /** This Mac's overrides (dotted key → value). */
  overrides: Record<string, string>;
  /** The entry's `settings` copy of the store's project settings. */
  settings: Json | null;
  /** The entry's folders on this Mac, as written (`~/…` kept). */
  roots: string[];
  /** The store's time and the device of the profile in the file (written by the daemon). */
  updatedAt: string | null;
  updatedBy: string | null;
  /** The profile's problems on this Mac (`keel project profile check`). */
  problems: string[];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The name a legacy profile plugin is switched on under: its plugin.json's `name`, else its folder's name (keel's profilePluginName). */
export function legacyPluginName(dir: string): string {
  try {
    const name = (JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')) as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  } catch {
    // no plugin.json
  }
  return basename(dir);
}

/** The page's view of a project on this Mac, or why `keel project` could not give it. */
export async function loadProfileView(run: Runner, projectId: string): Promise<{ ok: true; view: ProfileView } | { ok: false; error: string }> {
  const [show, profile, check] = await Promise.all([
    run(['show', '--json']),
    run(['profile', 'show', '--json', '--project', projectId]),
    run(['profile', 'check', '--json', '--project', projectId]),
  ]);
  if (show.code !== 0) return { ok: false, error: parseFailure(show.code, show.stderr).message };
  const entry = parseJson(show.stdout);
  if (!isObject(entry) || entry.id !== projectId) return { ok: false, error: `keel project does not list ${projectId} for its folder on this Mac` };

  const shape = profile.code === 0 ? parseJson(profile.stdout) : null;
  const kindRaw = isObject(shape) ? shape.kind : undefined;
  const kind: ProfileView['kind'] = kindRaw === 'new' || kindRaw === 'legacy' ? kindRaw : 'none';
  const shown = isObject(shape) && isObject(shape.profile) ? shape.profile : null;

  const overrides: Record<string, string> = {};
  if (isObject(entry.overrides)) for (const [k, v] of Object.entries(entry.overrides)) if (typeof v === 'string') overrides[k] = v;

  // `profile check` prints {ok, problems} on stdout whether it passes (0) or not (1).
  const checked = parseJson(check.stdout);
  const problems =
    isObject(checked) && Array.isArray(checked.problems)
      ? checked.problems.filter((p): p is string => typeof p === 'string')
      : check.code && check.code > 1
        ? [parseFailure(check.code, check.stderr).message]
        : [];

  let stored: Json | null = null;
  if (kind === 'new') stored = isObject(entry.keelProfile) ? entry.keelProfile : shown;
  else if (kind === 'legacy') stored = shown;

  const legacyDir = isObject(shape) && typeof shape.dir === 'string' ? shape.dir : null;
  const legacyFile = isObject(shape) && typeof shape.file === 'string' ? shape.file : null;

  return {
    ok: true,
    view: {
      kind,
      profile: stored,
      legacy: kind === 'legacy' && legacyDir && legacyFile ? { plugin: legacyPluginName(legacyDir), file: legacyFile } : null,
      overrides,
      settings: isObject(entry.settings) ? entry.settings : null,
      roots: Array.isArray(entry.roots) ? entry.roots.filter((r): r is string => typeof r === 'string') : [],
      updatedAt: typeof entry.keelProfileUpdatedAt === 'string' ? entry.keelProfileUpdatedAt : null,
      updatedBy: typeof entry.keelProfileUpdatedBy === 'string' ? entry.keelProfileUpdatedBy : null,
      problems,
    },
  };
}

// ── editing ─────────────────────────────────────────────────────────────────

export type EditOutcome = { ok: true; output: string } | ({ ok: false } & Failure);

/** Run one edit. Exit 0: done. Exit 1 with problems: refused (nothing written), the problems named. Anything else: an error. */
export async function applyEdit(run: Runner, projectId: string, req: EditRequest): Promise<EditOutcome> {
  const r = await run(editArgs(projectId, req));
  if (r.code === 0) return { ok: true, output: r.stdout.trim() };
  return { ok: false, ...parseFailure(r.code, r.stderr) };
}

export type RestoreOutcome = { ok: true } | ({ ok: false } & Failure);

/**
 * Put `target` (a saved version) back as the project's keelProfile: one `keel project profile replace`, the whole
 * profile as JSON on its stdin. It is checked and written as a whole under the file lock, so a version that is
 * refused (a reference that doesn't resolve on this Mac, a project still on a profile.json) changes nothing.
 */
export async function applyRestore(run: Runner, projectId: string, target: Json): Promise<RestoreOutcome> {
  const r = await run(['profile', 'replace', '--project', projectId], JSON.stringify(target));
  if (r.code === 0) return { ok: true };
  return { ok: false, ...parseFailure(r.code, r.stderr) };
}
