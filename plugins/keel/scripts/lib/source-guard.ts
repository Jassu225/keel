/**
 * A project's sources, enforced: `slack`, `linear` and `grain` refuse to run in
 * a project that does not use them.
 *
 * The tokens are per Mac and the commands are on PATH in every session, so in a
 * project that is not KarmaSuite nothing but written instructions would keep a
 * session from posting to KarmaSuite's Slack or changing its Linear. A message
 * sent to the wrong workspace cannot be taken back, so this is a check in code.
 *
 * The rule:
 *   - in a folder that is not in a project on this Mac's list: allowed, as
 *     before (the CLIs stay general tools; keel-board's daemon is unaffected);
 *   - in a project on the list: allowed only when its profile names the source
 *     (profile.json `sources`); a project without a profile names none; and
 *     linear, slack and grain only while their plugin (keel-linear, keel-slack,
 *     keel-grain) is switched on in the project;
 *   - `--outside-profile` lets one command through, for a deliberate one-off.
 *
 * It guards against accidents, not against intent: anyone who can type the
 * flag can get past it.
 */
import { pluginOn, SOURCE_PLUGINS } from './plugin-refs.js';
import { findProfile } from './profile.js';
import { resolveProject, type ResolveOptions } from './project.js';
import type { ProfileOptions } from './profile.js';

export const OUTSIDE_PROFILE_FLAG = '--outside-profile';

/** The names of the sources a profile describes: `"linear"` or `{ name: "linear", … }`. */
export function sourceNames(sources: unknown): string[] {
  if (!Array.isArray(sources)) return [];
  return sources.flatMap((s) => {
    if (typeof s === 'string') return [s];
    const name = s && typeof s === 'object' ? (s as { name?: unknown }).name : null;
    return typeof name === 'string' ? [name] : [];
  });
}

/** Why `source` may not be used from `cwd`, or null when it may. */
export function sourceRefusal(source: string, cwd: string, opts: ResolveOptions & ProfileOptions = {}): string | null {
  let here: ReturnType<typeof resolveProject>;
  try {
    here = resolveProject(cwd, opts);
  } catch {
    return null; // an unreadable list is the doctor's to report, not a reason to block a tool
  }
  if (!here) return null;
  const named = sourceNames(findProfile(here.project, opts)?.profile.sources);
  // A source with a Keel plugin of its own counts only while that plugin is switched on in the project (scripts/project-context).
  const root = here.root;
  const names = named.filter((n) => !SOURCE_PLUGINS[n] || pluginOn(SOURCE_PLUGINS[n], root, { home: opts.home, env: opts.env }));
  if (names.includes(source)) return null;
  if (named.includes(source)) {
    return (
      `this project (${here.project.id}) names ${source} in its profile, but the ${SOURCE_PLUGINS[source]} plugin is not switched on there, so ${source} is not one of its sources.\n` +
      `Switch ${SOURCE_PLUGINS[source]} on in the project (keel setup doctor says how), or add ${OUTSIDE_PROFILE_FLAG} for a deliberate one-off.`
    );
  }
  const own = ['its backlog file', 'what you say', ...names].join(', ');
  return (
    `this project (${here.project.id}) does not use ${source}. Its sources are: ${own}.\n` +
    `If you mean to use ${source} here anyway, once: add ${OUTSIDE_PROFILE_FLAG}. ` +
    `To make it one of the project's sources, name it in the project's profile (keel project profile).`
  );
}

/**
 * For a CLI's start: stop with the reason when this project does not use the
 * source. Takes `--outside-profile` out of the arguments so the CLI's own
 * parser never sees it. Asking for help is always allowed.
 */
export function guardSource(source: string, argv: string[] = process.argv): void {
  const at = argv.indexOf(OUTSIDE_PROFILE_FLAG);
  if (at !== -1) {
    argv.splice(at, 1);
    return;
  }
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h') || args[0] === 'help') return;
  const refusal = sourceRefusal(source, process.env.KEEL_ORIGINAL_DIR || process.cwd());
  if (!refusal) return;
  console.error(`${source}: ${refusal}`);
  process.exit(2);
}
