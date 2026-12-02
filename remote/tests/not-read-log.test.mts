// The container's server (server.mts) end to end: a page it could not read gets one stdout line
// (event "not-read") with host names only, never the path, query, fragment or any free text; our own
// address policy (blocked-address) writes no such line; the 'listening' line names the User-Agent the
// server sends (core 0.4.32+: a link to https://page2ai.net/fetcher/). Imports nothing from the server's
// code, so it also runs against an older server.mts as a control (9cd8c73: no "not-read" line at all).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const freePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
};

test('server.mts: a page not read is logged with its host name only; blocked addresses are not', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => { out += d; });
  child.stdout.on('data', (d: string) => { out += d; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${out.slice(-400)}`)), 30_000);
    const poll = setInterval(() => {
      if (out.includes('"event":"listening"')) { clearTimeout(timer); clearInterval(poll); resolve(); }
    }, 50);
    child.on('exit', (code) => { clearTimeout(timer); clearInterval(poll); reject(new Error(`server exited ${code}: ${out.slice(-400)}`)); });
  });
  const lines = (): Record<string, unknown>[] => out.split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);

  const listening = lines().find((l) => l.event === 'listening');
  assert.match(String(listening?.ua), /^page2ai-core\/\d+\.\d+\.\d+ \(\+https:\/\/page2ai\.net\/fetcher\/\)$/);

  const call = async (id: number, url: string): Promise<string> => {
    const res = await fetch(`http://127.0.0.1:${port}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'page_to_markdown', arguments: { url } } }),
    });
    return res.text();
  };

  // A name that cannot resolve (RFC 2606 .invalid): robots.txt unreadable, then the page fails at DNS.
  const answer = await call(1, 'http://page2ai-log-test.invalid/private/path-t340?token=SECRET-T340#frag-t340');
  assert.match(answer, /"isError":\s*true/);
  // An address our own policy refuses (loopback): no "not-read" line for it.
  await call(2, 'http://127.0.0.1:9/internal-t340');

  // The request lines are written on 'close' (setImmediate): wait for the second one.
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && lines().filter((l) => l.p === '/api/mcp').length < 2) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const notRead = lines().filter((l) => l.event === 'not-read');
  assert.equal(notRead.length, 1, `one not-read line, got ${notRead.length}: ${JSON.stringify(notRead)}`);
  const [entry] = notRead;
  assert.equal(entry.kind, 'failed');
  assert.equal(entry.site, 'page2ai-log-test.invalid');
  assert.equal(entry.url, 'page2ai-log-test.invalid', 'the URL is cut to its host');
  assert.equal(entry.reason, 'dns');
  assert.ok(String(entry.user_agent).includes('https://page2ai.net/fetcher/'));
  const raw = out.split('\n').find((l) => l.includes('"event":"not-read"')) ?? '';
  for (const secret of ['private', 'path-t340', 'SECRET-T340', 'token', 'frag-t340']) {
    assert.ok(!raw.includes(secret), `the not-read line holds "${secret}": ${raw}`);
  }
  assert.ok(!out.includes('internal-t340'), 'no line names the path of a blocked address');
  assert.ok(!notRead.some((l) => JSON.stringify(l).includes('127.0.0.1')), 'a blocked address writes no not-read line');
});
