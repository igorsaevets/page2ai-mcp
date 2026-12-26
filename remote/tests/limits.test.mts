// node --test tests/ (Node 24 runs the TypeScript as is)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ClientResolver, ConcurrencyGate, RateLimiter, ipv6Groups } from '../lib/limits.mts';

const ranges = { openai: ['104.210.139.192/28', '2603:1030::/32'], anthropic: ['160.79.104.0/21'] };

test('ipv6Groups expands compressed, full and IPv4-tailed forms', () => {
  assert.deepEqual(ipv6Groups('2001:db8::1'), [0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(ipv6Groups('::'), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(ipv6Groups('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
  assert.deepEqual(ipv6Groups('fe80::1%eth0'), [0xfe80, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(ipv6Groups('1.2.3.4'), null);
  assert.equal(ipv6Groups('not-an-ip'), null);
});

test('IPv4 clients are keyed by address; platform ranges are named', () => {
  const r = new ClientResolver(ranges);
  assert.deepEqual(r.resolve('203.0.114.5'), { key: '203.0.114.5', platform: null });
  assert.deepEqual(r.resolve(' 160.79.105.9 '), { key: '160.79.105.9', platform: 'anthropic' });
  assert.deepEqual(r.resolve('104.210.139.200'), { key: '104.210.139.200', platform: 'openai' });
  assert.deepEqual(r.resolve('104.210.139.208'), { key: '104.210.139.208', platform: null });
  // A mapped address is the IPv4 client.
  assert.deepEqual(r.resolve('::ffff:160.79.105.9'), { key: '160.79.105.9', platform: 'anthropic' });
  assert.deepEqual(r.resolve(''), { key: 'unknown', platform: null });
  assert.deepEqual(r.resolve('garbage'), { key: 'unknown', platform: null });
});

test('IPv6 clients share one key per /64 (or the configured prefix)', () => {
  const r = new ClientResolver(ranges);
  const a = r.resolve('2a01:4f8:c0c:1234:aaaa:bbbb:cccc:dddd');
  const b = r.resolve('2a01:4f8:c0c:1234::1');
  const c = r.resolve('2a01:4f8:c0c:1235::1');
  assert.equal(a.key, '2a01:4f8:c0c:1234:0:0:0:0/64');
  assert.equal(a.key, b.key);
  assert.notEqual(a.key, c.key);
  assert.equal(r.resolve('2603:1030:20e::5').platform, 'openai');
  const r56 = new ClientResolver(ranges, 56);
  assert.equal(r56.resolve('2a01:4f8:c0c:12ff::1').key, '2a01:4f8:c0c:1200:0:0:0:0/56');
  assert.throws(() => new ClientResolver(ranges, 0), /prefix length/);
});

test('the shipped range file parses and holds all three platforms, Google with its source', () => {
  const data = JSON.parse(readFileSync(new URL('../lib/platform-ranges.json', import.meta.url), 'utf8'));
  const r = new ClientResolver({ openai: data.openai, anthropic: data.anthropic, google: data.google });
  assert.ok(data.openai.length > 10, 'openai ranges');
  assert.ok(data.anthropic.includes('160.79.104.0/21'), 'anthropic outbound range');
  assert.equal(r.resolve('160.79.104.1').platform, 'anthropic');
  // Google's MCP egress (developers.google.com/connected-apps/mcp/server-optimization, read 2026-11-30).
  assert.ok(data.google.includes('108.177.64.0/20') && data.google.includes('136.121.40.0/21'), 'google ranges');
  assert.match(data.sources.google.url, /connected-apps\/mcp\/server-optimization/);
  assert.deepEqual(r.resolve('108.177.70.9'), { key: '108.177.70.9', platform: 'google' });
  assert.deepEqual(r.resolve('74.125.232.200'), { key: '74.125.232.200', platform: 'google' });
  assert.equal(r.resolve('8.8.8.8').platform, null, 'a Google address outside the MCP egress list is no platform');
  // No range of one platform overlaps another's, so the first match is the only one.
  const names = ['openai', 'anthropic', 'google'] as const;
  for (const a of names) {
    const others = new ClientResolver(Object.fromEntries(names.filter((n) => n !== a).map((n) => [n, data[n]])));
    for (const cidr of data[a] as string[]) {
      assert.equal(others.resolve(cidr.split('/')[0]).platform, null, `${a} ${cidr} lies in another platform's range`);
    }
  }
});

test("take(): a client past its own limit is refused without spending the global window", () => {
  const limiter = new RateLimiter({ perIp: 2, perPlatformIp: 5, global: 10 });
  const hot = { key: '192.0.2.20', platform: null };
  assert.equal(limiter.take(hot, 1_000), true);
  assert.equal(limiter.take(hot, 1_000), true);
  for (let i = 0; i < 20; i++) assert.equal(limiter.take(hot, 1_000), false);
  assert.deepEqual(limiter.refusal(hot, 1_000), { scope: 'client', limit: 2, retryAfterMs: 60_000 });
  // Until 2026-12-26 each of those twenty counted against the global window first, and these eight were refused.
  for (let i = 0; i < 8; i++) {
    assert.equal(limiter.take({ key: `192.0.2.${30 + i}`, platform: null }, 1_000), true, `client ${i + 1}`);
  }
  // The global window still holds: the eleventh request it counts is refused, and the new client gets no window.
  const late = { key: '192.0.2.99', platform: null };
  assert.equal(limiter.take(late, 1_000), false);
  assert.deepEqual(limiter.refusal(late, 1_000), { scope: 'global', limit: 10, retryAfterMs: 60_000 });
});

test('refusal(): which window refused, its limit, and when it ends', () => {
  const limiter = new RateLimiter({ perIp: 2, perPlatformIp: 5, global: 100 });
  const client = { key: '203.0.114.9', platform: null };
  assert.equal(limiter.take(client, 1_000), true);
  assert.equal(limiter.take(client, 1_010), true);
  assert.equal(limiter.take(client, 21_000), false);
  assert.deepEqual(limiter.refusal(client, 21_000), { scope: 'client', limit: 2, retryAfterMs: 40_000 });
  const google = { key: '108.177.70.9', platform: 'google' };
  for (let i = 0; i < 5; i++) assert.equal(limiter.take(google, 2_000), true, `platform request ${i + 1}`);
  assert.equal(limiter.take(google, 2_000), false);
  assert.deepEqual(limiter.refusal(google, 2_000), { scope: 'client', limit: 5, retryAfterMs: 60_000 });

  const small = new RateLimiter({ perIp: 30, perPlatformIp: 120, global: 3 });
  for (let i = 0; i < 3; i++) assert.equal(small.take({ key: `198.51.100.${i}`, platform: null }, 500), true);
  const late = { key: '198.51.100.77', platform: null };
  assert.equal(small.take(late, 10_500), false);
  assert.deepEqual(small.refusal(late, 10_500), { scope: 'global', limit: 3, retryAfterMs: 50_000 });
});

test('per-IP limit: the 31st request in a window is refused, the next window is fresh', () => {
  const limiter = new RateLimiter({ perIp: 30, perPlatformIp: 120, global: 300 });
  const client = { key: '203.0.114.5', platform: null };
  const t0 = 1_000_000;
  for (let i = 1; i <= 30; i++) assert.equal(limiter.take(client, t0 + i), true, `request ${i}`);
  assert.equal(limiter.take(client, t0 + 31), false);
  assert.equal(limiter.take({ key: '203.0.114.6', platform: null }, t0 + 32), true, 'another client is unaffected');
  assert.equal(limiter.take(client, t0 + 60_002), true, 'next window');
});

test('a platform address gets the larger bucket', () => {
  const limiter = new RateLimiter({ perIp: 30, perPlatformIp: 120, global: 1000 });
  const platform = { key: '160.79.105.9', platform: 'anthropic' };
  for (let i = 1; i <= 120; i++) assert.equal(limiter.take(platform, 5 + i), true, `request ${i}`);
  assert.equal(limiter.take(platform, 200), false);
});

test('the global cap holds across clients', () => {
  const limiter = new RateLimiter({ perIp: 30, perPlatformIp: 120, global: 50 });
  let allowed = 0;
  for (let i = 0; i < 80; i++) if (limiter.take({ key: `198.51.99.${i}`, platform: null }, 10)) allowed++;
  assert.equal(allowed, 50);
});

test('conversions: a global cap, a per-client cap, platforms may use every slot, release is idempotent', () => {
  const gate = new ConcurrencyGate(4, 2);
  const a = { key: 'a', platform: null };
  const b = { key: 'b', platform: null };
  const p = { key: 'p', platform: 'openai' };
  const a1 = gate.acquire(a);
  const a2 = gate.acquire(a);
  assert.ok(a1 && a2);
  assert.equal(gate.acquire(a), null, 'third slot for one client');
  const p1 = gate.acquire(p);
  const p2 = gate.acquire(p);
  assert.ok(p1 && p2);
  assert.equal(gate.active, 4);
  assert.equal(gate.acquire(b), null, 'endpoint full');
  a1!();
  a1!();
  assert.equal(gate.active, 3, 'double release counts once');
  assert.ok(gate.acquire(b));
  a2!(); p1!(); p2!();
  assert.equal(gate.active, 1);
});

// T392: a call that finds no free slot waits for one instead of being refused at once.
const pending = <T,>(p: Promise<T>): Promise<T | 'pending'> => Promise.race([p, new Promise<'pending'>((r) => setImmediate(() => r('pending')))]);

test('conversions: a waiting call gets the first slot freed, in the order calls came', async () => {
  const gate = new ConcurrencyGate(1, 1, 8);
  const a = gate.acquire({ key: 'a', platform: null });
  assert.ok(a);
  const b = gate.wait({ key: 'b', platform: null }, 5_000);
  const c = gate.wait({ key: 'c', platform: null }, 5_000);
  assert.equal(await pending(b), 'pending');
  assert.equal(gate.waiting, 2);
  a!();
  const bRelease = await b;
  assert.equal(typeof bRelease, 'function', 'b came first and gets the slot');
  assert.equal(await pending(c), 'pending', 'c still waits: the one slot is b\'s');
  assert.equal(gate.active, 1);
  bRelease!();
  const cRelease = await c;
  assert.equal(typeof cRelease, 'function');
  cRelease!();
  assert.equal(gate.active, 0);
  assert.equal(gate.waiting, 0);
});

test('conversions: a wait ends with null at its deadline and leaves no claim on the next slot', async () => {
  const gate = new ConcurrencyGate(1, 1, 8);
  const a = gate.acquire({ key: 'a', platform: null });
  const started = Date.now();
  assert.equal(await gate.wait({ key: 'b', platform: null }, 60), null);
  assert.ok(Date.now() - started >= 50, 'it waited');
  assert.equal(gate.waiting, 0);
  a!();
  assert.equal(gate.active, 0, 'the freed slot went to nobody');
  assert.ok(gate.acquire({ key: 'c', platform: null }));
});

test('conversions: an aborted wait ends with null at once; an aborted signal does not wait at all', async () => {
  const gate = new ConcurrencyGate(1, 1, 8);
  const a = gate.acquire({ key: 'a', platform: null });
  const gone = new AbortController();
  const b = gate.wait({ key: 'b', platform: null }, 5_000, gone.signal);
  assert.equal(await pending(b), 'pending');
  gone.abort();
  assert.equal(await b, null);
  assert.equal(gate.waiting, 0);
  assert.equal(await gate.wait({ key: 'c', platform: null }, 5_000, gone.signal), null);
  a!();
  assert.equal(gate.active, 0);
});

test('conversions: the queue is bounded, and one address may take only a quarter of it', async () => {
  const gate = new ConcurrencyGate(1, 1, 4);
  const a = gate.acquire({ key: 'a', platform: null });
  const waits = [gate.wait({ key: 'b', platform: null }, 5_000)];
  assert.equal(await gate.wait({ key: 'b', platform: null }, 5_000), null, 'b already holds its one place in line');
  waits.push(gate.wait({ key: 'c', platform: null }, 5_000), gate.wait({ key: 'p', platform: 'anthropic' }, 5_000));
  waits.push(gate.wait({ key: 'p', platform: 'anthropic' }, 5_000));
  assert.equal(gate.waiting, 4);
  assert.equal(await gate.wait({ key: 'p', platform: 'anthropic' }, 5_000), null, 'the queue is full');
  assert.equal(await gate.wait({ key: 'd', platform: null }, 5_000), null);
  // Drain: every waiter gets its slot in turn.
  let release = a;
  for (const w of waits) {
    release!();
    release = await w;
    assert.equal(typeof release, 'function');
  }
  release!();
  assert.equal(gate.active, 0);
});

test('conversions: a waiter whose own client is at its cap lets the calls behind it pass', async () => {
  const gate = new ConcurrencyGate(2, 1, 8);
  const a = gate.acquire({ key: 'a', platform: null });
  const b = gate.acquire({ key: 'b', platform: null });
  const aAgain = gate.wait({ key: 'a', platform: null }, 5_000);
  const c = gate.wait({ key: 'c', platform: null }, 5_000);
  b!();
  const cRelease = await c;
  assert.equal(typeof cRelease, 'function', 'c passed a, which already holds its one slot');
  assert.equal(await pending(aAgain), 'pending');
  a!();
  const aRelease = await aAgain;
  assert.equal(typeof aRelease, 'function');
  aRelease!(); cRelease!();
  assert.equal(gate.active, 0);
  assert.equal(gate.waiting, 0);
});

test('conversions: with no queue (maxWaiting 0) a call finding no slot is refused at once, as before T392', async () => {
  const gate = new ConcurrencyGate(1, 1);
  const a = gate.acquire({ key: 'a', platform: null });
  assert.equal(await gate.wait({ key: 'b', platform: null }, 5_000), null);
  a!();
});
