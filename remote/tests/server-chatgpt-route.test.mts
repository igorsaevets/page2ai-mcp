// BL-120 (T412): the container serves the published ChatGPT plugin on CHATGPT_PATH with the tool as Vercel lists it
// (CHATGPT_DESCRIPTION), while /api/mcp keeps the published copy for the Claude and Gemini directories. Moving the
// plugin's MCP URL from Vercel to the container must not change the tool definition OpenAI's scan reads.
// node --test tests/ (Node 24 runs the TypeScript as is)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pageToMarkdownHostedDefinition as published } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import { CHATGPT_DESCRIPTION, CHATGPT_PATH, hostedToolConfig } from '../api/mcp.ts';

const freePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
};

interface ListedTool { name: string; title?: string; description?: string; inputSchema?: unknown; annotations?: unknown }

/** The JSON-RPC answer of a POST, whether it came as JSON or as one SSE event. */
const rpcAnswer = (text: string): { result?: { tools?: ListedTool[] } } => {
  const data = text.trimStart().startsWith('{') ? text : text.split('\n').find((l) => l.startsWith('data: '))?.slice(6);
  assert.ok(data, `no JSON-RPC answer in: ${text.slice(0, 200)}`);
  return JSON.parse(data);
};

test('server.mts: CHATGPT_PATH lists the ChatGPT description, /api/mcp the published one; the request line names the path', async (t) => {
  assert.equal(CHATGPT_PATH, '/api/mcp/chatgpt');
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
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${out.slice(-400)}`)), 30_000);
    child.stdout.on('data', (d: string) => {
      out += d;
      if (out.includes('"event":"listening"')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out.slice(-400)}`)); });
  });

  const list = async (path: string): Promise<ListedTool> => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-real-ip': '198.51.100.71' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(r.status, 200, `${path}: HTTP ${r.status}`);
    const tools = rpcAnswer(await r.text()).result?.tools ?? [];
    assert.equal(tools.length, 1, `${path}: ${tools.length} tools`);
    return tools[0];
  };

  const chatgpt = await list(CHATGPT_PATH);
  const container = await list('/api/mcp');
  assert.equal(chatgpt.description, CHATGPT_DESCRIPTION);
  assert.equal(container.description, published.description);
  assert.notEqual(chatgpt.description, container.description);
  // Only the description differs: the name, title, schema and hints are one tool.
  assert.equal(chatgpt.name, container.name);
  assert.equal(chatgpt.title, container.title);
  assert.deepEqual(chatgpt.inputSchema, container.inputSchema);
  assert.deepEqual(chatgpt.annotations, container.annotations);
  assert.equal(hostedToolConfig(true).description, chatgpt.description);

  // A path next to it is no MCP route.
  const other = await fetch(`http://127.0.0.1:${port}/api/mcp/chatgpt2`, { method: 'POST', body: '{}' });
  assert.equal(other.status, 404);

  // The request lines carry the path, so the log tells the ChatGPT plugin's calls from the directories' calls.
  await new Promise((r) => setTimeout(r, 200));
  const lines = out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as { m?: string; p?: string; s?: number });
  assert.ok(lines.some((l) => l.m === 'POST' && l.p === CHATGPT_PATH && l.s === 200), 'no request line for the ChatGPT route');
  assert.ok(lines.some((l) => l.m === 'POST' && l.p === '/api/mcp' && l.s === 200), 'no request line for /api/mcp');
});
