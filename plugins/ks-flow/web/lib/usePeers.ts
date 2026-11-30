'use client';
// usePeers — the linked devices, live (GET /api/peers/live, or the `peers`
// scope of the Firestore stream: lib/liveStore.ts picks). One instance, in
// lib/boardData.tsx's provider: useBoard, useBriefing and useActivity merge
// their own store's data with it (lib/peerMerge.ts), and Settings → Devices
// reads the link states and the door from it. `settings` here is
// board-settings.json's view: the shared blocks and the master device.
import { useEffect, useState } from 'react';
import { openLive } from './liveStore';
import { EMPTY_PEERS, applyPeersSnap, type PeersData } from './peerMerge';
import type { BoardConfig } from './types';

export function usePeers(cfg: BoardConfig): PeersData {
  const [data, setData] = useState<PeersData>(EMPTY_PEERS);
  useEffect(() => {
    if (!cfg.projectId) return;
    const live = openLive('peers', {
      onSnap: (key, docs) => setData((prev) => applyPeersSnap(prev, key, docs)),
      onConnected: (ok) => {
        if (ok) setData((prev) => (prev.ready ? prev : { ...prev, ready: true }));
      },
    });
    return live.close;
  }, [cfg]);
  return data;
}
