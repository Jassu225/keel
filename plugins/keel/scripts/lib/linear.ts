// Linear for keel's own scripts (keel start, keel-start-ticket), through
// the keel-linear plugin's `linear` command with --json. keel itself has no
// Linear code: without keel-linear these stop and say to install it, and
// everything that is not a Linear ticket (keel start, units) works as before.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { SCRIPTS_DIR } from './env.js';

/**
 * The folder the user ran the script in (the keel wrappers cd into scripts/ and
 * export it as KEEL_ORIGINAL_DIR): keel root finds the plugin installed for that
 * project, and the plugin's source guard judges that project, not keel's folder.
 */
function callerDir(): string {
  const dir = process.env.KEEL_ORIGINAL_DIR;
  return dir && existsSync(dir) ? dir : process.cwd();
}

/** The keel-linear plugin's `linear` wrapper, or null when keel-linear is not installed. */
export function linearBin(keelRoot: string = path.join(SCRIPTS_DIR, 'keel-root')): string | null {
  try {
    // --live: never `claude plugin list`, so a missing keel-linear costs nothing.
    const root = execFileSync(keelRoot, ['keel-linear', '--live'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], cwd: callerDir(), timeout: 10_000 }).trim();
    const bin = path.join(root, 'scripts', 'linear');
    return root && existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

export const NO_LINEAR = 'Linear tickets need the keel-linear plugin: add it to this project (keel project plugins add keel-linear@keel, after keel project plugins seed if it has no plugin list yet, then keel setup sync), then try again.';

/** `linear <args> --json`, parsed. Throws with the command's own message when it fails. */
export function linearJson<T>(args: string[], bin: string | null = linearBin()): T {
  if (!bin) throw new Error(NO_LINEAR);
  let out: string;
  try {
    out = execFileSync(bin, [...args, '--json'], { cwd: callerDir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`linear ${args.join(' ')}: ${(err.stderr ?? '').trim() || err.message}`);
  }
  return JSON.parse(out) as T;
}

/** Linear's numeric priority as a name. */
export function priorityName(priority: number | null | undefined): string {
  const names: Record<number, string> = { 0: 'None', 1: 'Urgent', 2: 'High', 3: 'Medium', 4: 'Low' };
  return priority !== null && priority !== undefined ? names[priority] || 'None' : 'None';
}

/** `linear user me --json` */
export interface LinearUser {
  id: string;
  name: string;
  email: string | null;
  displayName: string | null;
}

/** `linear issue get <id> --full --json` (the fields keel reads) */
export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description: string | null;
  state: { id: string; name: string } | null;
  assignee: { id: string; name: string } | null;
  project: { id: string; name: string; url: string } | null;
  labels: { id: string; name: string }[];
  priority: number | null;
  estimate: number | null;
  dueDate: string | null;
  branchName: string | null;
  createdAt: string;
  updatedAt: string;
  attachments?: { url: string | null }[];
}

/** `linear project get <id> --json` (the fields keel reads) */
export interface LinearProject {
  id: string;
  name: string;
  url: string;
  description: string | null;
  status: { id: string; name: string } | null;
  lead: { id: string; name: string } | null;
  initiatives: { id: string; name: string }[];
  priority: number | null;
  startDate: string | null;
  createdAt: string;
  updatedAt: string;
}

/** `linear issue list --json` (the fields keel reads) */
export interface LinearIssueRow {
  id: string;
  identifier: string;
  title: string;
  state: string;
}
