// lib/backupStreams.ts — stream keys for the backup actions, in one place so the
// button that starts a stream and every <SeeLogs> that reopens it agree.

/** The selected project's backup (the board's header button). */
export const BACKUP_ALL = 'backup:all';

/** One card's backup. `uid` is the card's id (`<projectId>~<unit>`). */
export function backupKey(uid: string): string {
  return `backup:${uid}`;
}

/** One card's restore. */
export function restoreKey(uid: string): string {
  return `restore:${uid}`;
}

/** One card's Remove. */
export function removeKey(uid: string): string {
  return `remove:${uid}`;
}

/** The key a backup stream also answers to once its run is recorded: an Activity Log (/activity) backup row's. */
export function backupRunKey(runUid: string): string {
  return `backup-run:${runUid}`;
}

/** The run id the backup CLI prints as it starts (`[keel-board backup] run <uid> started`), as stream aliases. */
export function backupRunAliases(output: string): string[] {
  return [...output.matchAll(/\[keel-board backup\] run (\S+) started/g)].map((m) => backupRunKey(m[1] ?? ''));
}
