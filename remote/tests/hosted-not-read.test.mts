// T392: the hosted handler (api/mcp.ts handleHosted) logs the two outcomes core does not see, a page whose
// conversion came out without text and a failure the shared handler did not expect, through core's fetch-log sink,
// with the host name only; and the container's sink (keepNotRead, lib/log-safe.mts) writes at most one line per
// call, none after core has written one. No page is fetched: the handler converts HTML held here, or answers with
// a fixed result.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_UA, setFetchLogSink, type FetchLogEntry } from '@page2ai/core';
import { handlePageToMarkdown } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import { handleHosted } from '../api/mcp.ts';
import { HANDLER_NOT_READ_REASONS, keepNotRead, type CallScope } from '../lib/log-safe.mts';

const EMPTY = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>';
const PAGE = '<!doctype html><html><head><title>Page</title></head><body><main><h1>Page</h1>' +
  '<p>A paragraph of readable text, MARK-T392-4c1d, long enough to count as the page\'s body.</p></main></body></html>';
const viaHtml = (html: string): typeof handlePageToMarkdown => (input) => handlePageToMarkdown({ ...(input as object), html });
const fixed = (result: Awaited<ReturnType<typeof handlePageToMarkdown>>): typeof handlePageToMarkdown => async () => result;
const text = (t: string) => ({ type: 'text' as const, text: t });

// Runs `fn` with a sink that collects every entry, and removes the sink afterwards.
const collect = async (fn: () => Promise<unknown>): Promise<FetchLogEntry[]> => {
  const got: FetchLogEntry[] = [];
  setFetchLogSink((e) => { got.push(e); });
  try {
    await fn();
  } finally {
    setFetchLogSink(undefined);
  }
  return got;
};

test('a page without readable text is logged as not read: reason no-text, host name only', async () => {
  const got = await collect(() => handleHosted({ url: 'https://app.example.com/private/t392?key=SECRET-T392#frag' }, viaHtml(EMPTY)));
  assert.equal(got.length, 1, JSON.stringify(got));
  const [e] = got;
  assert.equal(e.kind, 'failed');
  assert.equal(e.reason, 'no-text');
  assert.equal(e.site, 'app.example.com');
  assert.equal(e.url, 'app.example.com', 'the URL is cut to its host before any sink sees it');
  assert.equal(e.user_agent, DEFAULT_UA);
  assert.match(e.core, /^\d+\.\d+\.\d+/);
  assert.ok(Number.isInteger(e.elapsed_ms) && e.elapsed_ms >= 0);
  for (const secret of ['private', 't392', 'SECRET-T392', 'key', 'frag']) {
    assert.ok(!JSON.stringify(e).includes(secret), `the entry holds "${secret}": ${JSON.stringify(e)}`);
  }
  assert.ok(HANDLER_NOT_READ_REASONS.has(e.reason), 'the container sink knows this reason');
});

test('control: a page with text writes nothing', async () => {
  const got = await collect(() => handleHosted({ url: 'https://example.com/page' }, viaHtml(PAGE)));
  assert.deepEqual(got, []);
});

test('a failure the shared handler did not expect is logged as unexpected, without its text', async () => {
  const boom = fixed({ isError: true, content: [text('Unexpected error: boom at https://example.com/deep/path-t392')] });
  const got = await collect(() => handleHosted({ url: 'https://example.com/deep/path-t392' }, boom));
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.equal(got[0].reason, 'unexpected');
  assert.equal(got[0].message, 'unexpected', 'the error text is not kept');
  assert.equal(got[0].url, 'example.com');
  assert.ok(!JSON.stringify(got[0]).includes('path-t392'));
  assert.ok(HANDLER_NOT_READ_REASONS.has(got[0].reason));
  // The same through the branch that caps timeout_ms.
  const capped = await collect(() => handleHosted({ url: 'https://example.com/x', timeout_ms: 60_000 }, boom));
  assert.deepEqual(capped.map((e) => e.reason), ['unexpected']);
});

test('control: errors core logs itself (a failed fetch, a timeout) and bad input write nothing here', async () => {
  const failed = fixed({ isError: true, content: [text('Fetch failed: HTTP 404 Not Found')] });
  const slow = fixed({ isError: true, content: [text('Fetch timed out after 15000ms: https://example.com/')] });
  const got = await collect(async () => {
    await handleHosted({ url: 'https://example.com/a' }, failed);
    await handleHosted({ url: 'https://example.com/b' }, slow);
    await handleHosted({ url: 'not a url' });
  });
  assert.deepEqual(got, []);
});

test('with no sink set (the function off Vercel, VERCEL unset) nothing is written and the result is unchanged', async () => {
  setFetchLogSink(undefined);
  const r = await handleHosted({ url: 'https://example.com/app' }, viaHtml(EMPTY));
  assert.equal(r.isError, undefined);
  assert.match((r.content[0] as { text: string }).text, /^No readable text came out of this HTML/);
});

test('keepNotRead: one line per call for the handler\'s reasons, none after core\'s line, none for our own policy', () => {
  const scope: CallScope = { pf: 'anthropic', logged: false };
  assert.equal(keepNotRead({ reason: 'blocked-address' }, scope), false);
  assert.equal(scope.logged, false);
  assert.equal(keepNotRead({ reason: 'sign-in-wall' }, scope), true, 'core\'s line is kept');
  assert.equal(scope.logged, true);
  assert.equal(keepNotRead({ reason: 'no-text' }, scope), false, 'no second line after core\'s');
  assert.equal(keepNotRead({ reason: 'unexpected' }, scope), false);
  const fresh: CallScope = { logged: false };
  assert.equal(keepNotRead({ reason: 'unexpected' }, fresh), true);
  assert.equal(keepNotRead({ reason: 'no-text' }, fresh), false, 'at most one of the two per call');
  assert.equal(keepNotRead({ reason: 'dns' }, undefined), true, 'outside a call (no scope) core\'s lines are kept');
  assert.equal(keepNotRead({ reason: 'no-text' }, undefined), true);
});
