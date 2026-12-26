// P2A-147 (T406): on Vercel the function writes the container's "not-read" line itself (api/mcp.ts): the page's
// host and why it was not read, never its path or query, one line per call, and one line per tools/call its own
// rate limit refuses. Nothing is fetched: the sink gets entries built here, and stdout is captured.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getFetchLogSink, type FetchLogEntry } from '@page2ai/core';
import { asVercelCall, logRateLimited, MAX_BATCH_MESSAGES, vercelNotRead } from '../api/mcp.ts';

const policy = new Set(
  [...readFileSync(fileURLToPath(new URL('../public/privacy.html', import.meta.url)), 'utf8')
    .matchAll(/data-log-key="([^"]+)"/g)].map((m) => m[1]),
);

// Runs `fn` and returns the JSON lines it wrote to stdout (and nothing else reaches the real stdout meanwhile).
const lines = async (fn: () => unknown): Promise<Record<string, unknown>[]> => {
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
  return out.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
};

const entry = (over: Partial<FetchLogEntry>): FetchLogEntry => ({
  time: '2026-12-25T00:00:00.000Z',
  kind: 'failed',
  url: 'https://news.example.com/private/t406?key=SECRET-T406#frag',
  site: 'news.example.com',
  reason: 'bot-wall',
  wall: 'cloudflare-challenge',
  message: 'HTTP 403 Forbidden: the site answered with a challenge (url: https://news.example.com/private/t406?key=SECRET-T406)',
  status: 403,
  causes: ['Error: at https://news.example.com/private/t406?key=SECRET-T406'],
  elapsed_ms: 120,
  user_agent: 'Page2AI/test',
  core: '0.0.0',
  ...over,
} as FetchLogEntry);

const noSecrets = (l: Record<string, unknown>): void => {
  for (const secret of ['private', 't406', 'SECRET-T406', 'key=', 'frag']) {
    assert.ok(!JSON.stringify(l).includes(secret), `the line holds "${secret}": ${JSON.stringify(l)}`);
  }
};

test('a page a site refused gives one not-read line: host only, every field named in the policy', async () => {
  const got = await lines(() => vercelNotRead(entry({})));
  assert.equal(got.length, 1, JSON.stringify(got));
  const [l] = got;
  assert.equal(l.event, 'not-read');
  assert.equal(l.reason, 'bot-wall');
  assert.equal(l.site, 'news.example.com');
  assert.equal(l.url, 'news.example.com');
  assert.equal(l.wall, 'cloudflare-challenge');
  assert.equal(l.status, 403);
  assert.match(String(l.t), /^\d{4}-\d\d-\d\dT/);
  assert.ok(!('causes' in l), 'the error chain is not written');
  noSecrets(l);
  assert.deepEqual(Object.keys(l).filter((k) => !policy.has(k)), []);
});

// Since T410 the call's line comes from logUnnamedError, without the host (tests/vercel-failed-calls.test.mts): core's
// entry, which names the internal target, is still not written.
test("our own address policy: core's blocked-address entry is not written", async () => {
  assert.deepEqual(await lines(() => vercelNotRead(entry({ reason: 'blocked-address' }))), []);
  assert.deepEqual(await lines(() => asVercelCall(() => vercelNotRead(entry({ reason: 'blocked-address' })))), []);
});

test('one call writes one line: the handler reason after core has written one is dropped', async () => {
  const got = await lines(() => asVercelCall(() => {
    vercelNotRead(entry({}));
    vercelNotRead(entry({ reason: 'no-text', kind: 'failed', wall: undefined, status: undefined }));
  }));
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.equal(got[0].reason, 'bot-wall');
});

test('control: two calls write a line each', async () => {
  const got = await lines(async () => {
    await asVercelCall(async () => vercelNotRead(entry({})));
    await asVercelCall(async () => vercelNotRead(entry({ reason: 'no-text' })));
  });
  assert.deepEqual(got.map((l) => l.reason), ['bot-wall', 'no-text']);
});

test('a tools/call the rate limit refused gives a line: host of its url and the scope', async () => {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url: 'https://docs.example.org/private/t406?key=SECRET-T406' } },
  });
  const got = await lines(() => logRateLimited(body, 'ip'));
  assert.equal(got.length, 1, JSON.stringify(got));
  const [l] = got;
  assert.deepEqual(
    { event: l.event, kind: l.kind, reason: l.reason, site: l.site, url: l.url, scope: l.scope },
    { event: 'not-read', kind: 'refused', reason: 'rate-limited', site: 'docs.example.org', url: 'docs.example.org', scope: 'ip' },
  );
  noSecrets(l);
  assert.deepEqual(Object.keys(l).filter((k) => !policy.has(k)), []);
});

test('rate limit: a batch gives a line per tools/call; other methods, bad JSON and no body give none', async () => {
  const call = (id: number, url: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { arguments: { url } } });
  const batch = JSON.stringify([call(1, 'https://a.example.com/x'), { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    call(3, 'not a url')]);
  const got = await lines(() => logRateLimited(batch, 'instance'));
  assert.deepEqual(got.map((l) => [l.site, l.scope]), [['a.example.com', 'instance'], ['', 'instance']]);
  assert.deepEqual(await lines(() => logRateLimited(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }), 'ip')), []);
  assert.deepEqual(await lines(() => logRateLimited('{not json', 'ip')), []);
  // A tools/call without a usable id is a notification: limitAnswer answers it with no tool result, so no line.
  const noId = { jsonrpc: '2.0', method: 'tools/call', params: { arguments: { url: 'https://b.example.com/' } } };
  assert.deepEqual(await lines(() => logRateLimited(JSON.stringify(noId), 'ip')), []);
  assert.deepEqual(await lines(() => logRateLimited(JSON.stringify({ ...noId, id: null }), 'ip')), []);
  assert.deepEqual(await lines(() => logRateLimited(undefined, 'ip')), []);
});

test(`rate limit: a batch of more than ${MAX_BATCH_MESSAGES} gives no line, since it is answered with one error`, async () => {
  const calls = (count: number): string => JSON.stringify(Array.from({ length: count }, (_, i) => ({
    jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { arguments: { url: `https://h${i + 1}.example.com/` } },
  })));
  assert.deepEqual(await lines(() => logRateLimited(calls(MAX_BATCH_MESSAGES + 1), 'ip')), []);
  // Control: at the SDK's limit each tools/call gets its isError result, and its line.
  assert.equal((await lines(() => logRateLimited(calls(MAX_BATCH_MESSAGES), 'ip'))).length, MAX_BATCH_MESSAGES);
});

test('the sink is set on Vercel only: VERCEL=1 sets it, its absence leaves none', () => {
  // This process has no VERCEL, so importing api/mcp.ts above set nothing.
  assert.equal(getFetchLogSink(), undefined);
  const probe = "import { getFetchLogSink } from '@page2ai/core'; await import('./api/mcp.ts'); " +
    "process.stdout.write(String(getFetchLogSink()?.name));";
  const run = (env: NodeJS.ProcessEnv): string => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const { VERCEL: _drop, ...rest } = process.env;
  assert.equal(run({ ...rest, VERCEL: '1' }), 'vercelNotRead');
  assert.equal(run(rest), 'undefined');
});
