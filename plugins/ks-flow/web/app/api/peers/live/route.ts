// GET /api/peers/live — the linked devices, as Server-Sent Events, on both
// stores (docs/ks-flow-links-spec.md section 8). Everything comes from the
// files this device's daemon keeps in the data folder (lib/peersFeed.ts):
// the link states, each linked device's record, cards, sessions, commands,
// master events and backup runs, the master device's person-level topics with
// this device's waiting calls laid over them, board-settings.json's view and
// this device's door. No store is read, and no token is sent.
//
// The same event format as /api/store/live, every key `peers.<key>`:
//   event: snap    data: { key, docs, idField? }   the whole list
//   event: delta   data: { key, set, del }         what changed since
//   event: ready                                   everything was sent once
//   : ping                                         heartbeat every 25 s
// On Firestore the board asks /api/store/live?scope=…,peers instead, which
// sends the same keys on its one stream (lib/liveStore.ts).
import { deviceId } from '@/lib/device';
import { PeersFeed } from '@/lib/peersFeed';
import { serverConfig } from '@/lib/serverdb';

export const dynamic = 'force-dynamic';

const HEARTBEAT_MS = 25_000;

export async function GET(req: Request): Promise<Response> {
  const cfg = serverConfig();
  const self = deviceId(cfg.dataDir);
  const enc = new TextEncoder();
  let feed: PeersFeed | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const stop = (): void => {
    closed = true;
    feed?.stop();
    if (heartbeat) clearInterval(heartbeat);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const raw = (text: string): void => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(text));
        } catch {
          stop();
        }
      };
      const send = (event: string, data?: unknown): void => raw(`event: ${event}\ndata: ${JSON.stringify(data ?? null)}\n\n`);
      req.signal.addEventListener('abort', () => {
        if (closed) return;
        stop();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
      feed = new PeersFeed(cfg.dataDir, self, send);
      feed.start();
      send('ready');
      heartbeat = setInterval(() => raw(': ping\n\n'), HEARTBEAT_MS);
    },
    cancel() {
      stop();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
