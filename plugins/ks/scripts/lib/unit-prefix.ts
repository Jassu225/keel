/**
 * The prefix of a project's unit ids: `AGW` makes `AGW-1`, `AGW-2`, … for work
 * that did not come from a tracker (docs/ks-flow-multi-project-spec.md, 8.10).
 *
 * The rule, from the repository's name (the last segment of its first remote,
 * else its folder's name), split into words on `-`, `_`, `.`, spaces and
 * lower→upper case changes:
 *   1 word   the first 3 letters (the whole word when it is shorter)
 *   2 words  the first 2 letters of the first + the first of the second
 *   3 words  the first letter of each
 *   4+       the first letters of the first four
 * upper case. Kept as long as nothing clashes: another project's prefix, or a
 * ticket key of the project itself (KarmaSuite's `KAR` is Linear's). On a clash
 * a person gives 1–4 letters or digits, starting with a letter.
 *
 * Pure: no git, no store. The callers gather the clash inputs.
 */
import { existsSync, readdirSync } from 'fs';
import * as path from 'path';

import type { ProjectEntry } from './project.js';

/** A prefix a person may give: 1–4 letters or digits, upper case, starting with a letter. */
export const PREFIX_RE = /^[A-Z][A-Z0-9]{0,3}$/;

/** What a person types, made a prefix: trimmed, upper case. Not checked. */
export function normalizePrefix(input: string): string {
  return input.trim().toUpperCase();
}

/** Why `prefix` cannot be one, or null. */
export function prefixProblem(prefix: string): string | null {
  return PREFIX_RE.test(prefix) ? null : `"${prefix}" is not a unit prefix: 1 to 4 letters or digits, starting with a letter`;
}

/** The repository's name: the last path segment of the first remote (so every Mac agrees), else the root folder's name. */
export function repoNameOf(entry: Pick<ProjectEntry, 'remotes' | 'roots'>): string {
  const remote = entry.remotes[0];
  if (remote) {
    const last = remote.split('/').filter(Boolean).pop();
    if (last) return last;
  }
  const root = entry.roots[0] ?? '';
  return path.basename(root.replace(/\/+$/, ''));
}

/**
 * The words of a name: split on every character that is not a letter or digit
 * (`-`, `_`, `.`, spaces…) and between a lower-case letter and an upper-case
 * one (`AgentWorks` → Agent, Works). Digits stay with their word.
 */
export function splitWords(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

/**
 * The prefix the rule gives a name, or null when it cannot be one (no letters,
 * or it would start with a digit: `2fa` → `2FA`).
 */
export function prefixFromName(name: string): string | null {
  const words = splitWords(name);
  let raw: string;
  if (words.length === 0) return null;
  if (words.length === 1) raw = words[0].slice(0, 3);
  else if (words.length === 2) raw = words[0].slice(0, 2) + words[1].slice(0, 1);
  else raw = words.slice(0, 4).map((w) => w[0]).join('');
  const prefix = raw.toUpperCase();
  return PREFIX_RE.test(prefix) ? prefix : null;
}

/** The ticket keys of a checkout: `KAR` for each `workflow/<user>/tickets/kar-123/`, upper case, sorted. */
export function ticketKeysIn(checkout: string): string[] {
  const keys = new Set<string>();
  const dirs = (d: string): string[] => {
    try {
      return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  const root = path.join(checkout, 'workflow');
  if (!existsSync(root)) return [];
  for (const user of dirs(root)) {
    for (const id of dirs(path.join(root, user, 'tickets'))) {
      const m = /^([A-Za-z][A-Za-z0-9]*)-\d+$/.exec(id);
      if (m) keys.add(m[1].toUpperCase());
    }
  }
  return [...keys].sort();
}

export interface PrefixClash {
  /** Prefixes other projects hold: this Mac's list and the board's store. A project's name is for the message. */
  otherPrefixes: Array<string | { prefix: string; project: string }>;
  /** The project's own ticket keys (the profile's `ticketPrefixes`, and `ticketKeysIn`). */
  ticketKeys: string[];
}

/** Why `candidate` cannot be this project's prefix, or null when nothing clashes (compared ignoring case). */
export function prefixConflict(candidate: string, clash: PrefixClash): string | null {
  const c = candidate.toUpperCase();
  for (const o of clash.otherPrefixes) {
    const prefix = typeof o === 'string' ? o : o.prefix;
    if (prefix.toUpperCase() === c) return typeof o === 'string' ? 'another project uses it' : `project ${o.project} uses it`;
  }
  if (clash.ticketKeys.some((k) => k.toUpperCase() === c)) return `it is a ticket key of this project (${c}-123)`;
  return null;
}

/** The numbers of the ids `<PREFIX>-<n>` among `names` (folders, branches), compared ignoring case. */
export function numbersOf(prefix: string, names: Iterable<string>): number[] {
  const re = new RegExp(`^${prefix.replace(/[^A-Za-z0-9]/g, '')}-(\\d+)$`, 'i');
  const out: number[] = [];
  for (const n of names) {
    const m = re.exec(n);
    if (m) out.push(Number(m[1]));
  }
  return out;
}

/** The highest number among `names`, 0 when there is none. */
export function highestNumber(prefix: string, names: Iterable<string>): number {
  return numbersOf(prefix, names).reduce((a, b) => Math.max(a, b), 0);
}
