// GHSA-46jr-4wx8-v453 (@modelcontextprotocol/server, fixed in 2.3.0): the SDK caps the array elements and object
// members it validates in a tools/call's arguments only when the server sets maxToolInputElements; the option is off
// by default, and the advisory says «Upgrading alone changes nothing». api/mcp.ts sets it. Before 2026-12-25 it did
// not, and the 1 001-element call below reached the shared handler, which went on to resolve its host.
// Padding outside the arguments: tests/request-limits.test.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TOOL_INPUT_ELEMENTS, handleMcp } from '../api/mcp.ts';

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'tool-input-limit-test', version: '0.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

// A 2026-07-28 tools/call, headers and body alike. A `.invalid` host never resolves (RFC 6761), so a call that gets
// through to the handler fails at DNS and fetches nothing.
const call = (args: Record<string, unknown>): Request =>
  new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'page_to_markdown',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'page_to_markdown', arguments: args, _meta: META },
    }),
  });

// The SDK counts every array element and every object member in `arguments`: url, timeout_ms and padding are three
// members, and each element of padding is one more.
const argumentsWith = (elements: number) => ({
  url: 'https://page2ai-input-limit-test.invalid/',
  timeout_ms: 2000,
  padding: Array(elements - 3).fill(0),
});

const replyText = async (res: Response): Promise<string> => {
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: { type: string; text?: string }[] };
    error?: { message?: string };
  };
  return body.result?.content?.map((b) => b.text ?? '').join('\n') ?? body.error?.message ?? JSON.stringify(body);
};

test(`a tools/call with ${MAX_TOOL_INPUT_ELEMENTS + 1} elements in its arguments is refused, and nothing is fetched`, async () => {
  const text = await replyText(await handleMcp(call(argumentsWith(MAX_TOOL_INPUT_ELEMENTS + 1))));
  assert.match(text, new RegExp(`more than the maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`), text);
  assert.doesNotMatch(text, /Fetch failed|SSRF guard|DNS/, 'the refused call reached no fetch');
});

test(`a tools/call with ${MAX_TOOL_INPUT_ELEMENTS} elements reaches the handler (control)`, async () => {
  const text = await replyText(await handleMcp(call(argumentsWith(MAX_TOOL_INPUT_ELEMENTS))));
  assert.doesNotMatch(text, /more than the maximum/, text);
  assert.match(text, /DNS resolution failed/, `the handler tried to fetch the URL: ${text.slice(0, 200)}`);
});
