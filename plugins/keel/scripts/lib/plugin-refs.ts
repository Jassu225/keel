/**
 * References from a project's profile into plugins (docs/project-layers-contract.md,
 * section 3), and which plugins a project has switched on.
 *
 *   prompt file   `<plugin>:<relative path>`, e.g. `ks-karmasuite:rules/karmasuite.md`
 *   command       `<plugin>:<name>`, a `commands.<name>` entry of the plugin's keel-plugin.json
 *
 * A reference names a plugin, never a path on this Mac, and a plugin only counts
 * where it is switched on: the project's shared plugin list names it, as this Mac
 * applied it (its entry's `keelPluginsApplied`, `<name>@<marketplace>` each, this Mac's
 * own, written once every app here matches the shared `settings.keelPlugins`;
 * docs/app-neutral-setup-plan.md, section 2). A project without a list has only `keel`;
 * Claude Code's own switches are never read ("Step 10"). `keel` counts as switched on
 * wherever keel's own code runs.
 *
 * Hooks do the same with jq (lib/project.sh: ksp_plugin_on, ksp_ref_file); the two
 * are kept equal by lib/project-sh.spec.ts. A plugin's folder is found the way
 * `keel root` finds it (lib/keel-root.sh, ksr_live_root: never spawns `claude`).
 */
import { execFileSync } from 'child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

import { SCRIPTS_DIR } from './env.js';
import { findByRoot, readRegistry, registryPath } from './project.js';

export interface RefOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** projects.json to read the shared plugin list from. Default: KEEL_CONFIG_DIR of `env`, else this Mac's. */
  registryFile?: string;
  /** The folder of plugin `name`, or null. Default: the live `keel root` lookup, run from `root`. */
  pluginRoot?: (name: string, root: string) => string | null;
}

const REF_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.+)$/;

/** `<plugin>:<rest>` split in two; null when it is not that form. */
export function parseRef(ref: unknown): { plugin: string; rest: string } | null {
  if (typeof ref !== 'string') return null;
  const m = REF_RE.exec(ref);
  return m ? { plugin: m[1], rest: m[2] } : null;
}

const LISTED_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$/;

/**
 * The project's shared plugin list as this Mac applied it, `<name>@<marketplace>` entries (its
 * entry's `keelPluginsApplied`, this Mac's own), for the main checkout `root`; null until this Mac
 * applied one, or when the folder is in no listed project. lib/project.sh `_ksp_listed_plugins` is the twin.
 */
export function listedPlugins(root: string, opts: RefOptions = {}): string[] | null {
  const env = opts.env ?? process.env;
  const file = opts.registryFile ?? (env.KEEL_CONFIG_DIR ? path.join(env.KEEL_CONFIG_DIR, 'projects.json') : registryPath());
  let entry;
  try {
    entry = findByRoot(readRegistry(file), root, opts.home ?? homedir());
  } catch {
    return null;
  }
  const list = (entry as { keelPluginsApplied?: unknown } | null)?.keelPluginsApplied;
  if (!Array.isArray(list)) return null;
  return list.filter((x): x is string => typeof x === 'string' && LISTED_RE.test(x));
}

/**
 * Whether plugin `name` is on the project's shared list and this Mac hasn't applied that yet: its install is on
 * the way (keel-board's daemon, `keel setup sync`), so what the profile says of it is not wrong.
 */
export function pluginComing(name: string, root: string, opts: RefOptions = {}): boolean {
  const env = opts.env ?? process.env;
  const file = opts.registryFile ?? (env.KEEL_CONFIG_DIR ? path.join(env.KEEL_CONFIG_DIR, 'projects.json') : registryPath());
  try {
    const entry = findByRoot(readRegistry(file), root, opts.home ?? homedir()) as { settings?: { keelPlugins?: unknown } } | null;
    const list = entry?.settings?.keelPlugins;
    return Array.isArray(list) && list.includes(`${name}@keel`) && !pluginOn(name, root, opts);
  } catch {
    return false;
  }
}

/** The names of the plugins switched on for the project at `root`, `keel` always, sorted. */
export function pluginsOn(root: string, opts: RefOptions = {}): string[] {
  const on = new Set<string>(['keel']);
  for (const k of listedPlugins(root, opts) ?? []) on.add(k.replace(/@.*$/, ''));
  return [...on].sort();
}

/**
 * What to do when the project at `root` has a shared plugin list this Mac never applied, else null.
 * Such a project is not one with only keel: `keel start` stops, as create-worktree does
 * (lib/project.sh ksp_list_unapplied, the twin). Never in try mode, where nothing applies a list.
 */
export function unappliedList(root: string, opts: RefOptions = {}): string | null {
  const env = opts.env ?? process.env;
  if (env.KEEL_TRY === '1') return null;
  const file = opts.registryFile ?? (env.KEEL_CONFIG_DIR ? path.join(env.KEEL_CONFIG_DIR, 'projects.json') : registryPath());
  let entry: { settings?: { keelPlugins?: unknown }; keelPluginsApplied?: unknown } | null;
  try {
    entry = findByRoot(readRegistry(file), root, opts.home ?? homedir()) as typeof entry;
  } catch {
    return null;
  }
  const list = entry?.settings?.keelPlugins;
  if (!Array.isArray(list) || list.length === 0 || Array.isArray(entry?.keelPluginsApplied)) return null;
  return "This project's shared plugin list is not applied on this Mac yet, so its rules and setup would be missing. Run `keel setup sync`, then try again.";
}

/** The sources that have a Keel plugin of their own: one counts for a project only while its plugin is installed and switched on there (scripts/project-context keeps the same list). */
export const SOURCE_PLUGINS: Readonly<Record<string, string>> = { linear: 'keel-linear', slack: 'keel-slack', grain: 'keel-grain' };

/** Whether plugin `name` is switched on in the project at `root` (`keel` always is). */
export function pluginOn(name: string, root: string, opts: RefOptions = {}): boolean {
  return pluginsOn(root, opts).includes(name);
}

const KEEL_ROOT_SH = path.join(SCRIPTS_DIR, 'lib', 'keel-root.sh');

function liveRoot(name: string, root: string, opts: RefOptions): string | null {
  if (opts.pluginRoot) return opts.pluginRoot(name, root);
  try {
    const out = execFileSync('/bin/bash', ['-c', '. "$1" && ksr_live_root "$2"', 'keel-root', KEEL_ROOT_SH, name], {
      cwd: existsSync(root) ? root : undefined,
      env: opts.env ?? process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Plugin `name`'s folder on this Mac (`ksr_live_root`, as `keel root` finds it), looked
 * up from `cwd`; null when it is not found.
 */
export function livePluginRoot(name: string, cwd: string = process.cwd()): string | null {
  return liveRoot(name, cwd, {});
}

function real(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/** A path inside a plugin: relative, no `..`. */
function plainRelative(p: string): boolean {
  return p !== '' && !path.isAbsolute(p) && !p.split('/').includes('..');
}

/** The file `rel` of plugin `plugin` when it is a regular file whose real path is inside the plugin's real folder; else why not. */
function fileInPlugin(plugin: string, rel: string, root: string, opts: RefOptions): { file: string } | { problem: string } {
  if (!pluginOn(plugin, root, opts)) return { problem: `plugin ${plugin} is not switched on in this project` };
  const folder = liveRoot(plugin, root, opts);
  const realFolder = folder ? real(folder) : null;
  if (!realFolder) return { problem: `plugin ${plugin} was not found on this Mac` };
  const target = real(path.join(realFolder, rel));
  if (!target || !statSync(target).isFile()) return { problem: `${rel} does not exist in plugin ${plugin}` };
  if (!target.startsWith(realFolder + path.sep)) return { problem: `${rel} leads out of plugin ${plugin}` };
  return { file: target };
}

/** The absolute path of a prompt-file reference, or why it does not resolve. */
export function promptRefResult(ref: unknown, root: string, opts: RefOptions = {}): { file: string } | { problem: string } {
  const parsed = parseRef(ref);
  if (!parsed) return { problem: `"${String(ref)}" is not of the form <plugin>:<path>` };
  const { plugin, rest } = parsed;
  if (!plainRelative(rest) || !rest.endsWith('.md')) {
    return { problem: `"${String(ref)}": the path must be relative, end in .md and have no ".."` };
  }
  return fileInPlugin(plugin, rest, root, opts);
}

/**
 * A prompt-file reference (`<plugin>:<path>.md`) as the absolute real path of the
 * file, or null. It resolves when the plugin is switched on in the project at
 * `root` and found, the path is relative, ends in `.md` and has no `..`, the file
 * exists and its real path is inside the plugin's real folder.
 */
export function resolvePromptRef(ref: unknown, root: string, opts: RefOptions = {}): string | null {
  const r = promptRefResult(ref, root, opts);
  return 'file' in r ? r.file : null;
}

/** The real folder of plugin `name` as `keel root` finds it from the project at `root`; null when it is not found. Does not check that it is switched on. */
export function pluginFolder(name: string, root: string, opts: RefOptions = {}): string | null {
  const folder = liveRoot(name, root, opts);
  return folder ? real(folder) : null;
}

/** The parsed keel-plugin.json of a plugin folder; null when there is none or it is not one JSON object. */
export function readPluginManifest(folder: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(readFileSync(path.join(folder, 'keel-plugin.json'), 'utf8')) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The master-only plugins the plugins switched on in the project at `root` (`keel`
 * included) declare: the union of the `"masterPlugins": [ ... ]` string lists of
 * their keel-plugin.json files. A `master.plugins` entry of a profile of the new
 * shape (it arrives from the store) is loaded in the project's master only when
 * it is in here; lib/project.sh `ksp_master_plugin_declared` is the bash twin.
 */
export function declaredMasterPlugins(root: string, opts: RefOptions = {}): Set<string> {
  const out = new Set<string>();
  for (const plugin of pluginsOn(root, opts)) {
    const folder = pluginFolder(plugin, root, opts);
    const list = folder ? readPluginManifest(folder)?.masterPlugins : null;
    if (!Array.isArray(list)) continue;
    for (const name of list) if (typeof name === 'string' && name !== '') out.add(name);
  }
  return out;
}

/**
 * The plugins switched on in the project at `root` (name order, `keel` included)
 * whose keel-plugin.json declares `events.<event>` with a `before` or an `after`;
 * each with its folder. Plugins that are not found on this Mac are left out.
 */
export function pluginsAnswering(event: string, root: string, opts: RefOptions = {}): { plugin: string; folder: string; before?: string; after?: string }[] {
  const out: { plugin: string; folder: string; before?: string; after?: string }[] = [];
  for (const plugin of pluginsOn(root, opts)) {
    const folder = pluginFolder(plugin, root, opts);
    const events = folder ? readPluginManifest(folder)?.events : null;
    const e = events && typeof events === 'object' && !Array.isArray(events) ? (events as Record<string, unknown>)[event] : null;
    if (!folder || !e || typeof e !== 'object' || Array.isArray(e)) continue;
    const { before, after } = e as { before?: unknown; after?: unknown };
    if (typeof before !== 'string' && typeof after !== 'string') continue;
    out.push({ plugin, folder, ...(typeof before === 'string' ? { before } : {}), ...(typeof after === 'string' ? { after } : {}) });
  }
  return out;
}

/** The absolute path of a command reference, or why it does not resolve. */
export function commandRefResult(ref: unknown, root: string, opts: RefOptions = {}): { file: string } | { problem: string } {
  const parsed = parseRef(ref);
  if (!parsed) return { problem: `"${String(ref)}" is not of the form <plugin>:<name>` };
  const { plugin, rest: name } = parsed;
  if (!pluginOn(plugin, root, opts)) return { problem: `plugin ${plugin} is not switched on in this project` };
  const folder = liveRoot(plugin, root, opts);
  const realFolder = folder ? real(folder) : null;
  if (!realFolder) return { problem: `plugin ${plugin} was not found on this Mac` };
  let rel: unknown;
  try {
    const manifest = JSON.parse(readFileSync(path.join(realFolder, 'keel-plugin.json'), 'utf8')) as { commands?: unknown };
    const commands = manifest.commands;
    if (commands && typeof commands === 'object' && !Array.isArray(commands) && Object.hasOwn(commands, name)) {
      rel = (commands as Record<string, unknown>)[name];
    }
  } catch {
    // no keel-plugin.json, or not JSON: declares nothing
  }
  if (typeof rel !== 'string') return { problem: `plugin ${plugin} does not declare the command ${name} in its keel-plugin.json` };
  if (!plainRelative(rel)) return { problem: `${plugin}:${name} must name a relative path with no ".."` };
  const found = fileInPlugin(plugin, rel, root, opts);
  if ('problem' in found) return found;
  try {
    accessSync(found.file, constants.X_OK);
  } catch {
    return { problem: `${plugin}:${name} (${rel}) is not executable` };
  }
  return found;
}

/**
 * A command reference (`<plugin>:<name>`) as the absolute path of the executable
 * the plugin's keel-plugin.json declares as `commands.<name>`, or null. The
 * plugin must be switched on in the project; the path is relative, has no `..`,
 * is an executable file and its real path is inside the plugin's real folder. It
 * is run with the arguments keel gives it and no others.
 */
export function resolveCommandRef(ref: unknown, root: string, opts: RefOptions = {}): string | null {
  const r = commandRefResult(ref, root, opts);
  return 'file' in r ? r.file : null;
}
