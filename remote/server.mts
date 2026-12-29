// Node server for the hosted endpoint in a container (Dockerfile): the same handler as the Vercel
// function (api/mcp.ts), plus what Vercel gave for free and what one long-lived process needs.
//   /api/mcp      GET, POST, DELETE, OPTIONS (CORS preflight)
//   /api/mcp/chatgpt  the same, listing the tool as the ChatGPT plugin knows it (CHATGPT_PATH in api/mcp.ts, BL-120)
//   /healthz      200 without fetching anything
//   public/       the static pages; /.well-known/openai-apps-challenge as text/plain, no-store
//   hosted/       this host's own static files, served over public/ (Vercel serves public/ only)
// Limits: a 1 MB request body; per-client and global rate limits, and a cap on conversions running at
// once (lib/limits.mts), with a bounded wait for a free slot; a client that goes away stops its wait or its
// page fetch (runWithFetchSignal). On SIGTERM it
// stops accepting, lets running requests finish for up to 25 s, and exits. One log line per request on
// stdout with the target's hostname only: no full URLs, no page content, no client address. One more
// line (event "not-read") for each page the server could not read, refused by the site's robots.txt or
// failed (with api/mcp.ts: a page that came out without text, a failure of our own code), and since T412c for every
// other tools/call this server refused or failed to answer (api/mcp.ts's per-call lines, and this file's own
// refusals: rate-limited, request-too-large, the caps, busy), again with host names only, the AI platform the call
// came from and its route: core's hostOnlyEntry; privacy.html says what these lines hold, and
// tests/log-keys-policy.test.mts fails on a field it does not name. Error text on stderr has every web
// address cut to its host first (lib/log-safe.mts).
// Node 24 runs this TypeScript as is (type stripping): node server.mts
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_UA,
  getRequestSigner,
  getRobotsUnreachablePolicy,
  hostOnlyEntry,
  runWithFetchSignal,
  setFetchLogSink,
  setRequestSigner,
  setRobotsUnreachablePolicy,
} from '@page2ai/core';
import { handlePageToMarkdown } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import {
  CHATGPT_PATH,
  CORS_HEADERS,
  REFUSAL_PARSE_MAX,
  SITE_ORIGIN,
  callStore,
  earlyRefusal,
  forbiddenOrigin,
  handleMcp,
  handleOptions,
  limitAnswer,
  logRateLimited,
  logRefusedCalls,
  logUnreadRequest,
  originAllowed,
  setLineSink,
  type LimitRefusal,
} from './api/mcp.ts';
import { keepNotRead, withoutUrls } from './lib/log-safe.mts';
import { openLogStore } from './lib/log-store.mts';
import { directoryFor, loadSigner } from './lib/web-bot-auth.mts';
import { ClientResolver, ConcurrencyGate, RateLimiter, type Client, type RateRefusal } from './lib/limits.mts';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

const intEnv = (name: string, fallback: number, min = 0): number => {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name}: "${raw}" is not an integer >= ${min}`);
  return value;
};

const CONFIG = {
  // 0 takes a free port (the tests); the 'listening' line names the port taken.
  port: intEnv('PORT', 3000, 0),
  host: process.env.HOST?.trim() || '0.0.0.0',
  maxBody: intEnv('PAGE2AI_MAX_BODY_BYTES', 1024 * 1024, 1024),
  perIp: intEnv('PAGE2AI_RATE_PER_IP', 30, 1),
  perPlatformIp: intEnv('PAGE2AI_RATE_PER_PLATFORM_IP', 120, 1),
  global: intEnv('PAGE2AI_RATE_GLOBAL', 300, 1),
  ipv6Prefix: intEnv('PAGE2AI_RATE_IPV6_PREFIX', 64, 1),
  maxConcurrent: intEnv('PAGE2AI_MAX_CONCURRENT', 4, 1),
  perClient: intEnv('PAGE2AI_MAX_CONCURRENT_PER_CLIENT', 2, 1),
  // How long a conversion waits for a free slot before it is refused as busy, and how many may wait at once
  // (T392). 0 restores the immediate refusal.
  slotWaitMs: intEnv('PAGE2AI_SLOT_WAIT_MS', 15_000, 0),
  maxWaiting: intEnv('PAGE2AI_MAX_WAITING', 16, 0),
  graceMs: intEnv('PAGE2AI_SHUTDOWN_GRACE_MS', 25_000, 0),
};

// The log store (BL-121, lib/log-store.mts): off unless its directory is a mounted volume. When it keeps a line (a
// "not-read" line, a request line with a note), the printed line carries the same `id` as the kept copy; otherwise
// `id` stays undefined and JSON leaves it out, so with no store every line is the one printed before.
const store = openLogStore(process.env, (why) => log({ event: 'store', note: why }));
const log = (entry: Record<string, unknown>): void => {
  const line = { t: new Date().toISOString(), ...entry };
  process.stdout.write(JSON.stringify(Object.assign(line, { id: store.keep(line) })) + '\n');
};
// api/mcp.ts's lines (its handler's refusals and failed calls) take this same path, so the store keeps them too.
setLineSink(log);

// --- static files: read once at start (about 0.25 MB) ---------------------------------------------
interface StaticFile { body: Buffer; type: string; cache: string }
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  // The site icon: the Claude directory and Claude show the favicon of the server's URL as the
  // connector's icon (portal, «Icon», 2026-11-22).
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const staticFiles = new Map<string, StaticFile>();
const loadStatic = (dir: string, base: string = dir): void => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { loadStatic(full, base); continue; }
    const path = '/' + relative(base, full).split(sep).join('/');
    const ext = /\.[a-z0-9]+$/i.exec(name)?.[0].toLowerCase() ?? '';
    staticFiles.set(path, {
      body: readFileSync(full),
      type: TYPES[ext] ?? 'application/octet-stream',
      cache: 'public, max-age=0, must-revalidate',
    });
  }
};
loadStatic(join(ROOT, 'public'));
// This host's own files, over public/ (T363): the OpenAI domain-verification token of the ChatGPT plugin
// whose MCP URL is this host, and its demo video. Vercel serves public/ only, so the plugin published on
// page2ai-mcp-remote.vercel.app keeps its own token there.
if (existsSync(join(ROOT, 'hosted'))) loadStatic(join(ROOT, 'hosted'));
// The OpenAI domain-verification token (was a header rule in vercel.json).
const challenge = staticFiles.get('/.well-known/openai-apps-challenge');
if (challenge) Object.assign(challenge, { type: 'text/plain', cache: 'no-store' });
const index = staticFiles.get('/index.html');
if (index) staticFiles.set('/', index);

// --- limits -----------------------------------------------------------------------------------------
const ranges = JSON.parse(readFileSync(join(ROOT, 'lib', 'platform-ranges.json'), 'utf8')) as {
  openai: string[];
  anthropic: string[];
  google: string[];
};
const clients = new ClientResolver(
  { openai: ranges.openai, anthropic: ranges.anthropic, google: ranges.google },
  CONFIG.ipv6Prefix,
);
const limiter = new RateLimiter({ perIp: CONFIG.perIp, perPlatformIp: CONFIG.perPlatformIp, global: CONFIG.global });
const gate = new ConcurrencyGate(CONFIG.maxConcurrent, CONFIG.perClient, CONFIG.maxWaiting);

// A per-process tag of the client, so one client's requests can be told apart in the log without the
// log holding its address. The key changes on every start.
const TAG_KEY = randomBytes(16);
const tagOf = (client: Client): string => createHmac('sha256', TAG_KEY).update(client.key).digest('hex').slice(0, 8);

// Caddy sets X-Real-IP (and X-Forwarded-For) from Cloudflare's CF-Connecting-IP and Traefik keeps them;
// only Cloudflare can reach the server. The socket address is Traefik's, a last resort for local runs.
const clientIp = (req: IncomingMessage): string =>
  (req.headers['x-real-ip'] as string | undefined)?.trim() ||
  (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ||
  req.socket.remoteAddress ||
  '';

// --- helpers ------------------------------------------------------------------------------------------
// For an answer whose request id cannot be known (an oversized body is never read): JSON-RPC says null.
const rpcError = (code: number, message: string): string => JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });

// The refusals state facts: what refused the call and when calls are accepted again; no order to the model and no
// other tool or server named (BL-70, Google's Connected Apps policy; until T359 they ended «Retry in …, or run the
// local server (npx -y page2ai-mcp), which has no such limit.»).
const BUSY: LimitRefusal = {
  status: 503,
  code: -32000,
  message: 'Page2AI is busy: calls are accepted again within a few seconds.',
  toolText: 'Page2AI is busy: the hosted endpoint is converting as many pages as it allows at once, and no ' +
    'conversion slot came free in time for this call. It accepts calls again within a few seconds.',
};
const rateLimited = (why: RateRefusal, seconds: number): LimitRefusal => ({
  status: 429,
  code: -32000,
  message: `Rate limited: calls are accepted again in ${seconds} seconds.`,
  toolText: why.scope === 'global'
    ? `Page2AI's hosted endpoint refused this call: it has reached its limit of ${why.limit} requests a minute ` +
      `for all callers. It accepts calls again in about ${seconds} seconds.`
    : `Page2AI's hosted endpoint refused this call: the network address it came from has sent ${why.limit} ` +
      `requests in the last minute, the most it allows. It accepts calls from that address again in about ${seconds} seconds.`,
});

// Google's MCP calls carry this User-Agent (developers.google.com/connected-apps/mcp/mcp-flow). Logged only,
// never trusted: a Google call from an address outside the published ranges shows the list is stale.
const fromGoogleUa = (req: IncomingMessage): boolean => req.headers['user-agent'] === 'Google';

// A body as the parsers that run the call read it (mcp-handler's Request.json(), the SDK's TextDecoder): UTF-8, a
// leading byte-order mark dropped. Buffer's toString keeps the mark, and JSON.parse fails on it: until 2026-12-26 such
// a body was "unparsed" here, so the gate took no slot for its tools/call, which ran all the same, and a refusal could
// not read its id (measured: with the one slot taken, a call was refused as busy and the same call after a mark ran).
const utf8 = new TextDecoder();
const bodyText = (body: Buffer): string => utf8.decode(body);

interface RpcInfo { method?: string; id?: unknown; toolCall: boolean; target?: string }
/** The body parsed as JSON, or undefined when it does not parse (the SDK then answers it). */
const parseBody = (body: Buffer): { value: unknown } | undefined => {
  try {
    return { value: JSON.parse(bodyText(body)) as unknown };
  } catch {
    return undefined;
  }
};
const rpcInfo = (body: Buffer): RpcInfo => {
  const parsed = parseBody(body);
  return parsed ? rpcInfoOf(parsed.value) : { toolCall: false, method: 'unparsed' };
};
const rpcInfoOf = (message: unknown): RpcInfo => {
  try {
    const calls = (Array.isArray(message) ? message : [message]) as {
      method?: unknown; id?: unknown; params?: { arguments?: { url?: unknown } };
    }[];
    const tool = calls.find((c) => c?.method === 'tools/call');
    let target: string | undefined;
    const url = tool?.params?.arguments?.url;
    if (typeof url === 'string') {
      try { target = new URL(url).hostname; } catch { target = 'invalid-url'; }
    }
    const first = calls[0];
    return {
      method: Array.isArray(message) ? 'batch' : typeof first?.method === 'string' ? first.method : undefined,
      id: tool?.id ?? first?.id,
      toolCall: tool !== undefined,
      target,
    };
  } catch {
    return { toolCall: false, method: 'unparsed' };
  }
};

class BodyTooLarge extends Error {}
// The body, up to `max` bytes: a declared Content-Length over it is refused unread, and any other body as soon as more
// than `max` bytes have come. Until 2026-12-26 such a body was read to its end before the refusal (T408 audit). The
// caller answers and hands the rest of the stream to drainThenClose.
const readBody = (req: IncomingMessage, max: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > max) {
        req.off('data', onData);
        req.pause();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

// After an answer sent before the body ended (a 413, a refusal past REFUSAL_PARSE_MAX, a forbidden Origin) the rest of
// the body is read and dropped for at most DRAIN_MS, and then the connection is closed: a body that keeps coming no
// longer holds it until Node's 300 s request timeout. Such an answer carries no `Connection: close`: with it Node closes
// the socket as soon as the answer is written, under the upload, and the reset can reach the proxy (Traefik, then
// Cloudflare) before the answer does.
const DRAIN_MS = 10_000;
const drainThenClose = (req: IncomingMessage): void => {
  if (req.complete) return;
  const timer = setTimeout(() => req.destroy(), DRAIN_MS);
  timer.unref();
  const stop = (): void => clearTimeout(timer);
  req.once('end', stop);
  req.once('close', stop);
  req.resume();
};

const sendText = (res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
};

// Waits for 'drain', or for the socket to close (then nobody will ever drain it).
const drained = (res: ServerResponse): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => { res.off('drain', done); res.off('close', done); resolve(); };
    res.on('drain', done);
    res.on('close', done);
  });

// Streams the handler's response. After the client has gone the body is still read to its end, so the
// tool call finishes (its fetch was aborted) before its conversion slot is given back.
const pipeResponse = async (response: Response, res: ServerResponse, method: string): Promise<void> => {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key] = value; });
  res.writeHead(response.status, headers);
  if (!response.body || method === 'HEAD') { res.end(); return; }
  const reader = response.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!res.destroyed && !res.write(value)) await drained(res);
  }
  if (!res.destroyed) res.end();
};

const serveStatic = (req: IncomingMessage, res: ServerResponse, path: string): boolean => {
  const file = staticFiles.get(path);
  if (!file) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method not allowed\n', { allow: 'GET, HEAD' });
    return true;
  }
  const headers: Record<string, string> = {
    'content-type': file.type,
    'cache-control': file.cache,
    'accept-ranges': 'bytes',
  };
  // One byte range, enough for a browser playing the demo video.
  const range = /^bytes=(\d*)-(\d*)$/.exec((req.headers.range as string | undefined) ?? '');
  if (range && (range[1] || range[2])) {
    const size = file.body.length;
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` });
      res.end();
      return true;
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
    res.end(req.method === 'HEAD' ? undefined : file.body.subarray(start, end + 1));
    return true;
  }
  res.writeHead(200, { ...headers, 'content-length': String(file.body.length) });
  res.end(req.method === 'HEAD' ? undefined : file.body);
  return true;
};

// --- the MCP route ------------------------------------------------------------------------------------
const handleApi = async (req: IncomingMessage, res: ServerResponse, entry: Record<string, unknown>): Promise<void> => {
  const method = req.method ?? 'GET';
  if (method === 'OPTIONS') {
    await pipeResponse(handleOptions(), res, method);
    return;
  }
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    sendText(res, 405, 'Method not allowed\n', { allow: 'GET, POST, DELETE, OPTIONS', ...CORS_HEADERS });
    return;
  }
  // The Origin first, on its header alone: a forbidden one costs no limit and no body read. Until 2026-12-26 it was
  // checked in handleMcp, after the limiter and the conversion gate (T408 audit).
  if (!originAllowed(req.headers.origin)) {
    entry.note = 'forbidden-origin';
    await pipeResponse(forbiddenOrigin(), res, method);
    drainThenClose(req);
    return;
  }
  const client = clients.resolve(clientIp(req));
  entry.c = tagOf(client);
  if (client.platform) entry.pf = client.platform;
  // The request's one store (api/mcp.ts callStore, set where this route is served): every line of its call names the
  // platform, as the request line does.
  const call = callStore.getStore();
  if (call && client.platform) call.pf = client.platform;
  if (fromGoogleUa(req)) entry.ua = 'google';

  const noteRpc = (info: RpcInfo): RpcInfo => {
    if (info.method) entry.rpc = info.method;
    if (info.target) entry.host = info.target;
    return info;
  };
  // A refusal answers every request in the body with its own id (limitAnswer in api/mcp.ts, P2A-106). It
  // costs at most one parse of a small body: past REFUSAL_PARSE_MAX (no request this tool takes comes near
  // it) the id is not read and the answer says null, so a flood of refused large bodies stays cheap.
  const refuse = (body: Buffer | undefined, refusal: LimitRefusal, retryAfter: string): void => {
    const small = body !== undefined && body.length <= REFUSAL_PARSE_MAX ? body : undefined;
    const answer = limitAnswer(small === undefined ? undefined : bodyText(small), refusal);
    res.writeHead(answer.status, { 'content-type': 'application/json', 'retry-after': retryAfter, ...CORS_HEADERS });
    res.end(answer.body);
  };
  // Every request counts before its body is read, an oversized one too: until 2026-12-26 the body was read first, to
  // its end, and a 413 never counted (T408 audit). A refused request's body is read up to REFUSAL_PARSE_MAX only.
  if (!limiter.take(client)) {
    // Which window refused and when it ends, as take() just saw them: the body read below awaits, and meanwhile other
    // requests can fill or renew the windows, so a later refusal() could name the wrong one (Copilot on PR #130).
    const why = limiter.refusal(client);
    const decided = performance.now();
    let small: Buffer | undefined;
    if (method === 'POST') {
      try {
        small = await readBody(req, REFUSAL_PARSE_MAX);
      } catch (e) {
        if (!(e instanceof BodyTooLarge)) {
          // A body that broke off: what it held is not known, so its line has no host (Copilot on PR #133).
          logRateLimited(undefined, why.scope, true);
          throw e;
        }
      }
    }
    if (small) noteRpc(rpcInfo(small));
    const left = Math.max(0, why.retryAfterMs - (performance.now() - decided));
    const seconds = Math.max(1, Math.ceil(left / 1000));
    entry.note = 'rate-limited';
    if (why.scope === 'global') entry.scope = 'global';
    // One line per refused tools/call (a body past REFUSAL_PARSE_MAX: one line, no host), as on Vercel (T412c).
    const unread = method === 'POST' && small === undefined;
    logRateLimited(small && small.length <= REFUSAL_PARSE_MAX ? bodyText(small) : undefined, why.scope, unread);
    refuse(small, rateLimited(why, seconds), String(seconds));
    drainThenClose(req);
    return;
  }

  let body: Buffer | undefined;
  if (method === 'POST') {
    try {
      body = await readBody(req, CONFIG.maxBody);
    } catch (e) {
      if (!(e instanceof BodyTooLarge)) {
        // A body that broke off midway: Vercel's capBody writes the same line (Copilot on PR #133).
        logUnreadRequest(400);
        throw e;
      }
      entry.note = 'body-too-large';
      logUnreadRequest(413);
      res.writeHead(413, { 'content-type': 'application/json', ...CORS_HEADERS });
      res.end(rpcError(-32600, `Request body too large (max ${CONFIG.maxBody} bytes).`));
      drainThenClose(req);
      return;
    }
  }

  // One parse of an accepted body, whatever its size: the conversion gate must see each tools/call, and api/mcp.ts's
  // refusals (the element and depth caps, one tools/call a request, no html) answer before the gate, so a refused
  // call takes no slot. Until 2026-12-26 they ran only in handleMcp, after the gate (T408 audit).
  const parsed = body ? parseBody(body) : undefined;
  const info = noteRpc(body
    ? parsed ? rpcInfoOf(parsed.value) : { toolCall: false, method: 'unparsed' }
    : { toolCall: false } as RpcInfo);
  const early = parsed ? earlyRefusal(parsed.value) : null;
  if (early && parsed) {
    // Its line says so: a refused tools/call is answered 200 with isError, and until 2026-12-26 read as a served call.
    // Since T412c each refused tools/call also gets a line that names which rule refused it.
    entry.note = 'refused';
    logRefusedCalls(parsed.value, early.reason);
    await pipeResponse(early.response, res, method);
    return;
  }
  // Set before the gate: a client that goes away while its call waits for a slot leaves the queue.
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) {
      entry.note = entry.note ?? 'client-gone';
      abort.abort();
    }
  });
  let release: (() => void) | null = null;
  if (info.toolCall) {
    release = gate.acquire(client);
    if (!release) {
      // No free slot on arrival: the call waits (T392); `wait` is how long, in ms.
      const asked = performance.now();
      release = await gate.wait(client, CONFIG.slotWaitMs, abort.signal);
      entry.wait = Math.round(performance.now() - asked);
      if (abort.signal.aborted) {
        release?.();
        return;
      }
      if (!release) {
        entry.note = 'busy';
        if (parsed) logRefusedCalls(parsed.value, 'busy');
        refuse(body, BUSY, '5');
        return;
      }
    }
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(', '));
  }
  const request = new Request(`http://localhost${req.url ?? '/api/mcp'}`, {
    method,
    headers,
    body: method === 'POST' && body ? new Uint8Array(body) : undefined,
    signal: abort.signal,
  });
  // The handler may run the tool while its answer streams; the request's store (callStore) covers both steps.
  try {
    const response = await runWithFetchSignal(abort.signal, () => handleMcp(request, entry.p === CHATGPT_PATH));
    await runWithFetchSignal(abort.signal, () => pipeResponse(response, res, method));
  } finally {
    release?.();
  }
};

// --- server -------------------------------------------------------------------------------------------
let shuttingDown = false;
const inflight = new Set<ServerResponse>();

// --- Web Bot Auth (core 0.4.34+; lib/web-bot-auth.mts): with PAGE2AI_WBA_KEY + PAGE2AI_WBA_AGENT, core signs the
// page and robots.txt requests of every tool call (one core copy: the self-test refuses a second one under
// @page2ai/mcp, where setRequestSigner would not reach) and this server serves the signed key directory.
// Where it signs, it also does not request a page whose site's robots.txt cannot be read (429, 5xx, no answer) and
// has no copy read in the last 30 days (core 0.5.5, RFC 9309 2.3.1.4): Cloudflare's review of the signed-agent
// submission asked for it, 2026-12-13, and terms.html says so. Unsigned (no key: the Vercel address, a local run),
// core's default stays: such a file writes no rule.
const wba = loadSigner(process.env);
if (wba.signer) {
  setRequestSigner(wba.signer);
  setRobotsUnreachablePolicy('refuse');
}
const SITE_HOST = new URL(SITE_ORIGIN).host;

const server = createServer((req, res) => {
  const started = performance.now();
  const path = (req.url ?? '/').split('?')[0];
  const entry: Record<string, unknown> = { m: req.method, p: path };
  inflight.add(res);
  res.on('close', () => {
    inflight.delete(res);
    if (path === '/healthz') return;
    const ms = Math.round(performance.now() - started);
    // After the route's own 'close' listener, which notes a client that went away.
    setImmediate(() => log({ ...entry, s: res.statusCode, ms }));
  });
  if (shuttingDown) {
    // With CORS, as every answer of the MCP route: a browser client reads the status and retry-after.
    sendText(res, 503, 'Shutting down\n', { connection: 'close', 'retry-after': '5', ...CORS_HEADERS });
    return;
  }
  if (path === '/healthz') {
    sendText(res, 200, 'ok\n');
    return;
  }
  const directory = directoryFor(wba, req.headers.host, path, req.method ?? 'GET', SITE_HOST);
  if (directory) {
    res.writeHead(directory.status, directory.headers);
    res.end(req.method === 'HEAD' ? undefined : directory.body);
    return;
  }
  const work = path === '/api/mcp' || path === CHATGPT_PATH
    // One store per request (api/mcp.ts callStore): its call writes at most one "not-read" line, with the route.
    ? callStore.run({ logged: false, p: path }, () => handleApi(req, res, entry))
    : Promise.resolve(serveStatic(req, res, path) || sendText(res, 404, 'Not found\n', CORS_HEADERS));
  work.catch((e: unknown) => {
    entry.err = e instanceof Error ? e.name : 'error';
    process.stderr.write(`[page2ai-remote] ${withoutUrls(e instanceof Error ? e.stack ?? e.name : String(e))}\n`);
    if (!res.headersSent) sendText(res, 500, 'Internal error\n');
    else if (!res.destroyed) res.destroy();
  });
});

// Traefik keeps idle upstream connections for 90 s: close ours later than that, so it never reuses a
// socket this side has just closed.
server.keepAliveTimeout = 95_000;
server.headersTimeout = 100_000;

const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  log({ event: 'shutdown', signal, inflight: inflight.size });
  server.close();
  server.closeIdleConnections();
  const deadline = Date.now() + CONFIG.graceMs;
  const timer = setInterval(() => {
    server.closeIdleConnections();
    if (inflight.size === 0 || Date.now() >= deadline) {
      clearInterval(timer);
      if (inflight.size > 0) log({ event: 'shutdown-cut', inflight: inflight.size });
      server.closeAllConnections();
      process.exit(0);
    }
  }, 250);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[page2ai-remote] unhandled rejection: ${withoutUrls(reason instanceof Error ? reason.stack ?? reason.name : String(reason))}\n`);
});

// --- start-up self-test: the fetch policy must reach the code path real requests use ----------------
// PAGE2AI_ALLOWED_PORTS / PAGE2AI_EXTRA_BLOCKED_IPS are read by @page2ai/core; an older core, or a second
// copy under @page2ai/mcp, would ignore them without a word. Each set rule is proven on the real handler
// (refused before any network use) or the server does not start.
const selfTest = async (): Promise<void> => {
  const textOf = async (url: string): Promise<string> => {
    const result = await handlePageToMarkdown({ url, timeout_ms: 5000, include_images: false, include_frontmatter: false });
    return result.content.map((c) => ('text' in c ? c.text : '')).join(' ');
  };
  if (process.env.PAGE2AI_REQUIRE_BLOCKED_IPS === '1' && !process.env.PAGE2AI_EXTRA_BLOCKED_IPS?.trim()) {
    throw new Error('PAGE2AI_EXTRA_BLOCKED_IPS is empty; this image requires the server\'s own address in it');
  }
  if (process.env.PAGE2AI_ALLOWED_PORTS?.trim()) {
    const text = await textOf('http://page2ai-selftest.invalid:1/');
    if (!/port 1 is not allowed/.test(text)) throw new Error(`port rule not in effect: ${text.slice(0, 200)}`);
  }
  const firstBlocked = process.env.PAGE2AI_EXTRA_BLOCKED_IPS?.split(',')[0]?.trim().split('/')[0];
  if (firstBlocked) {
    const host = firstBlocked.includes(':') ? `[${firstBlocked}]` : firstBlocked;
    const text = await textOf(`http://${host}/`);
    if (!/not allowed on this server/.test(text)) throw new Error('extra blocked addresses not in effect');
  }
  if (existsSync(join(ROOT, 'node_modules', '@page2ai', 'mcp', 'node_modules', '@page2ai', 'core'))) {
    throw new Error('a second @page2ai/core under @page2ai/mcp: the abort signal would not reach its fetches');
  }
};

try {
  await selfTest();
} catch (e) {
  process.stderr.write(`[page2ai-remote] start-up check failed: ${withoutUrls(e instanceof Error ? e.message : String(e))}\n`);
  process.exit(1);
}

// --- pages not read: one stdout line each (core 0.4.32+), set after the self-test ---------------------
// The self-test's probes are refusals by design and are not logged. Our own address policy (reason
// blocked-address: the SSRF guard and the port rule) is not a site's refusal or failure either: its
// targets are internal addresses, which stay out of these lines. api/mcp.ts adds no-text and unexpected
// (keepNotRead, lib/log-safe.mts). `pf` is the AI platform the call came from, as on the request line (T392:
// before it, a failing page could not be told from a user's call or our own test), and `p` its route (T412c). The
// request's store is api/mcp.ts's callStore, which its handler's lines and this server's refusals share (T412c), so
// a call writes one line at most. The Docker log holds them, and the log store a second copy when a volume is mounted
// for it (above); the operator copies these lines (host names only, no client tag) to his own computer.
setFetchLogSink((e) => {
  const scope = callStore.getStore();
  if (!keepNotRead(e, scope)) return;
  log({ event: 'not-read', ...hostOnlyEntry(e), pf: scope?.pf, p: scope?.p });
});

server.listen(CONFIG.port, CONFIG.host, () => {
  log({
    event: 'listening',
    port: (server.address() as AddressInfo).port,
    ua: DEFAULT_UA,
    // Read back from core, the copy the tool's fetch uses: the key core signs with, by its keyid (the public key's
    // thumbprint). The key itself is never printed.
    wba: { state: wba.state, keyid: getRequestSigner()?.keyid, agent: getRequestSigner()?.signatureAgent },
    // 'refuse' where it signs, 'request' otherwise; read back from core, like the signer.
    robots_unreachable: getRobotsUnreachablePolicy(),
    limits: {
      perIp: CONFIG.perIp, perPlatformIp: CONFIG.perPlatformIp, global: CONFIG.global, ipv6Prefix: CONFIG.ipv6Prefix,
      maxConcurrent: CONFIG.maxConcurrent, perClient: CONFIG.perClient, maxBody: CONFIG.maxBody,
      slotWaitMs: CONFIG.slotWaitMs, maxWaiting: CONFIG.maxWaiting,
    },
    ports: process.env.PAGE2AI_ALLOWED_PORTS ?? 'any',
    extraBlocked: process.env.PAGE2AI_EXTRA_BLOCKED_IPS?.split(',').filter((s) => s.trim()).length ?? 0,
    maxTimeoutMs: process.env.PAGE2AI_MAX_TIMEOUT_MS ?? '20000 (default)',
    platformRanges: {
      fetched: (ranges as { fetched?: string }).fetched,
      openai: ranges.openai.length, anthropic: ranges.anthropic.length, google: ranges.google.length,
    },
    // Whether a log store is attached, and how many lines it held at start (lib/log-store.mts).
    store: store.info,
  });
  // The kept lines once more, inside their own event so that nothing counts them as new traffic: the operator's copy
  // takes each by its id, once. Then, once a run that may still be stopping has stopped (its grace, and some), the lines
  // it kept after this start (an update that starts the new container before it stops the old one).
  for (const line of store.replay()) log({ event: 'replay', of: line });
  setTimeout(() => {
    for (const line of store.later()) log({ event: 'replay', of: line });
  }, CONFIG.graceMs + 5_000).unref();
});
