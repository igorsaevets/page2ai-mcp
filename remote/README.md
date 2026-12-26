# page2ai-mcp-remote — hosted variant (Vercel function and container)

Hosted (Streamable HTTP) deployment of the Page2AI MCP server. Same tool
implementation as the local stdio server — `api/mcp.ts` imports
`handlePageToMarkdown` from the published `@page2ai/mcp` package, so the hosted
endpoint inherits the SSRF guard, the 10 MB size cap, timeout enforcement and
error mapping from one source of truth.

## Why a hosted variant exists

Some directories (OpenAI Plugins Directory, Smithery remote listings) only
accept MCP servers reachable at a public HTTPS URL. Local-first remains the
recommended way to run Page2AI: `npx -y page2ai-mcp` keeps everything on your
machine with zero egress to any third party.

**Privacy difference, stated plainly:** URLs sent to the hosted endpoint are
fetched *from this server*, so they transit infrastructure operated by the
author (on Vercel, and on a container host behind Cloudflare). The local variant never does that.

## Layout

- `api/mcp.ts` — the Vercel function: `createMcpHandler` (mcp-handler 2.x,
  stateless Streamable HTTP, no Redis) + in-code per-IP rate limiter and a 1 MiB body cap. It writes the
  container's `"event":"not-read"` line itself (P2A-147), one per failed `tools/call`, also for a call the
  MCP SDK or the function refuses before a page is read (BL-117): `invalid-arguments` (with `field` and
  `issue`, never the value), `argument-elements`, `bad-call`, `unknown-tool`, `not-http` (with `scheme`),
  `blocked-address`, `html-argument`, `several-tool-calls`, `request-depth`, `request-elements`,
  `request-too-large`, `request-unreadable`, `rate-limited`, `tool-error`; host only, none where the call
  named no web page's address or one our address policy refuses (`tests/vercel-failed-calls.test.mts`,
  `tests/vercel-failed-calls-helpers.test.mts`, `tests/vercel-not-read.test.mts`).
- `server.mts` — the same handler as one long-lived Node process for a container (`Dockerfile`):
  `/api/mcp`, the static pages, `/healthz`; a 1 MiB body cap; per-client and global rate limits and a
  cap on conversions running at once (`lib/limits.mts`, `tests/limits.test.mts`), where a call that
  finds no free slot waits for one, up to 15 s, before it is refused as busy (`wait` on its request
  line); a client that goes away leaves the queue or aborts its page fetch; graceful shutdown on
  SIGTERM; one log line per request with the target's hostname only, and one `"event":"not-read"` line
  per page it could not read (core's `hostOnlyEntry`: host names, the reason, no path or query; our own
  blocked-address refusals are not written; `pf` names the AI platform the call came from;
  `tests/not-read-log.test.mts`), including the two outcomes core does not log, written by
  `handleHosted`: `no-text` (the page came out without readable text) and `unexpected` (our own code
  failed; `tests/hosted-not-read.test.mts`). `public/privacy.html` names every field of these lines
  (`data-log-key`), and `tests/log-keys-policy.test.mts` fails on a field it does not name; error text
  on stderr has its web addresses cut to their hosts (`lib/log-safe.mts`). CI runs these tests in the
  `remote` job. Node 24 runs the TypeScript as is (`node server.mts`).
- Limit answers (both hosts, `limitAnswer` in `api/mcp.ts`, `tests/limit-answers.test.mts`,
  `tests/server-limits.test.mts`): a request refused by a rate limit or by the conversion cap is
  answered with its own JSON-RPC id. A refused `tools/call` is a tool result with `isError` at HTTP 200
  (the model reads why and when to retry); any other request gets a JSON-RPC error at HTTP 429 (503
  when busy) with `Retry-After`; a body without a request (a notification) gets the status and a null
  id, and so does a batch of more than 100 messages (`MAX_BATCH_MESSAGES`), which the SDK refuses whole,
  instead of an answer per message. The 413 answer to an oversized body has a null id too: that body is
  never parsed.
- Request limits before any validation (both hosts, `api/mcp.ts`, `tests/request-limits.test.mts`,
  `tests/tool-input-limit.test.mts`; GHSA-46jr-4wx8-v453): a message holding more than 10 000 array
  elements and object members anywhere, `_meta` included, or nesting arrays and objects more than 64 levels
  deep (`MAX_MESSAGE_DEPTH`; deeper ones turned the SDK's recursive check into HTTP 500), is refused the
  same way, without `Retry-After`
  (a `tools/call` gets a tool result with `isError` at HTTP 200, any other request a JSON-RPC error at
  HTTP 400). Short of that, a `tools/call` whose arguments hold more than 1 000 gets the SDK's
  `isError` result (`maxToolInputElements`). The Vercel function also refuses a body over
  `PAGE2AI_MAX_BODY_BYTES` (1 MiB unless set) with the container's 413, and stops reading it there.
  A JSON-RPC batch (protocol 2025-03-26) may hold one `tools/call`, since the SDK runs every call of a
  batch at once, for one rate-limit count and one conversion slot. One holding more is refused whole,
  in one HTTP 200 answer: each `tools/call` gets an `isError` result and any other request a JSON-RPC
  error, each with its id.
- The order of the checks (both hosts; `tests/vercel-limit-order.test.mts`, `tests/server-order.test.mts`):
  the Origin, then the rate limit, which counts every request (an oversized one too, and an address past
  its own limit spends nothing shared), then the body cap (the container stops reading at the cap), then
  the request limits above, which in the container answer before the conversion slot, so a refused call
  never takes one. A refused request's body is read up to 64 KiB for its ids (`REFUSAL_PARSE_MAX`); the
  container then drops the rest of an unread body for at most 10 s and closes the connection.
- `lib/platform-ranges.json` — the published egress ranges of OpenAI (ChatGPT connectors),
  Anthropic (outbound, MCP tool calls) and Google (the Connected Apps MCP guide's allowlisting
  appendix, Gemini's apps), which get a larger per-IP bucket because many users share them; refresh
  with `node scripts/update-platform-ranges.mjs` before a deploy (`--check` compares without writing).
  Requests with `User-Agent: Google` are logged `ua: google`; one without `pf: google` means the
  Google list is stale.
- `public/index.html` — human-readable landing + privacy note; full pages at
  `/privacy.html`, `/terms.html`, `/support.html`.
- `scripts/local-serve.mts` — runs the exact function on `localhost:3999`.
- `scripts/smoke-remote.mjs` — raw JSON-RPC smoke of the LEGACY era
  (`initialize`, negotiates 2025-11-25): tools/list → tools/call → asserts
  `# Example Domain`, exactly one H1.
- `scripts/smoke-native.mjs` — official SDK v2 client, MODERN era
  (`server/discover`, negotiates 2026-07-28; the client defaults to legacy —
  `versionNegotiation: { mode: 'auto' }` is what opts in).
- `scripts/verify-submission-cases.mjs` — the 5 positive + 3 negative
  directory-submission test cases, executed against a live endpoint.
- `SUBMISSION_OPENAI.md` — the OpenAI Plugins Directory submission pack.

## Develop / verify

```bash
cd remote
npm install
npm run typecheck
npx tsx scripts/local-serve.mts &   # terminal 1
node scripts/smoke-remote.mjs       # terminal 2, defaults to localhost
node scripts/smoke-remote.mjs https://page2ai.igorsaevets.com/api/mcp
```

Production endpoint: **https://page2ai.igorsaevets.com/api/mcp** (the container,
since 2026-11-09). The Vercel deployment, **https://page2ai-mcp-remote.vercel.app/api/mcp**
(since 2026-08-30), serves the ChatGPT plugin approved on that origin, and lists its own tool
description (`CHATGPT_DESCRIPTION` in `api/mcp.ts`, since 2026-12-25). OpenAI's documentation now
describes moving a published plugin to another server URL by staging an MCP update on it
(developers.openai.com/plugins/deploy/app-review, «Other changes», read 2026-12-25); until the
plugin is moved, it stays on this origin.

## Container

```bash
git archive --format=zip -o remote.zip <sha>:remote   # build from git, never from a working copy
docker build -t page2ai-remote .                      # in the unpacked folder
docker run --rm -p 3999:3000 -e PAGE2AI_EXTRA_BLOCKED_IPS=<host's public IP> page2ai-remote
node scripts/smoke-remote.mjs http://localhost:3999/api/mcp --slow-container
```

The image sets `PAGE2AI_ALLOWED_PORTS=80,443` (pages are fetched on the web ports only, every redirect
hop included), `PAGE2AI_MAX_TIMEOUT_MS=60000` (no 30 s platform stop here; the proxy in front reads
for 125 s) and `PAGE2AI_REQUIRE_BLOCKED_IPS=1`: the deployment must set `PAGE2AI_EXTRA_BLOCKED_IPS` to
the host's own public address (IPs or CIDR ranges, comma-separated; never in code or git), and the
server refuses to start until each rule is shown to be in effect on the real handler. Tunables, with
defaults: `PAGE2AI_RATE_PER_IP` 30, `PAGE2AI_RATE_PER_PLATFORM_IP` 120, `PAGE2AI_RATE_GLOBAL` 300 (per
minute), `PAGE2AI_RATE_IPV6_PREFIX` 64, `PAGE2AI_MAX_CONCURRENT` 4, `PAGE2AI_MAX_CONCURRENT_PER_CLIENT`
2, `PAGE2AI_SLOT_WAIT_MS` 15000 (0: refuse at once), `PAGE2AI_MAX_WAITING` 16, `PAGE2AI_MAX_BODY_BYTES`
1048576, `PAGE2AI_SHUTDOWN_GRACE_MS` 25000. The client address is read
from `X-Real-IP`, which the proxy in front sets; the Vercel function keeps its own limiter.

Signed requests (Web Bot Auth, core 0.4.34+), off unless both are set: `PAGE2AI_WBA_KEY`, an Ed25519
private key as a JWK (its JSON, or that JSON in base64url; never in code, git or the image), and
`PAGE2AI_WBA_AGENT`, the https origin that names the bot. Core then signs the page and robots.txt
requests of every tool call (RFC 9421, `Signature-Agent` as a bare string), and the server serves the
signed key directory at `/.well-known/http-message-signatures-directory` on that origin's host, and at
`/` too when that host is not the site's own. A key it cannot read leaves the server unsigned; the
`listening` line says why, and names the keyid core signs with, never the key.

## Deploy (Vercel)

Deployed as a separate Vercel project (`page2ai-mcp-remote`) with root
directory `remote/`. `vercel.json` sets `maxDuration: 30` — the hosted variant
deliberately caps wall-clock below the tool's `timeout_ms` maximum (60 s). To
answer inside that window, `api/mcp.ts` clamps `timeout_ms` to 20 s, and a
clamped timeout says so in its error text; before that, a longer fetch was cut
by the platform mid-stream with no result at all. The default 15 s is
unaffected. `node scripts/smoke-remote.mjs <url> --slow` checks the clamp (about
20 s, uses httpbin.org). Abuse posture: platform WAF rate-limit rule (60 req/60 s per IP
→ deny on `/api/mcp`) + per-IP and per-instance limits in code (x-real-ip
keyed), private-range/metadata fetches blocked by the core SSRF guard, 10 MB
response cap, `cache-control: no-store` on API responses.
