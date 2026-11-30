import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { AwayQueue } from './peer/away-queue.js';
import { writeJsonAtomic } from './peer/layout.js';
import { PeerNet } from './peer/net.js';
import { cleanTmp, tmpDir, until } from './peer/peer-kit.test.js';
import { iso, writeDoor, writeLinks, writePeer } from './cli-kit.test.js';
import { askDaemon, formatLinkList, linkRows, offerLines, runLinkCommand, silentMessage, sinceText, terminalRefusal } from './link-cli.js';
import { readPeers } from './peer/files.js';

after(cleanTmp);
const nets: PeerNet[] = [];
after(async () => {
  for (const n of nets.splice(0)) await n.stop();
});

/** A daemon's PeerNet (door on 127.0.0.1, no Tailscale) over a data folder. */
async function daemon(id: string, dir = tmpDir(), o: { address?: boolean } = {}): Promise<{ net: PeerNet; dir: string; id: string }> {
  const holder: { net?: PeerNet } = {};
  const net = new PeerNet({
    dataDir: dir,
    self: () => ({ deviceId: id, name: `Mac ${id}`, version: '1.0.0', schemaVersion: 2 }),
    ops: { ping: () => ({ version: '1.0.0', name: id }) },
    address: () => (o.address === false ? null : `http://127.0.0.1:${holder.net?.port}`),
    addressProblem: () => 'Tailscale is not installed',
    doorPort: 0,
    retryMs: [20],
    idleMs: 5_000,
    heartbeatMs: 40,
    callTimeoutMs: 10_000,
    writeEveryMs: 20,
    pollMs: 20,
    log: () => {},
  });
  holder.net = net;
  nets.push(net);
  await net.start();
  return { net, dir, id };
}

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const opts = (dir: string, over: Partial<Parameters<typeof runLinkCommand>[2]> = {}): Parameters<typeof runLinkCommand>[2] => ({
  dataDir: dir,
  self: { deviceId: 'dev-me', defaultName: 'My Mac' },
  isTTY: true,
  ask: { timeoutMs: 3_000, pollMs: 10 },
  confirm: async () => true,
  ...over,
});

test('link: --offer on one device, the code on the other, both follow each other, and --list shows it', async () => {
  const a = await daemon('dev-a');
  const b = await daemon('dev-b');
  const offer = await runLinkCommand('link', ['--offer'], opts(a.dir, { self: { deviceId: 'dev-a', defaultName: 'Mac dev-a' } }));
  assert.equal(offer.code, 0, offer.err.join('\n'));
  assert.match(offer.out[0], /^Link code: ksl1\./);
  const code = offer.out[0].slice('Link code: '.length);
  assert.match(offer.out[1], /works once, for 10 minutes \(until \d\d:\d\d\)/);
  assert.equal(offer.out[2], 'On the other Mac, type:');
  assert.equal(offer.out[3], `  ks-flow link ${code}`);
  assert.equal(existsSync(join(a.dir, 'link-request.json')), false, 'the daemon took the request');

  const linked = await runLinkCommand('link', [code], opts(b.dir, { self: { deviceId: 'dev-b', defaultName: 'Mac dev-b' } }));
  assert.equal(linked.code, 0, linked.err.join('\n'));
  assert.deepEqual(linked.out, ['Linked with Mac dev-a. The two Macs now follow each other.']);
  await until(() => a.net.peerState('dev-b')?.online && b.net.peerState('dev-a')?.online, 'both online');

  // --list reads files only: wait until b's mirror file of a is on disk.
  await until(() => readPeers(b.dir).peers.some((p) => p.deviceId === 'dev-a' && p.state?.online), 'a in b’s files');
  const list = await runLinkCommand('link', ['--list'], opts(b.dir, { isTTY: false }));
  assert.equal(list.code, 0);
  assert.match(list.out[0], /^This device's door: http:\/\/127\.0\.0\.1:\d+ \(not reachable from other Macs yet\)/, 'door.json as the daemon wrote it: an address, not published on a tailnet');
  assert.match(list.out.join('\n'), /Mac dev-a\s+online\s+http:\/\/127\.0\.0\.1:\d+\s+0/);
});

test('link: --list shows the door and one row per link; an absent door says the daemon is not running', () => {
  const dir = tmpDir();
  const none = formatLinkList(readPeers(dir, NOW), NOW);
  assert.match(none, /^This device's door: none yet\. The ks-flow daemon opens it: is it running\? \(ks-flow start\)/);
  assert.match(none, /No linked device\./);
  assert.match(none, /ks-flow link --offer/);

  writeDoor(dir, { address: 'https://mac-a.tail1.ts.net:8460', published: true });
  writeLinks(dir, ['dev-b', 'dev-c', 'dev-d', 'dev-e']);
  writePeer(dir, 'dev-b', { name: 'Mac B', online: true, seenAt: NOW - 5_000, device: { label: 'B', name: 'Studio' } }, NOW);
  writePeer(dir, 'dev-c', { online: false, seenAt: NOW - 3 * 3_600_000 }, NOW);
  writePeer(dir, 'dev-d', { online: false, unlinked: true, seenAt: NOW - 60_000 }, NOW);
  writePeer(dir, 'dev-x', { forgotten: true, online: false, name: 'Old Mac' }, NOW);
  // dev-e is linked but has no files yet (just linked).
  new AwayQueue({ dir: join(dir, 'peer-outbox'), now: () => NOW }).enqueue('dev-c', { op: 'person.write', args: {} });
  new AwayQueue({ dir: join(dir, 'peer-outbox'), now: () => NOW }).enqueue('dev-c', { op: 'device.rename', args: {} });

  const rows = linkRows(readPeers(dir, NOW), NOW);
  assert.deepEqual(rows.map((r) => [r.deviceId, r.state, r.calls]), [
    ['dev-b', 'online', 0],
    ['dev-c', 'away', 2],
    ['dev-d', 'unlinked', 0],
    ['dev-e', 'new', 0],
    ['dev-x', 'forgotten', 0],
  ]);
  const text = formatLinkList(readPeers(dir, NOW), NOW);
  const lines = text.split('\n');
  assert.equal(lines[0], "This device's door: https://mac-a.tail1.ts.net:8460");
  assert.match(lines[2], /^DEVICE\s+STATE\s+ADDRESS\s+CALLS WAITING$/);
  assert.match(text, /B · Studio\s+online\s+https:\/\/dev-b\.tail\.ts\.net:8460\s+0/);
  assert.match(text, /Mac dev-c\s+away since .+\s+https:\/\/dev-c\.tail\.ts\.net:8460\s+2/);
  assert.match(text, /unlinked there/);
  assert.match(text, /not connected yet/);
  assert.match(text, /Old Mac\s+forgotten \(its last copy is kept\)/);
});

test('link: --list door lines: published, not reachable, and no address with the reason', () => {
  const dir = tmpDir();
  writeDoor(dir, { address: 'https://x.ts.net:8460', published: false, error: 'HTTPS is off' });
  assert.match(formatLinkList(readPeers(dir), NOW), /^This device's door: https:\/\/x\.ts\.net:8460 \(not reachable from other Macs yet: HTTPS is off\)/);
  writeDoor(dir, { address: null, error: 'no device is linked yet: the door is published on the tailnet when you link one (ks-flow link --offer)' });
  assert.match(formatLinkList(readPeers(dir), NOW), /^This device's door: no address\. no device is linked yet/);
  writeDoor(dir, { address: null });
  assert.match(formatLinkList(readPeers(dir), NOW), /^This device's door: no address\. Other Macs cannot reach this one yet\./);
});

test('link --list --json: the door and the rows', async () => {
  const dir = tmpDir();
  writeDoor(dir, { address: 'https://x.ts.net:8460', published: true });
  writeLinks(dir, ['dev-b']);
  writePeer(dir, 'dev-b', { online: true, seenAt: Date.now() });
  const r = await runLinkCommand('link', ['--list', '--json'], opts(dir, { isTTY: false, now: () => Date.now() }));
  const j = JSON.parse(r.out[0]);
  assert.equal(j.self, 'dev-me');
  assert.equal(j.door.address, 'https://x.ts.net:8460');
  assert.deepEqual(Object.keys(j.links[0]).sort(), ['address', 'calls', 'deviceId', 'label', 'linkedAt', 'name', 'seenAt', 'state', 'stateText']);
});

test('no daemon: the request waits, nobody answers, the CLI says the daemon is not running and takes the request back', async () => {
  const dir = tmpDir();
  const r = await runLinkCommand('link', ['--offer'], opts(dir, { ask: { timeoutMs: 120, pollMs: 10 } }));
  assert.equal(r.code, 1);
  assert.deepEqual(r.out, []);
  assert.equal(r.err.length, 1);
  assert.match(r.err[0], /not running/);
  assert.match(r.err[0], /ks-flow start/);
  assert.equal(existsSync(join(dir, 'link-request.json')), false, 'a daemon that starts later must not find the old request');
});

test('a daemon that took the request but did not answer is told apart from no daemon', async () => {
  const dir = tmpDir();
  const timer = setInterval(() => rmSync(join(dir, 'link-request.json'), { force: true }), 5);
  try {
    const asked = await askDaemon(dir, { kind: 'offer' }, { timeoutMs: 150, pollMs: 10 });
    assert.deepEqual(asked, { answered: false, requestTaken: true });
  } finally {
    clearInterval(timer);
  }
  assert.match(silentMessage(true), /took the request but has not answered yet/);
  assert.match(silentMessage(false), /not running/);
});

test('the CLI deletes link-result.json once it has read its own answer (an offer’s holds the code), and leaves another id’s alone', async () => {
  const dir = tmpDir();
  const d = await daemon('dev-a', dir);
  const asked = await askDaemon(dir, { kind: 'offer' }, { timeoutMs: 3_000, pollMs: 10 });
  assert.equal(asked.answered, true);
  assert.equal(existsSync(join(dir, 'link-result.json')), false);
  void d;
  writeJsonAtomic(join(dir, 'link-result.json'), { id: 'someone-else', ok: true, code: 'ksl1.old' });
  await askDaemon(tmpDir(), { kind: 'offer' }, { timeoutMs: 30, pollMs: 10 });
  assert.equal(existsSync(join(dir, 'link-result.json')), true);
});

test('a result with another id is not the answer', async () => {
  const dir = tmpDir();
  writeJsonAtomic(join(dir, 'link-result.json'), { id: 'someone-else', ok: true, code: 'ksl1.old' });
  const asked = await askDaemon(dir, { kind: 'offer' }, { timeoutMs: 80, pollMs: 10 });
  assert.equal(asked.answered, false);
});

test('no terminal: link --offer, link <code> and unlink refuse and write no request, unless --yes; --list needs none', async () => {
  const dir = tmpDir();
  writeLinks(dir, ['dev-b']);
  writePeer(dir, 'dev-b', { online: true });
  for (const [cmd, args] of [
    ['link', ['--offer']],
    ['link', ['ksl1.abc']],
    ['unlink', ['dev-b']],
  ] as const) {
    const r = await runLinkCommand(cmd, [...args], opts(dir, { isTTY: false }));
    assert.equal(r.code, 2);
    assert.match(r.err[0], /a person does that/);
    assert.match(r.err[0], /--yes/);
    assert.equal(existsSync(join(dir, 'link-request.json')), false, 'nothing was asked of the daemon');
  }
  assert.equal(terminalRefusal(true, false), null);
  assert.equal(terminalRefusal(false, true), null);
  assert.match(terminalRefusal(false, false) ?? '', /terminal/);
  assert.equal((await runLinkCommand('link', ['--list'], opts(dir, { isTTY: false }))).code, 0);
  // --yes goes through to the daemon (none here, so it ends with the no-daemon message, not the refusal).
  const yes = await runLinkCommand('link', ['--offer', '--yes'], opts(dir, { isTTY: false, ask: { timeoutMs: 60, pollMs: 10 } }));
  assert.equal(yes.code, 1);
  assert.match(yes.err[0], /not running/);
});

test('usage: link needs exactly --offer, a code or --list; unlink needs a device', async () => {
  const dir = tmpDir();
  for (const args of [[], ['--offer', 'ksl1.x']]) {
    const r = await runLinkCommand('link', args, opts(dir));
    assert.equal(r.code, 2);
    assert.match(r.err[0], /^usage: ks-flow link --offer \| link <code> \| link --list/);
  }
  const u = await runLinkCommand('unlink', [], opts(dir));
  assert.equal(u.code, 2);
  assert.match(u.err[0], /^usage: ks-flow unlink <device> \[--forget\]/);
});

test('the daemon’s refusal reaches the person in its own words (no address)', async () => {
  const d = await daemon('dev-a', tmpDir(), { address: false });
  const r = await runLinkCommand('link', ['--offer'], opts(d.dir));
  assert.equal(r.code, 1);
  assert.match(r.err[0], /no address the other one can reach: Tailscale is not installed/);
  const e = await daemon('dev-e');
  const bad = await runLinkCommand('link', ['nonsense'], opts(e.dir));
  assert.equal(bad.code, 1);
  assert.match(bad.err[0], /link code/);
});

test('unlink: the device is matched by label, id prefix or name; with --forget the last copy stays, without it goes', async () => {
  const a = await daemon('dev-a');
  const b = await daemon('dev-bbbbbbbb');
  const c = await daemon('dev-cccccccc');
  for (const other of [b, c]) {
    const { code } = a.net.offer();
    await other.net.accept(code);
  }
  await until(() => a.net.peerState('dev-bbbbbbbb')?.online && a.net.peerState('dev-cccccccc')?.online, 'both online at a');
  await until(() => readPeers(a.dir).peers.length === 2, 'mirror files at a');
  const self = { deviceId: 'dev-a', defaultName: 'Mac dev-a' };

  const none = await runLinkCommand('unlink', ['nobody'], opts(a.dir, { self }));
  assert.equal(none.code, 2);
  assert.match(none.err[0], /no linked device "nobody" \(linked: Mac dev-bbbbbbbb, Mac dev-cccccccc\)/);
  const me = await runLinkCommand('unlink', ['self'], opts(a.dir, { self }));
  assert.equal(me.code, 2, 'this device is not one of its own links');

  // by id prefix (6+ characters), with --forget
  const forgot = await runLinkCommand('unlink', ['dev-b', '--forget'], opts(a.dir, { self }));
  assert.equal(forgot.code, 2, 'a prefix under 6 characters does not match');
  assert.equal(a.net.linkList().length, 2, 'and nothing was unlinked');
  const f = await runLinkCommand('unlink', ['dev-bbbbbb', '--forget'], opts(a.dir, { self }));
  assert.equal(f.code, 0, f.err.join('\n'));
  assert.match(f.out[0], /^Unlinked from Mac dev-bbbbbbbb\. Its last copy stays on the board, marked forgotten\./);
  assert.deepEqual(a.net.linkList().map((l) => l.deviceId), ['dev-cccccccc']);
  assert.equal(readPeers(a.dir).peers.find((p) => p.deviceId === 'dev-bbbbbbbb')?.state?.forgotten, true);

  // by name, without --forget
  const g = await runLinkCommand('unlink', ['mac dev-cccccccc'], opts(a.dir, { self }));
  assert.equal(g.code, 0, g.err.join('\n'));
  assert.match(g.out[0], /^Unlinked from Mac dev-cccccccc\. Its copy and the calls waiting for it are deleted\./);
  assert.deepEqual(a.net.linkList(), []);
  assert.equal(readPeers(a.dir).peers.some((p) => p.deviceId === 'dev-cccccccc'), false);
});

test('unlink asks y/N first, in both forms, and says what will happen; no changes on "no"; --yes does not ask', async () => {
  const a = await daemon('dev-a');
  const b = await daemon('dev-bbbbbbbb');
  const { code } = a.net.offer();
  await b.net.accept(code);
  await until(() => a.net.peerState('dev-bbbbbbbb')?.online, 'b online at a');
  await until(() => readPeers(a.dir).peers.length === 1, 'mirror file at a');
  const self = { deviceId: 'dev-a', defaultName: 'Mac dev-a' };
  const questions: string[] = [];
  const answer = (yes: boolean) => async (q: string) => (questions.push(q), yes);

  const no = await runLinkCommand('unlink', ['dev-bbbbbb'], opts(a.dir, { self, confirm: answer(false) }));
  assert.equal(no.code, 1);
  assert.deepEqual(no.out, ['Nothing was changed.']);
  assert.match(questions[0], /^Unlink from Mac dev-bbbbbbbb\? Its copy on the board and the calls waiting for it are deleted\. \[y\/N\] $/);
  assert.equal(a.net.linkList().length, 1, 'still linked');
  assert.equal(existsSync(join(a.dir, 'link-request.json')), false, 'nothing was asked of the daemon');

  const noForget = await runLinkCommand('unlink', ['dev-bbbbbb', '--forget'], opts(a.dir, { self, confirm: answer(false) }));
  assert.equal(noForget.code, 1);
  assert.match(questions[1], /Its last copy stays on the board, marked forgotten/);
  assert.equal(a.net.linkList().length, 1);

  const sure = await runLinkCommand('unlink', ['dev-bbbbbb', '--yes'], opts(a.dir, { self, confirm: async () => assert.fail('--yes must not ask') }));
  assert.equal(sure.code, 0, sure.err.join('\n'));
  assert.deepEqual(a.net.linkList(), []);
  assert.equal(questions.length, 2);
});

test('offerLines: minutes from the answer, and the code on the line to type', () => {
  const lines = offerLines({ id: 'x', ok: true, code: 'ksl1.zzz', expiresAt: iso(NOW + 10 * 60_000) }, NOW);
  assert.equal(lines[0], 'Link code: ksl1.zzz');
  assert.match(lines[1], /^It works once, for 10 minutes \(until /);
  assert.equal(lines[3], '  ks-flow link ksl1.zzz');
});

test('sinceText: a time today alone; an earlier day with its date', () => {
  const now = new Date(2026, 10, 29, 12, 0).getTime();
  assert.equal(sinceText(new Date(2026, 10, 29, 9, 5).toISOString(), now), '09:05');
  assert.match(sinceText(new Date(2026, 10, 27, 9, 5).toISOString(), now), /^27 Nov 09:05$/);
});
