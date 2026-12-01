// lib/unit-ids.ts — `keel-board projects list|set-prefix|next-unit`: the store's
// side of the unit ids `<PREFIX>-<n>` (docs/ks-flow-multi-project-spec.md 8.10).
// Pure over a DeviceStore so the exit codes are tested without a process.
//
// `units <id>`: the unit ids of the project's cards (keel-start's fallback).
// Exit codes (the keel plugin's keel-project and keel-start rely on them):
//   0 answered / written
//   1 refused (stderr says `keel-board: refused: <why>`): a prefix that is not 1-4 letters or digits starting with a
//     letter, or one another project has
//   2 usage, or the store can't answer (unreachable, writes off, no row for
//     the project yet): the caller falls back to what it has locally
import { ProjectRowMissingError, UnitPrefixTakenError, type DeviceStore } from './db/types.js';

/** A unit prefix: 1-4 letters or digits, starting with a letter (plugins/keel/scripts/lib/unit-prefix.ts PREFIX_RE). */
export const UNIT_PREFIX_RE = /^[A-Z][A-Z0-9]{0,3}$/;

export interface CliResult {
  code: number;
  /** Printed on stdout. */
  out?: string;
  /** Printed on stderr. */
  err?: string;
}

const usage = (): CliResult => ({
  code: 2,
  err: 'usage: keel-board projects list [--json] | set-prefix <project id> <PREFIX> [--json] | next-unit <project id> [--at-least <n>] [--json] | units <project id> [--json]',
});

/** `args`: what follows `projects`, positionals first (flags already parsed by the caller). */
export async function unitIdsCommand(
  store: DeviceStore,
  sub: string | undefined,
  pos: string[],
  opts: { json: boolean; atLeast?: string },
): Promise<CliResult> {
  if (sub === 'list') {
    let rows;
    try {
      rows = await store.getProjects();
    } catch (e) {
      return { code: 2, err: `can't read the store (${(e as Error).message})` };
    }
    const list = rows.map((r) => ({ uid: r.uid, name: r.name, unitPrefix: r.unitPrefix ?? null }));
    if (opts.json) return { code: 0, out: JSON.stringify(list, null, 2) };
    return { code: 0, out: list.length ? list.map((r) => `${r.uid}\t${r.name}\t${r.unitPrefix ?? '-'}`).join('\n') : 'no projects in the store' };
  }

  if (sub === 'set-prefix') {
    const [id, raw] = pos;
    if (!id || !raw) return usage();
    const prefix = raw.trim().toUpperCase();
    if (!UNIT_PREFIX_RE.test(prefix)) {
      return { code: 1, err: `refused: "${raw}" is not a unit prefix: 1 to 4 letters or digits, starting with a letter` };
    }
    try {
      await store.setUnitPrefix(id, prefix);
    } catch (e) {
      if (e instanceof UnitPrefixTakenError) return { code: 1, err: `refused: ${e.message}` };
      if (e instanceof ProjectRowMissingError) return { code: 2, err: e.message };
      return { code: 2, err: `can't write the store (${(e as Error).message})` };
    }
    return { code: 0, out: opts.json ? JSON.stringify({ uid: id, unitPrefix: prefix }) : `${id}: unit prefix ${prefix}` };
  }

  if (sub === 'next-unit') {
    const [id] = pos;
    if (!id) return usage();
    let atLeast = 1;
    if (opts.atLeast !== undefined) {
      atLeast = Number(opts.atLeast);
      if (!Number.isInteger(atLeast) || atLeast < 1) return { code: 2, err: `--at-least needs a whole number of 1 or more, not "${opts.atLeast}"` };
    }
    let number: number;
    try {
      number = await store.nextUnitNumber(id, atLeast);
    } catch (e) {
      if (e instanceof ProjectRowMissingError) return { code: 2, err: e.message };
      return { code: 2, err: `can't write the store (${(e as Error).message})` };
    }
    return { code: 0, out: opts.json ? JSON.stringify({ number }) : String(number) };
  }

  // The unit ids of the project's cards, every device's (keel-start's fallback reads
  // them when the store can't hand out a number but can still be read).
  if (sub === 'units') {
    const [id] = pos;
    if (!id) return usage();
    if (!store.getCardUnits) return { code: 2, err: "this store can't list cards" };
    let units: string[];
    try {
      units = await store.getCardUnits(id);
    } catch (e) {
      return { code: 2, err: `can't read the store (${(e as Error).message})` };
    }
    return { code: 0, out: opts.json ? JSON.stringify({ units }) : units.join('\n') };
  }

  return usage();
}
