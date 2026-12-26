// The container's server (server.mts) checks a request in the order the T408 audit asked for: the Origin before any
// limit or body read, the limiter before the body is read (so an oversized body counts), a body refused as soon as it
// passes the cap, and api/mcp.ts's refusals before the conversion gate (a refused call takes no slot).
// node --test tests/ (Node 24 runs the TypeScript as is)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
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

test('server.mts: the Origin, the limiter, the body cap and the refusals come in that order, all before the gate', async (t) => {
  const port = await freePort();
  // Three a minute per address, a 1 KiB body cap, one conversion slot and no wait: a refusal that took the slot would
  // make the call beside it busy.
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_RATE_PER_IP: '3', PAGE2AI_MAX_BODY_BYTES: '1024',
      PAGE2AI_MAX_CONCURRENT: '1', PAGE2AI_MAX_CONCURRENT_PER_CLIENT: '1', PAGE2AI_SLOT_WAIT_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => { out += d; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${out.slice(-400)}`)), 30_000);
    child.stdout.on('data', (d: string) => {
      out += d;
      if (out.includes('"event":"listening"')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out.slice(-400)}`)); });
  });

  const base = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const post = (ip: string, body: string, extra: Record<string, string> = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/api/mcp`, { method: 'POST', headers: { ...base, 'x-real-ip': ip, ...extra }, body });
  const status = async (res: Response): Promise<number> => {
    await res.arrayBuffer();
    return res.status;
  };
  const ping = (id: number): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });

  // 1. A forbidden Origin (not https) is answered 403 and costs its address none of its three.
  for (let i = 0; i < 5; i++) {
    // Until 2026-12-26 the limiter came first, and the fourth and fifth were answered 429.
    assert.equal(await status(await post('198.51.100.50', ping(i), { origin: 'http://forbidden.example' })), 403, `forbidden ${i + 1}`);
  }
  for (let i = 0; i < 3; i++) {
    assert.notEqual(await status(await post('198.51.100.50', ping(10 + i))), 429, `request ${i + 1} after the forbidden five`);
  }

  // 2. A body over the cap is answered 413 and counts: three of them use the address's three.
  for (let i = 0; i < 3; i++) {
    assert.equal(await status(await post('198.51.100.51', ' '.repeat(2048))), 413, `oversized ${i + 1}`);
  }
  // Until 2026-12-26 the body was read before the limiter and none of the three counted: this ping ran.
  assert.equal(await status(await post('198.51.100.51', ping(20))), 429);

  // 3. A body without Content-Length is answered 413 as soon as it passes the cap, while it is still open.
  const open = await new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/mcp', method: 'POST', headers: { ...base, 'x-real-ip': '198.51.100.52' } });
    // Until 2026-12-26 such a body was read to its end before the answer, and this one never ends.
    const timer = setTimeout(() => { req.destroy(); reject(new Error('no answer while the body was still open')); }, 10_000);
    req.on('response', (res) => { clearTimeout(timer); res.resume(); resolve(res.statusCode ?? 0); req.destroy(); });
    req.on('error', () => {});
    req.write(' '.repeat(2048));
  });
  assert.equal(open, 413);

  // 4. A refused call takes no slot: a batch of two tools/call, refused whole, sent beside a call that runs leaves the
  // one slot to it, round after round. Until 2026-12-26 the batch took the slot on its way to the refusal, and when the
  // two met one of them was answered busy (503). A `.invalid` host never resolves (RFC 6761): the call fetches nothing.
  const call = (id: number, host: string) => ({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url: `https://${host}/`, timeout_ms: 2000 } },
  });
  for (let round = 1; round <= 10; round++) {
    const ip = `198.51.100.${100 + round}`;
    const [runs, batch] = await Promise.all([
      post(ip, JSON.stringify(call(1, 'page2ai-order-run.invalid'))),
      post(ip, JSON.stringify([call(2, 'page2ai-order-a.invalid'), call(3, 'page2ai-order-b.invalid')])),
    ]);
    const [runsText, batchText] = await Promise.all([runs.text(), batch.text()]);
    assert.equal(batch.status, 200, `round ${round}: ${batchText.slice(0, 200)}`);
    assert.match(batchText, /takes one tools\/call per request/, `round ${round}`);
    assert.match(runsText, /DNS resolution failed/, `round ${round}: ${runs.status} ${runsText.slice(0, 200)}`);
    // The slot comes back once the call's answer is written: the next round waits for it.
    await new Promise((r) => setTimeout(r, 50));
  }

  // 5. After the 413 the rest of a body that keeps coming is read and dropped for 10 s (DRAIN_MS), and then the server
  // closes the connection. Until 2026-12-26 it waited for the body's end, up to Node's 300 s request timeout.
  const started = Date.now();
  const drained = await new Promise<{ status: number; ms: number }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/mcp', method: 'POST', headers: { ...base, 'x-real-ip': '198.51.100.53' } });
    let answered = 0;
    const feed = setInterval(() => { if (!req.destroyed) req.write(' '.repeat(512)); }, 200);
    const timer = setTimeout(() => {
      clearInterval(feed);
      req.destroy();
      reject(new Error(`the connection was still open after 20 s (answer ${answered})`));
    }, 20_000);
    req.on('socket', (socket) => socket.once('close', () => {
      clearInterval(feed);
      clearTimeout(timer);
      resolve({ status: answered, ms: Date.now() - started });
    }));
    req.on('response', (res) => { answered = res.statusCode ?? 0; res.resume(); });
    req.on('error', () => {});
    req.write(' '.repeat(2048));
  });
  assert.equal(drained.status, 413);
  assert.ok(drained.ms >= 9_000 && drained.ms < 15_000, `closed after ${drained.ms} ms`);
});
