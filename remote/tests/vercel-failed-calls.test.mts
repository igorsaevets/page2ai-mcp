// BL-117 (T410): on Vercel every failed tools/call writes one "not-read" line, also a call the MCP SDK or this module
// refuses before core reads a page (api/mcp.ts, logSdkToolErrors and the functions beside it); OpenAI's plugin
// dashboard counts each of them as an error. Each case below goes through POST in a child process started with
// VERCEL=1, since the module reads that variable when it loads, and again in one without it (the container), which must
// write nothing. Only POST is imported, so this file also runs against the code before T410, where every case that
// expects a line fails on its line (ledger E-1725: run it there and read which assertion fails). Nothing is fetched:
// each case is refused before a page would be requested, or names a loopback address our address policy refuses.
// node --test tests/ (Node 24 runs the TypeScript as is)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
const inContainer = run(false);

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

test('in the container (VERCEL unset) none of these calls writes a line, and each is answered as on Vercel', () => {
  for (const c of CASES) {
    const got = inContainer[c.label];
    assert.ok(got, `the child has no outcome for «${c.label}»`);
    assert.deepEqual(got.lines, [], `«${c.label}» wrote in the container`);
    assert.equal(got.status, onVercel[c.label].status, `«${c.label}»: another status in the container`);
    assert.ok(got.answer.includes(c.answer), `«${c.label}» took another path in the container: ${got.answer.slice(0, 300)}`);
  }
});
