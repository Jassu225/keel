import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { type Exec, type ExecResult, TAILSCALE_APP_BIN, doorUrl, ensureServe, findTailscale, parseServe, parseStatus, readStatus, resolveDoorAddress, unpublishServe } from './tailscale.js';

const STATUS = JSON.stringify({
  Version: '1.80.0',
  BackendState: 'Running',
  Self: { ID: 'n1', HostName: 'mac', DNSName: 'mac.tail0f0f78.ts.net.', Online: true },
});

const SERVE = (target: string, port = 8460): string =>
  JSON.stringify({
    TCP: { [String(port)]: { HTTPS: true } },
    Web: { [`mac.tail0f0f78.ts.net:${port}`]: { Handlers: { '/': { Proxy: target } } } },
  });

/** An Exec that answers from a table by the first words of the call, and records every call. */
function fake(answers: Record<string, ExecResult | (() => ExecResult)>): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (args) => {
    calls.push(args);
    const key = Object.keys(answers).find((k) => args.join(' ').startsWith(k));
    if (!key) return { code: 1, out: `unexpected call: ${args.join(' ')}` };
    const a = answers[key];
    return typeof a === 'function' ? a() : a;
  };
  return { exec, calls };
}

test('parseStatus: running and the tailnet name without its trailing dot', () => {
  assert.deepEqual(parseStatus(STATUS), { running: true, state: 'Running', dnsName: 'mac.tail0f0f78.ts.net' });
  assert.deepEqual(parseStatus(JSON.stringify({ BackendState: 'Stopped', Self: null })), { running: false, state: 'Stopped', dnsName: null });
  assert.deepEqual(parseStatus(JSON.stringify({ BackendState: 'NeedsLogin' })), { running: false, state: 'NeedsLogin', dnsName: null });
  assert.equal(parseStatus('Tailscale is stopped.'), undefined);
  assert.equal(parseStatus(''), undefined);
  assert.equal(parseStatus('null'), undefined);
});

test('readStatus: what the CLI says; null when it says nothing usable', async () => {
  assert.deepEqual(await readStatus(fake({ status: { code: 0, out: STATUS } }).exec), { running: true, state: 'Running', dnsName: 'mac.tail0f0f78.ts.net' });
  assert.equal((await readStatus(fake({ status: { code: 1, out: 'failed to connect to local tailscaled' } }).exec))?.running ?? null, null);
  assert.deepEqual(await readStatus(fake({ status: { code: 1, out: JSON.stringify({ BackendState: 'Stopped' }) } }).exec), { running: false, state: 'Stopped', dnsName: null });
});

test('doorUrl: the tailnet port is in the address unless it is 443', () => {
  assert.equal(doorUrl('mac.ts.net', 8460), 'https://mac.ts.net:8460');
  assert.equal(doorUrl('mac.ts.net', 443), 'https://mac.ts.net');
});

test('resolveDoorAddress: the override first, then the tailnet name, and a reason when there is none', () => {
  const running = { running: true, state: 'Running', dnsName: 'mac.ts.net' };
  assert.deepEqual(resolveDoorAddress({ installed: true, status: running, tailnetPort: 8460 }), { address: 'https://mac.ts.net:8460', reason: null });
  assert.deepEqual(resolveDoorAddress({ override: 'http://127.0.0.1:5000/', installed: false, status: null, tailnetPort: 8460 }), { address: 'http://127.0.0.1:5000', reason: null });
  assert.deepEqual(resolveDoorAddress({ override: ' ', installed: true, status: running, tailnetPort: 8460 }).address, 'https://mac.ts.net:8460');
  const bad = resolveDoorAddress({ override: 'nonsense://x', installed: true, status: running, tailnetPort: 8460 });
  assert.equal(bad.address, null);
  assert.match(bad.reason ?? '', /KS_DOOR_ADDRESS/);
  assert.match(resolveDoorAddress({ installed: false, status: null, tailnetPort: 8460 }).reason ?? '', /not installed/);
  assert.match(resolveDoorAddress({ installed: true, status: null, tailnetPort: 8460 }).reason ?? '', /did not answer/);
  assert.match(resolveDoorAddress({ installed: true, status: { running: false, state: 'Stopped', dnsName: null }, tailnetPort: 8460 }).reason ?? '', /not running \(Stopped\)/);
  assert.match(resolveDoorAddress({ installed: true, status: { running: true, state: 'Running', dnsName: null }, tailnetPort: 8460 }).reason ?? '', /MagicDNS/);
});

test('findTailscale: PATH first, then the app’s own binary, else null; nothing real is run', () => {
  assert.equal(findTailscale({ onPath: () => '/opt/homebrew/bin/tailscale', exists: () => true }), '/opt/homebrew/bin/tailscale');
  assert.equal(findTailscale({ onPath: () => null, exists: (p) => p === TAILSCALE_APP_BIN }), TAILSCALE_APP_BIN);
  assert.equal(findTailscale({ onPath: () => '', exists: () => false }), null);
  assert.equal(TAILSCALE_APP_BIN, '/Applications/Tailscale.app/Contents/MacOS/Tailscale');
});

test('parseServe: routes, "no config" is none, junk is undefined', () => {
  assert.deepEqual(parseServe(SERVE('http://127.0.0.1:4327')), [{ port: 8460, target: 'http://127.0.0.1:4327' }]);
  assert.deepEqual(parseServe('No serve config\n'), []);
  assert.deepEqual(parseServe('{}'), []);
  assert.deepEqual(parseServe(''), []);
  assert.equal(parseServe('<html>'), undefined);
});

const O = (listening: (p: number) => boolean = () => false) => ({ tailnetPort: 8460, localPort: 4327, listening: async (p: number) => listening(p) });

test('ensureServe: nothing there, so it publishes the door', async () => {
  const f = fake({ 'serve status': { code: 0, out: '{}' }, 'serve --bg': { code: 0, out: '' } });
  assert.deepEqual(await ensureServe(f.exec, O()), { ok: true, action: 'published' });
  assert.deepEqual(f.calls, [
    ['serve', 'status', '--json'],
    ['serve', '--bg', '--https=8460', 'http://127.0.0.1:4327'],
  ]);
});

test('ensureServe: a mapping that already points at the door is left alone', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:4327') } });
  assert.deepEqual(await ensureServe(f.exec, O(() => true)), { ok: true, action: 'kept' });
  assert.equal(f.calls.length, 1, 'only the status was read');
});

test('ensureServe: a leftover on a loopback port nothing listens on is turned off, then the door is published', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:5555') }, 'serve --https=8460 off': { code: 0, out: '' }, 'serve --bg': { code: 0, out: '' } });
  assert.deepEqual(await ensureServe(f.exec, O((p) => p === 4327)), { ok: true, action: 'replaced' });
  assert.deepEqual(f.calls.slice(1), [
    ['serve', '--https=8460', 'off'],
    ['serve', '--bg', '--https=8460', 'http://127.0.0.1:4327'],
  ]);
});

test('ensureServe: somebody else’s live mapping is refused and left alone, and says so', async () => {
  for (const target of ['http://127.0.0.1:5555', 'http://10.0.0.5:80', 'https+insecure://127.0.0.1:5555', '']) {
    const f = fake({ 'serve status': { code: 0, out: SERVE(target) } });
    const r = await ensureServe(f.exec, O((p) => p === 5555));
    assert.equal(r.ok, false, target);
    assert.match((r as { error: string }).error, /already carries another mapping/);
    assert.equal(f.calls.length, 1, `nothing was changed for ${JSON.stringify(target)}`);
  }
});

test('ensureServe: a mapping on another tailnet port is not ours and is not touched', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:3000', 443) }, 'serve --bg': { code: 0, out: '' } });
  assert.deepEqual(await ensureServe(f.exec, O()), { ok: true, action: 'published' });
  assert.equal(f.calls.length, 2);
});

test('ensureServe: it says what failed', async () => {
  const unreadable = await ensureServe(fake({ 'serve status': { code: 0, out: '<html>' } }).exec, O());
  assert.match((unreadable as { error: string }).error, /could not read/);
  const down = await ensureServe(fake({ 'serve status': { code: 1, out: 'Tailscale is stopped.\n' } }).exec, O());
  assert.match((down as { error: string }).error, /Tailscale is stopped/);
  const offFails = await ensureServe(fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:5555') }, 'serve --https=8460 off': { code: 1, out: 'permission denied\n' } }).exec, O());
  assert.match((offFails as { error: string }).error, /permission denied/);
  const onFails = await ensureServe(fake({ 'serve status': { code: 0, out: '{}' }, 'serve --bg': { code: 1, out: 'HTTPS not enabled\n' } }).exec, O());
  assert.match((onFails as { error: string }).error, /HTTPS not enabled/);
});

test('unpublishServe: turns off the mapping on this door’s tailnet port when it points at this door’s own local port', async () => {
  const f = fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:4327') }, 'serve --https=8460 off': { code: 0, out: '' } });
  assert.deepEqual(await unpublishServe(f.exec, { tailnetPort: 8460, localPort: 4327 }), { ok: true, action: 'turned-off' });
  assert.deepEqual(f.calls, [['serve', 'status', '--json'], ['serve', '--https=8460', 'off']]);
});

test('unpublishServe: never somebody else’s mapping: another target, another tailnet port, or none', async () => {
  for (const [out, port] of [
    [SERVE('http://127.0.0.1:5555'), 8460],
    [SERVE('http://10.0.0.5:4327'), 8460],
    [SERVE('http://127.0.0.1:4328'), 8460],
    [SERVE('http://127.0.0.1:4327', 443), 8460],
  ] as const) {
    const f = fake({ 'serve status': { code: 0, out } });
    const r = await unpublishServe(f.exec, { tailnetPort: port, localPort: 4327 });
    assert.equal(r.ok, true, out);
    assert.equal(f.calls.length, 1, `nothing was turned off for ${out}`);
  }
  const none = fake({ 'serve status': { code: 0, out: '{}' } });
  assert.deepEqual(await unpublishServe(none.exec, { tailnetPort: 8460, localPort: 4327 }), { ok: true, action: 'none' });
  const mine = fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:5555') } });
  assert.deepEqual(await unpublishServe(mine.exec, { tailnetPort: 8460, localPort: 4327 }), { ok: true, action: 'not-ours' });
});

test('unpublishServe: it says what failed', async () => {
  const unreadable = await unpublishServe(fake({ 'serve status': { code: 0, out: '<html>' } }).exec, { tailnetPort: 8460, localPort: 4327 });
  assert.match((unreadable as { error: string }).error, /could not read/);
  const off = await unpublishServe(fake({ 'serve status': { code: 0, out: SERVE('http://127.0.0.1:4327') }, 'serve --https=8460 off': { code: 1, out: 'permission denied\n' } }).exec, { tailnetPort: 8460, localPort: 4327 });
  assert.match((off as { error: string }).error, /permission denied/);
});
