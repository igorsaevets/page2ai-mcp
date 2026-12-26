// In a browser every POST to this endpoint is preflighted (content-type: application/json is not CORS-safelisted), and
// the preflight names each other header the request carries. The 2026-07-28 Streamable HTTP revision has clients send
// Mcp-Method on every request and Mcp-Name on tools/call, resources/read and prompts/get (spec,
// basic/transports/streamable-http, «Standard Request Headers»), so the answer has to list both. Before 2026-12-25 it
// listed neither, and a browser refused each 2026-07-28 request before sending it: the SDK client (2.3.1), which
// speaks 2025 by default, fell back to it from versionNegotiation 'auto', and a client pinned to 2026-07-28 could not
// connect. Clients outside a browser send no preflight.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OPTIONS, handleMcp } from '../api/mcp.ts';

// The headers a 2026-07-28 client sends on a POST (the spec's tools/call example). Mcp-Param-{Name} headers are
// sent only for tool parameters a definition marks with x-mcp-header; the last test holds that none is.
const SENT_BY_2026_07_28_CLIENTS = ['content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name'];

test('the preflight answer allows every header a 2026-07-28 client sends on a POST', () => {
  const res = OPTIONS();
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-methods') ?? '', /\bPOST\b/);
  const allowed = new Set(
    (res.headers.get('access-control-allow-headers') ?? '').split(',').map((h) => h.trim().toLowerCase()),
  );
  for (const header of SENT_BY_2026_07_28_CLIENTS) {
    assert.ok(allowed.has(header), `${header} is allowed (the answer allows: ${[...allowed].join(', ')})`);
  }
});

test('no tool parameter is marked x-mcp-header, so no Mcp-Param-{Name} header needs allowing', async () => {
  const res = await handleMcp(
    new Request('https://example.test/api/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'cors-test', version: '0.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }),
  );
  const listed = await res.text();
  assert.match(listed, /"name":"page_to_markdown"/, listed.slice(0, 200));
  assert.doesNotMatch(listed, /x-mcp-header/i);
});
