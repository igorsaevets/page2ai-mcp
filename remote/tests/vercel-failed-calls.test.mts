// BL-117 (T410): on Vercel every failed tools/call writes one "not-read" line, also a call the MCP SDK or this module
// refuses before core reads a page (api/mcp.ts, logSdkToolErrors and the functions beside it); OpenAI's plugin
// dashboard counts each of them as an error. Each case below goes through POST in a child process started with
// VERCEL=1, since the module reads that variable when it loads, and again through a running server.mts (the container,
// BL-121, T412c), which must write the same line with its route. Only POST and the server are used, so this file also
// runs against the code before T410 and T412c, where every case that expects a line fails on its line (ledger E-1725:
// run it there and read which assertion fails). Nothing is fetched: each case is refused before a page would be
// requested, or names a loopback address our address policy refuses.
// node --test tests/ (Node 24 runs the TypeScript as is)
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const policy = new Set(
  [...readFileSync(fileURLToPath(new URL('../public/privacy.html', import.meta.url)), 'utf8')
    .matchAll(/data-log-key="([^"]+)"/g)].map((m) => m[1]),
);

// A path, a query and a fragment that no line may keep, and the targets a line must not name.
const SECRET_URL = 'https://docs.example.org/private-t410/page?key=SECRET-T410#frag-t410';
const NEVER_IN_A_LINE = [
  'private-t410', 'SECRET-T410', 'frag-t410', 'key=', 'foo-t410', '127.0.0.1', 'localhost', '10.0.0.7', '::1', '<p>',
];
// Private targets, for the refusals that name a host (Copilot on PR #131: an early refusal kept 127.0.0.1).
const LOOPBACK = 'http://127.0.0.1:9/private-t410';
const LOCALHOST = 'http://localhost:5173/private-t410';
const PRIVATE = 'http://10.0.0.7/private-t410';
const LOOPBACK6 = 'http://[::1]:9/private-t410';
// The body cap the children run with, so that the oversized bodies here stay small.
const BODY_CAP = 64 * 1024;

type Line = Record<string, unknown>;
interface Case {
  label: string;
  /** The JSON-RPC message sent (a value), or `raw` text, or `pad` bytes of a body nobody reads, or a `broken` stream. */
  body?: unknown;
  raw?: string;
  pad?: number;
  broken?: boolean;
  /** Pings sent first from the same address, to put it past its rate limit. */
  pings?: number;
  /** A piece of the answer that shows the call took the path the case is about. */
  answer: string;
  expect: Line[];
}

const call = (args: unknown, id: unknown = 1, name = 'page_to_markdown') =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const line = (kind: string, reason: string, site: string, extra: Line = {}): Line =>
  ({ event: 'not-read', kind, reason, site, url: site, ...extra });
const nest = (depth: number): unknown => (depth === 0 ? 0 : [nest(depth - 1)]);

const CASES: Case[] = [
  // The MCP SDK's own tool errors (McpServer.createToolError): its input schema and its element cap.
  { label: 'a url without a scheme', body: call({ url: 'example.com' }), answer: 'Input validation error',
    expect: [line('refused', 'invalid-arguments', '', { field: 'url', issue: 'invalid_format' })] },
  { label: 'no arguments', body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'page_to_markdown' } },
    answer: 'Input validation error',
    expect: [line('refused', 'invalid-arguments', '', { field: 'url', issue: 'invalid_type' })] },
  { label: 'timeout_ms over its maximum', body: call({ url: SECRET_URL, timeout_ms: 120_000 }),
    answer: 'Input validation error',
    expect: [line('refused', 'invalid-arguments', 'docs.example.org', { field: 'timeout_ms', issue: 'too_big' })] },
  { label: 'arguments with more elements than the SDK cap', body: call({ url: SECRET_URL, padding: Array(1_500).fill(0) }),
    answer: 'arguments contain more than the maximum of',
    expect: [line('refused', 'argument-elements', 'docs.example.org')] },
  // A tools/call the SDK answers with a JSON-RPC error.
  { label: 'arguments that are no object', body: call('https://docs.example.org/private-t410'),
    answer: 'Invalid tools/call request', expect: [line('refused', 'bad-call', '')] },
  { label: 'no params', body: { jsonrpc: '2.0', id: 1, method: 'tools/call' },
    answer: 'Invalid tools/call request', expect: [line('refused', 'bad-call', '')] },
  { label: "another tool's name", body: call({ url: SECRET_URL }, 1, 'read_page'),
    answer: 'Tool read_page not found', expect: [line('refused', 'unknown-tool', 'docs.example.org')] },
  // The shared handler's own refusals.
  { label: 'a file: address', body: call({ url: 'file:///C:/private-t410/index.html' }),
    answer: 'only http:// and https:// addresses are accepted',
    expect: [line('refused', 'not-http', '', { scheme: 'file' })] },
  { label: 'an address with an unlisted scheme', body: call({ url: 'foo-t410://private-t410/x' }),
    answer: 'only http:// and https:// addresses are accepted',
    expect: [line('refused', 'not-http', '', { scheme: 'other' })] },
  { label: 'a loopback address', body: call({ url: 'http://127.0.0.1:9/private-t410' }),
    answer: 'URL blocked by SSRF guard', expect: [line('refused', 'blocked-address', '')] },
  { label: 'localhost', body: call({ url: 'http://localhost:5173/private-t410' }),
    answer: 'URL blocked by SSRF guard', expect: [line('refused', 'blocked-address', '')] },
  // This module's refusals of a message.
  { label: 'html sent with the call', body: call({ url: SECRET_URL, html: '<p>x</p>' }),
    answer: 'takes `url` only', expect: [line('refused', 'html-argument', 'docs.example.org')] },
  { label: 'two tools/call in one batch',
    body: [call({ url: 'https://a.example.com/private-t410' }, 1), call({ url: SECRET_URL }, 2)],
    answer: 'takes one tools/call per request',
    expect: [line('refused', 'several-tool-calls', 'a.example.com'), line('refused', 'several-tool-calls', 'docs.example.org')] },
  { label: 'arguments nested past the depth cap', body: call({ url: SECRET_URL, deep: nest(70) }),
    answer: 'levels deep', expect: [line('refused', 'request-depth', 'docs.example.org')] },
  { label: 'a message past the element cap', body: call({ url: SECRET_URL, padding: Array(10_001).fill(0) }),
    answer: 'array elements and object members', expect: [line('refused', 'request-elements', 'docs.example.org')] },
  // The same refusals of a call that names a private target: no host, as for a call the handler refused.
  { label: 'timeout_ms over its maximum, on a loopback address', body: call({ url: LOOPBACK, timeout_ms: 120_000 }),
    answer: 'Input validation error',
    expect: [line('refused', 'invalid-arguments', '', { field: 'timeout_ms', issue: 'too_big' })] },
  { label: 'more elements than the SDK cap, on localhost', body: call({ url: LOCALHOST, padding: Array(1_500).fill(0) }),
    answer: 'arguments contain more than the maximum of', expect: [line('refused', 'argument-elements', '')] },
  { label: "another tool's name, on a private address", body: call({ url: PRIVATE }, 1, 'read_page'),
    answer: 'Tool read_page not found', expect: [line('refused', 'unknown-tool', '')] },
  { label: 'html sent with the call, on a loopback address', body: call({ url: LOOPBACK, html: '<p>x</p>' }),
    answer: 'takes `url` only', expect: [line('refused', 'html-argument', '')] },
  { label: 'two tools/call in one batch, one on localhost', body: [call({ url: LOCALHOST }, 1), call({ url: SECRET_URL }, 2)],
    answer: 'takes one tools/call per request',
    expect: [line('refused', 'several-tool-calls', ''), line('refused', 'several-tool-calls', 'docs.example.org')] },
  { label: 'nested past the depth cap, on an IPv6 loopback address', body: call({ url: LOOPBACK6, deep: nest(70) }),
    answer: 'levels deep', expect: [line('refused', 'request-depth', '')] },
  { label: 'past the element cap, on a private address', body: call({ url: PRIVATE, padding: Array(10_001).fill(0) }),
    answer: 'array elements and object members', expect: [line('refused', 'request-elements', '')] },
  { label: 'a rate-limited call on a loopback address', pings: 30, body: call({ url: LOOPBACK }),
    answer: 'too many requests in the last minute',
    expect: [line('refused', 'rate-limited', '', { scope: 'ip' })] },
  // The body cap and the rate limit, where no tools/call can be seen.
  { label: 'a body over the cap', pad: BODY_CAP + 4_096, answer: 'Request body too large',
    expect: [line('refused', 'request-too-large', '')] },
  { label: 'a body that fails midway', broken: true, answer: 'could not be read',
    expect: [line('failed', 'request-unreadable', '')] },
  { label: 'a rate-limited body too large to read', pings: 30, pad: 70_000, answer: 'Rate limited',
    expect: [line('refused', 'rate-limited', '', { scope: 'ip' })] },
  // Controls: no failed tools/call, no line.
  { label: 'ping', body: { jsonrpc: '2.0', id: 1, method: 'ping' }, answer: '"result"', expect: [] },
  { label: 'tools/list', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, answer: 'page_to_markdown', expect: [] },
  { label: 'a tools/call notification', body: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'page_to_markdown', arguments: { url: 'example.com' } } },
    answer: '', expect: [] },
  { label: 'a body that is no JSON', raw: '{"jsonrpc": "2.0", "id": 1, "method": "tools/call"', answer: 'Parse error', expect: [] },
];

// The child: replays the cases from stdin through POST, one address each, and prints what each answered and wrote.
const PROBE = `
const { POST } = await import('./api/mcp.ts');
let input = '';
for await (const chunk of process.stdin) input += chunk;
const cases = JSON.parse(input);
const write = process.stdout.write.bind(process.stdout);
let written = [];
process.stdout.write = (chunk) => { written.push(String(chunk)); return true; };
const headers = (ip) => ({ 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-real-ip': ip });
const out = {};
let n = 0;
for (const c of cases) {
  const ip = '10.41.0.' + (++n);
  for (let i = 0; i < (c.pings ?? 0); i++) {
    const r = await POST(new Request('https://example.test/api/mcp', { method: 'POST', headers: headers(ip), body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }) }));
    await r.arrayBuffer();
  }
  let body;
  if (c.broken) {
    body = new ReadableStream({
      start(ctl) { ctl.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,')); },
      pull(ctl) { ctl.error(new Error('t410: the body stops here')); },
    });
  } else if (c.pad) {
    body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"page_to_markdown","arguments":{"url":"https://docs.example.org/","p":"' + 'x'.repeat(c.pad) + '"}}}';
  } else {
    body = c.raw ?? JSON.stringify(c.body);
  }
  written = [];
  const res = await POST(new Request('https://example.test/api/mcp', { method: 'POST', headers: headers(ip), body, duplex: 'half' }));
  const answer = await res.text();
  out[c.label] = { status: res.status, answer: answer.slice(0, 2000), lines: written.join('').split('\\n').filter(Boolean) };
}
process.stdout.write = write;
write(JSON.stringify(out));
`;

interface Outcome { status: number; answer: string; lines: string[] }

function run(vercel: boolean): Record<string, Outcome> {
  const { VERCEL: _drop, ...rest } = process.env;
  const env = { ...rest, PAGE2AI_MAX_BODY_BYTES: String(BODY_CAP), ...(vercel ? { VERCEL: '1' } : {}) };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    input: JSON.stringify(CASES),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 180_000,
  });
  assert.equal(r.status, 0, `the child (VERCEL ${vercel ? '1' : 'unset'}) failed: ${r.error ?? ''} ${r.stderr}`);
  return JSON.parse(r.stdout) as Record<string, Outcome>;
}

const onVercel = run(true);

// BL-121 (T412c): the container is server.mts, not api/mcp.ts without VERCEL. The same cases go to a running server.mts
// over HTTP, one address each, in turn; a case's lines are the ones written between its request and its request line
// (written when its answer closes). Before T412c the container wrote none of these lines.
const CONTAINER_SKIPS = new Set(['a body that fails midway']); // fetch cannot send a body that breaks off
const OPENAI_CASE = '__openai on the ChatGPT route';
const BROKEN_CASE = '__a body that breaks off';
const BROKEN_LIMITED_CASE = '__a rate-limited body that breaks off';
async function runContainer(): Promise<Record<string, Outcome>> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  const { VERCEL: _drop, ...rest } = process.env;
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...rest, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_MAX_BODY_BYTES: String(BODY_CAP) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => { out += d; });
  child.stderr.on('data', (d: string) => { out += d; });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${out.slice(-400)}`)), 30_000);
      const poll = setInterval(() => {
        if (out.includes('"event":"listening"')) { clearTimeout(timer); clearInterval(poll); resolve(); }
      }, 50);
      child.on('exit', (code) => { clearTimeout(timer); clearInterval(poll); reject(new Error(`server exited ${code}: ${out.slice(-400)}`)); });
    });
    const requestLines = (): number => out.split('\n').filter((l) => l.startsWith('{"t"') && l.includes('"m":"')).length;
    const send = async (path: string, ip: string, body: string): Promise<{ status: number; answer: string; lines: string[] }> => {
      const mark = out.length;
      const before = requestLines();
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-real-ip': ip },
        body,
      });
      const answer = await res.text();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && requestLines() <= before) await new Promise((r) => setTimeout(r, 20));
      const lines = out.slice(mark).split('\n').filter((l) => l.includes('"event":"not-read"'));
      return { status: res.status, answer: answer.slice(0, 2000), lines };
    };
    const results: Record<string, Outcome> = {};
    let n = 0;
    for (const c of CASES) {
      const ip = `10.41.0.${++n}`;
      if (CONTAINER_SKIPS.has(c.label)) continue;
      for (let i = 0; i < (c.pings ?? 0); i++) {
        await send('/api/mcp', ip, JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
      }
      const body = c.pad
        ? '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"page_to_markdown","arguments":{"url":"https://docs.example.org/","p":"' + 'x'.repeat(c.pad) + '"}}}'
        : c.raw ?? JSON.stringify(c.body);
      results[c.label] = await send('/api/mcp', ip, body);
    }
    // A body that breaks off midway (fetch cannot send one): a raw socket that sends half a body and goes away, once
    // under the limit and once past it (Copilot on PR #133).
    const broken = async (ip: string): Promise<Outcome> => {
      const mark = out.length;
      const before = requestLines();
      const socket = connect(port, '127.0.0.1');
      await once(socket, 'connect');
      socket.write(`POST /api/mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n` +
        `X-Real-IP: ${ip}\r\n\r\n{"jsonrpc":"2.0","id":1,`);
      await new Promise((r) => setTimeout(r, 200));
      socket.destroy();
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && requestLines() <= before) await new Promise((r) => setTimeout(r, 20));
      return { status: 0, answer: '', lines: out.slice(mark).split('\n').filter((l) => l.includes('"event":"not-read"')) };
    };
    results[BROKEN_CASE] = await broken('10.41.1.1');
    for (let i = 0; i < 30; i++) await send('/api/mcp', '10.41.1.2', JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'ping' }));
    results[BROKEN_LIMITED_CASE] = await broken('10.41.1.2');
    // A call from an AI platform's published range on the ChatGPT route: its line names the platform and the route.
    const ranges = JSON.parse(readFileSync(fileURLToPath(new URL('../lib/platform-ranges.json', import.meta.url)), 'utf8')) as { openai: string[] };
    results[OPENAI_CASE] = await send('/api/mcp/chatgpt', ranges.openai[0].split('/')[0], JSON.stringify(call({ url: 'example.com' })));
    return results;
  } finally {
    child.kill();
  }
}
const inContainer = await runContainer();

const KEYS = ['event', 'kind', 'reason', 'site', 'url', 'field', 'issue', 'scheme', 'scope'];
const picked = (l: Line): Line => Object.fromEntries(KEYS.filter((k) => l[k] !== undefined).map((k) => [k, l[k]]));

for (const c of CASES) {
  const what = c.expect.length === 0 ? 'no line' : c.expect.map((e) => String(e.reason)).join(' + ');
  test(`on Vercel, ${c.label}: ${what}`, () => {
    const got = onVercel[c.label];
    assert.ok(got, `the child has no outcome for «${c.label}»`);
    assert.ok(got.answer.includes(c.answer), `«${c.label}» took another path: HTTP ${got.status} ${got.answer.slice(0, 300)}`);
    const lines = got.lines.map((l) => JSON.parse(l) as Line);
    assert.deepEqual(lines.map(picked), c.expect);
    for (const [i, l] of lines.entries()) {
      assert.equal(typeof l.t, 'string', `line ${i} has no time`);
      assert.deepEqual(Object.keys(l).filter((k) => !policy.has(k)), [], `line ${i} holds fields privacy.html does not name`);
      for (const secret of NEVER_IN_A_LINE) assert.ok(!got.lines[i].includes(secret), `line ${i} keeps «${secret}»: ${got.lines[i]}`);
    }
  });
}

// The container's own rate limit names its scope client (one address) where Vercel's says ip (lib/limits.mts), and
// its tool text for a refused tools/call is its own (server.mts rateLimited).
const CONTAINER_ANSWERS: Record<string, string> = {
  'a rate-limited call on a loopback address': 'has sent 30 requests in the last minute',
};
const inContainerExpect = (c: Case): Line[] =>
  c.expect.map((l) => ({ ...l, ...(l.scope === 'ip' ? { scope: 'client' } : {}) }));

for (const c of CASES) {
  if (CONTAINER_SKIPS.has(c.label)) continue;
  const what = c.expect.length === 0 ? 'no line' : c.expect.map((e) => String(e.reason)).join(' + ');
  test(`in the container (server.mts), ${c.label}: ${what}, with its route, answered as on Vercel`, () => {
    const got = inContainer[c.label];
    assert.ok(got, `the server has no outcome for «${c.label}»`);
    const answer = CONTAINER_ANSWERS[c.label] ?? c.answer;
    assert.ok(got.answer.includes(answer), `«${c.label}» took another path in the container: HTTP ${got.status} ${got.answer.slice(0, 300)}`);
    assert.equal(got.status, onVercel[c.label].status, `«${c.label}»: another status in the container`);
    const lines = got.lines.map((l) => JSON.parse(l) as Line);
    assert.deepEqual(lines.map(picked), inContainerExpect(c));
    for (const [i, l] of lines.entries()) {
      assert.equal(l.p, '/api/mcp', `line ${i} names no route`);
      assert.equal(l.pf, undefined, `line ${i} names a platform for an address in none`);
      assert.equal(typeof l.t, 'string', `line ${i} has no time`);
      assert.deepEqual(Object.keys(l).filter((k) => !policy.has(k)), [], `line ${i} holds fields privacy.html does not name`);
      for (const secret of NEVER_IN_A_LINE) assert.ok(!got.lines[i].includes(secret), `line ${i} keeps «${secret}»: ${got.lines[i]}`);
    }
  });
}

test('in the container, a body that breaks off writes one host-less line, under the limit and past it', () => {
  const parse = (o: Outcome): Line[] => o.lines.map((l) => JSON.parse(l) as Line).map(picked);
  assert.deepEqual(parse(inContainer[BROKEN_CASE]), [line('failed', 'request-unreadable', '')]);
  assert.deepEqual(parse(inContainer[BROKEN_LIMITED_CASE]), [line('refused', 'rate-limited', '', { scope: 'client' })]);
});

test('in the container, a call from an AI platform on the ChatGPT route: its line names the platform and the route', () => {
  const got = inContainer[OPENAI_CASE];
  const lines = got.lines.map((l) => JSON.parse(l) as Line);
  assert.equal(lines.length, 1, `one line, got ${JSON.stringify(got.lines)}`);
  assert.deepEqual(picked(lines[0]), line('refused', 'invalid-arguments', '', { field: 'url', issue: 'invalid_format' }));
  assert.equal(lines[0].pf, 'openai');
  assert.equal(lines[0].p, '/api/mcp/chatgpt');
});
