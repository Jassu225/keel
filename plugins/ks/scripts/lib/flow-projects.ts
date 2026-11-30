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
  | { kind: 'row'; id: string; name: string }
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
  // Try mode (KS_TRY=1): its store is its own, so the normal board's project row says nothing about it.
  if (process.env.KS_TRY === '1') return { kind: 'no-flow' };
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
  return { kind: 'row', id, name: typeof row.name === 'string' ? row.name : '' };
}
