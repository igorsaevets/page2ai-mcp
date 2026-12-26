// limitAnswer (api/mcp.ts): every request a limit refuses is answered with its own id (P2A-106; until
// 2026-11-30 the answers said "id": null). Shared by the Vercel function (withLimit) and server.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limitAnswer, MAX_BATCH_MESSAGES, POST } from '../api/mcp.ts';

const refusal = { status: 429, code: -32000, message: 'Rate limited: calls are accepted again in 9 seconds.', toolText: 'TOOL TEXT' };
const toolResult = (id: unknown) => ({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'TOOL TEXT' }] } });
const rpcError = (id: unknown) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: refusal.message } });
const toolCall = (id: unknown): string => JSON.stringify({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'page_to_markdown', arguments: { url: 'https://example.com/' } },
});

test('a refused tools/call is a tool result with isError at HTTP 200, carrying its id (number, string, zero)', () => {
  for (const id of [7, 'abc-1', 0]) {
    const a = limitAnswer(toolCall(id), refusal);
    assert.equal(a.status, 200);
    assert.deepEqual(JSON.parse(a.body), toolResult(id));
  }
});

test('any other request gets a JSON-RPC error with its id, at the refusal status', () => {
  for (const method of ['initialize', 'tools/list', 'ping']) {
    const a = limitAnswer(JSON.stringify({ jsonrpc: '2.0', id: 3, method, params: {} }), refusal);
    assert.equal(a.status, 429, method);
    assert.deepEqual(JSON.parse(a.body), rpcError(3));
  }
});

test('no request in the body: the refusal status and a null id', () => {
  const bodies: (string | undefined)[] = [
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, result: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: null, method: 'tools/call' }),
    JSON.stringify({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }),
    'null',
    '{not json',
    undefined,
  ];
  for (const body of bodies) {
    const a = limitAnswer(body, refusal);
    assert.equal(a.status, 429, String(body));
    assert.deepEqual(JSON.parse(a.body), rpcError(null), String(body));
  }
});

test('a batch gets one answer per request, in order, at HTTP 200; its notifications get none', () => {
  const body = JSON.stringify([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: {} },
  ]);
  const a = limitAnswer(body, refusal);
  assert.equal(a.status, 200);
  assert.deepEqual(JSON.parse(a.body), [rpcError(1), toolResult('b')]);
});

test(`Vercel (withLimit): past the limit, a batch of more than ${MAX_BATCH_MESSAGES} requests gets one 429 with a null id`, async () => {
  const post = (body: string): Promise<Response> => POST(new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-real-ip': '203.0.113.251' },
    body,
  }));
  for (let id = 1; id <= 30; id++) await (await post(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }))).text();
  const res = await post(`[${Array.from({ length: MAX_BATCH_MESSAGES + 1 }, (_, i) => toolCall(i + 1)).join(',')}]`);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  assert.deepEqual(await res.json(), {
    jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limited: calls are accepted again in about a minute.' },
  });
});

test(`a batch of more than ${MAX_BATCH_MESSAGES} requests gets one error with a null id at the refusal status, as the SDK answers it`, () => {
  const calls = (count: number): string => `[${Array.from({ length: count }, (_, i) => toolCall(i + 1)).join(',')}]`;
  const over = limitAnswer(calls(MAX_BATCH_MESSAGES + 1), refusal);
  assert.equal(over.status, 429);
  assert.deepEqual(JSON.parse(over.body), rpcError(null));
  // Control: at the SDK's limit each request still gets its own answer.
  const at = limitAnswer(calls(MAX_BATCH_MESSAGES), refusal);
  assert.equal(at.status, 200);
  assert.deepEqual(JSON.parse(at.body), Array.from({ length: MAX_BATCH_MESSAGES }, (_, i) => toolResult(i + 1)));
});

test('Vercel (withLimit): past 30 requests a minute from one address, each answer carries its request id', async () => {
  const req = (id: number, method: string): Request => new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-real-ip': '203.0.113.250',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id, method,
      params: method === 'tools/call' ? { name: 'page_to_markdown', arguments: { url: 'https://example.com/' } } : {},
    }),
  });
  // 30 requests fill this address's window; what they are answered does not matter here.
  for (let id = 1; id <= 30; id++) await (await POST(req(id, 'ping'))).text();
  const tool = await POST(req(31, 'tools/call'));
  assert.equal(tool.status, 200);
  assert.equal(tool.headers.get('retry-after'), '60');
  const toolBody = await tool.json() as { id: unknown; result?: { isError?: boolean; content?: { text: string }[] } };
  assert.equal(toolBody.id, 31);
  assert.equal(toolBody.result?.isError, true);
  assert.match(toolBody.result?.content?.[0]?.text ?? '', /refused this call: it received too many requests/);
  const list = await POST(req(32, 'tools/list'));
  assert.equal(list.status, 429);
  assert.deepEqual(await list.json(), {
    jsonrpc: '2.0', id: 32, error: { code: -32000, message: 'Rate limited: calls are accepted again in about a minute.' },
  });
});
