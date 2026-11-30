// lib/person-old-master.ts — the quiet problem a sender of person-level changes
// raises while the master answers its `person.write` with `bad_request`
// (docs/ks-flow-links-spec.md section 37, M3). The master runs an older ks-flow
// (the same data format, so not `needs_update`) that does not know what this
// Mac writes: the changes stay in the queue (lib/peer/away-queue.ts) and are
// sent after the master is updated. One entry per master; it is closed when no
// `person.write` waits for that device any more. The key and the text live here,
// not in lib/person-problems.ts.

export const OLD_MASTER_PREFIX = 'person:old-master:';
export const OLD_MASTER_TITLE = 'The master runs an older ks-flow';

export function oldMasterKey(deviceId: string): string {
  return `${OLD_MASTER_PREFIX}${deviceId}`;
}

/** "The master (<name>) runs an older ks-flow (<version>): changes made on this Mac wait until it is updated." */
export function oldMasterText(name: string, version: string | null): string {
  return `The master (${name}) runs an older ks-flow (${version ?? 'version not known'}): changes made on this Mac wait until it is updated.`;
}
