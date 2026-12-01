/**
 * A project's unit prefix, with what it needs from outside (docs/ks-flow-multi-project-spec.md 8.10):
 * the other projects' prefixes (this Mac's list, the board's store through
 * `keel-board projects list`), the project's ticket keys (its profile's
 * `ticketPrefixes`, the folders of its workflow), and saving one (the store
 * first, which refuses a prefix another project has, then the registry).
 * Shared by `keel-project add`/`prefix` and `keel-start`; the pure rules are in
 * lib/unit-prefix.ts.
 */
import { createInterface } from 'readline';
import type { Readable, Writable } from 'stream';

import {
  listStoreProjects,
  setStorePrefix,
  type FlowCall,
  type Runner,
  type StoreProjectRow,
} from './flow-projects.js';
import { highestNumber } from './unit-prefix.js';
import { findProfile, ticketPrefixesOf } from './profile.js';
import type { ProjectEntry, Registry } from './project.js';
import { normalizePrefix, prefixConflict, prefixFromName, prefixProblem, repoNameOf, ticketKeysIn, type PrefixClash } from './unit-prefix.js';

/** The store's rows when keel-board answered, else null (and why, for a line to the person). */
export function storeRowsOf(call: FlowCall<StoreProjectRow[]>): { rows: StoreProjectRow[] | null; note: string } {
  if (call.kind === 'ok') return { rows: call.value, note: '' };
  if (call.kind === 'no-flow') return { rows: null, note: '' };
  if (call.kind === 'refused') return { rows: null, note: call.reason };
  return { rows: null, note: `The board's store could not be asked (${call.reason}); only this Mac's projects were compared.` };
}

/** Asks the store for its project rows (once per command). */
export function askStore(runner?: Runner): { rows: StoreProjectRow[] | null; note: string } {
  return storeRowsOf(listStoreProjects(runner));
}

/** What a prefix of `project` must not equal: the other projects' prefixes and its own ticket keys. */
export function clashFor(project: ProjectEntry, root: string, registry: Registry, storeRows: StoreProjectRow[] | null): PrefixClash {
  const others: PrefixClash['otherPrefixes'] = [];
  for (const p of Object.values(registry.projects)) {
    if (p.id !== project.id && p.unitPrefix) others.push({ prefix: p.unitPrefix, project: `${p.name} (${p.id})` });
  }
  for (const r of storeRows ?? []) {
    if (r.uid !== project.id && r.unitPrefix) others.push({ prefix: r.unitPrefix, project: `${r.name} (${r.uid})` });
  }
  const profile = findProfile(project)?.profile;
  return { otherPrefixes: others, ticketKeys: [...new Set([...ticketPrefixesOf(profile), ...ticketKeysIn(root)])] };
}

export type PrefixDecision =
  /** The project has one already. */
  | { kind: 'have'; prefix: string }
  /** The board's store has one for this project (another Mac set it): take it. */
  | { kind: 'store'; prefix: string }
  /** The rule's prefix, and nothing clashes. */
  | { kind: 'computed'; prefix: string }
  /** The rule's prefix clashes (or none can be made from the name): a person chooses. */
  | { kind: 'conflict'; computed: string | null; reason: string };

export function decidePrefix(project: ProjectEntry, root: string, registry: Registry, storeRows: StoreProjectRow[] | null): PrefixDecision {
  if (project.unitPrefix) return { kind: 'have', prefix: project.unitPrefix };
  const mine = storeRows?.find((r) => r.uid === project.id)?.unitPrefix;
  if (mine) return { kind: 'store', prefix: mine };
  const name = repoNameOf(project);
  const computed = prefixFromName(name);
  if (!computed) return { kind: 'conflict', computed: null, reason: `no prefix can be made from the name "${name}"` };
  const reason = prefixConflict(computed, clashFor(project, root, registry, storeRows));
  return reason ? { kind: 'conflict', computed, reason } : { kind: 'computed', prefix: computed };
}

export interface SaveResult {
  /** `store`: the board's store has it too. `local`: this Mac's list only (`note` says why). */
  where: 'store' | 'local';
  note: string;
}

/**
 * Put `prefix` on the board's store row for `project`, which refuses a prefix
 * another project has (throws, with the reason). When the store cannot take it
 * (keel-board not set up, offline, writes off, no row for the project yet: the
 * daemon makes the row from this Mac's list) it stays local, with a note. The
 * caller then writes the registry.
 */
export function saveToStore(project: ProjectEntry, prefix: string, runner?: Runner): SaveResult {
  const call = setStorePrefix(project.id, prefix, runner);
  if (call.kind === 'ok') return { where: 'store', note: '' };
  if (call.kind === 'refused') throw new Error(`the board's store says: ${call.reason}`);
  if (call.kind === 'no-flow') return { where: 'local', note: '' };
  return {
    where: 'local',
    note: `Not in the board's store yet (${call.reason}); it is kept in this Mac's list, and the daemon puts it on the project's row when it makes one.`,
  };
}

/**
 * Asks at a terminal for a unit prefix when the rule's own clashes: 1 to 4
 * letters or digits, checked again for clashes, asked again until one is fine.
 * An empty answer (or the end of input) leaves the project without one: null.
 */
export async function askPrefix(
  why: string,
  clash: () => PrefixClash,
  io: { input?: Readable; output?: Writable } = {},
): Promise<string | null> {
  const output = io.output ?? process.stdout;
  const rl = createInterface({ input: io.input ?? process.stdin, output });
  // Lines are queued: input that arrives before the next question (a pipe, a paste) is not lost.
  const queue: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;
  let closed = false;
  rl.on('line', (line) => {
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(line);
    } else queue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    waiting?.(null);
    waiting = null;
  });
  const ask = (q: string) => {
    rl.setPrompt(q);
    rl.prompt();
    if (queue.length > 0) return Promise.resolve(queue.shift() as string);
    if (closed) return Promise.resolve(null);
    return new Promise<string | null>((resolve) => (waiting = resolve));
  };
  output.write(`${why}\n`);
  try {
    for (;;) {
      const answer = await ask('Unit prefix (1 to 4 letters or digits, e.g. AGW; empty to skip): ');
      if (answer === null || answer.trim() === '') return null;
      const prefix = normalizePrefix(answer);
      const problem = prefixProblem(prefix) ?? prefixConflict(prefix, clash());
      if (!problem) return prefix;
      output.write(`  ${problem}.\n`);
    }
  } finally {
    rl.close();
  }
}

// ── keel-start: the store's prefix and the next number (review round 25 M1, L11) ──

/**
 * The store's prefix for the project when it differs from this Mac's list's (or
 * the list has none): the store wins, since another Mac may have changed it
 * (`keel-project prefix` there), and the list takes it. Null when the store has
 * none for the project, could not be read, or agrees.
 */
export function storePrefixWins(registryPrefix: string | undefined, rows: StoreProjectRow[] | null, projectId: string): string | null {
  const theirs = rows?.find((r) => r.uid === projectId)?.unitPrefix;
  if (!theirs) return null;
  return theirs.toUpperCase() === (registryPrefix ?? '').toUpperCase() ? null : theirs;
}

/** `git branch -r` names without their remote (`origin/agw-3` → `agw-3`); `origin/HEAD -> …` lines are left out. */
export function remoteBranchNames(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.includes(' -> '))
    .map((l) => l.slice(l.indexOf('/') + 1))
    .filter(Boolean);
}

/**
 * The unit's number: the store's (`next-unit`, which never goes below
 * `localNext` and skips numbers whose card exists); when it could not hand one
 * out, one past the highest of this Mac's folders and branches (`localNext` - 1)
 * and of the store's cards when those can still be read (`cards`: offline they
 * can't; read-only they can). `note`: a line for the person, or ''.
 */
export function pickUnitNumber(
  prefix: string,
  localNext: number,
  call: FlowCall<number>,
  cards: () => FlowCall<string[]>,
): { n: number; note: string } {
  if (call.kind === 'ok') return { n: call.value, note: '' };
  if (call.kind === 'no-flow') return { n: localNext, note: '' };
  const why = call.reason;
  const seen = cards();
  if (seen.kind === 'ok') {
    const n = Math.max(localNext, highestNumber(prefix, seen.value) + 1);
    return { n, note: `The board's store could not give a number (${why}): using ${prefix}-${n} (this Mac's folders and branches, and the store's cards).` };
  }
  return { n: localNext, note: `The board's store could not give a number (${why}): using ${prefix}-${localNext} (this Mac's folders and branches).` };
}
