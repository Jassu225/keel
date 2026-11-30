'use client';
// useActivity — the live parts of the Activity Log that the Briefing hook does
// not already hold: `master_events` (newest EVENTS) and a change signal for
// `backup_runs`. Backup runs themselves still come from GET /api/backup-runs,
// since a run's running / interrupted status needs its process checked on the
// server (src/lib/backup-runs.ts); `backupRunsVersion` goes up on every change
// to the collection so the page re-fetches at once instead of waiting to poll.
// Same two backends as useBriefing: PocketBase (REST load + SSE) or Firestore
// (the board server's live stream, app/api/store/live). Mounted once, by BoardDataProvider: one subscription per
// collection (PocketBase's unsubscribe() drops every listener on it).
//
// From its own store this device takes only its own master events and the
// commands sent to it (docs/ks-flow-links-spec.md, rule 1); every linked
// device's come from the link (lib/usePeers.ts), merged by mergeActivity
// (lib/peerMerge.ts). A change to a linked device's backup runs bumps
// `backupRunsVersion` too (/api/backup-runs adds their runs).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { openLive } from './liveStore';
import { mergeActivity, ownCommands, ownRows, type PeersData } from './peerMerge';
import { getPb } from './pocketbase';
import type { BoardConfig, DeviceCommandDoc, MasterEventDoc } from './types';

const EVENTS = 200;

export interface ActivityData {
  masterEvents: MasterEventDoc[];
  /** Bumped on each change to backup_runs. */
  backupRunsVersion: number;
  /** The message board's newest commands (this device's and every linked device's), newest first. */
  deviceCommands: DeviceCommandDoc[];
  loaded: boolean;
  refresh: () => Promise<void>;
}

const byAtDesc = (a: MasterEventDoc, b: MasterEventDoc): number => (b.at ?? '').localeCompare(a.at ?? '');

const COMMANDS = 200;
const byCreatedDesc = (a: DeviceCommandDoc, b: DeviceCommandDoc): number => (b.createdAt ?? '').localeCompare(a.createdAt ?? '');

export function useActivity(cfg: BoardConfig, peers: PeersData): ActivityData {
  const [masterEvents, setMasterEvents] = useState<MasterEventDoc[]>([]);
  const [backupRunsVersion, setVersion] = useState(0);
  const [deviceCommands, setCommands] = useState<DeviceCommandDoc[]>([]);
  const [loaded, setLoaded] = useState(false);
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const self = cfg.deviceId;

  useEffect(() => {
    if (!cfg.projectId) return;
    const bump = (): void => setVersion((v) => v + 1);
    const emit = (docs: MasterEventDoc[]): void => {
      setMasterEvents(ownRows(docs.filter(Boolean), cfg.deviceId).sort(byAtDesc));
      setLoaded(true);
    };
    const commands = (docs: DeviceCommandDoc[]): void => setCommands(ownCommands(docs.filter(Boolean), cfg.deviceId).sort(byCreatedDesc));
    return cfg.dbProvider === 'pocketbase'
      ? subscribePocketbase(cfg, emit, bump, commands, (fn) => (reloadRef.current = fn))
      : subscribeFirestore(emit, bump, commands, (fn) => (reloadRef.current = fn));
  }, [cfg]);

  // A linked device's backup runs changed: the Activity Log reads them again.
  const peerRuns = peers.backupRuns;
  const firstRuns = useRef(true);
  useEffect(() => {
    if (firstRuns.current) {
      firstRuns.current = false;
      return;
    }
    setVersion((v) => v + 1);
  }, [peerRuns]);

  const merged = useMemo(() => mergeActivity({ masterEvents, deviceCommands }, peers, self), [masterEvents, deviceCommands, peers, self]);
  const refresh = useCallback(() => reloadRef.current(), []);
  return { ...merged, backupRunsVersion, loaded, refresh };
}

function subscribePocketbase(
  cfg: BoardConfig,
  emit: (docs: MasterEventDoc[]) => void,
  bump: () => void,
  commands: (docs: DeviceCommandDoc[]) => void,
  register: (fn: () => Promise<void>) => void,
): () => void {
  const pb = getPb(cfg);
  const k = cfg.projectId;
  const self = cfg.deviceId;
  let cancelled = false;
  const loadEvents = async (): Promise<void> => {
    const docs = await pb
      .collection('master_events')
      .getList(1, EVENTS, { filter: pb.filter('projectKey={:k}', { k }), sort: '-at' })
      .then((res) => res.items.map((r) => r.data as MasterEventDoc))
      .catch(() => [] as MasterEventDoc[]); // collection missing until the migration runs
    if (!cancelled) emit(docs);
  };
  // The commands sent to this device (`device_commands` rows { uid, to, status, createdAt, data }).
  const loadCommands = async (): Promise<void> => {
    const docs = await pb
      .collection('device_commands')
      .getList(1, COMMANDS, { filter: pb.filter('to={:s}', { s: self }), sort: '-createdAt' })
      .then((res) => res.items.map((r) => r.data as DeviceCommandDoc).filter(Boolean))
      .catch(() => [] as DeviceCommandDoc[]); // collection missing until the migration runs
    if (!cancelled) commands(docs);
  };
  const load = async (): Promise<void> => {
    await Promise.all([loadEvents(), loadCommands()]);
  };
  register(load);
  void load();
  const filter = pb.filter('projectKey={:k}', { k });
  pb.collection('master_events')
    .subscribe('*', () => void loadEvents(), { filter })
    .catch(() => {});
  pb.collection('backup_runs')
    .subscribe('*', () => bump(), { filter })
    .catch(() => {});
  pb.collection('device_commands')
    .subscribe('*', () => void loadCommands(), { filter: pb.filter('to={:s}', { s: self }) })
    .catch(() => {});
  return () => {
    cancelled = true;
    for (const col of ['master_events', 'backup_runs', 'device_commands']) pb.collection(col).unsubscribe().catch(() => {});
  };
}

/** Firestore: the board server's live stream (app/api/store/live). */
function subscribeFirestore(
  emit: (docs: MasterEventDoc[]) => void,
  bump: () => void,
  commands: (docs: DeviceCommandDoc[]) => void,
  register: (fn: () => Promise<void>) => void,
): () => void {
  const live = openLive('activity', {
    onSnap: (key, docs) => {
      if (key === 'masterEvents') emit(docs as MasterEventDoc[]);
      else if (key === 'backupRuns') bump();
      else if (key === 'deviceCommands') commands(docs as DeviceCommandDoc[]);
    },
  });
  register(live.reload);
  return live.close;
}
