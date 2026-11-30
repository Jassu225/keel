import { strict as assert } from 'node:assert';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { NOT_LINKED_YET, doorWanted, portListening, publishDoor, publishDoorIfWanted } from './door-publish.js';
import { freePort } from './peer-kit.test.js';
import type { Exec, ExecResult } from './tailscale.js';

const STATUS = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mac.tail0f0f78.ts.net.' } });

/** A fake Tailscale: answers by the first words of each call and records them. The real binary is never run. */
function fake(answers: Record<string, ExecResult>): { execFor: (bin: string) => Exec; calls: string[][]; bins: string[] } {
  const calls: string[][] = [];
  const bins: string[] = [];
  return {
    calls,
    bins,
    execFor: (bin) => {
      bins.push(bin);
      return async (args) => {
        calls.push(args);
        const key = Object.keys(answers).find((k) => args.join(' ').startsWith(k));
        return key ? answers[key] : { code: 1, out: `unexpected call: ${args.join(' ')}` };
      };
    },
  };
}

const base = { tailnetPort: 8460, localPort: 4327, listening: async () => false };

test('publishDoor: no Tailscale on this Mac: no address, a reason, nothing run', async () => {
  const f = fake({});
  const r = await publishDoor({ ...base, find: () => null, execFor: f.execFor });
  assert.equal(r.address, null);
  assert.equal(r.published, false);
  assert.equal(r.error, null, 'not an error: the door still listens');
  assert.match(r.reason ?? '', /not installed/);
  assert.equal(f.calls.length, 0);
});

test('publishDoor: Tailscale stopped: the reason says so, no serve', async () => {
  const f = fake({ status: { code: 1, out: JSON.stringify({ BackendState: 'Stopped' }) } });
  const r = await publishDoor({ ...base, find: () => '/bin/ts', execFor: f.execFor });
  assert.deepEqual(r, { address: null, reason: r.reason, published: false, error: null });
  assert.match(r.reason ?? '', /not running/);
  assert.deepEqual(f.calls, [['status', '--json']]);
  assert.deepEqual(f.bins, ['/bin/ts']);
});

test('publishDoor: running: the door is mapped and its tailnet address returned', async () => {
  const f = fake({ status: { code: 0, out: STATUS }, 'serve status': { code: 0, out: '{}' }, 'serve --bg': { code: 0, out: '' } });
  const r = await publishDoor({ ...base, find: () => '/bin/ts', execFor: f.execFor });
  assert.deepEqual(r, { address: 'https://mac.tail0f0f78.ts.net:8460', reason: null, published: true, error: null });
  assert.deepEqual(f.calls.at(-1), ['serve', '--bg', '--https=8460', 'http://127.0.0.1:4327']);
});

test('publishDoor: a mapping that cannot be made: no address, the error said', async () => {
  const f = fake({ status: { code: 0, out: STATUS }, 'serve status': { code: 0, out: '{}' }, 'serve --bg': { code: 1, out: 'HTTPS not enabled\n' } });
  const r = await publishDoor({ ...base, find: () => '/bin/ts', execFor: f.execFor });
  assert.equal(r.address, null);
  assert.equal(r.published, false);
  assert.match(r.error ?? '', /HTTPS not enabled/);
  assert.match(r.reason ?? '', /not published/);
});

test('publishDoor: KS_DOOR_ADDRESS wins and nothing is run', async () => {
  const f = fake({});
  const r = await publishDoor({ ...base, override: 'http://10.0.0.2:4327/', find: () => '/bin/ts', execFor: f.execFor });
  assert.deepEqual(r, { address: 'http://10.0.0.2:4327', reason: null, published: false, error: null });
  assert.equal(f.calls.length, 0);
  const bad = await publishDoor({ ...base, override: 'nonsense://x', find: () => null, execFor: f.execFor });
  assert.equal(bad.address, null);
  assert.match(bad.reason ?? '', /KS_DOOR_ADDRESS/);
});

test('doorWanted: a link, a person asking to link, an open offer, or an address override; nothing else', () => {
  assert.equal(doorWanted({ links: 0, offerOpen: true }), true);
  assert.equal(doorWanted({ links: 0, offerOpen: false }), false);
  assert.equal(doorWanted({ links: 0 }), false);
  assert.equal(doorWanted({ links: 1 }), true);
  assert.equal(doorWanted({ links: 0, requested: true }), true);
  assert.equal(doorWanted({ links: 0, override: 'http://127.0.0.1:1' }), true);
  assert.equal(doorWanted({ links: 0, override: '  ' }), false);
});

test('publishDoorIfWanted: a device with no link touches Tailscale not at all, not even to look', async () => {
  let found = 0;
  const f = fake({ status: { code: 0, out: STATUS }, 'serve status': { code: 0, out: '{}' }, 'serve --bg': { code: 0, out: '' } });
  const deps = { ...base, find: () => (found++, '/bin/ts'), execFor: f.execFor };
  const r = await publishDoorIfWanted(deps, { links: 0 });
  assert.deepEqual(r, { address: null, reason: NOT_LINKED_YET, published: false, error: null });
  assert.equal(found, 0, 'the CLI was not even looked for');
  assert.equal(f.calls.length, 0);
  assert.equal(f.bins.length, 0);
});

test('publishDoorIfWanted: with a link, or when a person asked to link, the door is mapped', async () => {
  for (const o of [{ links: 1 }, { links: 0, requested: true }]) {
    const f = fake({ status: { code: 0, out: STATUS }, 'serve status': { code: 0, out: '{}' }, 'serve --bg': { code: 0, out: '' } });
    const r = await publishDoorIfWanted({ ...base, find: () => '/bin/ts', execFor: f.execFor }, o);
    assert.equal(r.published, true);
    assert.deepEqual(f.calls.at(-1), ['serve', '--bg', '--https=8460', 'http://127.0.0.1:4327']);
  }
});

test('portListening: true while something listens, false once it stops', async () => {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  assert.equal(await portListening(port), true);
  await new Promise<void>((r) => server.close(() => r()));
  assert.equal(await portListening(port), false);
  assert.equal(await portListening(await freePort()), false);
});

const SERVE_AT = (target: string): string =>
  JSON.stringify({ TCP: { '8460': { HTTPS: true } }, Web: { 'mac.tail0f0f78.ts.net:8460': { Handlers: { '/': { Proxy: target } } } } });

test('publishDoorIfWanted: after the last unlink, with no open offer, the door’s own mapping is turned off and door.json says not published', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE_AT('http://127.0.0.1:4327') }, 'serve --https=8460 off': { code: 0, out: '' } });
  const r = await publishDoorIfWanted({ ...base, find: () => '/bin/ts', execFor: f.execFor }, { links: 0, wasPublished: true });
  assert.deepEqual(r, { address: null, reason: NOT_LINKED_YET, published: false, error: null });
  assert.deepEqual(f.calls, [['serve', 'status', '--json'], ['serve', '--https=8460', 'off']]);
  // The same call with an open offer keeps (and makes) the mapping instead.
  const g = fake({ status: { code: 0, out: STATUS }, 'serve status': { code: 0, out: SERVE_AT('http://127.0.0.1:4327') } });
  const kept = await publishDoorIfWanted({ ...base, find: () => '/bin/ts', execFor: g.execFor }, { links: 0, offerOpen: true, wasPublished: true });
  assert.equal(kept.published, true);
  assert.equal(g.calls.some((c) => c.includes('off')), false);
});

test('publishDoorIfWanted: an offer nobody used and that expired: the next check turns the mapping off', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE_AT('http://127.0.0.1:4327') }, 'serve --https=8460 off': { code: 0, out: '' } });
  const r = await publishDoorIfWanted({ ...base, find: () => '/bin/ts', execFor: f.execFor }, { links: 0, requested: false, offerOpen: false, wasPublished: true });
  assert.equal(r.published, false);
  assert.equal(f.calls.at(-1)?.join(' '), 'serve --https=8460 off');
});

test('publishDoorIfWanted: somebody else’s mapping on the tailnet port is never turned off', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE_AT('http://127.0.0.1:5555') } });
  const r = await publishDoorIfWanted({ ...base, find: () => '/bin/ts', execFor: f.execFor }, { links: 0, wasPublished: true });
  assert.equal(r.published, false);
  assert.equal(f.calls.length, 1, 'only the status was read');
});

test('publishDoorIfWanted: a mapping that cannot be turned off is reported and tried again at the next check; a device that never published runs nothing', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE_AT('http://127.0.0.1:4327') }, 'serve --https=8460 off': { code: 1, out: 'permission denied\n' } });
  const r = await publishDoorIfWanted({ ...base, find: () => '/bin/ts', execFor: f.execFor }, { links: 0, wasPublished: true });
  assert.equal(r.published, true, 'still published: the next check tries again');
  assert.match(r.error ?? '', /permission denied/);
  let found = 0;
  const g = fake({});
  const never = await publishDoorIfWanted({ ...base, find: () => (found++, '/bin/ts'), execFor: g.execFor }, { links: 0, wasPublished: false });
  assert.equal(never.published, false);
  assert.equal(found, 0, 'the CLI was not even looked for');
  assert.equal(g.calls.length, 0);
  // KS_DOOR_ADDRESS runs no Tailscale command, ever.
  const o = fake({});
  const over = await publishDoorIfWanted({ ...base, override: 'http://127.0.0.1:9', find: () => '/bin/ts', execFor: o.execFor }, { links: 0, wasPublished: true });
  assert.equal(over.address, 'http://127.0.0.1:9');
  assert.equal(o.calls.length, 0);
});
