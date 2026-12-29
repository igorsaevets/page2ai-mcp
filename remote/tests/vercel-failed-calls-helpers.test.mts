// BL-117 (T410): the helpers behind the Vercel lines of failed tools/calls (api/mcp.ts), called here directly, in a
// process without VERCEL: which argument and fault a line names, one line per call when core has written one, the
// mark core's blocked-address entry leaves, the SDK's result passed on unchanged, and nothing from handleHosted where
// VERCEL is unset (the container). tests/vercel-failed-calls.test.mts sends the same kinds through POST with VERCEL=1.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FetchLogEntry } from '@page2ai/core';
import {
  argumentIssue, asVercelCall, handleHosted, logInvalidArguments, logRateLimited, logRefusedCalls, logSdkToolErrors,
  logUnnamedError, logUnreadRequest, MAX_BATCH_MESSAGES, noteToolCall, vercelNotRead,
} from '../api/mcp.ts';

const policy = new Set(
  [...readFileSync(fileURLToPath(new URL('../public/privacy.html', import.meta.url)), 'utf8')
    .matchAll(/data-log-key="([^"]+)"/g)].map((m) => m[1]),
);

type Line = Record<string, unknown>;
const lines = async (fn: () => unknown): Promise<Line[]> => {
  const out: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  const got = out.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Line);
  for (const l of got) {
    assert.deepEqual(Object.keys(l).filter((k) => !policy.has(k)), [], `fields privacy.html does not name: ${JSON.stringify(l)}`);
    for (const secret of ['private-t410', 'SECRET-T410', 'frag-t410', 'key=', '10.0.0.7', 'intranet']) {
      assert.ok(!JSON.stringify(l).includes(secret), `«${secret}» in ${JSON.stringify(l)}`);
    }
  }
  return got;
};
const KEYS = ['kind', 'reason', 'site', 'url', 'field', 'issue', 'scheme', 'scope'];
const picked = (l: Line): Line => Object.fromEntries(KEYS.filter((k) => l[k] !== undefined).map((k) => [k, l[k]]));
const line = (kind: string, reason: string, site: string, extra: Line = {}): Line =>
  ({ kind, reason, site, url: site, ...extra });

const SECRET_URL = 'https://docs.example.org/private-t410/page?key=SECRET-T410#frag-t410';
const toolError = (text: string) => ({ isError: true, content: [{ type: 'text', text }] });
const coreEntry = (over: Partial<FetchLogEntry>): FetchLogEntry => ({
  time: '2026-12-26T00:00:00.000Z', kind: 'failed', url: SECRET_URL, site: 'docs.example.org', reason: 'timeout',
  message: 'timed out', elapsed_ms: 1, user_agent: 'Page2AI/test', core: '0.0.0', ...over,
});

test('argumentIssue names the field of the hosted schema and the issue code, never a value', () => {
  assert.deepEqual(argumentIssue({ url: 'example.com' }), { field: 'url', issue: 'invalid_format' });
  assert.deepEqual(argumentIssue(undefined), { field: 'url', issue: 'invalid_type' });
  assert.deepEqual(argumentIssue({ url: SECRET_URL, timeout_ms: 120_000 }), { field: 'timeout_ms', issue: 'too_big' });
  assert.deepEqual(argumentIssue({ url: SECRET_URL, query: 'q'.repeat(1_001) }), { field: 'query', issue: 'too_big' });
  assert.deepEqual(argumentIssue({ url: SECRET_URL, include_images: 'yes' }), { field: 'include_images', issue: 'invalid_type' });
  assert.equal(argumentIssue({ url: SECRET_URL }), null);
});

test('invalid arguments: no host when url itself failed, the host alone when another field did', async () => {
  assert.deepEqual((await lines(() => logInvalidArguments({ url: 'intranet/private-t410' }))).map(picked),
    [line('refused', 'invalid-arguments', '', { field: 'url', issue: 'invalid_format' })]);
  assert.deepEqual((await lines(() => logInvalidArguments({ url: SECRET_URL, timeout_ms: 0 }))).map(picked),
    [line('refused', 'invalid-arguments', 'docs.example.org', { field: 'timeout_ms', issue: 'too_small' })]);
});

test("the SDK's tool errors: one line each, the arguments noted before, the SDK's result passed on unchanged", async () => {
  const made: string[] = [];
  const server = { createToolError: (message: string) => { made.push(message); return toolError(message); } };
  logSdkToolErrors(server);
  const message = (args: unknown) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'page_to_markdown', arguments: args } });
  let result: unknown;
  const cases: [unknown, string, Line][] = [
    [{ url: 'example.com' }, 'Input validation error: url: Invalid URL',
      line('refused', 'invalid-arguments', '', { field: 'url', issue: 'invalid_format' })],
    [{ url: SECRET_URL, padding: [1, 2] }, 'Invalid arguments for tool page_to_markdown: arguments contain more than the maximum of 1000 elements',
      line('refused', 'argument-elements', 'docs.example.org')],
    // Arguments that pass: the handler threw, and the SDK made the error.
    [{ url: SECRET_URL }, 'something broke at https://docs.example.org/private-t410?key=SECRET-T410',
      line('failed', 'tool-error', 'docs.example.org')],
  ];
  for (const [args, text, expected] of cases) {
    const got = await lines(() => asVercelCall(() => {
      noteToolCall(message(args));
      result = server.createToolError(text);
    }));
    assert.deepEqual(got.map(picked), [expected], text);
    assert.deepEqual(result, toolError(text), 'the SDK result is passed on as it was made');
  }
  assert.equal(made.length, cases.length);
  // A second tool error in the same call, or one after core's line, writes no second line.
  const twice = await lines(() => asVercelCall(() => {
    noteToolCall(message({ url: 'example.com' }));
    server.createToolError('first');
    server.createToolError('second');
  }));
  assert.equal(twice.length, 1);
  const afterCore = await lines(() => asVercelCall(() => {
    noteToolCall(message({ url: SECRET_URL }));
    vercelNotRead(coreEntry({}));
    server.createToolError('after core');
  }));
  assert.deepEqual(afterCore.map((l) => l.reason), ['timeout']);
  // Without a call's store (no request around it) the wrapper writes nothing.
  assert.deepEqual(await lines(() => server.createToolError('no store')), []);
  // A server without the method is left as it is.
  const bare = {};
  logSdkToolErrors(bare);
  assert.deepEqual(Object.keys(bare), []);
});

test('noteToolCall: the calls the SDK answers with a JSON-RPC error get their line; others none', async () => {
  const run = (message: unknown) => lines(() => asVercelCall(() => noteToolCall(message)));
  const tc = (params: unknown, id: unknown = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params });
  for (const params of [undefined, [], { arguments: { url: SECRET_URL } }, { name: 'page_to_markdown', arguments: null },
    { name: 'page_to_markdown', arguments: SECRET_URL }, { name: 'page_to_markdown', arguments: [SECRET_URL] }]) {
    assert.deepEqual((await run(tc(params))).map(picked), [line('refused', 'bad-call', '')], JSON.stringify(params));
  }
  assert.deepEqual((await run(tc({ name: 'read_page', arguments: { url: SECRET_URL } }))).map(picked),
    [line('refused', 'unknown-tool', 'docs.example.org')]);
  // Our tool, arguments an object or absent: the SDK's own check decides, so no line here.
  assert.deepEqual(await run(tc({ name: 'page_to_markdown', arguments: { url: 'example.com' } })), []);
  assert.deepEqual(await run(tc({ name: 'page_to_markdown' })), []);
  // Not a tools/call, or a notification (no id): nothing is answered, nothing is written.
  assert.deepEqual(await run({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), []);
  assert.deepEqual(await run({ jsonrpc: '2.0', method: 'tools/call', params: {} }), []);
});

test("logUnnamedError: our address policy and an address that is no web page's leave no host; the rest names its host", async () => {
  const inCall = (fn: () => void) => lines(() => asVercelCall(fn));
  // core marked the call (its blocked-address entry), whatever the handler's text.
  assert.deepEqual((await inCall(() => {
    vercelNotRead(coreEntry({ reason: 'blocked-address', url: 'http://10.0.0.7/private-t410', site: '10.0.0.7' }));
    logUnnamedError('http://10.0.0.7/private-t410', toolError('any text'));
  })).map(picked), [line('refused', 'blocked-address', '')]);
  // The shared handler refused it before core's fetch: its text says so.
  assert.deepEqual((await inCall(() => logUnnamedError('http://intranet.example/private-t410',
    toolError('URL blocked by SSRF guard: SSRF guard blocked http://intranet.example/private-t410')))).map(picked),
  [line('refused', 'blocked-address', '')]);
  assert.deepEqual((await inCall(() => logUnnamedError('file:///C:/private-t410/x.html', toolError('only http')))).map(picked),
    [line('refused', 'not-http', '', { scheme: 'file' })]);
  assert.deepEqual((await inCall(() => logUnnamedError('FTP://ftp.example.org/private-t410', toolError('only http')))).map(picked),
    [line('refused', 'not-http', '', { scheme: 'ftp' })]);
  assert.deepEqual((await inCall(() => logUnnamedError('weird-private-t410://x/y', toolError('only http')))).map(picked),
    [line('refused', 'not-http', '', { scheme: 'other' })]);
  assert.deepEqual((await inCall(() => logUnnamedError(SECRET_URL, toolError('Something else at ' + SECRET_URL)))).map(picked),
    [line('failed', 'tool-error', 'docs.example.org')]);
  // No line: a result without isError, a call core has written its line for, and no store at all.
  assert.deepEqual(await inCall(() => logUnnamedError(SECRET_URL, { content: [{ type: 'text', text: '# page' }] })), []);
  assert.deepEqual((await inCall(() => {
    vercelNotRead(coreEntry({}));
    logUnnamedError(SECRET_URL, toolError('Fetch timed out after 20000ms: ' + SECRET_URL));
  })).map((l) => l.reason), ['timeout']);
  assert.deepEqual(await lines(() => logUnnamedError(SECRET_URL, toolError('x'))), []);
});

test('logRefusedCalls: a line per answered tools/call with its host; none for other requests or a batch over the limit', async () => {
  const tc = (id: number, url: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'page_to_markdown', arguments: { url } } });
  assert.deepEqual((await lines(() => logRefusedCalls(tc(1, SECRET_URL), 'html-argument'))).map(picked),
    [line('refused', 'html-argument', 'docs.example.org')]);
  assert.deepEqual((await lines(() => logRefusedCalls([tc(1, 'https://a.example.com/private-t410'), { jsonrpc: '2.0', id: 2, method: 'ping' },
    tc(3, 'not a url')], 'several-tool-calls'))).map((l) => l.site), ['a.example.com', '']);
  assert.deepEqual(await lines(() => logRefusedCalls({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'request-depth')), []);
  // A target core's address rules refuse as written (Copilot on PR #131), or one that is no web page's: no host.
  const targets = ['http://127.0.0.1:9/private-t410', 'http://localhost/private-t410', 'http://[::1]/private-t410',
    'http://10.0.0.7/private-t410', 'ftp://docs.example.org/private-t410', SECRET_URL];
  assert.deepEqual((await lines(() => logRefusedCalls(targets.map((u, i) => tc(i + 1, u)), 'several-tool-calls')))
    .map((l) => l.site), ['', '', '', '', '', 'docs.example.org']);
  const big = Array.from({ length: MAX_BATCH_MESSAGES + 1 }, (_, i) => tc(i + 1, SECRET_URL));
  assert.deepEqual(await lines(() => logRefusedCalls(big, 'request-elements')), []);
});

test('the body cap and an unread rate-limited body: one line each, no host', async () => {
  assert.deepEqual((await lines(() => logUnreadRequest(413))).map(picked), [line('refused', 'request-too-large', '')]);
  assert.deepEqual((await lines(() => logUnreadRequest(400))).map(picked), [line('failed', 'request-unreadable', '')]);
  assert.deepEqual((await lines(() => logRateLimited(undefined, 'instance', true))).map(picked),
    [line('refused', 'rate-limited', '', { scope: 'instance' })]);
  // A body that was read: the host by the same rule as every early refusal (none for a private target).
  const rated = (url: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url } } });
  assert.deepEqual((await lines(() => logRateLimited(rated('http://10.0.0.7/private-t410'), 'ip'))).map(picked),
    [line('refused', 'rate-limited', '', { scope: 'ip' })]);
  assert.deepEqual((await lines(() => logRateLimited(rated(SECRET_URL), 'ip'))).map(picked),
    [line('refused', 'rate-limited', 'docs.example.org', { scope: 'ip' })]);
  // As before T410: a request without a body, or one whose body was read and holds no tools/call, has no line.
  assert.deepEqual(await lines(() => logRateLimited(undefined, 'ip')), []);
});

// BL-121 (T412c): until T412c these lines were Vercel-only, and with VERCEL unset handleHosted wrote none.
test('VERCEL unset (the container): handleHosted writes the same lines for refused arguments and a refused address', async () => {
  const handle = async () => toolError('Invalid input: url: only http:// and https:// addresses are accepted');
  assert.deepEqual((await lines(() => asVercelCall(() => handleHosted({ url: 'example.com' })))).map(picked),
    [line('refused', 'invalid-arguments', '', { field: 'url', issue: 'invalid_format' })]);
  assert.deepEqual((await lines(() => asVercelCall(() => handleHosted({ url: 'file:///C:/private-t410/x' }, handle as never)))).map(picked),
    [line('refused', 'not-http', '', { scheme: 'file' })]);
});
