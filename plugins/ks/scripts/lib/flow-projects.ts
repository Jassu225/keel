/**
 * Asking ks-flow's store whether a repository is a project already (D2): when a
 * second Mac adds a project, it takes the id the first Mac gave it instead of
 * making its own. `ks-flow projects find --remote <r>… --json` prints the
 * store's project row that shares a remote, or `{}`; it exits 2 when the store
 * cannot answer.
 */
import { spawnSync } from 'child_process';
import * as path from 'path';
import { SCRIPTS_DIR } from './env.js';
import { isValidId } from './project.js';

export type StoreProject =
  | { kind: 'row'; id: string; name: string; unitPrefix?: string }
  | { kind: 'none' }
  /** ks-flow is not set up on this Mac (`ks-root ks-flow` finds nothing), or there is no remote to ask by. */
  | { kind: 'no-flow' }
  | { kind: 'unavailable'; reason: string };

/** Runs a command; null when it could not be started. */
export type Runner = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string } | null;

export const run: Runner = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

export function findStoreProject(remotes: string[], runner: Runner = run, ksRoot: string = path.join(SCRIPTS_DIR, 'ks-root')): StoreProject {
  if (remotes.length === 0) return { kind: 'no-flow' };
  // Try mode (KS_TRY=1) needs no gate here: the ks-flow it runs inherits
  // KS_TRY and KS_FLOW_DATA, so it reads the try board's own store, never the
  // normal one (bin/ks-flow refuses the normal data folder under KS_TRY).
  const root = runner(ksRoot, ['ks-flow']);
  const flowRoot = root && root.status === 0 ? root.stdout.trim() : '';
  if (!flowRoot) return { kind: 'no-flow' };
  const args = ['projects', 'find', '--json'];
  for (const r of remotes) args.push('--remote', r);
  const out = runner(path.join(flowRoot, 'bin', 'ks-flow'), args);
  if (!out) return { kind: 'no-flow' };
  if (out.status !== 0) return { kind: 'unavailable', reason: out.stderr.trim() || `exit ${out.status}` };
  let row: { uid?: unknown; id?: unknown; name?: unknown };
  try {
    row = JSON.parse(out.stdout) as typeof row;
  } catch {
    return { kind: 'unavailable', reason: 'unreadable answer' };
  }
  const id = typeof row.uid === 'string' ? row.uid : typeof row.id === 'string' ? row.id : '';
  if (!id) return { kind: 'none' };
  if (!isValidId(id)) return { kind: 'unavailable', reason: `the store's project id "${id}" is not a valid id` };
  const unitPrefix = typeof (row as { unitPrefix?: unknown }).unitPrefix === 'string' ? ((row as { unitPrefix: string }).unitPrefix || undefined) : undefined;
  return { kind: 'row', id, name: typeof row.name === 'string' ? row.name : '', ...(unitPrefix ? { unitPrefix } : {}) };
}

// ── unit ids: `ks-flow projects list | set-prefix | next-unit` (spec 8.10) ───

/** One project row of the store, as `projects list --json` prints it. */
export interface StoreProjectRow {
  uid: string;
  name: string;
  unitPrefix: string | null;
}

/**
 * What a call to ks-flow came to:
 *   ok          it answered (`value`);
 *   refused     ks-flow answered no (exit 1 with its "refused:" line): `reason`;
 *   no-flow     ks-flow is not set up on this Mac;
 *   unavailable it could not answer (exit 2 or anything else: offline, writes off,
 *               no row for the project yet, not built): `reason`.
 */
export type FlowCall<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'refused'; reason: string }
  | { kind: 'no-flow' }
  | { kind: 'unavailable'; reason: string };

function callFlow(args: string[], runner: Runner, ksRoot: string): FlowCall<string> {
  // Try mode included: the ks-flow run here answers from the try board's store (see findStoreProject).
  const root = runner(ksRoot, ['ks-flow']);
  const flowRoot = root && root.status === 0 ? root.stdout.trim() : '';
  if (!flowRoot) return { kind: 'no-flow' };
  const out = runner(path.join(flowRoot, 'bin', 'ks-flow'), args);
  if (!out) return { kind: 'no-flow' };
  const said = out.stderr.trim();
  // Only ks-flow's own "refused:" line is a refusal: a missing build also exits 1.
  if (out.status === 1 && /ks-flow: refused:/.test(said)) return { kind: 'refused', reason: said.replace(/^ks-flow: refused:\s*/m, '').split('\n')[0] };
  if (out.status !== 0) return { kind: 'unavailable', reason: said.split('\n')[0] || `exit ${out.status}` };
  return { kind: 'ok', value: out.stdout };
}

/** Every project row of the store (`ks-flow projects list --json`). */
export function listStoreProjects(runner: Runner = run, ksRoot: string = path.join(SCRIPTS_DIR, 'ks-root')): FlowCall<StoreProjectRow[]> {
  const r = callFlow(['projects', 'list', '--json'], runner, ksRoot);
  if (r.kind !== 'ok') return r;
  try {
    const data = JSON.parse(r.value) as unknown;
    if (!Array.isArray(data)) throw new Error('not a list');
    const rows = data.flatMap((d): StoreProjectRow[] => {
      const o = d as { uid?: unknown; name?: unknown; unitPrefix?: unknown };
      return typeof o?.uid === 'string'
        ? [{ uid: o.uid, name: typeof o.name === 'string' ? o.name : o.uid, unitPrefix: typeof o.unitPrefix === 'string' && o.unitPrefix ? o.unitPrefix : null }]
        : [];
    });
    return { kind: 'ok', value: rows };
  } catch {
    return { kind: 'unavailable', reason: 'unreadable answer' };
  }
}

/** Set `projects/<id>.unitPrefix` in the store (a transaction that refuses a prefix another project has). */
export function setStorePrefix(id: string, prefix: string, runner: Runner = run, ksRoot: string = path.join(SCRIPTS_DIR, 'ks-root')): FlowCall<void> {
  const r = callFlow(['projects', 'set-prefix', id, prefix, '--json'], runner, ksRoot);
  return r.kind === 'ok' ? { kind: 'ok', value: undefined } : r;
}

/** The next unit number of the project, never below `atLeast` (`ks-flow projects next-unit`). */
export function nextStoreUnit(id: string, atLeast: number, runner: Runner = run, ksRoot: string = path.join(SCRIPTS_DIR, 'ks-root')): FlowCall<number> {
  const r = callFlow(['projects', 'next-unit', id, '--at-least', String(atLeast), '--json'], runner, ksRoot);
  if (r.kind !== 'ok') return r;
  try {
    const n = (JSON.parse(r.value) as { number?: unknown }).number;
    if (typeof n === 'number' && Number.isInteger(n) && n >= 1) return { kind: 'ok', value: n };
  } catch {
    // fall through
  }
  return { kind: 'unavailable', reason: 'unreadable answer' };
}

/** The unit ids of the project's cards in the store, every device's (`ks-flow projects units`): ks-start's fallback when no number could be handed out. */
export function storeCardUnits(id: string, runner: Runner = run, ksRoot: string = path.join(SCRIPTS_DIR, 'ks-root')): FlowCall<string[]> {
  const r = callFlow(['projects', 'units', id, '--json'], runner, ksRoot);
  if (r.kind !== 'ok') return r;
  try {
    const units = (JSON.parse(r.value) as { units?: unknown }).units;
    if (Array.isArray(units)) return { kind: 'ok', value: units.filter((u): u is string => typeof u === 'string') };
  } catch {
    // fall through
  }
  return { kind: 'unavailable', reason: 'unreadable answer' };
}
