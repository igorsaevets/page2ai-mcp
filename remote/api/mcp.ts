// Hosted (Streamable HTTP) variant of the Page2AI MCP server: the Vercel function, and the handler
// the Node server (server.mts, the container) wraps with its own limits.
// Reuses the exact tool implementation shipped in @page2ai/mcp, so the hosted
// endpoint inherits the same SSRF guard, 10MB size cap, timeout enforcement
// and error mapping as the local stdio server — one source of truth.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createMcpHandler } from 'mcp-handler';
import { DEFAULT_UA, getFetchLogSink, hostOnlyEntry, setFetchLogSink, type FetchLogEntry } from '@page2ai/core';
import { NO_BODY_MARKER } from '@page2ai/mcp/dist/tools/next-steps.js';
// The hosted definition is the contract the ChatGPT plugin was reviewed with (a URL only,
// no Agent Bridge); the local server's own definition also takes `html` and names the bridge.
// Since @page2ai/mcp 0.11.0 the published copy carries the two changes the Claude directory's connector review
// asked for (`annotations.title`; no sentence naming another tool), which this file patched in from T293 to T359.
// Since T407 the Vercel deployment (the ChatGPT plugin's server) lists its own description, CHATGPT_DESCRIPTION below;
// the container lists the published copy. tests/hosted-definition.test.mts pins both.
import {
  pageToMarkdownHostedDefinition,
  pageToMarkdownHostedInputSchema,
  handlePageToMarkdown,
} from '@page2ai/mcp/dist/tools/page-to-markdown.js';

export { pageToMarkdownHostedDefinition };

// A public endpoint that fetches arbitrary URLs is an open fetch-proxy by
// definition, so it rate-limits itself even before any platform WAF rules.
// Serverless instances do not share memory: each warm instance keeps its own
// window, which bounds bursts per instance; platform rules bound the rest.
const WINDOW_MS = 60_000;
const MAX_PER_IP = 30;
const MAX_PER_INSTANCE = 300;
const hits = new Map<string, { count: number; resetAt: number }>();
let instanceWindow = { count: 0, resetAt: 0 };

// Which limit refused the request (the `scope` of its "not-read" line), or null when none did.
function limited(ip: string): 'instance' | 'ip' | null {
  const now = Date.now();
  if (now > instanceWindow.resetAt) {
    instanceWindow = { count: 0, resetAt: now + WINDOW_MS };
  }
  instanceWindow.count += 1;
  if (instanceWindow.count > MAX_PER_INSTANCE) return 'instance';

  const hit = hits.get(ip);
  if (!hit || now > hit.resetAt) {
    // Memory bound under address-rotation abuse: evict only expired windows,
    // never live ones, so a hot IP cannot ride a mass-eviction to a fresh
    // window. The instance-wide counter above caps the blast radius anyway.
    if (hits.size > 10_000) {
      for (const [key, value] of hits) {
        if (now > value.resetAt) hits.delete(key);
      }
    }
    hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return null;
  }
  hit.count += 1;
  return hit.count > MAX_PER_IP ? 'ip' : null;
}

// vercel.json stops this function at 30 s (maxDuration, cut from 90 on 2026-08-30 as the
// cost cap, commit 31bd82f), while the shared tool schema accepts timeout_ms up to 60 000.
// Unclamped, a slow page fetched with a long timeout outlived the function: the platform
// ended the SSE stream with no JSON-RPC response, so the client got neither a result nor a
// reason (P2A-023, reproduced 2026-10-19). Clamped, the fetch aborts first and the tool
// answers with its own error. 20 s leaves 10 s for start-up and conversion: a 7.6 MB page
// (tc39.es/ecma262) took 6.7 s end to end on this endpoint, and the size cap is 10 MB.
// The container (server.mts) has no such stop; its ceiling is Cloudflare's proxy read timeout (125 s),
// so it sets PAGE2AI_MAX_TIMEOUT_MS=60000, the schema's own maximum, and no request is clamped there.
const TIMEOUT_OVERRIDE = Number(process.env.PAGE2AI_MAX_TIMEOUT_MS);
const HOSTED_MAX_TIMEOUT_MS = Number.isInteger(TIMEOUT_OVERRIDE) && TIMEOUT_OVERRIDE >= 1000 ? TIMEOUT_OVERRIDE : 20_000;
const CLAMP_REASON = HOSTED_MAX_TIMEOUT_MS === TIMEOUT_OVERRIDE ? '' : ' because its platform stops every request at 30 s';

// The refusal states what this endpoint does, and names no other tool or server (BL-70, Google's Connected Apps policy).
const HTML_REFUSAL =
  'Invalid input: html: this hosted endpoint takes `url` only and does not convert HTML sent with the call.';

// The contract has no `html`, and the SDK parses tool arguments with it before any handler
// runs, stripping unknown keys: an `html` never reaches handleHosted, and 0.1.2 answered such
// a call with a fetch of `url` instead (a check inside the handler saw nothing, T170). So it is
// refused on the raw JSON-RPC message, and the schema the plugin was approved with stays as it is.
async function refuseHtml(req: Request): Promise<Response | null> {
  if (req.method !== 'POST') return null;
  let message: unknown;
  try {
    message = await req.clone().json();
  } catch {
    return null;
  }
  const call = message as { id?: unknown; method?: unknown; params?: { arguments?: unknown } } | null;
  const args = call?.params?.arguments;
  if (call?.method !== 'tools/call' || args === null || typeof args !== 'object' || !('html' in args)) return null;
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: call.id ?? null,
      result: { isError: true, content: [{ type: 'text', text: HTML_REFUSAL }] },
    }),
    { status: 200, headers: { 'content-type': 'application/json', ...CORS_HEADERS } },
  );
}

// One text block per result (P2A-109). The shared handler returns the page and its notes as separate text
// blocks, [body, ...notes]: on this endpoint a query's «Showing 24 of 39 sections matching …», a redirect, or
// «No readable text came out of this page». Clients keep different parts of such a result: on 2026-11-30 the
// Gemini app passed its model only the LAST block, the note, without the 72,628 characters of page before it
// (synchronicity-labs/mcp-server PR #219 saw the same), and Claude Code over HTTP has kept only the FIRST one
// (anthropics/claude-code#89630). So every result leaves this endpoint as one text block, the notes first,
// each its own paragraph, then the body: a client that keeps only the start of a long result still tells the
// model what it got. isError, non-text blocks and every other field stay as they are; one block comes back as it
// is. The local server (stdio) keeps its separate blocks, which Claude Code passes on (T326).
type ContentBlock = { type: string; text?: unknown };
type TextBlock = ContentBlock & { type: 'text'; text: string };
export function oneTextBlock<R extends { content: ContentBlock[] }>(result: R): R {
  const texts = result.content.filter((b): b is TextBlock => b.type === 'text' && typeof b.text === 'string');
  if (texts.length < 2) return result;
  const [body, ...notes] = texts;
  const joined: TextBlock = { ...body, text: [...notes.map((n) => n.text), body.text].join('\n\n') };
  const inText = new Set<ContentBlock>(texts);
  const content = result.content.flatMap((b): ContentBlock[] => (b === body ? [joined] : inText.has(b) ? [] : [b]));
  return { ...result, content } as R;
}

// A page answered without its text, which core does not log as not read (T392): the conversion came out empty
// (NO_BODY_MARKER in the body; core has already logged a sign-in wall it recognised), or the shared handler
// caught a failure it did not expect («Unexpected error:», a bug of ours or of the converter: its text is not
// kept, only the host). The line goes to core's fetch-log sink with the host name alone: on the container
// (server.mts) that is the "not-read" line, which also drops a second line for a call core has logged; on
// Vercel it is vercelNotRead below, the same line (until T406 no sink was set there and nothing was written).
// lib/log-safe.mts lists these two reasons.
const CORE_VERSION = /^page2ai-core\/(\S+)/.exec(DEFAULT_UA)?.[1] ?? 'unknown';
function logNotReadByHandler(url: string, result: { isError?: boolean; content: ContentBlock[] }, startedMs: number): void {
  const sink = getFetchLogSink();
  if (!sink) return;
  const first = result.content.find((b): b is TextBlock => b.type === 'text' && typeof b.text === 'string');
  const reason = result.isError
    ? first?.text.startsWith('Unexpected error:') ? 'unexpected' : undefined
    : first?.text.includes(NO_BODY_MARKER) ? 'no-text' : undefined;
  if (!reason) return;
  let site: string;
  try { site = new URL(url).hostname; } catch { return; }
  sink({
    time: new Date().toISOString(),
    kind: 'failed',
    url: site,
    site,
    reason,
    message: reason,
    elapsed_ms: Math.round(performance.now() - startedMs),
    user_agent: DEFAULT_UA,
    core: CORE_VERSION,
  });
}

// --- pages not read, on Vercel (P2A-147, T406) ----------------------------------------------------------
// The container writes one "not-read" line for each page a site refused or that failed (server.mts, keepNotRead in
// lib/log-safe.mts). Until T406 this function wrote nothing, so the refusals behind the ChatGPT plugin's error rate
// (OpenAI counts every isError result as a failed call, at HTTP 200 too) could not be told apart. On Vercel
// (VERCEL=1, which the platform sets for every function) the same line goes to stdout, which Vercel keeps as the
// function's runtime log: the page's host and why it was not read (core's hostOnlyEntry), never its path or query,
// and nothing about the client; public/privacy.html names every field (tests/log-keys-policy.test.mts). A
// tools/call that this function's own rate limit refuses gets a line too (reason rate-limited, scope ip or
// instance): since PR #90 such a refusal answers HTTP 200, so no status count shows it. As in the container, one
// call writes at most one line, and none of the handler's own reasons after core has written one. The container
// never sets VERCEL and keeps its own sink, set after this module loads.
const ON_VERCEL = process.env.VERCEL === '1';
const HANDLER_REASONS: ReadonlySet<string> = new Set(['no-text', 'unexpected']);
interface VercelCall { logged: boolean }
const vercelCall = new AsyncLocalStorage<VercelCall>();
/** Runs one request as one call: the pages it fetches write at most one "not-read" line between them. */
export const asVercelCall = <T>(fn: () => T): T => vercelCall.run({ logged: false }, fn);

// console.log, the output Vercel documents as a function's runtime log (docs: Vercel MCP tools, get_runtime_logs).
const log = (entry: Record<string, unknown>): void => {
  console.log(JSON.stringify({ t: new Date().toISOString(), ...entry }));
};

/** The sink this function sets on Vercel: one "not-read" line per call, host names only. */
export function vercelNotRead(e: FetchLogEntry): void {
  // Our own address policy (the SSRF guard, the port rule) is no site's refusal, and its targets are internal.
  if (e.reason === 'blocked-address') return;
  const call = vercelCall.getStore();
  if (call) {
    if (HANDLER_REASONS.has(e.reason) && call.logged) return;
    call.logged = true;
  }
  log({ event: 'not-read', ...hostOnlyEntry(e) });
}

/** One line per tools/call in a body that a rate limit refused: the host of its `url` and the limit's scope. */
export function logRateLimited(body: string | undefined, scope: 'instance' | 'ip'): void {
  let message: unknown;
  try {
    message = body === undefined ? undefined : JSON.parse(body);
  } catch {
    return;
  }
  for (const m of Array.isArray(message) ? message : [message]) {
    // Only what limitAnswer answers with an isError result: a tools/call that carries a usable id.
    if (!isRequest(m) || m.method !== 'tools/call') continue;
    const call = m as { params?: { arguments?: { url?: unknown } } };
    let site = '';
    try {
      site = new URL(String(call.params?.arguments?.url)).hostname;
    } catch {
      // no usable URL: the line keeps an empty host
    }
    log({ event: 'not-read', kind: 'refused', reason: 'rate-limited', site, url: site, scope });
  }
}

if (ON_VERCEL && !getFetchLogSink()) setFetchLogSink(vercelNotRead);

// `handle` is the shared handler; a test passes one that converts HTML it holds, so no page is fetched.
export async function handleHosted(args: unknown, handle: typeof handlePageToMarkdown = handlePageToMarkdown) {
  // Parsed against the hosted contract, so nothing outside it (an `html`) reaches the
  // shared handler, which would accept it.
  const parsed = pageToMarkdownHostedInputSchema.safeParse(args);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    return { isError: true, content: [{ type: 'text' as const, text: `Invalid input: ${msg}` }] };
  }
  const started = performance.now();
  if (parsed.data.timeout_ms <= HOSTED_MAX_TIMEOUT_MS) {
    const result = await handle(parsed.data);
    logNotReadByHandler(parsed.data.url, result, started);
    return oneTextBlock(result);
  }
  const requested = parsed.data.timeout_ms;
  const result = await handle({ ...parsed.data, timeout_ms: HOSTED_MAX_TIMEOUT_MS });
  logNotReadByHandler(parsed.data.url, result, started);
  const first = result.content[0];
  if (result.isError && first?.type === 'text' && first.text.startsWith('Fetch timed out after')) {
    const note =
      ` This hosted endpoint caps timeout_ms at ${HOSTED_MAX_TIMEOUT_MS} (${requested} was requested)` +
      `${CLAMP_REASON}.`;
    return oneTextBlock({ ...result, content: [{ ...first, text: first.text + note }, ...result.content.slice(1)] });
  }
  return oneTextBlock(result);
}

// mcp-handler v2 declares serverInfo as `{ name; version }` only, but the underlying
// @modelcontextprotocol/server v2 Implementation schema also accepts title, description,
// websiteUrl, and icons. Passing them through populates the `initialize` response that
// directories (LobeHub, Cursor Directory, MCP Registry, mcp.pub) read verbatim to render
// server cards. The assignment goes through a variable so TS excess-property check is
// evaluated at the wider inferred type, and the cast then narrows to the declared shape.
/** The server's own site: its pages stay at '/', even if it also names the Web Bot Auth key directory. */
export const SITE_ORIGIN = 'https://page2ai.igorsaevets.com';

const serverInfoWithMetadata = {
  name: 'page2ai-mcp-remote',
  version: '0.2.0',
  title: 'Page2AI (hosted)',
  description:
    'Convert any webpage URL to clean Markdown for ChatGPT, Claude, and Gemini ' +
    'context. Preserves code blocks with language hints, tables, and reading structure. ' +
    'Zero telemetry, MIT-licensed. Hosted variant of @page2ai/mcp.',
  websiteUrl: SITE_ORIGIN,
};

// T407 (2026-12-25): the description the ChatGPT plugin's server lists. OpenAI rescans the published server and
// replaces a tool's definition once the changed one passes its automated checks; until then the previous one stays
// live (developers.openai.com/plugins/deploy/app-review, «Continuous review and tool updates»). It says when to use the
// tool, what comes back and what this endpoint refuses, and names no other tool or product and compares with none
// (OpenAI's plugin guidelines 3.4, 6.1 and 6.2a; Anthropic's directory policy 2.D-E; Google's connected-apps policy).
// Only this deployment lists it: the container serves the Claude and Gemini directories, which take a description
// change by their own process (Anthropic asks to be told of one, policy 3.H; Google snapshots an app's tools at
// registration), so it keeps the published copy until that is done. The wait follows HOSTED_MAX_TIMEOUT_MS.
export const CHATGPT_DESCRIPTION =
  'Use this when you need the content of a specific public web page and have its URL: documentation, an API ' +
  'reference, an article, a README, or a text file such as llms.txt. ' +
  "It returns the page's main content as Markdown, with headings, code blocks with their language, tables and links, " +
  'and without navigation, headers and footers; each panel of a tab group becomes its own `### Tab: {label}` section. ' +
  'Pass `query` to get only the sections that match it, in page order, or the whole page when none match. ' +
  'It reads HTML pages and text files only: PDFs, images and JSON are refused. ' +
  'It sends no cookies and runs no page scripts, so a page behind a sign-in or one drawn only by JavaScript comes back ' +
  'as its login page or with no content. ' +
  'It honors robots.txt, which disallows it on many social and search sites, and gives up on a page that takes ' +
  `more than ${Math.ceil(HOSTED_MAX_TIMEOUT_MS / 1000)} seconds. ` +
  'Pass the URL exactly as it was given or linked: a guessed URL often does not exist.';

/** The tool as an origin lists it: Vercel (the ChatGPT plugin) with CHATGPT_DESCRIPTION, the container as published. */
export function hostedToolConfig(onVercel: boolean) {
  return {
    title: pageToMarkdownHostedDefinition.title,
    description: onVercel ? CHATGPT_DESCRIPTION : pageToMarkdownHostedDefinition.description,
    inputSchema: pageToMarkdownHostedInputSchema,
    annotations: pageToMarkdownHostedDefinition.annotations,
  };
}

const mcp = createMcpHandler(
  (server) => {
    server.registerTool(
      pageToMarkdownHostedDefinition.name,
      hostedToolConfig(ON_VERCEL),
      async (args) => handleHosted(args),
    );
  },
  {
    serverInfo: serverInfoWithMetadata as { name: string; version: string },
    // Tools-only server: no resources, so no subscription streams to serve.
    maxSubscriptions: 0,
  },
);

export const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-session-id, mcp-protocol-version, authorization',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
  // Tool results are conversions of live pages; a cached reply is a stale page.
  'cache-control': 'no-store',
};

export function handleOptions(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

// The MCP Streamable HTTP spec (2025-11-25 and 2026-07-28 alike) requires
// servers to validate Origin. Non-browser clients send none — allowed; any
// https origin is fine for a public endpoint; http/file/null origins are the
// DNS-rebinding shapes the rule exists to reject.
function originAllowed(origin: string | null): boolean {
  if (!origin) return true;
  try {
    return new URL(origin).protocol === 'https:';
  } catch {
    return false;
  }
}

// Origin check, the html refusal, the MCP handler and CORS: everything but the rate limit, which
// each host applies its own way (withLimit below on Vercel, lib/limits.mts in the container).
function forbiddenOrigin(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32003, message: 'Forbidden origin.' },
      id: null,
    }),
    { status: 403, headers: { 'content-type': 'application/json', ...CORS_HEADERS } },
  );
}

export async function handleMcp(req: Request): Promise<Response> {
  if (!originAllowed(req.headers.get('origin'))) return forbiddenOrigin();
  const refusal = await refuseHtml(req);
  if (refusal) return refusal;
  const response = await mcp(req);
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// --- answers to a request that a limit refuses ----------------------------------------------------------
// Each refused request is answered with its own id. JSON-RPC 2.0 allows a null id only when the id could
// not be read, and the 2026-07-28 Streamable HTTP spec answers request-level refusals (400, 404) with a
// JSON-RPC error that carries the request's id; until 2026-11-30 the rate-limit answers here and in
// server.mts said `"id": null` (P2A-106). A refused tools/call comes back as a tool result with isError,
// the form MCP clients hand to the model (spec, tools, «Error Handling»), so the model reads why and what to
// do; it goes out with HTTP 200, because SDK clients turn any other status into a transport error before
// reading the body. Any other request gets a JSON-RPC error at the refusal's own status. A body with no
// request in it (notifications only, or JSON that does not parse) gets that status and an error with a
// null id, as the transport spec allows for a notification the server cannot accept.
export interface LimitRefusal {
  /** HTTP status of a refusal that is not a tool result (429 rate limit, 503 busy). */
  status: number;
  /** The JSON-RPC error for a request other than tools/call. */
  code: number;
  message: string;
  /** The text a refused tools/call returns, for the model to read. */
  toolText: string;
}

type RequestLike = { id: string | number; method: string };
const isRequest = (m: unknown): m is RequestLike => {
  const { id, method } = (m ?? {}) as { id?: unknown; method?: unknown };
  return typeof method === 'string' && (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)));
};

export function limitAnswer(body: string | undefined, refusal: LimitRefusal): { status: number; body: string } {
  const bare = {
    status: refusal.status,
    body: JSON.stringify({ jsonrpc: '2.0', error: { code: refusal.code, message: refusal.message }, id: null }),
  };
  let message: unknown;
  try {
    message = body === undefined ? undefined : JSON.parse(body);
  } catch {
    return bare;
  }
  const batch = Array.isArray(message);
  const requests = (batch ? (message as unknown[]) : [message]).filter(isRequest);
  if (requests.length === 0) return bare;
  const answers = requests.map((r) => r.method === 'tools/call'
    ? { jsonrpc: '2.0', id: r.id, result: { isError: true, content: [{ type: 'text', text: refusal.toolText }] } }
    : { jsonrpc: '2.0', id: r.id, error: { code: refusal.code, message: refusal.message } });
  // A batch (protocol 2025-03-26 only) is one JSON-RPC response array: HTTP 200 whatever it holds.
  if (batch) return { status: 200, body: JSON.stringify(answers) };
  return { status: requests[0].method === 'tools/call' ? 200 : refusal.status, body: JSON.stringify(answers[0]) };
}

// Facts only (BL-70): what refused the call and when calls are accepted again; no order, no other tool named.
const RATE_LIMITED_TOOL_TEXT =
  "Page2AI's hosted endpoint refused this call: it received too many requests in the last minute. " +
  'It accepts calls again in about a minute.';

async function withLimit(req: Request): Promise<Response> {
  // Refused before it counts against the limit, as before handleMcp was split out.
  if (!originAllowed(req.headers.get('origin'))) return forbiddenOrigin();
  // x-real-ip is set by Vercel from the TCP connection and is not client-
  // spoofable; x-forwarded-for's leftmost entry is the documented fallback.
  // If a proxy ever fronts this deployment, switch to x-vercel-forwarded-for.
  const ip =
    req.headers.get('x-real-ip')?.trim() ||
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown';
  const refusedBy = limited(ip);
  if (refusedBy) {
    const body = req.method === 'POST' ? await req.text().catch(() => undefined) : undefined;
    if (ON_VERCEL) logRateLimited(body, refusedBy);
    const answer = limitAnswer(body, {
      status: 429,
      code: -32000,
      message: 'Rate limited: calls are accepted again in about a minute.',
      toolText: RATE_LIMITED_TOOL_TEXT,
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: { 'content-type': 'application/json', 'retry-after': '60', ...CORS_HEADERS },
    });
  }
  // The call's own store, so that its page writes at most one "not-read" line (vercelNotRead).
  return asVercelCall(() => handleMcp(req));
}

export { withLimit as GET, withLimit as POST, withLimit as DELETE, handleOptions as OPTIONS };
