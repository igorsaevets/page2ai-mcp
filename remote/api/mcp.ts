// Hosted (Streamable HTTP) variant of the Page2AI MCP server: the Vercel function, and the handler
// the Node server (server.mts, the container) wraps with its own limits.
// Reuses the exact tool implementation shipped in @page2ai/mcp, so the hosted
// endpoint inherits the same SSRF guard, 10MB size cap, timeout enforcement
// and error mapping as the local stdio server — one source of truth.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createMcpHandler } from 'mcp-handler';
import type { McpServerOptions } from '@modelcontextprotocol/server';
import {
  assertSafeUrl, DEFAULT_UA, getFetchLogSink, hostOnlyEntry, setFetchLogSink, type FetchLogEntry,
} from '@page2ai/core';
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
// An address with a live window is checked against it first, so one that is past its own limit is refused without
// spending the instance's: until 2026-12-26 every request counted against the instance first, and one address past
// its 30 kept taking the 300 that every caller on the instance shares (T408 audit). An address without a live window
// meets the instance window first and gets its own only when that passes, so address rotation cannot add more than
// the instance's limit of new windows a minute.
function limited(ip: string): 'instance' | 'ip' | null {
  const now = Date.now();
  if (now > instanceWindow.resetAt) {
    instanceWindow = { count: 0, resetAt: now + WINDOW_MS };
  }
  const hit = hits.get(ip);
  const live = hit !== undefined && now <= hit.resetAt;
  if (live) {
    hit.count += 1;
    if (hit.count > MAX_PER_IP) return 'ip';
  }
  instanceWindow.count += 1;
  if (instanceWindow.count > MAX_PER_INSTANCE) return 'instance';
  if (!live) {
    // Memory bound under address-rotation abuse: evict only expired windows,
    // never live ones, so a hot IP cannot ride a mass-eviction to a fresh
    // window. The instance-wide counter above caps the blast radius anyway.
    if (hits.size > 10_000) {
      for (const [key, value] of hits) {
        if (now > value.resetAt) hits.delete(key);
      }
    }
    hits.set(ip, { count: 1, resetAt: now + WINDOW_MS });
  }
  return null;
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
const carriesHtml = (m: unknown): boolean => {
  const call = m as { method?: unknown; params?: { arguments?: unknown } } | null;
  const args = call?.params?.arguments;
  return call?.method === 'tools/call' && args !== null && typeof args === 'object' && 'html' in args;
};
// A batch holds one tools/call at most by the time this runs (refuseEarly): one that carries `html` has the batch
// refused whole, the way the other batch refusals are, and gets the same isError result. Until 2026-12-26 only a
// message on its own was checked, so a batch of that one call had its `url` fetched, as 0.1.2 did.
const HTML_IN_BATCH: LimitRefusal = { status: 400, code: -32602, message: HTML_REFUSAL, toolText: HTML_REFUSAL };

function refuseHtml(message: unknown): Response | null {
  if (Array.isArray(message)) {
    return message.some((m) => isRequest(m) && carriesHtml(m)) ? refused(message, HTML_IN_BATCH) : null;
  }
  if (!carriesHtml(message)) return null;
  const call = message as { id?: unknown };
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
// instance): since PR #90 such a refusal answers HTTP 200, so no status count shows it. One in a batch of more than
// MAX_BATCH_MESSAGES gets none: that batch is answered with one error, at HTTP 429. As in the container, one
// call writes at most one line, and none of the handler's own reasons after core has written one. The container
// never sets VERCEL and keeps its own sink, set after this module loads.
const ON_VERCEL = process.env.VERCEL === '1';
const HANDLER_REASONS: ReadonlySet<string> = new Set(['no-text', 'unexpected']);
/** One request's store (lib/log-safe.mts CallScope has the same shape; the Vercel build cannot import .mts files). */
interface Call {
  /** A "not-read" line was written for this request. */
  logged: boolean;
  /** Core refused the page by our own address policy (blocked-address), which writes no line of its own. */
  blocked?: boolean;
  /** The arguments of the request's tools/call, as sent: the SDK's own tool errors are classified from them. */
  args?: unknown;
  /** On the container: the AI platform the request came from and its route, as on the request line. */
  pf?: string;
  p?: string;
}
/**
 * The one store of a request on both hosts (BL-121, T412c): Vercel runs each request in it (asVercelCall), the container
 * (server.mts) each request to an MCP route, with its platform and route; core's fetch-log sink, the lines below and the
 * container's own refusals read it, so one call writes at most one line. Until T412c the container had a store of its
 * own for core's sink only, and none of the lines below.
 */
export const callStore = new AsyncLocalStorage<Call>();
/** Runs one request as one call: the pages it fetches write at most one "not-read" line between them. */
export const asVercelCall = <T>(fn: () => T): T => callStore.run({ logged: false, blocked: false }, fn);

// The container (server.mts) hands its own writer to these lines, so that its log store keeps them as it keeps its own
// (BL-121); this file cannot import the store's .mts module under the Vercel build. Vercel sets none.
let lineSink: ((line: Record<string, unknown>) => void) | null = null;
export function setLineSink(sink: ((line: Record<string, unknown>) => void) | null): void {
  lineSink = sink;
}
// console.log, the output Vercel documents as a function's runtime log (docs: Vercel MCP tools, get_runtime_logs).
const log = (entry: Record<string, unknown>): void => {
  const line = { t: new Date().toISOString(), ...entry };
  if (lineSink) lineSink(line);
  else console.log(JSON.stringify(line));
};

/** The sink this function sets on Vercel: one "not-read" line per call, host names only. */
export function vercelNotRead(e: FetchLogEntry): void {
  // Our own address policy (the SSRF guard, the port rule) is no site's refusal, and its targets are internal: core's
  // entry is not written. The call is marked, and logUnnamedError writes its line without the host (T410).
  if (e.reason === 'blocked-address') {
    const blocked = callStore.getStore();
    if (blocked) blocked.blocked = true;
    return;
  }
  const call = callStore.getStore();
  if (call) {
    if (HANDLER_REASONS.has(e.reason) && call.logged) return;
    call.logged = true;
  }
  log({ event: 'not-read', ...hostOnlyEntry(e) });
}

/**
 * One line per tools/call in a body that a rate limit refused: the host of its `url` and the limit's scope. A POST
 * whose body was not read (over REFUSAL_PARSE_MAX) gets one line with no host, since what it held is not known (T410).
 */
export function logRateLimited(body: string | undefined, scope: string, unread = false): void {
  // Vercel's scopes are ip and instance; the container's (lib/limits.mts) client and global.
  const { pf, p } = callStore.getStore() ?? {};
  if (unread) {
    log({ event: 'not-read', kind: 'refused', reason: 'rate-limited', site: '', url: '', scope, pf, p });
    return;
  }
  let message: unknown;
  try {
    message = body === undefined ? undefined : JSON.parse(body);
  } catch {
    return;
  }
  for (const m of answeredRequests(message)) {
    // Only what limitAnswer answers with an isError result: a tools/call that carries a usable id, in a body it
    // answers request by request (a batch of more than MAX_BATCH_MESSAGES gets one error, and no line).
    if (m.method !== 'tools/call') continue;
    const call = m as { params?: { arguments?: { url?: unknown } } };
    // The same rule as every line of a call refused before its page is fetched (lineHost, below; since T410).
    const site = lineHost(call.params?.arguments?.url);
    log({ event: 'not-read', kind: 'refused', reason: 'rate-limited', site, url: site, scope, pf, p });
  }
}

// --- every other failed tools/call, on Vercel (BL-117, T410) and on the container (BL-121, T412c) ---------------------
// OpenAI's plugin dashboard counts as an error every tools/call that fails: a result with isError, at HTTP 200 too, and
// a call that failed in any other way (developers.openai.com/plugins/deploy/analytics, read 2026-12-26). Until T410 only
// the pages core logged, the handler's no-text and unexpected, and the rate limit wrote a line here: on 2026-12-26 at
// 09:04:07Z a call with {"url":"example.com"} got the SDK's «Input validation error» and left nothing. Now each failed
// tools/call writes one "not-read" line (one per request, as above; `kind` refused when this server refused the call,
// failed when it broke), at the place that decides the answer:
// - the SDK's own tool errors (McpServer makes them isError results: arguments its input schema refuses, its element
//   cap on arguments, a handler that throws): logSdkToolErrors, on each request's server;
// - a tools/call the SDK answers with a JSON-RPC error instead (no params or no name, arguments that are no object,
//   another tool's name): noteToolCall, on the parsed request before the SDK sees it;
// - this module's refusals of a message (the element and depth caps, more than one tools/call, `html`): logRefusedCalls;
//   a body over MAX_BODY_BYTES or one that could not be read: logUnreadRequest (no tools/call can be seen in either,
//   so each POST refused there gets a line; the rate limit counted it first, so their number stays bounded);
// - a result the handler returned with isError that no line names yet (our address policy, an address that is no web
//   page's, anything else): logUnnamedError.
// Host names only, as above, and none where the address is no web page's (not-http), one our address policy kept out
// (blocked-address), or, for a call refused before its page is fetched, one core's address rules refuse (lineHost); for
// refused arguments, which one (`field`, a name from the tool's own schema) and how it failed (`issue`, zod's issue
// code), never a value. public/privacy.html names every field.
const ARG_FIELDS: ReadonlySet<string> = new Set(Object.keys(pageToMarkdownHostedInputSchema.shape));
const ISSUE_CODES: ReadonlySet<string> = new Set([
  'invalid_type', 'too_big', 'too_small', 'invalid_format', 'invalid_value', 'unrecognized_keys', 'invalid_union',
  'invalid_key', 'invalid_element', 'not_multiple_of', 'custom',
]);
// The scheme of an address that is no web page's, from this list only, so that no other text of it reaches the line.
const SCHEMES: ReadonlySet<string> = new Set([
  'file', 'ftp', 'ftps', 'sftp', 'data', 'javascript', 'about', 'blob', 'chrome', 'chrome-extension', 'edge',
  'view-source', 'ws', 'wss', 'mailto', 'tel', 'ssh', 'git', 'smb', 'vscode',
]);

/**
 * The hostname a line may keep for an address no page fetch has checked: one that core's own address rules pass
 * without a DNS lookup (assertSafeUrl: an http or https address whose name and IP literal those rules do not block);
 * '' for anything else. Copilot on PR #131: an early refusal kept a loopback address. A name is not looked up here,
 * so one that only resolves to a blocked address keeps its name (a call that reached the handler would have none);
 * a name that does not resolve is kept on both paths (core's own line, reason dns).
 */
const lineHost = (url: unknown): string => {
  if (typeof url !== 'string') return '';
  try {
    return assertSafeUrl(url).hostname;
  } catch {
    return '';
  }
};

const urlOf = (args: unknown): unknown =>
  args !== null && typeof args === 'object' ? (args as { url?: unknown }).url : undefined;

/** The one line of a failed tools/call; marks the request as logged. */
function failedCallLine(
  kind: 'refused' | 'failed', reason: string, site: string, field?: string, issue?: string, scheme?: string,
): void {
  const call = callStore.getStore();
  if (call) call.logged = true;
  log({ event: 'not-read', kind, reason, site, url: site, field, issue, scheme, pf: call?.pf, p: call?.p });
}

/** Which argument the hosted contract refuses and how: a field of its schema and zod's issue code; null when it passes. */
export function argumentIssue(args: unknown): { field: string; issue: string } | null {
  const parsed = pageToMarkdownHostedInputSchema.safeParse(args ?? {});
  if (parsed.success) return null;
  const first = parsed.error.issues[0];
  const top = first?.path[0];
  return {
    field: typeof top === 'string' && ARG_FIELDS.has(top) ? top : '(arguments)',
    issue: first !== undefined && ISSUE_CODES.has(first.code) ? first.code : 'other',
  };
}

/** A tools/call whose arguments the contract refuses: which argument and how; the host only when `url` itself passed. */
export function logInvalidArguments(args: unknown): void {
  const found = argumentIssue(args) ?? { field: '(arguments)', issue: 'other' };
  const site = found.field === 'url' ? '' : lineHost(urlOf(args));
  failedCallLine('refused', 'invalid-arguments', site, found.field, found.issue);
}

// The SDK's text for its element cap on tool arguments (@modelcontextprotocol/server 2.3.1, validateToolInput);
// tests/vercel-failed-calls.test.mts sends such a call through the SDK, so a changed text fails there.
const SDK_ELEMENT_CAP = /arguments contain more than the maximum of \d+ elements/;

/**
 * The SDK makes every tool error of its own in McpServer's createToolError (2.3.1: arguments its input schema or its
 * element cap refuses, a handler that threw; `private` in its types, a plain method at run time). On Vercel each
 * request's server gets a wrapper that writes the call's line, unless one was written, and returns the SDK's result.
 * A server without the method is left as it is (tests/vercel-failed-calls.test.mts fails then).
 */
export function logSdkToolErrors(server: object): void {
  const target = server as { createToolError?: (message: string) => unknown };
  const create = target.createToolError;
  if (typeof create !== 'function') return;
  target.createToolError = (message: string) => {
    const call = callStore.getStore();
    if (call !== undefined && !call.logged) {
      if (SDK_ELEMENT_CAP.test(String(message))) failedCallLine('refused', 'argument-elements', lineHost(urlOf(call.args)));
      else if (argumentIssue(call.args)) logInvalidArguments(call.args);
      else failedCallLine('failed', 'tool-error', lineHost(urlOf(call.args)));
    }
    return create.call(server, message);
  };
}

/**
 * Before the SDK sees a request: keeps its tools/call's arguments for logSdkToolErrors, and writes the line of a
 * tools/call the SDK answers with a JSON-RPC error, not a tool result (measured 2026-12-26 with SDK 2.3.1: -32602 for no
 * params, no name, and arguments that are null, a string or an array; «Tool … not found» for another tool's name).
 */
export function noteToolCall(message: unknown): void {
  const tc = answeredRequests(message).find((m) => m.method === 'tools/call') as { params?: unknown } | undefined;
  if (tc === undefined) return;
  const params = tc.params !== null && typeof tc.params === 'object' && !Array.isArray(tc.params)
    ? (tc.params as { name?: unknown; arguments?: unknown })
    : undefined;
  const args = params?.arguments;
  const call = callStore.getStore();
  if (call) call.args = args;
  const argsShaped = args === undefined || (args !== null && typeof args === 'object' && !Array.isArray(args));
  if (params === undefined || typeof params.name !== 'string' || !argsShaped) {
    failedCallLine('refused', 'bad-call', '');
  } else if (params.name !== pageToMarkdownHostedDefinition.name) {
    failedCallLine('refused', 'unknown-tool', lineHost(urlOf(args)));
  }
}

/** A line for each tools/call that a refusal of this module answers with an isError result: the host of its url. */
export function logRefusedCalls(message: unknown, reason: string): void {
  for (const m of answeredRequests(message)) {
    if (m.method !== 'tools/call') continue;
    failedCallLine('refused', reason, lineHost(urlOf((m as { params?: { arguments?: unknown } }).params?.arguments)));
  }
}

/** The body cap's answers (capBody): a body over MAX_BODY_BYTES (413) or one that could not be read; no host is known. */
export function logUnreadRequest(status: number): void {
  if (status === 413) failedCallLine('refused', 'request-too-large', '');
  else failedCallLine('failed', 'request-unreadable', '');
}

// The shared handler's answer to an address our address policy refuses (@page2ai/mcp 0.13.1, SsrfBlockedError), read
// beside the mark vercelNotRead leaves, so that a refusal made before core's fetch log is not named a tool error with
// the internal host in it.
const SSRF_REFUSAL = 'URL blocked by SSRF guard';

/**
 * A result the handler returned with isError that no line names yet: our address policy (no host), an address that is
 * no web page's (its scheme from SCHEMES, no host), or anything else (the host). It needs the call's store: without one
 * nothing tells whether core has written the line.
 */
export function logUnnamedError(url: string, result: { isError?: boolean; content: ContentBlock[] }): void {
  const call = callStore.getStore();
  if (!result.isError || call === undefined || call.logged) return;
  const first = result.content.find((b): b is TextBlock => b.type === 'text' && typeof b.text === 'string');
  if (call.blocked || first?.text.startsWith(SSRF_REFUSAL)) {
    failedCallLine('refused', 'blocked-address', '');
    return;
  }
  let protocol = '';
  try {
    protocol = new URL(url).protocol;
  } catch {
    // the schema lets no such url through
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    const name = protocol.replace(/:$/, '').toLowerCase();
    failedCallLine('refused', 'not-http', '', undefined, undefined, SCHEMES.has(name) ? name : 'other');
    return;
  }
  failedCallLine('failed', 'tool-error', lineHost(url));
}

if (ON_VERCEL && !getFetchLogSink()) setFetchLogSink(vercelNotRead);

// `handle` is the shared handler; a test passes one that converts HTML it holds, so no page is fetched.
export async function handleHosted(args: unknown, handle: typeof handlePageToMarkdown = handlePageToMarkdown) {
  // Parsed against the hosted contract, so nothing outside it (an `html`) reaches the
  // shared handler, which would accept it.
  const parsed = pageToMarkdownHostedInputSchema.safeParse(args);
  if (!parsed.success) {
    // The SDK checked the same schema first, so this is a fallback; on both hosts since T412c, like every line below.
    if (!callStore.getStore()?.logged) logInvalidArguments(args);
    const msg = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    return { isError: true, content: [{ type: 'text' as const, text: `Invalid input: ${msg}` }] };
  }
  const started = performance.now();
  if (parsed.data.timeout_ms <= HOSTED_MAX_TIMEOUT_MS) {
    const result = await handle(parsed.data);
    logNotReadByHandler(parsed.data.url, result, started);
    logUnnamedError(parsed.data.url, result);
    return oneTextBlock(result);
  }
  const requested = parsed.data.timeout_ms;
  const result = await handle({ ...parsed.data, timeout_ms: HOSTED_MAX_TIMEOUT_MS });
  logNotReadByHandler(parsed.data.url, result, started);
  logUnnamedError(parsed.data.url, result);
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
    'Reads a public web page by its URL and returns its main content as clean Markdown, ' +
    'with headings, code blocks with their language, tables and links. ' +
    'MIT-licensed. Hosted variant of @page2ai/mcp.',
  websiteUrl: SITE_ORIGIN,
};

// GHSA-46jr-4wx8-v453 (@modelcontextprotocol/server 2.3.0): the SDK caps the array elements and object members it
// validates in a tools/call's arguments only when the server sets maxToolInputElements, which is off by default
// («Upgrading alone changes nothing»). The hosted contract is five flat fields, so a real call's arguments count at
// most five; 1 000 leaves the contract room to grow and refuses arguments padded with thousands of elements before
// validation and before the URL is fetched (tests/tool-input-limit.test.mts). With today's flat schema such padding
// costs little even without the cap (measured 2026-12-25: a 2.9 MiB call with 1.5 million array elements in its
// arguments took about 50-80 ms and 15-20 MiB of heap either way, nearly all of it parsing the body, since the
// schema validates none of the padding); the cap is for the day a field takes an array or a record, the case the
// advisory names as the riskiest. mcp-handler 2.1.1 types its options as the SDK's ServerOptions, which lack this
// McpServer option, and passes every option it does not read itself on to `new McpServer(serverInfo, options)`
// (initializeMcpApiHandler in its dist/index.mjs): hence the typed object spread into the options below.
// The cap counts the arguments only: MAX_BODY_BYTES and MAX_MESSAGE_ELEMENTS further down cap the rest of a request.
export const MAX_TOOL_INPUT_ELEMENTS = 1_000;
const mcpServerOptions: McpServerOptions = { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS };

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
  'reference, an article or a README. ' +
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

/**
 * The ChatGPT plugin's route on the container (BL-120, T412): the same server, listing the tool as Vercel lists it
 * (CHATGPT_DESCRIPTION), so the published plugin keeps its tool definition when its MCP URL moves from Vercel to here.
 * /api/mcp keeps the published copy for the Claude and Gemini directories (see CHATGPT_DESCRIPTION).
 */
export const CHATGPT_PATH = '/api/mcp/chatgpt';

const buildHandler = (chatgpt: boolean) => createMcpHandler(
  (server) => {
    // mcp-handler 2.1.1 builds a new McpServer for each request and passes it here, so each one gets the wrapper
    // (on the container too since T412c).
    logSdkToolErrors(server);
    server.registerTool(
      pageToMarkdownHostedDefinition.name,
      hostedToolConfig(chatgpt),
      async (args) => handleHosted(args),
    );
  },
  {
    serverInfo: serverInfoWithMetadata as { name: string; version: string },
    // Tools-only server: no resources, so no subscription streams to serve.
    maxSubscriptions: 0,
    ...mcpServerOptions,
  },
);
const mcp = buildHandler(ON_VERCEL);
// Vercel lists the ChatGPT copy on every path already; the container builds a second handler for CHATGPT_PATH.
const mcpChatgpt = ON_VERCEL ? mcp : buildHandler(true);

export const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  // Every POST here is preflighted (content-type: application/json is not CORS-safelisted), and the preflight names
  // each other header the request carries. The 2026-07-28 Streamable HTTP revision adds Mcp-Method on every request
  // and Mcp-Name on tools/call (spec, «Standard Request Headers»); before 2026-12-25 this list held neither, so a
  // browser refused each such request before sending it (tests/cors.test.mts). The SDK client (2.3.1) speaks 2025
  // unless told otherwise; with versionNegotiation 'auto' it read that refusal of its server/discover probe as a
  // 2025-era server and fell back to initialize, whose headers were allowed, and pinned to 2026-07-28 it could not
  // connect. Mcp-Param-{Name} headers are sent only for tool parameters a definition marks with x-mcp-header; none is.
  'access-control-allow-headers':
    'content-type, accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, authorization',
  // retry-after is not a CORS-safelisted response header: a browser client reads when to call again only if it is
  // named here (every rate-limit and busy refusal sends it).
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version, retry-after',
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
export function originAllowed(origin: string | null | undefined): boolean {
  if (!origin) return true;
  try {
    return new URL(origin).protocol === 'https:';
  } catch {
    return false;
  }
}

// Origin check, the html refusal, the MCP handler and CORS: everything but the rate limit, which
// each host applies its own way (withLimit below on Vercel, lib/limits.mts in the container). Both hosts check the
// Origin first, before any limit counts the request or its body is read (the container since 2026-12-26).
export function forbiddenOrigin(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32003, message: 'Forbidden origin.' },
      id: null,
    }),
    { status: 403, headers: { 'content-type': 'application/json', ...CORS_HEADERS } },
  );
}

// --- request limits, before any validation (GHSA-46jr-4wx8-v453) -----------------------------------------------
// The advisory asks for a request size limit as well as maxToolInputElements, which counts tool arguments only: «the
// size limit covers everything else». The SDK's own limit (maxRequestBodySize, 4 MiB by default) misses what matters
// here: mcp-handler 2.1.1 does not forward it, and it parses each JSON body sent as application/json itself and hands
// the SDK the parsed message, which the SDK then takes without reading the request; the SDK reads, and caps, only a
// body mcp-handler did not parse. The container caps bodies in server.mts (readBody, 1 MiB); the Vercel function had
// only the platform's 4.5 MB. Outside the arguments the SDK validates the 2026-07-28 _meta envelope as recursive
// JSON: measured 2026-12-25 with SDK 2.3.1 on Node 22 and 26, a 4 MiB tools/call padded with {} under _meta's
// clientCapabilities.experimental held the event loop for 2.9-4.3 s and took 350-400 MiB of heap, and a 0.94 MiB
// one, under the container's cap, 0.6-0.8 s and about 100 MiB; each then went on to fetch its URL
// (tests/request-limits.test.mts). With the limits below the first is refused in under 10 ms, before it is parsed,
// and the second in under 70 ms with about 22 MiB. So:
// - the Vercel function refuses a body over MAX_BODY_BYTES before parsing it, with the container's answer: 413 and a
//   JSON-RPC error with a null id (capBody, from withLimit). PAGE2AI_MAX_BODY_BYTES sets it as it sets the container's,
//   1 MiB by default; a value that is not an integer of at least 1024 falls back to that here, as
//   PAGE2AI_MAX_TIMEOUT_MS falls back to its default, where the container refuses to start;
// - both hosts refuse a message holding more than MAX_MESSAGE_ELEMENTS array elements and object members, wherever
//   they are, before the SDK sees it (handleMcp): a tools/call gets a tool result with isError and any other request
//   a JSON-RPC error at 400, each with its own id, as limitAnswer answers, and a batch of more than
//   MAX_BATCH_MESSAGES one error with a null id, as the SDK answers it. A real message holds a few dozen.
const BODY_OVERRIDE = Number(process.env.PAGE2AI_MAX_BODY_BYTES);
export const MAX_BODY_BYTES = Number.isInteger(BODY_OVERRIDE) && BODY_OVERRIDE >= 1024 ? BODY_OVERRIDE : 1024 * 1024;
export const MAX_MESSAGE_ELEMENTS = 10_000;
// Measured 2026-12-26 (T408b) with SDK 2.3.1: a 24 KB tools/call nested 4,000 levels deep under _meta's
// clientCapabilities.experimental passed the element cap, and the SDK's recursive JSON check (z.lazy) failed on it
// into HTTP 500 «Internal server error» instead of a refusal (9,000 levels too; 1,000 still ran). A real message
// nests 5 to 7 levels.
export const MAX_MESSAGE_DEPTH = 64;

// Facts only (BL-70): what refused the call and why.
const TOO_MANY_ELEMENTS: LimitRefusal = {
  status: 400,
  code: -32600,
  message: `Request refused: it holds more than ${MAX_MESSAGE_ELEMENTS} array elements and object members.`,
  toolText:
    `Page2AI's hosted endpoint refused this call: the request holds more than ${MAX_MESSAGE_ELEMENTS} array ` +
    'elements and object members, and a call of this tool holds a few dozen.',
};
const TOO_DEEP: LimitRefusal = {
  status: 400,
  code: -32600,
  message: `Request refused: it nests arrays and objects more than ${MAX_MESSAGE_DEPTH} levels deep.`,
  toolText:
    `Page2AI's hosted endpoint refused this call: the request nests arrays and objects more than ${MAX_MESSAGE_DEPTH} ` +
    'levels deep, and a call of this tool nests a few.',
};

/**
 * The first shape limit a parsed JSON value breaks: more than MAX_MESSAGE_ELEMENTS array elements and object members
 * anywhere, or an array or object more than MAX_MESSAGE_DEPTH levels down; null when it breaks neither. The walk
 * keeps its own stack, so no depth overflows the call stack here (V8's JSON.parse itself took 500,000 levels,
 * measured 2026-12-26 on Node 24).
 */
function brokenShape(value: unknown): LimitRefusal | null {
  let count = 0;
  const stack: [unknown, number][] = [[value, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [unknown, number];
    if (node === null || typeof node !== 'object') continue;
    if (depth > MAX_MESSAGE_DEPTH) return TOO_DEEP;
    if (Array.isArray(node)) {
      for (const child of node) {
        if (++count > MAX_MESSAGE_ELEMENTS) return TOO_MANY_ELEMENTS;
        if (child !== null && typeof child === 'object') stack.push([child, depth + 1]);
      }
    } else {
      for (const key in node) {
        if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
        if (++count > MAX_MESSAGE_ELEMENTS) return TOO_MANY_ELEMENTS;
        const child = (node as Record<string, unknown>)[key];
        if (child !== null && typeof child === 'object') stack.push([child, depth + 1]);
      }
    }
  }
  return null;
}

// One tools/call per request. The SDK runs every tools/call of a JSON-RPC batch, all at once, while each limit here
// counts requests: the rate limits (withLimit; lib/limits.mts in the container) and the container's conversion gate,
// which takes one slot for a request (server.mts). Measured 2026-12-26 on this module: a batch of 20 tools/call ran 20
// calls, and 4 calls to 4 hosts that each answer after 2 s took 2.8 s in all, so one request could have up to
// MAX_BATCH_MESSAGES pages fetched and converted at once. Batches left MCP with revision 2025-06-18 («Remove support
// for JSON-RPC batching»); a 2025-03-26 client may still send one, and its one tools/call is run as before.
const toolCallsIn = (message: unknown): number =>
  Array.isArray(message) ? message.filter((m) => isRequest(m) && m.method === 'tools/call').length : 0;

// Facts only (BL-70): what refused the call and why.
const tooManyToolCalls = (count: number): LimitRefusal => ({
  status: 400,
  code: -32600,
  message: `Request refused: it holds ${count} tools/call, and this endpoint takes one per request.`,
  toolText: `Page2AI's hosted endpoint refused this call: it takes one tools/call per request, and this request held ${count}.`,
});

const refused = (message: unknown, refusal: LimitRefusal): Response => {
  const answer = answerRefused(message, refusal);
  return new Response(answer.body, {
    status: answer.status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  });
};

/**
 * The element and depth caps, the one-tools/call rule and the html refusal on a parsed message; null when it passes.
 * The container calls it before its conversion gate, so a refused call never takes a slot (until 2026-12-26 it ran
 * only inside handleMcp, after the gate); handleMcp runs it again on both hosts.
 */
export function refuseMessage(message: unknown): Response | null {
  return earlyRefusal(message)?.response ?? null;
}

/** refuseMessage with the reason its line names (logRefusedCalls; the container calls it before its gate). */
export function earlyRefusal(message: unknown): { reason: string; response: Response } | null {
  const shape = brokenShape(message);
  if (shape) return { reason: shape === TOO_DEEP ? 'request-depth' : 'request-elements', response: refused(message, shape) };
  const toolCalls = toolCallsIn(message);
  if (toolCalls > 1) return { reason: 'several-tool-calls', response: refused(message, tooManyToolCalls(toolCalls)) };
  const html = refuseHtml(message);
  return html ? { reason: 'html-argument', response: html } : null;
}

// refuseMessage on the one parse of a POST body this module makes before mcp-handler's own. A body that does not
// parse goes on to the SDK, which answers it with a parse error: no tools/call can be seen in it, so it has no line.
async function refuseEarly(req: Request): Promise<Response | null> {
  if (req.method !== 'POST') return null;
  let message: unknown;
  try {
    message = await req.clone().json();
  } catch {
    return null;
  }
  const refusal = earlyRefusal(message);
  // On the container a refused message never gets here (server.mts refuses it before its gate, with its line), so
  // there this only keeps the call's arguments and writes the SDK's JSON-RPC refusals (noteToolCall).
  if (refusal) logRefusedCalls(message, refusal.reason);
  else noteToolCall(message);
  return refusal?.response ?? null;
}

const jsonRpcError = (status: number, code: number, message: string): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  });

// The Vercel function's body cap (the container's is readBody in server.mts). A POST body is read once, and only
// until more than MAX_BODY_BYTES of it have arrived: a declared Content-Length over the cap is refused unread, and any
// other body at that point, with the container's answer (413, a JSON-RPC error with a null id). A body that stops
// arriving midway gets the SDK's answer to an unreadable one. The request goes on rebuilt around the bytes read.
async function capBody(req: Request): Promise<Request | Response> {
  if (req.method !== 'POST' || req.body === null) return req;
  const tooLarge = () => jsonRpcError(413, -32600, `Request body too large (max ${MAX_BODY_BYTES} bytes).`);
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_BODY_BYTES) {
        reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(value);
    }
  } catch {
    return jsonRpcError(400, -32700, 'Parse error: the request body could not be read');
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(req, { body: bytes });
}

export async function handleMcp(req: Request, chatgpt = false): Promise<Response> {
  if (!originAllowed(req.headers.get('origin'))) return forbiddenOrigin();
  const refusal = await refuseEarly(req);
  if (refusal) return refusal;
  const response = await (chatgpt ? mcpChatgpt : mcp)(req);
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
// null id, as the transport spec allows for a notification the server cannot accept, and so does a batch
// of more than MAX_BATCH_MESSAGES (below), which the SDK refuses whole.
export interface LimitRefusal {
  /** HTTP status of a refusal that is not a tool result (429 rate limit, 503 busy). */
  status: number;
  /** The JSON-RPC error for a request other than tools/call. */
  code: number;
  message: string;
  /** The text a refused tools/call returns, for the model to read. */
  toolText: string;
}

// The SDK refuses a JSON-RPC batch of more than 100 messages whole, with one error and a null id, before it runs any of
// them (MAX_BATCH_SIZE in @modelcontextprotocol/server 2.3.1, «Upper bound on the number of messages accepted in one
// JSON-RPC batch array»; it is not exported, so tests/request-limits.test.mts pins it). A limit here answers such a
// batch the same way, at its own status: answered message by message, as every limit did until 2026-12-26, a 1 MiB
// batch of 20 766 tools/call drew a 5.2 MB answer from the element cap, where the SDK's refusal is 115 bytes, and a
// rate-limited one on Vercel wrote a "not-read" line for each of its tools/call.
export const MAX_BATCH_MESSAGES = 100;

type RequestLike = { id: string | number; method: string };
const isRequest = (m: unknown): m is RequestLike => {
  const { id, method } = (m ?? {}) as { id?: unknown; method?: unknown };
  return typeof method === 'string' && (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)));
};

/** The requests a limit answers one by one: none in a batch of more than MAX_BATCH_MESSAGES, which gets one error. */
function answeredRequests(message: unknown): RequestLike[] {
  if (!Array.isArray(message)) return isRequest(message) ? [message] : [];
  return message.length > MAX_BATCH_MESSAGES ? [] : message.filter(isRequest);
}

export function limitAnswer(body: string | undefined, refusal: LimitRefusal): { status: number; body: string } {
  let message: unknown;
  try {
    message = body === undefined ? undefined : JSON.parse(body);
  } catch {
    message = undefined;
  }
  return answerRefused(message, refusal);
}

/** limitAnswer for a body parsed already; undefined stands for none, or one that did not parse. */
function answerRefused(message: unknown, refusal: LimitRefusal): { status: number; body: string } {
  const bare = {
    status: refusal.status,
    body: JSON.stringify({ jsonrpc: '2.0', error: { code: refusal.code, message: refusal.message }, id: null }),
  };
  const batch = Array.isArray(message);
  const requests = answeredRequests(message);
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

// The most of a refused request's body that is read for the ids its answer carries, on both hosts (server.mts): no
// request this tool takes comes near it, so a flood of refused large bodies stays cheap. Until 2026-12-26 a
// rate-limited body on Vercel was read whole, up to MAX_BODY_BYTES, and parsed twice.
export const REFUSAL_PARSE_MAX = 64 * 1024;
const utf8 = new TextDecoder();

/** A POST body's text, decoded as the SDK decodes it, when it holds at most `max` bytes; undefined past that or unread. */
async function smallBody(req: Request, max: number): Promise<string | undefined> {
  if (req.method !== 'POST' || req.body === null) return undefined;
  const declared = Number(req.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) return undefined;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > max) {
        reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8.decode(bytes);
}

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
  // Every request counts, an oversized one too: until 2026-12-26 capBody ran first and a 413 was never counted, so
  // one address could send oversized bodies without limit (T408 audit). The container counts before it reads too.
  const refusedBy = limited(ip);
  if (refusedBy) {
    const posted = req.method === 'POST' && req.body !== null;
    const body = await smallBody(req, REFUSAL_PARSE_MAX);
    if (ON_VERCEL) logRateLimited(body, refusedBy, posted && body === undefined);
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
  const capped = await capBody(req);
  if (capped instanceof Response) {
    if (ON_VERCEL) logUnreadRequest(capped.status);
    return capped;
  }
  // The call's own store, so that its page writes at most one "not-read" line (vercelNotRead).
  return asVercelCall(() => handleMcp(capped));
}

export { withLimit as GET, withLimit as POST, withLimit as DELETE, handleOptions as OPTIONS };
