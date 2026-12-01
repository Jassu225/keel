// lib/unit-prefix-sync.ts — the unit ids' shared facts on `projects/<id>`
// (docs/ks-flow-multi-project-spec.md 8.10, review round 25 M1 and L11). The
// daemon calls it with its contexts and the rows it has; the effects are injected.
//   - A prefix that reached only this Mac's registry (the store was offline, or
//     the project's row did not exist yet) is put on the row.
//   - A row whose prefix differs from the registry's (changed on another Mac),
//     or a registry with none: the store wins, the registry takes the row's
//     (`adopt`: the keel plugin's `keel-project prefix <P> --project <id> --from-store`).
//   - The row's counter `nextUnit` is raised (only upward) to 1 + the highest
//     `<PREFIX>-<n>` among the project's cards and unit folders, so a number
//     handed out offline (or given with `keel-start --id`) is never handed out again.
import { ProjectRowMissingError, UnitPrefixTakenError, type DeviceStore, type ProjectDoc } from './db/types.js';
import { unitPrefixAction, type ProjectContext } from './projects.js';

export interface PrefixSyncDeps {
  store: Pick<DeviceStore, 'setUnitPrefix'> & Partial<Pick<DeviceStore, 'raiseNextUnit'>>;
  /** The daemon may write this project's rows (followed, confirmed, writable). */
  mayWrite(projectId: string): boolean;
  log(line: string): void;
  problem(key: string, title: string, message: string): void;
  problemSolved(key: string, quiet?: boolean): void;
  /** Lines logged already (kept by the caller across calls): one per state. */
  logged: Set<string>;
  /**
   * Put the store's prefix into this Mac's registry (the registry is the keel
   * plugin's: the daemon runs its `keel-project prefix --from-store`). Absent:
   * the row is left as it is and the difference logged once.
   */
  adopt?(context: ProjectContext, prefix: string): { ok: true } | { ok: false; error: string };
  /** The unit ids this Mac sees for a project: its cards (every device's) and its unit folders. Absent: the counter is left alone. */
  unitNames?(projectId: string): Iterable<string>;
}

/** The numbers of the ids `<PREFIX>-<n>` among `names`, compared ignoring case (plugins/keel/scripts/lib/unit-prefix.ts numbersOf). */
export function highestUnitNumber(prefix: string, names: Iterable<string>): number {
  const re = new RegExp(`^${prefix.replace(/[^A-Za-z0-9]/g, '')}-(\\d+)$`, 'i');
  let max = 0;
  for (const n of names) {
    const m = re.exec(n);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * For each context with a row it may write:
 *   registry prefix, row none → `setUnitPrefix` (the transaction that refuses
 *     another project's prefix): refused → logged once and the error
 *     `job:unit-prefix:<id>` naming `keel-project prefix`;
 *   row prefix differs from the registry's, or the registry has none → the
 *     store wins: `adopt` (a failure is that error too);
 *   then the counter (raiseNextUnit) from the row's prefix.
 */
export async function syncUnitPrefixRows(contexts: readonly ProjectContext[], rows: readonly ProjectDoc[], d: PrefixSyncDeps): Promise<void> {
  for (const c of contexts) {
    const row = rows.find((r) => r.uid === c.id);
    if (!row || !d.mayWrite(c.id)) continue;
    const key = `job:unit-prefix:${c.id}`;
    const once = (tag: string, line: string): void => {
      if (d.logged.has(`${c.id}:${tag}`)) return;
      d.logged.add(`${c.id}:${tag}`);
      d.log(line);
    };
    const action = c.unitPrefix ? unitPrefixAction(c.unitPrefix, row.unitPrefix) : row.unitPrefix ? 'differs' : 'none';
    if (action === 'none') {
      if (c.unitPrefix) d.problemSolved(key, true);
    } else if (action === 'differs') {
      const theirs = row.unitPrefix as string;
      if (!d.adopt) {
        once(`differs:${c.unitPrefix ?? '-'}:${theirs}`, `projects: ${c.name}: this Mac's unit prefix ${c.unitPrefix ?? '(none)'} differs from the store's ${theirs}; the row is left as it is (keel-project prefix ${theirs} follows it)`);
      } else {
        const out = d.adopt(c, theirs);
        if (out.ok) {
          d.log(`projects: ${c.name}: unit prefix ${theirs} taken from the store${c.unitPrefix ? ` (was ${c.unitPrefix} on this Mac)` : ''}`);
          d.problemSolved(key, true);
        } else {
          once(`adopt:${theirs}:${out.error}`, `projects: ${c.name}: the store's unit prefix ${theirs} not taken into this Mac's list (${out.error})`);
          d.problem(key, `Unit prefix (${c.name})`, `The store's unit prefix for ${c.name} is ${theirs}, this Mac's list has ${c.unitPrefix ?? 'none'}, and it could not be changed: ${out.error}. Run: keel-project prefix ${theirs} --project ${c.id} --from-store`);
        }
      }
    } else {
      try {
        await d.store.setUnitPrefix(c.id, c.unitPrefix as string);
        d.log(`projects: ${c.name}: unit prefix ${c.unitPrefix} put on projects/${c.id}`);
        d.problemSolved(key, true);
      } catch (e) {
        if (e instanceof ProjectRowMissingError) continue;
        if (e instanceof UnitPrefixTakenError) {
          once(`taken:${c.unitPrefix}`, `projects: ${c.name}: unit prefix ${c.unitPrefix} refused by the store (${e.message})`);
          d.problem(key, `Unit prefix (${c.name})`, `The store refused the unit prefix ${c.unitPrefix}: ${e.message}. Choose another with: keel-project prefix <up to 4 letters or digits>`);
        } else once(`failed:${c.unitPrefix}`, `projects: ${c.name}: unit prefix ${c.unitPrefix} not put on the store yet (${(e as Error)?.message}); tried again on the next change`);
        continue;
      }
    }
    await raiseCounter(c, row, d, once);
  }
}

/** `projects/<id>.nextUnit` to 1 + the highest `<PREFIX>-<n>` seen (the row's prefix), only upward. */
async function raiseCounter(c: ProjectContext, row: ProjectDoc, d: PrefixSyncDeps, once: (tag: string, line: string) => void): Promise<void> {
  const prefix = row.unitPrefix;
  if (!prefix || !d.unitNames || !d.store.raiseNextUnit) return;
  const target = highestUnitNumber(prefix, d.unitNames(c.id)) + 1;
  const counter = typeof row.nextUnit === 'number' && Number.isFinite(row.nextUnit) ? row.nextUnit : 1;
  if (target <= counter) return;
  try {
    if (await d.store.raiseNextUnit(c.id, target)) d.log(`projects: ${c.name}: next unit number raised to ${prefix}-${target} (the highest seen is ${prefix}-${target - 1})`);
  } catch (e) {
    if (e instanceof ProjectRowMissingError) return;
    once(`counter:${target}`, `projects: ${c.name}: next unit number not raised to ${target} yet (${(e as Error)?.message}); tried again on the next change`);
  }
}
