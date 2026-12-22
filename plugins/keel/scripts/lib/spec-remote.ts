// For the specs that install or update Keel in a fake home: the "remote" repository they do it from.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO = dirname(dirname(dirname(SCRIPTS)));
export const GIT_ID = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

/** Everything in `remote` (a repository, made when missing) replaced by `fill`'s files, as one commit. */
function commitTree(remote: string, message: string, fill: () => void): void {
  if (!existsSync(join(remote, '.git'))) {
    mkdirSync(remote, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: remote });
  }
  for (const f of readdirSync(remote)) if (f !== '.git') rmSync(join(remote, f), { recursive: true, force: true });
  fill();
  execFileSync('git', ['add', '-A'], { cwd: remote });
  execFileSync('git', ['commit', '-qm', message], { cwd: remote, env: { ...process.env, ...GIT_ID } });
}

/** This working tree as it is (tracked and new files, never what git ignores), committed to `remote`. */
export function releaseWorkingTree(remote: string): void {
  commitTree(remote, 'working tree', () => {
    const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: REPO, encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const f of files) {
      if (!existsSync(join(REPO, f))) continue; // deleted in the working tree
      mkdirSync(dirname(join(remote, f)), { recursive: true });
      copyFileSync(join(REPO, f), join(remote, f));
      chmodSync(join(remote, f), statSync(join(REPO, f)).mode & 0o777);
    }
  });
}

/** Whether this clone has `commit` (a shallow one may not). */
export function hasCommit(commit: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: REPO, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** The repository as it was at `commit`, committed to `remote`. */
export function releaseCommit(remote: string, commit: string): void {
  commitTree(remote, commit, () => {
    const tar = execFileSync('git', ['archive', '--format=tar', commit], { cwd: REPO, maxBuffer: 1 << 30 });
    execFileSync('tar', ['-xf', '-', '-C', remote], { input: tar });
  });
}
