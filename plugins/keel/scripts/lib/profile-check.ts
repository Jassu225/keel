/**
 * The checks on a profile of the new shape (docs/project-layers-contract.md,
 * section 4), run on every edit whichever way it was made.
 *
 * `checkProfile` returns the problems, each one line that names the field;
 * empty means good. Who acts on them: `keel project` refuses a write that has
 * problems, the board's daemon refuses to push a hand edit that has problems,
 * and a profile that arrives from the store is written even when its references
 * do not resolve on this Mac (the problem is reported, not refused).
 */
import { commandRefResult, declaredMasterPlugins, parseRef, pluginComing, pluginFolder, pluginOn, promptRefResult, SOURCE_PLUGINS, type RefOptions } from './plugin-refs.js';

export interface CheckContext {
  /** The project's main checkout: where "switched on in the project" is read. */
  root?: string;
  /** Also check that every reference resolves on this Mac (needs `root`). */
  resolveRefs: boolean;
}

/** Fields only the old profile.json had, with where their content went. */
const MOVED: Record<string, string> = {
  name: "the project's name is its entry's `name`",
  project: "the project's remotes are its entry's `remotes`",
  neon: "a value only one plugin reads lives under `settings.plugins.<plugin>` or in that plugin's own files",
  before: 'a plugin does this in its keel-plugin.json `events.worktree-setup`',
  setup: 'a plugin does this in its keel-plugin.json `events.worktree-setup`',
  use: 'the text is a file named in `rules` (`<plugin>:<path>.md`)',
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why the project at `root` can't use source `name` (its plugin not installed, or not switched on); null when it can, will once this Mac has applied its plugin list, or the source has no plugin. */
export function sourcePluginProblem(name: string, root: string, refs: RefOptions = {}): string | null {
  const plugin = SOURCE_PLUGINS[name];
  if (!plugin || pluginComing(plugin, root, refs)) return null;
  if (!pluginFolder(plugin, root, refs)) return `${name} needs the ${plugin} plugin, which is not installed for this project (in the checkout: keel project plugins add ${plugin}@keel, after keel project plugins seed if it has no plugin list yet, then keel setup sync)`;
  if (!pluginOn(plugin, root, refs)) return `${name} needs the ${plugin} plugin switched on in this project (keel project plugins add ${plugin}@keel, then keel setup sync)`;
  return null;
}

/** Problems for keys of `obj` that are not in `allowed`. */
function unknownKeys(obj: Record<string, unknown>, allowed: string[], at: string, out: string[]): void {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    const field = at ? `${at}.${key}` : key;
    const hint = MOVED[key] ? ` (${MOVED[key]})` : '';
    out.push(`${field}: not a field of a profile${hint}`);
  }
}

function stringList(value: unknown, field: string, out: string[]): string[] | null {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    out.push(`${field}: must be a list of strings`);
    return null;
  }
  return value as string[];
}

function str(value: unknown, field: string, out: string[]): string | null {
  if (typeof value !== 'string' || value.trim() === '') {
    out.push(`${field}: must be a non-empty string`);
    return null;
  }
  return value;
}

/** Each entry of a rules list: the `<plugin>:<path>` form and, when asked, resolvable. */
function checkRules(value: unknown, field: string, ctx: CheckContext, refs: RefOptions, out: string[]): void {
  const list = stringList(value, field, out);
  if (!list) return;
  list.forEach((ref, i) => {
    const at = `${field}[${i}]`;
    if (!parseRef(ref)) {
      out.push(`${at}: "${ref}" is not of the form <plugin>:<path>`);
    } else if (ctx.resolveRefs && ctx.root !== undefined) {
      const r = promptRefResult(ref, ctx.root, refs);
      if ('problem' in r) out.push(`${at}: ${r.problem}`);
    }
  });
}

/** Whether a profile of the new shape is good: the problems, one line each, naming the field. */
export function checkProfile(profile: unknown, ctx: CheckContext, refs: RefOptions = {}): string[] {
  const out: string[] = [];
  if (!isObject(profile)) return ['profile: must be one JSON object'];
  unknownKeys(profile, ['ticketPrefixes', 'worktree', 'rules', 'sources', 'master', 'review', 'knowledge'], '', out);

  if (profile.ticketPrefixes !== undefined) stringList(profile.ticketPrefixes, 'ticketPrefixes', out);

  if (profile.worktree !== undefined) {
    const w = profile.worktree;
    if (!isObject(w)) out.push('worktree: must be an object');
    else {
      unknownKeys(w, ['dir', 'ticket_names', 'copy'], 'worktree', out);
      if (w.dir !== undefined) str(w.dir, 'worktree.dir', out);
      if (w.ticket_names !== undefined && typeof w.ticket_names !== 'boolean') out.push('worktree.ticket_names: must be true or false');
      if (w.copy !== undefined) {
        const copy = stringList(w.copy, 'worktree.copy', out);
        copy?.forEach((item, i) => {
          if (item === '' || item.startsWith('/') || item.startsWith('~') || item.split('/').includes('..')) {
            out.push(`worktree.copy[${i}]: "${item}" must be a path inside the checkout (relative, no "..", no leading "/" or "~")`);
          }
        });
      }
    }
  }

  if (profile.rules !== undefined) checkRules(profile.rules, 'rules', ctx, refs, out);

  if (profile.sources !== undefined) {
    if (!Array.isArray(profile.sources)) out.push('sources: must be a list');
    else {
      profile.sources.forEach((s: unknown, i) => {
        const at = `sources[${i}]`;
        if (!isObject(s)) {
          out.push(`${at}: must be an object with a name`);
          return;
        }
        unknownKeys(s, ['name', 'can', 'recognises', 'start'], at, out);
        str(s.name, `${at}.name`, out);
        if (s.can !== undefined) stringList(s.can, `${at}.can`, out);
        if (s.recognises !== undefined) {
          if (typeof s.recognises !== 'string') out.push(`${at}.recognises: must be a string`);
          else {
            try {
              new RegExp(s.recognises);
            } catch {
              out.push(`${at}.recognises: not a regular expression`);
            }
          }
        }
        if (s.start !== undefined) {
          if (typeof s.start !== 'string' || !parseRef(s.start)) {
            out.push(`${at}.start: must be of the form <plugin>:<command>`);
          } else if (ctx.resolveRefs && ctx.root !== undefined) {
            const r = commandRefResult(s.start, ctx.root, refs);
            if ('problem' in r) out.push(`${at}.start: ${r.problem}`);
          }
        }
        // A source with a Keel plugin of its own is valid only while that plugin is installed and switched on here.
        if (ctx.resolveRefs && ctx.root !== undefined && typeof s.name === 'string') {
          const problem = sourcePluginProblem(s.name, ctx.root, refs);
          if (problem) out.push(`${at}: ${problem}`);
        }
      });
    }
  }

  if (profile.master !== undefined) {
    const m = profile.master;
    if (!isObject(m)) out.push('master: must be an object');
    else {
      unknownKeys(m, ['plugins', 'rules'], 'master', out);
      if (m.plugins !== undefined) {
        const list = stringList(m.plugins, 'master.plugins', out);
        // The profile may come from the store, so a name loads in the master only when a plugin switched on in the project declares it.
        if (list && list.length > 0 && ctx.resolveRefs && ctx.root !== undefined) {
          const declared = declaredMasterPlugins(ctx.root, refs);
          list.forEach((name, i) => {
            if (name === 'keel-master' || declared.has(name)) return;
            out.push(`master.plugins[${i}]: "${name}" is not declared in the "masterPlugins" of any plugin switched on in this project (its keel-plugin.json), so the master would not load it`);
          });
        }
      }
      if (m.rules !== undefined) checkRules(m.rules, 'master.rules', ctx, refs, out);
    }
  }

  if (profile.review !== undefined) {
    const r = profile.review;
    if (!isObject(r)) out.push('review: must be an object');
    else {
      unknownKeys(r, ['loop', 'rerequest'], 'review', out);
      if (r.loop !== undefined) str(r.loop, 'review.loop', out);
      if (r.rerequest !== undefined) str(r.rerequest, 'review.rerequest', out);
    }
  }

  if (profile.knowledge !== undefined) {
    const k = profile.knowledge;
    if (!isObject(k)) out.push('knowledge: must be an object');
    else {
      unknownKeys(k, ['path'], 'knowledge', out);
      if (k.path !== undefined) str(k.path, 'knowledge.path', out);
    }
  }

  return out;
}
