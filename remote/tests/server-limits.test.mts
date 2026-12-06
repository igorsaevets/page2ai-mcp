// The container's server (server.mts) end to end: past PAGE2AI_RATE_PER_IP a request is answered with its
// own id (P2A-106). This file imports nothing from the server's code, so it also runs against an older
// server.mts as a control: on dd4b04b the third request got HTTP 429 and "id": null.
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

test('server.mts: requests past the per-address limit get answers that carry their own ids', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_RATE_PER_IP: '2' },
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

  const post = (body: unknown): Promise<Response> => fetch(`http://127.0.0.1:${port}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  // Two requests fill this address's bucket (127.0.0.1, no X-Real-IP); their answers do not matter here.
  for (const id of [1, 2]) await (await post({ jsonrpc: '2.0', id, method: 'ping' })).text();

  const tool = await post({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url: 'https://example.com/' } },
  });
  assert.equal(tool.status, 200, 'a refused tools/call is a tool result');
  const seconds = Number(tool.headers.get('retry-after'));
  assert.ok(seconds >= 1 && seconds <= 60, `retry-after ${seconds}`);
  const toolBody = await tool.json() as { id: unknown; result?: { isError?: boolean; content?: { text: string }[] } };
  assert.equal(toolBody.id, 7);
  assert.equal(toolBody.result?.isError, true);
  assert.match(toolBody.result?.content?.[0]?.text ?? '',
    /refused this call: the network address it came from has sent 2 requests in the last minute, the most it allows\. It accepts calls from that address again in about \d+ seconds\./);

  const list = await post({ jsonrpc: '2.0', id: 'eight', method: 'tools/list', params: {} });
  assert.equal(list.status, 429);
  assert.deepEqual(await list.json(), {
    jsonrpc: '2.0', id: 'eight', error: { code: -32000, message: `Rate limited: calls are accepted again in ${list.headers.get('retry-after')} seconds.` },
  });

  const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 429, 'a notification has no id to answer: the status alone');
  assert.equal((await note.json() as { id: unknown }).id, null);

  // A refusal reads ids only from bodies up to 64 KB (REFUSAL_PARSE_MAX): a flood of large bodies stays cheap.
  const big = await post({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url: 'https://example.com/' }, pad: 'x'.repeat(70_000) },
  });
  assert.equal(big.status, 429, 'a refused body past 64 KB is answered without reading it');
  assert.equal((await big.json() as { id: unknown }).id, null);
});
