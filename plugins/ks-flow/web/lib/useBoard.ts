'use client';
// useBoard — the board's store subscription (one instance, in
// lib/boardData.tsx's provider; pages read it with useBoardData()). It subscribes to the
// devices, the shared settings, work-units, and in-project sessions in real time and keeps the board
// components provider-agnostic: they never import a backend. Which backend it
// talks to is decided by cfg.dbProvider (resolved identically on the daemon):
//   - pocketbase (default): REST initial load + SSE realtime, local server.
//   - firestore: the board server's live stream (app/api/store/live, firebase-admin).
//
// One board for several devices (docs/ks-flow-links-spec.md section 8): from
// its own store this device takes only its own rows (its record, its cards and
// sessions; a row with no deviceId counts as its own), and the reminders only
// when it is the master device. The linked devices' records, cards and
// sessions, and the master's reminders on any other device, come from the
// link (lib/usePeers.ts); mergeBoard (lib/peerMerge.ts) puts them together, so
// `devices`, `workUnits`, `sessions` and `reminders` are the lists they always
// were. `settings` is board-settings.json's view (the shared blocks and the
// master device), from the same link feed; `self` is this device's id.
import { useEffect, useMemo, useRef, useState } from 'react';
import { openLive, type LiveStatus } from './liveStore';
import { isSelfMaster, mergeBoard, ownRows, type PeersData } from './peerMerge';
import { getPb } from './pocketbase';
import type { BoardConfig, DeviceDoc, ReminderDoc, SessionDoc, SettingsDoc, WorkUnitDoc } from './types';

export interface BoardData {
  /** This device's record, then every linked device's (forgotten ones included). */
  devices: DeviceDoc[];
  /** board-settings.json: the shared settings and masterDeviceId; null until the link feed sent it. */
  settings: SettingsDoc | null;
  /** This device's id. */
  self: string;
  workUnits: WorkUnitDoc[];
  sessions: SessionDoc[];
  reminders: ReminderDoc[];
  connected: boolean;
  /** Firestore offline mode: are the live listeners up, and how many writes
   * wait in the outbox. null with PocketBase. */
  storeStatus: LiveStatus | null;
  /** Re-pull everything from the store. Reusable by any UI action (e.g. after
   * removing a worktree) and by the header's manual refresh button. The live
   * subscription still pushes on its own; this is an explicit on-demand pull. */
  refresh: () => Promise<void>;
}

export function useBoard(cfg: BoardConfig, peers: PeersData): BoardData {
  const [devices, setDevices] = useState<DeviceDoc[]>([]);
  const [workUnits, setWorkUnits] = useState<WorkUnitDoc[]>([]);
  const [sessions, setSessions] = useState<SessionDoc[]>([]);
  const [reminders, setReminders] = useState<ReminderDoc[]>([]);
  const [connected, setConnected] = useState(false);
  const [storeStatus, setStoreStatus] = useState<LiveStatus | null>(null);
  // Populated by whichever backend subscribes; the returned refresh() proxies
  // to it so callers get a stable function identity.
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const self = cfg.deviceId;
  // PocketBase: the reminders are read from this store only on the master
  // device, so the subscription follows that (Firestore: the server decides).
  const pbMaster = cfg.dbProvider === 'pocketbase' ? isSelfMaster(peers.settings, self) : null;

  useEffect(() => {
    // No project configured yet: nothing to subscribe to (the pages say so).
    if (!cfg.projectId) return;
    const setters = { setDevices, setWorkUnits, setSessions, setReminders, setConnected, setStoreStatus };
    const register = (fn: () => Promise<void>): void => {
      reloadRef.current = fn;
    };
    if (cfg.dbProvider === 'pocketbase') {
      return subscribePocketbase(cfg, pbMaster === true, setters, register);
    }
    return subscribeFirestore(cfg, setters, register);
  }, [cfg, pbMaster]);

  const merged = useMemo(
    () => mergeBoard({ devices, workUnits, sessions, reminders }, peers, self),
    [devices, workUnits, sessions, reminders, peers, self],
  );

  return {
    devices: merged.devices,
    settings: merged.settings,
    self,
    workUnits: merged.workUnits,
    sessions: merged.sessions,
    reminders: merged.reminders,
    connected,
    storeStatus,
    refresh: () => reloadRef.current(),
  };
}

interface Setters {
  setDevices: (d: DeviceDoc[]) => void;
  setWorkUnits: (u: WorkUnitDoc[]) => void;
  setSessions: (s: SessionDoc[]) => void;
  setReminders: (r: ReminderDoc[]) => void;
  setConnected: (c: boolean) => void;
  setStoreStatus: (st: LiveStatus | null) => void;
}

type RegisterReload = (fn: () => Promise<void>) => void;

/** PocketBase: one REST load up front, then re-load on any matching SSE event.
 * The dataset is small, so re-fetching the full list on change is simpler and
 * flicker-free compared with merging per-record deltas. Rule 1: this device's
 * own record, cards and sessions only; the reminders only on the master. */
function subscribePocketbase(cfg: BoardConfig, isMaster: boolean, s: Setters, register: RegisterReload): () => void {
  const pb = getPb(cfg);
  const pid = cfg.projectId;
  const self = cfg.deviceId;
  let cancelled = false;

  const reload = async (): Promise<void> => {
    try {
      const [devs, wus, sess, rems] = await Promise.all([
        pb
          .collection('devices')
          .getFirstListItem(pb.filter('key={:k}', { k: self }))
          .then((r) => [{ ...(r.data as DeviceDoc), deviceId: self }])
          .catch(() => [] as DeviceDoc[]),
        pb
          .collection('work_units')
          .getFullList({ filter: pb.filter('projectKey={:k}', { k: pid }) })
          .then((rs) => ownRows(rs.map((r) => r.data as WorkUnitDoc).filter(Boolean), self)),
        pb
          .collection('sessions')
          .getFullList({ filter: pb.filter('projectKey={:k} && inProject=true', { k: pid }) })
          .then((rs) => ownRows(rs.map((r) => r.data as SessionDoc).filter(Boolean), self)),
        isMaster
          ? pb
              .collection('reminders')
              .getFullList({ filter: pb.filter('projectKey={:k}', { k: pid }) })
              .then((rs) => rs.map((r) => r.data as ReminderDoc))
              .catch(() => [] as ReminderDoc[])
          : Promise.resolve([] as ReminderDoc[]),
      ]);
      if (cancelled) return;
      s.setConnected(true);
      s.setDevices(devs);
      s.setWorkUnits(wus);
      s.setSessions(sess);
      s.setReminders(rems);
    } catch {
      if (!cancelled) s.setConnected(false);
    }
  };

  register(reload);
  void reload();

  const cols: Array<[string, string | undefined]> = [
    ['devices', pb.filter('key={:k}', { k: self })],
    ['work_units', pb.filter('projectKey={:k}', { k: pid })],
    ['sessions', pb.filter('projectKey={:k}', { k: pid })],
    ...(isMaster ? ([['reminders', pb.filter('projectKey={:k}', { k: pid })]] as Array<[string, string]>) : []),
  ];
  for (const [col, filter] of cols) {
    pb.collection(col)
      .subscribe('*', () => void reload(), filter ? { filter } : {})
      .catch(() => {
        // realtime unavailable (or the collection predates the migration) — the initial load still rendered
      });
  }

  return () => {
    cancelled = true;
    for (const [col] of cols) pb.collection(col).unsubscribe().catch(() => {});
  };
}

/** Firestore: the board's server streams the store (app/api/store/live); the
 * browser never talks to Firestore itself. */
function subscribeFirestore(cfg: BoardConfig, s: Setters, register: RegisterReload): () => void {
  const live = openLive('board', {
    onSnap: (key, docs) => {
      if (key === 'devices') s.setDevices(docs as DeviceDoc[]);
      else if (key === 'workUnits') s.setWorkUnits(docs as WorkUnitDoc[]);
      else if (key === 'sessions') s.setSessions(docs as SessionDoc[]);
      else if (key === 'reminders') s.setReminders(docs as ReminderDoc[]);
    },
    onConnected: (ok) => s.setConnected(ok),
    onStatus: (st) => s.setStoreStatus(st),
  });
  register(live.reload);
  return live.close;
}
