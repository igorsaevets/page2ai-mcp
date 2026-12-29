// The container's server (server.mts) end to end: its conversion gate and its refusals read a request body as the
// parsers that run the call read it (mcp-handler's Request.json(), the SDK's TextDecoder), which drop a leading UTF-8
// byte-order mark. Until 2026-12-26 server.mts read the body with Buffer's toString, which keeps the mark: to the gate
// such a body was "unparsed", so it took no slot for it while the call ran, and a refusal could not read its id. A
// batch of two tools/call is refused whole on the way through the gate (api/mcp.ts, refuseEarly), and its slot is
// given back. This file imports nothing from the server's code.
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

type Reply = { id?: unknown; result?: { isError?: boolean; content?: { text?: string }[] } };

test('server.mts: a body led by a byte-order mark is read as the SDK reads it, by the gate and by a refusal', async (t) => {
  const port = await freePort();
  // One slot, one per client, no wait: a slot the gate kept would refuse the next call as busy.
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_RATE_PER_IP: '3',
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

  const post = (body: string | Uint8Array<ArrayBuffer>): Promise<Response> => fetch(`http://127.0.0.1:${port}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body,
  });
  const withBom = (text: string): Uint8Array<ArrayBuffer> =>
    new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
  // A `.invalid` host never resolves (RFC 6761): a call that runs fails at DNS and fetches nothing.
  const call = (id: number, host: string) => ({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url: `https://${host}/`, timeout_ms: 2000 } },
  });

  // 1. A batch of two tools/call is refused whole before the gate (refuseMessage; until 2026-12-26 it took the one slot
  // on its way to refuseEarly).
  const batch = await post(JSON.stringify([call(2, 'page2ai-gate-a.invalid'), call(3, 'page2ai-gate-b.invalid')]));
  assert.equal(batch.status, 200);
  const replies = (await batch.json()) as Reply[];
  assert.deepEqual(replies.map((r) => r.id), [2, 3]);
  for (const r of replies) assert.match(r.result?.content?.[0]?.text ?? '', /takes one tools\/call per request/);

  // 2. A tools/call led by a byte-order mark runs, through the gate: the batch left the slot free.
  const first = await (await post(withBom(JSON.stringify(call(1, 'page2ai-gate-bom.invalid'))))).text();
  assert.match(first, /DNS resolution failed/, first.slice(0, 300));

  // 3. A ping fills this address's three a minute.
  await (await post(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }))).text();

  // 4. Past the limit, a tools/call led by a byte-order mark is answered with its own id, as any other.
  const limited = await post(withBom(JSON.stringify(call(9, 'page2ai-gate-bom.invalid'))));
  const limitedText = await limited.text();
  assert.equal(limited.status, 200, limitedText.slice(0, 300));
  const reply = JSON.parse(limitedText) as Reply;
  assert.equal(reply.id, 9);
  assert.equal(reply.result?.isError, true);

  // The request lines of steps 2 and 4 name the call and its host, as the gate and the limiter saw them. A line is
  // written once its response has closed, so the four are waited for.
  const seen = (): Record<string, unknown>[] => out.split('\n').filter((l) => l.startsWith('{"t"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.m === 'POST' && l.p === '/api/mcp');
  for (let i = 0; i < 50 && seen().length < 4; i++) await new Promise((r) => setTimeout(r, 100));
  const lines = seen();
  assert.equal(lines.length, 4, JSON.stringify(lines));
  // Until 2026-12-26 both read "rpc":"unparsed", with no host.
  const bom = lines.filter((l) => l.host === 'page2ai-gate-bom.invalid');
  assert.equal(bom.length, 2, JSON.stringify(lines));
  assert.ok(bom.every((l) => l.rpc === 'tools/call'), JSON.stringify(bom));
  assert.ok(bom.some((l) => l.note === 'rate-limited'), JSON.stringify(bom));
  // The refused batch's line says so; until 2026-12-26 it read as a served call (s 200, no note).
  assert.equal(lines.filter((l) => l.note === 'refused' && l.s === 200).length, 1, JSON.stringify(lines));
});

test('server.mts: a call that finds the one slot taken is answered busy and writes one busy line with its host', async (t) => {
  const port = await freePort();
  // One slot, no wait: of calls sent at once, those that arrive while another runs are refused as busy.
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_RATE_PER_IP: '100',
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
  const call = async (host: string): Promise<string> => (await fetch(`http://127.0.0.1:${port}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'page_to_markdown', arguments: { url: `https://${host}/`, timeout_ms: 2000 } },
    }),
  })).text();
  let busy: string[] = [];
  for (let round = 0; round < 3 && busy.length === 0; round++) {
    const hosts = Array.from({ length: 8 }, (_, i) => `page2ai-busy-${round}-${i}.invalid`);
    const answers = await Promise.all(hosts.map(async (h) => [h, await call(h)] as const));
    busy = answers.filter(([, text]) => text.includes('Page2AI is busy')).map(([h]) => h);
  }
  assert.ok(busy.length > 0, 'none of 24 calls sent eight at a time found the one slot taken');
  const seen = (): Record<string, unknown>[] => out.split('\n').filter((l) => l.startsWith('{"t"'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const busyLines = (): Record<string, unknown>[] => seen().filter((l) => l.event === 'not-read' && l.reason === 'busy');
  const noted = (): Record<string, unknown>[] => seen().filter((l) => l.note === 'busy');
  for (let i = 0; i < 50 && (busyLines().length < busy.length || noted().length < busy.length); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  // One line per refused call, naming its host, its kind and its route; none for a call that ran.
  assert.deepEqual(busyLines().map((l) => l.site).sort(), [...busy].sort(), JSON.stringify(busyLines()));
  assert.ok(busyLines().every((l) => l.kind === 'refused' && l.url === l.site && l.p === '/api/mcp'), JSON.stringify(busyLines()));
  assert.deepEqual(noted().map((l) => l.host).sort(), [...busy].sort(), JSON.stringify(noted()));
});
