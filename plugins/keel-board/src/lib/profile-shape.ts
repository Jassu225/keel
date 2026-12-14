// lib/profile-shape.ts — the SHAPE checks of a profile (docs/project-layers-contract.md sections 2 and 4), with no
// reference resolved. A profile that arrives from the store is written to this Mac's projects.json only when it
// passes: a resolvable reference is this Mac's business (reported, not refused), but a profile that is not of the
// shape would be written into a file every keel script reads. `keel-project profile check` always resolves
// references and has no shape-only mode, so the rules are kept here, the same as keel's
// plugins/keel/scripts/lib/profile-check.ts with `resolveRefs: false` (one line per problem, naming the field).
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** `<plugin>:<rest>` (keel's plugin-refs.ts REF_RE). */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*:.+$/;

function unknownKeys(obj: Record<string, unknown>, allowed: string[], at: string, out: string[]): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) out.push(`${at ? `${at}.${key}` : key}: not a field of a profile`);
}

function stringList(value: unknown, field: string, out: string[]): string[] | null {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    out.push(`${field}: must be a list of strings`);
    return null;
  }
  return value as string[];
}

function str(value: unknown, field: string, out: string[]): void {
  if (typeof value !== 'string' || value.trim() === '') out.push(`${field}: must be a non-empty string`);
}

function refList(value: unknown, field: string, out: string[]): void {
  stringList(value, field, out)?.forEach((ref, i) => {
    if (!REF_RE.test(ref)) out.push(`${field}[${i}]: "${ref}" is not of the form <plugin>:<path>`);
  });
}

/** The problems of a profile's shape, one line each; empty means it passes. */
export function profileShapeProblems(profile: unknown): string[] {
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
        stringList(w.copy, 'worktree.copy', out)?.forEach((item, i) => {
          if (item === '' || item.startsWith('/') || item.startsWith('~') || item.split('/').includes('..')) {
            out.push(`worktree.copy[${i}]: "${item}" must be a path inside the checkout (relative, no "..", no leading "/" or "~")`);
          }
        });
      }
    }
  }

  if (profile.rules !== undefined) refList(profile.rules, 'rules', out);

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
        if (s.start !== undefined && (typeof s.start !== 'string' || !REF_RE.test(s.start))) out.push(`${at}.start: must be of the form <plugin>:<command>`);
      });
    }
  }

  if (profile.master !== undefined) {
    const m = profile.master;
    if (!isObject(m)) out.push('master: must be an object');
    else {
      unknownKeys(m, ['plugins', 'rules'], 'master', out);
      if (m.plugins !== undefined) stringList(m.plugins, 'master.plugins', out);
      if (m.rules !== undefined) refList(m.rules, 'master.rules', out);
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
