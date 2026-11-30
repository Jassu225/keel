// lib/store-lines.ts — the "devices:" line of `ks-flow status` (store-check.ts).
//
// On Firestore a device's part of the store is set up once the first-start copy
// wrote `meta/port`; before that the daemon has still to copy it from the old
// shared layout. PocketBase has no such layout: its store is this Mac's own, so
// "not set up" only means the daemon has not written its first heartbeat (the
// device record, `meta/settings`) yet, and the sentence about the old layout
// would be wrong there.

export function devicesLine(o: { firestore: boolean; setUp: boolean; deviceCount: number | null; masterDeviceId: string | null; self: string }): string {
  if (o.setUp) {
    return `  devices: set up${o.deviceCount != null ? `, ${o.deviceCount} device(s)` : ''} (master device ${o.masterDeviceId}${o.masterDeviceId === o.self ? ', this one' : ''})`;
  }
  return o.firestore
    ? "  devices: this device's part of the store is not copied yet (the daemon copies it from the old shared layout when it starts: ks-flow start)"
    : "  devices: this device's record is not in the store yet (the daemon writes it at its first heartbeat: ks-flow start)";
}
