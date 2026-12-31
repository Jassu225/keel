// lib/liveRegistry.ts — what each open browser stream reads (app/api/store/live;
// the listeners behind it are shared, lib/liveHub.ts), for the Processes page. Kept on globalThis:
// each route is its own bundle, and a module-level map would not be shared.

export type BoardListenerState = 'connecting' | 'live' | 'failed';

export interface BoardListener {
  key: string;
  state: BoardListenerState;
  /** When its last snapshot arrived (ms), or null. */
  dataAt: number | null;
  error: string | null;
}

export interface BoardStream {
  id: number;
  scopes: string[];
  openedAt: number;
  listeners: BoardListener[];
}

interface Registry {
  next: number;
  streams: Map<number, BoardStream>;
}

const g = globalThis as typeof globalThis & { __keelBoardLive?: Registry };
const reg: Registry = (g.__keelBoardLive ??= { next: 1, streams: new Map() });

/** A stream opened: its listeners start connecting. Returns its handle. */
export function openStream(scopes: string[], keys: string[]): {
  data(key: string): void;
  fail(key: string, error: string): void;
  close(): void;
} {
  const id = reg.next++;
  const s: BoardStream = {
    id,
    scopes,
    openedAt: Date.now(),
    listeners: keys.map((key) => ({ key, state: 'connecting', dataAt: null, error: null })),
  };
  reg.streams.set(id, s);
  const find = (key: string): BoardListener | undefined => s.listeners.find((l) => l.key === key);
  return {
    data(key) {
      const l = find(key);
      if (l) Object.assign(l, { state: 'live', dataAt: Date.now(), error: null });
    },
    fail(key, error) {
      const l = find(key);
      if (l) Object.assign(l, { state: 'failed', error });
    },
    close() {
      reg.streams.delete(id);
    },
  };
}

/** Every open stream, oldest first. */
export function boardStreams(): BoardStream[] {
  return [...reg.streams.values()].sort((a, b) => a.openedAt - b.openedAt);
}
