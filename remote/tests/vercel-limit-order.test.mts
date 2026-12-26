// The Vercel function's limiter (api/mcp.ts limited and withLimit) in the order the T408 audit asked for: an address
// past its own limit is refused without spending the instance's, an oversized body counts, and a refused body is read
// up to REFUSAL_PARSE_MAX only. Its own file, so its own process: the instance window is module state, and the
// requests here count against this file's alone. node --test tests/ (Node 24 runs the TypeScript as is)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CORS_HEADERS, MAX_BODY_BYTES, POST, REFUSAL_PARSE_MAX } from '../api/mcp.ts';

const headers = (ip: string, extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'x-real-ip': ip,
  ...extra,
});
const ping = (id: number, ip: string, extra: Record<string, string> = {}): Request =>
  new Request('https://example.test/api/mcp', {
    method: 'POST',
    headers: headers(ip, extra),
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }),
  });
// A rate-limit refusal is the one answer that carries retry-after: 60 (withLimit).
const refused = (res: Response): boolean => res.headers.get('retry-after') === '60';
const send = async (req: Request): Promise<Response> => {
  const res = await POST(req);
  await res.arrayBuffer();
  return res;
};

// First in the file: it must meet a fresh instance window. Run after the test below on the old order, the instance
// was already spent and the last request here was refused for that reason instead (control run, 2026-12-26).
test("Vercel: an oversized body counts against its address's limit", async () => {
  const ip = '198.51.100.20';
  for (let i = 0; i < 30; i++) {
    const res = await send(ping(i, ip, { 'content-length': String(MAX_BODY_BYTES + 1) }));
    assert.equal(res.status, 413, `request ${i + 1}`);
  }
  // Until 2026-12-26 the 413 answered before the limiter and none of the 30 counted: this request ran.
  assert.equal(refused(await send(ping(31, ip))), true);
});

test("Vercel: an address past its 30 a minute is refused without spending the instance's 300", async () => {
  for (let i = 0; i < 30; i++) assert.equal(refused(await send(ping(i, '198.51.100.10'))), false, `request ${i + 1}`);
  for (let i = 0; i < 300; i++) assert.equal(refused(await send(ping(100 + i, '198.51.100.10'))), true, `request ${31 + i}`);
  // Until 2026-12-26 each of those 300 counted against the instance first, and this other address was refused.
  assert.equal(refused(await send(ping(999, '198.51.100.11'))), false);
});

test(`Vercel: a refused body is read up to ${REFUSAL_PARSE_MAX} bytes only; within that its id is answered`, async () => {
  const ip = '198.51.100.30';
  for (let i = 0; i < 30; i++) await send(ping(i, ip));
  const small = await POST(ping(77, ip));
  assert.equal(refused(small), true);
  assert.equal(((await small.json()) as { id?: unknown }).id, 77);

  // A body streamed without Content-Length, up to the 1 MiB cap: the refusal stops reading it past REFUSAL_PARSE_MAX.
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= MAX_BODY_BYTES) return controller.close();
      sent += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  const big = await POST(new Request('https://example.test/api/mcp', {
    method: 'POST', headers: headers(ip), body, duplex: 'half',
  } as RequestInit));
  assert.equal(refused(big), true);
  assert.equal(((await big.json()) as { id?: unknown }).id, null);
  // Until 2026-12-26 the whole body was read: all 1 MiB of it.
  assert.ok(sent <= REFUSAL_PARSE_MAX + 4 * chunk.byteLength, `read ${sent} of ${MAX_BODY_BYTES} bytes`);
  // A browser client reads retry-after only when CORS exposes it.
  assert.match(small.headers.get('access-control-expose-headers') ?? '', /(^|, )retry-after(,|$)/);
});

test('CORS exposes retry-after on every answer of the route', () => {
  assert.match(CORS_HEADERS['access-control-expose-headers'], /(^|, )retry-after(,|$)/);
});
