// GHSA-46jr-4wx8-v453 asks for a request size limit besides maxToolInputElements, which counts tool arguments only
// (tests/tool-input-limit.test.mts). api/mcp.ts adds two, both before any validation: the Vercel function refuses a
// body over MAX_BODY_BYTES before parsing it, and stops reading it there (413, as the container's readBody does),
// and both hosts refuse a message holding more than MAX_MESSAGE_ELEMENTS array elements and object members anywhere
// in it, _meta included. Before 2026-12-25 neither existed: a 4 MiB tools/call padded with {} under _meta's
// clientCapabilities.experimental held the event loop for 2.9-4.3 s and took 350-400 MiB of heap (Node 22 and 26,
// SDK 2.3.1), and then its URL was fetched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_BATCH_MESSAGES, MAX_BODY_BYTES, MAX_MESSAGE_DEPTH, MAX_MESSAGE_ELEMENTS, POST, handleMcp } from '../api/mcp.ts';

// Counted here on its own terms, not with the code under test: every array element and object member, at any depth.
const elements = (value: unknown): number =>
  value !== null && typeof value === 'object'
    ? Object.values(value).reduce((sum: number, child) => sum + 1 + elements(child), 0)
    : 0;

// A 2026-07-28 request whose padding sits in _meta, outside the tool arguments, sized to `total` elements in all.
// A `.invalid` host never resolves (RFC 6761), so a call that gets through fails at DNS and fetches nothing.
const message = (method: string, id: string | number, total: number) => {
  const padding: number[] = [];
  const params: Record<string, unknown> = {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'request-limits-test', version: '0.0.0' },
      'io.modelcontextprotocol/clientCapabilities': { experimental: { padding: { items: padding } } },
    },
  };
  if (method === 'tools/call') {
    params.name = 'page_to_markdown';
    params.arguments = { url: 'https://page2ai-request-limits-test.invalid/', timeout_ms: 2000 };
  }
  const msg = { jsonrpc: '2.0', id, method, params };
  padding.push(...Array<number>(total - elements(msg)).fill(0));
  assert.equal(elements(msg), total);
  return msg;
};

const request = (body: string, method: string, extra: Record<string, string> = {}): Request =>
  new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(method === 'tools/call' ? { 'mcp-name': 'page_to_markdown' } : {}),
      ...extra,
    },
    body,
  });

type Reply = {
  id?: unknown;
  result?: { isError?: boolean; tools?: unknown[]; content?: { text?: string }[] };
  error?: { code?: number; message?: string };
};

test(`a tools/call with ${MAX_MESSAGE_ELEMENTS + 1} elements, all in _meta, is refused with its id, and nothing is fetched`, async () => {
  const body = JSON.stringify(message('tools/call', 7, MAX_MESSAGE_ELEMENTS + 1));
  const res = await handleMcp(request(body, 'tools/call'));
  assert.equal(res.status, 200);
  const reply = (await res.json()) as Reply;
  assert.equal(reply.id, 7);
  assert.equal(reply.result?.isError, true);
  const text = reply.result?.content?.[0]?.text ?? '';
  assert.match(text, new RegExp(`more than ${MAX_MESSAGE_ELEMENTS} array elements and object members`), text);
  assert.doesNotMatch(text, /Fetch failed|SSRF guard|DNS/, 'the refused call reached no fetch');
});

test(`a tools/call with ${MAX_MESSAGE_ELEMENTS} elements passes the cap and reaches the handler (control)`, async () => {
  const body = JSON.stringify(message('tools/call', 8, MAX_MESSAGE_ELEMENTS));
  const res = await handleMcp(request(body, 'tools/call'));
  const text = ((await res.json()) as Reply).result?.content?.map((b) => b.text ?? '').join('\n') ?? '';
  assert.doesNotMatch(text, /array elements and object members/, text);
  assert.match(text, /DNS resolution failed/, `the handler tried to fetch the URL: ${text.slice(0, 200)}`);
});

test('any other request over the element cap gets a JSON-RPC error at 400 with its id', async () => {
  const body = JSON.stringify(message('tools/list', 'list-1', MAX_MESSAGE_ELEMENTS + 1));
  const res = await handleMcp(request(body, 'tools/list'));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const reply = (await res.json()) as Reply;
  assert.equal(reply.id, 'list-1');
  assert.equal(reply.error?.code, -32600);
  assert.match(reply.error?.message ?? '', new RegExp(`more than ${MAX_MESSAGE_ELEMENTS} array elements`));
});

// A JSON-RPC batch (protocol 2025-03-26), sent the way a client of that revision sends it.
const batch = (count: number, item: (id: number) => object): Request =>
  new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(Array.from({ length: count }, (_, i) => item(i + 1))),
  });

test(`the SDK refuses a batch of ${MAX_BATCH_MESSAGES + 1} messages whole: one error, a null id (the premise of MAX_BATCH_MESSAGES)`, async () => {
  // 404 elements and members, far under the element cap: the SDK answers it.
  const res = await handleMcp(batch(MAX_BATCH_MESSAGES + 1, (id) => ({ jsonrpc: '2.0', id, method: 'ping' })));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), {
    jsonrpc: '2.0',
    error: { code: -32600, message: `Invalid Request: Batch must not exceed ${MAX_BATCH_MESSAGES} messages` },
    id: null,
  });
});

test(`a batch of more than ${MAX_BATCH_MESSAGES} messages over the element cap gets one error with a null id, not an answer each`, async () => {
  // 4 000 bare tools/call: 16 000 elements and members. Until 2026-12-26 each got its own isError result: 20 766 of them,
  // in 1 MiB, drew a 5.2 MB answer, where the SDK's own refusal of the batch is 115 bytes.
  const res = await handleMcp(batch(4000, (id) => ({ jsonrpc: '2.0', id, method: 'tools/call' })));
  const text = await res.text();
  assert.equal(res.status, 400, text.slice(0, 200));
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.ok(text.length < 1000, `${text.length} bytes`);
  const reply = JSON.parse(text) as Reply;
  assert.equal(reply.id, null);
  assert.equal(reply.error?.code, -32600);
  assert.match(reply.error?.message ?? '', new RegExp(`more than ${MAX_MESSAGE_ELEMENTS} array elements`));
});

test(`a batch of ${MAX_BATCH_MESSAGES} messages over the element cap is answered message by message, in order (control)`, async () => {
  // 100 tools/call with 100 padding elements each: 10 600 elements and members in all.
  const res = await handleMcp(batch(MAX_BATCH_MESSAGES, (id) => ({
    jsonrpc: '2.0', id, method: 'tools/call', params: { padding: Array<number>(100).fill(0) },
  })));
  assert.equal(res.status, 200);
  const replies = (await res.json()) as Reply[];
  assert.deepEqual(replies.map((r) => r.id), Array.from({ length: MAX_BATCH_MESSAGES }, (_, i) => i + 1));
  assert.ok(replies.every((r) => r.result?.isError === true), JSON.stringify(replies[0]));
});

// The SDK runs every tools/call of a batch, all at once, while the limits count requests (one rate-limit count, one
// conversion slot in the container): until 2026-12-26 a batch of 20 ran 20 calls.
const invalidCall = (id: number) => ({
  jsonrpc: '2.0', id, method: 'tools/call',
  params: { name: 'page_to_markdown', arguments: { url: `https://page2ai-request-limits-${id}.invalid/`, timeout_ms: 2000 } },
});

test('a batch holding two tools/call is refused whole: each gets an isError result with its id, and nothing is fetched', async () => {
  const res = await handleMcp(batch(2, invalidCall));
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  assert.equal(res.headers.get('content-type'), 'application/json', text.slice(0, 300));
  const replies = JSON.parse(text) as Reply[];
  assert.deepEqual(replies.map((r) => r.id), [1, 2]);
  for (const r of replies) {
    const said = r.result?.content?.[0]?.text ?? '';
    assert.equal(r.result?.isError, true, said);
    assert.match(said, /takes one tools\/call per request, and this request held 2/, said);
  }
  assert.doesNotMatch(text, /DNS resolution failed/, 'a refused call reached a fetch');
});

test('a batch holding one tools/call is run as before (control): the call reaches the handler', async () => {
  const res = await handleMcp(batch(1, invalidCall));
  const text = await res.text();
  assert.match(text, /DNS resolution failed/, text.slice(0, 300));
});

test(`a batch of more than ${MAX_BATCH_MESSAGES} messages holding two tools/call gets one error with a null id`, async () => {
  // 2 tools/call and 99 pings: 414 elements and members, under the element cap.
  const res = await handleMcp(batch(MAX_BATCH_MESSAGES + 1, (id) => (id <= 2 ? invalidCall(id) : { jsonrpc: '2.0', id, method: 'ping' })));
  assert.equal(res.status, 400);
  const reply = (await res.json()) as Reply;
  assert.equal(reply.id, null);
  assert.equal(reply.error?.code, -32600);
  assert.match(reply.error?.message ?? '', /holds 2 tools\/call/);
});

// The html refusal (T170): the contract takes `url` only, and the SDK would drop an `html` and fetch the `url`.
const htmlCall = (id: number) => ({
  jsonrpc: '2.0', id, method: 'tools/call',
  params: { name: 'page_to_markdown', arguments: { url: `https://page2ai-request-limits-${id}.invalid/`, html: '<p>hi</p>' } },
});
const HTML_REFUSED = /takes `url` only and does not convert HTML sent with the call/;

test('a tools/call that carries html is refused with its id, and nothing is fetched', async () => {
  const res = await handleMcp(request(JSON.stringify(htmlCall(5)), 'tools/call'));
  assert.equal(res.status, 200);
  const reply = (await res.json()) as Reply;
  assert.equal(reply.id, 5);
  assert.equal(reply.result?.isError, true);
  assert.match(reply.result?.content?.[0]?.text ?? '', HTML_REFUSED);
});

test('a batch whose one tools/call carries html is refused as that call on its own is, and nothing is fetched', async () => {
  const res = await handleMcp(batch(1, htmlCall));
  const text = await res.text();
  assert.equal(res.headers.get('content-type'), 'application/json', text.slice(0, 300));
  const replies = JSON.parse(text) as Reply[];
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 1);
  assert.equal(replies[0].result?.isError, true);
  assert.match(replies[0].result?.content?.[0]?.text ?? '', HTML_REFUSED);
  assert.doesNotMatch(text, /DNS resolution failed/, 'the refused call reached a fetch');
});

// The Vercel function (POST, withLimit). Each test comes from its own address, so the rate limit stays out of it.
const tooLarge = {
  jsonrpc: '2.0',
  error: { code: -32600, message: `Request body too large (max ${MAX_BODY_BYTES} bytes).` },
  id: null,
};

test(`Vercel: a body of ${MAX_BODY_BYTES + 1} bytes is refused with 413 and a null id, CORS headers included`, async () => {
  const call = JSON.stringify(message('tools/call', 9, 40));
  const body = call + ' '.repeat(MAX_BODY_BYTES + 1 - call.length);
  const res = await POST(request(body, 'tools/call', { 'x-real-ip': '203.0.113.201' }));
  assert.equal(res.status, 413);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await res.json(), tooLarge);
});

test('Vercel: a declared Content-Length over the cap is refused before the body is read', async () => {
  const req = request(JSON.stringify(message('tools/list', 10, 40)), 'tools/list', {
    'x-real-ip': '203.0.113.202',
    'content-length': String(MAX_BODY_BYTES + 1),
  });
  const res = await POST(req);
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), tooLarge);
  assert.equal(req.bodyUsed, false, 'the body was not read');
});

test(`Vercel: a body of exactly ${MAX_BODY_BYTES} bytes passes the cap and is answered (control)`, async () => {
  const list = JSON.stringify(message('tools/list', 11, 40));
  const body = list + ' '.repeat(MAX_BODY_BYTES - list.length);
  const res = await POST(request(body, 'tools/list', { 'x-real-ip': '203.0.113.203' }));
  assert.equal(res.status, 200);
  const reply = (await res.json()) as Reply;
  assert.equal(reply.id, 11);
  assert.ok(Array.isArray(reply.result?.tools) && reply.result.tools.length === 1, JSON.stringify(reply).slice(0, 200));
});

// A body sent without Content-Length, as a client streaming it would send it, in 64 KiB chunks.
const streamed = (total: number, failAfter?: number) => {
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  const sent = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (failAfter !== undefined && sent.bytes >= failAfter) return controller.error(new Error('connection reset'));
      if (sent.bytes >= total) return controller.close();
      sent.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  return { body, sent };
};

const streamedRequest = (body: ReadableStream<Uint8Array>, ip: string): Request =>
  new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-real-ip': ip },
    body,
    duplex: 'half',
  } as RequestInit);

test('Vercel: a body without Content-Length stops being read once it passes the cap, and gets the 413', async () => {
  const { body, sent } = streamed(8 * MAX_BODY_BYTES);
  const req = streamedRequest(body, '203.0.113.204');
  assert.equal(req.headers.get('content-length'), null);
  const res = await POST(req);
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), tooLarge);
  assert.ok(sent.bytes <= MAX_BODY_BYTES + 4 * 64 * 1024, `read ${sent.bytes} of ${8 * MAX_BODY_BYTES} bytes`);
});

test("Vercel: a body that stops arriving midway gets the SDK's 400 for an unreadable body, CORS headers included", async () => {
  const { body } = streamed(MAX_BODY_BYTES, 128 * 1024);
  const res = await POST(streamedRequest(body, '203.0.113.205'));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(await res.json(), {
    jsonrpc: '2.0',
    error: { code: -32700, message: 'Parse error: the request body could not be read' },
    id: null,
  });
});

// Nesting depth counted here on its own terms: the message is level 1, and an array or object one level deeper than
// the one that holds it. Iterative, as T408b's 4,000 levels would strain a recursive count.
const depthOf = (value: unknown): number => {
  let max = 0;
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [node, level] = stack.pop() as [unknown, number];
    if (node === null || typeof node !== 'object') continue;
    max = Math.max(max, level);
    for (const child of Object.values(node)) stack.push([child, level + 1]);
  }
  return max;
};

// A 40-element request with a chain of objects under _meta's clientCapabilities.experimental, `depth` levels in all
// (objects: the SDK checks that each experimental capability is a record).
const nested = (method: string, id: string | number, depth: number) => {
  const msg = message(method, id, 40);
  const meta = msg.params._meta as Record<string, { experimental: Record<string, unknown> }>;
  const head: Record<string, unknown> = {};
  meta['io.modelcontextprotocol/clientCapabilities'].experimental.deep = head;
  let inner = head;
  // experimental is level 5 and the chain's head level 6, so `depth - 6` objects more reach `depth`.
  for (let level = 6; level < depth; level++) {
    const next: Record<string, unknown> = {};
    inner.d = next;
    inner = next;
  }
  assert.equal(depthOf(msg), depth);
  return msg;
};

const TOO_DEEP = new RegExp(`nests arrays and objects more than ${MAX_MESSAGE_DEPTH} levels deep`);

for (const depth of [MAX_MESSAGE_DEPTH + 1, 4_000]) {
  test(`a tools/call nested ${depth} levels deep is refused with its id, and nothing is fetched`, async () => {
    const res = await handleMcp(request(JSON.stringify(nested('tools/call', 31, depth)), 'tools/call'));
    const text = await res.text();
    // T408b measured 4,000 levels: the SDK's recursive check failed on them into HTTP 500 «Internal server error».
    assert.equal(res.status, 200, text.slice(0, 300));
    const reply = JSON.parse(text) as Reply;
    assert.equal(reply.id, 31);
    assert.equal(reply.result?.isError, true);
    assert.match(reply.result?.content?.[0]?.text ?? '', TOO_DEEP, text.slice(0, 300));
    assert.doesNotMatch(text, /DNS resolution failed/, 'the refused call reached a fetch');
  });
}

test(`a tools/call nested exactly ${MAX_MESSAGE_DEPTH} levels deep passes the cap and reaches the handler (control)`, async () => {
  const text = await (await handleMcp(request(JSON.stringify(nested('tools/call', 32, MAX_MESSAGE_DEPTH)), 'tools/call'))).text();
  assert.match(text, /DNS resolution failed/, text.slice(0, 300));
});

test(`a tools/list nested ${MAX_MESSAGE_DEPTH + 1} levels deep is refused with -32600 and its id`, async () => {
  const res = await handleMcp(request(JSON.stringify(nested('tools/list', 'deep-1', MAX_MESSAGE_DEPTH + 1)), 'tools/list'));
  assert.equal(res.status, 400);
  const reply = (await res.json()) as Reply;
  assert.equal(reply.id, 'deep-1');
  assert.equal(reply.error?.code, -32600);
  assert.match(reply.error?.message ?? '', TOO_DEEP);
});
