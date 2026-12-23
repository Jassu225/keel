// A stand-in for Cloud Storage, for tests: the few calls lib/archive-core.ts makes (list,
// upload, download, stat, delete), kept in memory. The client talks to it through
// STORAGE_EMULATOR_HOST, which also turns its sign-in off. Shared with keel's real-Codex
// test (plugins/keel/scripts/codex-test/codex-backup.test.mjs), so it is plain JavaScript.
import { createHash } from 'node:crypto';
import http from 'node:http';

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  return c >>> 0;
});
function crc32c(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  const out = Buffer.alloc(4);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return out.toString('base64');
}

/** The parts of a multipart/related body: [metadata JSON, the content]. */
function parts(body, type) {
  const sep = Buffer.from(`--${type.match(/boundary="?([^";]+)/)[1]}`);
  const out = [];
  let at = body.indexOf(sep);
  while (at >= 0) {
    const next = body.indexOf(sep, at + sep.length);
    if (next < 0) break;
    const part = body.subarray(at + sep.length, next);
    out.push(part.subarray(part.indexOf('\r\n\r\n') + 4, part.length - 2));
    at = next;
  }
  return out;
}

/** Starts it. → { url, objects: Map<name, { data, metadata }>, close } */
export async function fakeGcs() {
  const objects = new Map();
  const pending = new Map();
  let generation = 0;
  const resource = (name) => {
    const o = objects.get(name);
    return { kind: 'storage#object', name, bucket: 'b', size: String(o.data.length), updated: o.updated, generation: o.generation, crc32c: crc32c(o.data), md5Hash: createHash('md5').update(o.data).digest('base64'), metadata: o.metadata };
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      const store = (name, data, metadata) => {
        objects.set(name, { data, metadata, updated: new Date().toISOString(), generation: String(++generation) });
        json(200, resource(name));
      };
      if (url.pathname.includes('/upload/')) {
        const body = Buffer.concat(chunks);
        // Resumable (files): a POST with the metadata, answered with the address the content is PUT to.
        if (req.method === 'PUT') {
          const { name, metadata } = pending.get(url.searchParams.get('upload_id'));
          return store(name, body, metadata);
        }
        if (url.searchParams.get('uploadType') === 'resumable') {
          const id = String(pending.size + 1);
          pending.set(id, { name: url.searchParams.get('name'), metadata: body.length ? JSON.parse(body.toString('utf8')).metadata : undefined });
          res.writeHead(200, { location: `http://${req.headers.host}${url.pathname}?upload_id=${id}` });
          return res.end();
        }
        const [meta, data] = parts(body, req.headers['content-type']);
        const info = JSON.parse(meta.toString('utf8'));
        return store(url.searchParams.get('name') ?? info.name, data, info.metadata);
      }
      const name = decodeURIComponent(url.pathname.match(/\/o\/(.+)$/)?.[1] ?? '');
      if (!name) {
        const prefix = url.searchParams.get('prefix') ?? '';
        return json(200, { items: [...objects.keys()].filter((n) => n.startsWith(prefix)).sort().map(resource) });
      }
      if (!objects.has(name)) return json(404, { error: { code: 404, message: 'No such object' } });
      if (req.method === 'DELETE') { objects.delete(name); res.writeHead(204); return res.end(); }
      if (url.searchParams.get('alt') !== 'media') return json(200, resource(name));
      const { data } = objects.get(name);
      res.writeHead(200, { 'content-length': data.length, 'x-goog-hash': `crc32c=${crc32c(data)}` });
      res.end(data);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, objects, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}
