import { strict as assert } from 'node:assert';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { join } from 'node:path';
import { validDeviceId, validTopicName } from './protocol.js';
import { type Link, Links, OFFER_MS, OFFER_TRIES, Offers, decodeLinkCode, encodeLinkCode, newToken, normalAddress, safeEqual } from './links.js';
import { cleanTmp, tmpDir } from './peer-kit.test.js';

after(cleanTmp);

const link = (deviceId: string, extra: Partial<Link> = {}): Link => ({
  deviceId,
  name: `Mac ${deviceId}`,
  address: 'https://mac.tail.ts.net:8460',
  tokenOut: newToken(),
  tokenIn: newToken(),
  linkedAt: '2026-11-29T10:00:00.000Z',
  ...extra,
});

test('links.json is written with mode 0600, every time, and holds { v: 1, links }', () => {
  const file = join(tmpDir(), 'links.json');
  const links = new Links(file);
  links.upsert(link('dev-a'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  links.upsert(link('dev-b'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const j = JSON.parse(readFileSync(file, 'utf8')) as { v: number; links: Link[] };
  assert.equal(j.v, 1);
  assert.deepEqual(j.links.map((l) => l.deviceId).sort(), ['dev-a', 'dev-b']);
});

test('links.json written earlier with a loose mode is tightened by the next save', () => {
  const file = join(tmpDir(), 'links.json');
  const links = new Links(file);
  links.upsert(link('dev-a'));
  chmodSync(file, 0o644);
  links.upsert(link('dev-b'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('upsert replaces, update changes name and address only, remove deletes', () => {
  const links = new Links(join(tmpDir(), 'links.json'));
  const a = link('dev-a');
  links.upsert(a);
  links.upsert({ ...a, tokenIn: 'x'.repeat(40) });
  assert.equal(links.list().length, 1);
  assert.equal(links.get('dev-a')?.tokenIn, 'x'.repeat(40));
  assert.equal(links.update('dev-a', { name: 'Renamed' }), true);
  assert.equal(links.update('dev-a', { name: 'Renamed' }), false);
  assert.equal(links.update('nobody', { name: 'x' }), false);
  assert.equal(links.get('dev-a')?.name, 'Renamed');
  assert.equal(links.get('dev-a')?.tokenOut, a.tokenOut);
  assert.equal(links.remove('dev-a'), true);
  assert.equal(links.remove('dev-a'), false);
  assert.deepEqual(links.list(), []);
});

test('a second Links on the same file sees a change made by the first', () => {
  const file = join(tmpDir(), 'links.json');
  const one = new Links(file);
  const two = new Links(file);
  assert.deepEqual(two.list(), []);
  one.upsert(link('dev-a'));
  assert.equal(two.get('dev-a')?.deviceId, 'dev-a');
  one.remove('dev-a');
  assert.equal(two.get('dev-a'), undefined);
});

test('a missing, empty or corrupt file is no links; entries that are not links are skipped', () => {
  const file = join(tmpDir(), 'links.json');
  assert.deepEqual(new Links(file).list(), []);
  writeFileSync(file, '');
  assert.deepEqual(new Links(file).list(), []);
  writeFileSync(file, '{ not json');
  assert.deepEqual(new Links(file).list(), []);
  writeFileSync(file, JSON.stringify({ v: 1, links: [link('dev-a'), link('../evil'), { deviceId: 'dev-b' }, 'x', link('failed')] }));
  assert.deepEqual(
    new Links(file).list().map((l) => l.deviceId),
    ['dev-a'],
  );
});

test('safeEqual compares strings of equal and unequal length', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.notEqual(newToken(), newToken());
  assert.ok(newToken().length >= 32);
});

test('normalAddress: a base URL without a path, or null', () => {
  assert.equal(normalAddress('https://mac.tail.ts.net:8460'), 'https://mac.tail.ts.net:8460');
  assert.equal(normalAddress('https://mac.tail.ts.net:8460/'), 'https://mac.tail.ts.net:8460');
  assert.equal(normalAddress('mac.tail.ts.net:8460'), 'https://mac.tail.ts.net:8460');
  assert.equal(normalAddress('http://127.0.0.1:5000'), 'http://127.0.0.1:5000');
  assert.equal(normalAddress('https://mac.tail.ts.net/x'), null);
  assert.equal(normalAddress('https://u:p@mac.tail.ts.net'), null);
  assert.equal(normalAddress('https://mac.tail.ts.net?x=1'), null);
  assert.equal(normalAddress('ftp://mac'), null);
  assert.equal(normalAddress(''), null);
  assert.equal(normalAddress(42), null);
});

test('normalAddress: https always; http only for a loopback host, or the exact KS_DOOR_ADDRESS', () => {
  const prev = process.env.KS_DOOR_ADDRESS;
  delete process.env.KS_DOOR_ADDRESS;
  try {
    assert.equal(normalAddress('http://mac.tail.ts.net:8460'), null, 'plain http to another host would send the tokens in the clear');
    assert.equal(normalAddress('http://10.0.0.2:4327'), null);
    assert.equal(normalAddress('http://localhost:4327'), 'http://localhost:4327');
    assert.equal(normalAddress('http://LOCALHOST:4327/'), 'http://localhost:4327');
    assert.equal(normalAddress('http://[::1]:4327'), 'http://[::1]:4327');
    assert.equal(normalAddress('http://127.0.0.1:4327'), 'http://127.0.0.1:4327');
    assert.equal(normalAddress('http://127.0.0.1.evil.example:4327'), null, 'a name that only starts like the loopback address is another host');
    assert.equal(normalAddress('https://10.0.0.2:4327'), 'https://10.0.0.2:4327');
    // KS_DOOR_ADDRESS names exactly one http address that may be used.
    process.env.KS_DOOR_ADDRESS = 'http://10.0.0.2:4327/';
    assert.equal(normalAddress('http://10.0.0.2:4327'), 'http://10.0.0.2:4327');
    assert.equal(normalAddress('http://10.0.0.2:4328'), null);
    assert.equal(normalAddress('http://10.0.0.3:4327'), null);
  } finally {
    if (prev === undefined) delete process.env.KS_DOOR_ADDRESS;
    else process.env.KS_DOOR_ADDRESS = prev;
  }
});

test('a link code with a plain http address to another host is not accepted', () => {
  const prev = process.env.KS_DOOR_ADDRESS;
  delete process.env.KS_DOOR_ADDRESS;
  try {
    assert.equal(decodeLinkCode(encodeLinkCode({ address: 'http://mac.tail.ts.net:8460', secret: 's' })), null);
    assert.ok(decodeLinkCode(encodeLinkCode({ address: 'http://127.0.0.1:8460', secret: 's' })));
  } finally {
    if (prev !== undefined) process.env.KS_DOOR_ADDRESS = prev;
  }
});

test('reserved names are compared without regard to case: a topic State, a device id Failed', () => {
  assert.equal(validTopicName('state'), false);
  assert.equal(validTopicName('State'), false);
  assert.equal(validTopicName('STATE'), false);
  assert.equal(validTopicName('states'), true);
  assert.equal(validDeviceId('failed'), false);
  assert.equal(validDeviceId('Failed'), false);
  assert.equal(validDeviceId('FAILED'), false);
  assert.equal(validDeviceId('failed2'), true);
});

test('a link code carries the address and the secret, and nothing else is accepted', () => {
  const code = encodeLinkCode({ address: 'https://mac.tail.ts.net:8460', secret: 's3cret' });
  assert.ok(code.startsWith('ksl1.'));
  assert.deepEqual(decodeLinkCode(`  ${code}\n`), { address: 'https://mac.tail.ts.net:8460', secret: 's3cret' });
  assert.equal(decodeLinkCode('ksl1.!!!'), null);
  assert.equal(decodeLinkCode('hello'), null);
  assert.equal(decodeLinkCode(`ksl1.${Buffer.from('{"a":"ftp://x","c":"y"}').toString('base64url')}`), null);
  assert.equal(decodeLinkCode(`ksl1.${Buffer.from('{"a":"https://x.ts.net"}').toString('base64url')}`), null);
});

test('an offered code works once', () => {
  const offers = new Offers();
  const { secret } = offers.create();
  assert.equal(offers.pending(), true);
  assert.equal(offers.take(secret), true);
  assert.equal(offers.take(secret), false);
  assert.equal(offers.pending(), false);
});

test('an offered code works for ten minutes and not a moment longer', () => {
  let t = 1_000_000;
  const offers = new Offers(() => t);
  const { secret, expiresAt } = offers.create();
  assert.equal(expiresAt, t + OFFER_MS);
  assert.equal(OFFER_MS, 10 * 60_000);
  t += OFFER_MS - 1;
  assert.equal(offers.pending(), true);
  assert.equal(offers.take(secret), true);
  const second = offers.create();
  t += OFFER_MS;
  assert.equal(offers.pending(), false);
  assert.equal(offers.take(second.secret), false);
});

test('a wrong code is refused; too many wrong codes withdraw the offer; a new offer withdraws the old one', () => {
  const offers = new Offers();
  const first = offers.create();
  assert.equal(offers.take('nope'), false);
  assert.equal(offers.take(first.secret), true);
  const again = offers.create();
  for (let i = 0; i < OFFER_TRIES; i++) assert.equal(offers.take(`wrong${i}`), false);
  assert.equal(offers.take(again.secret), false, 'withdrawn after too many wrong codes');
  const a = offers.create();
  const b = offers.create();
  assert.equal(offers.take(a.secret), false);
  assert.equal(offers.take(b.secret), true);
});
