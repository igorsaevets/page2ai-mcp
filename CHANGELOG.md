# Changelog

All notable changes to `@page2ai/mcp` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html); while the
major version is `0`, a minor bump may carry breaking changes.

## 0.17.0 - 2027-01-01

### Added

- **`page_to_markdown` takes three new tab-filter parameters (BL-134 / T419).** `tabs_mode` (`"preferred"` default |
  `"active"` | `"all"`), `tabs_preferred_languages` (array, default `["python", "typescript", "javascript"]`) and
  `tabs_include` (array, default `[]`) control how many code-language tabs a CodeGroup returns. The bridge path
  forwards them to the extension over the existing convert request; old extensions ignore unknown fields. The local
  Node (html) path and the hosted endpoint have no DOM to click, so the same fields are accepted there but have no
  effect on that path's output. On a 10-language Mintlify CodeGroup the default now returns one language + a
  skipped-tabs footer instead of ten (measured -46% bytes on docs.claude.com/Batches); `tabs_mode="all"` keeps the
  pre-0.17 behaviour.

## 0.16.0 - 2026-12-31

### Changed

- **`query` is described as it works.** The tool description and the `query` parameter said the matching sections
  come back «ranked by BM25»; they are scored with BM25 and come back in page order (the note of a local result lists
  the sections that did not fit, best first), and when no section matches the page comes back unfiltered, with a
  note. The local and the hosted definitions say so; so do `context7.json` and the hosted plugin's skill.
- **The descriptions no longer name llms.txt.** The sentence on text files keeps «such as a raw GitHub README.md».
  Page2AI reads the page it is given and never looks for an llms.txt in its place.
- The hosted definition this package exports changes with both (sha256 prefix `2373eedd4593`, 947 characters;
  before `777959437edc`, 953). A server that lists it shows clients a new description.
- **No refusal invites a retry.** A timeout says how long the page had (`timeout_ms accepts up to 60000` on the local
  server) and a 5xx that the site reports a fault on its side; neither ends «trying again later may work» any more,
  which made a model call again at once and fail the same way. A 404 or 410 says the address may hold a typo or the
  page was moved or removed and that an immediate identical request is unlikely to help, instead of «the same
  request will fail again».
- `@page2ai/core` ^0.5.9 (was ^0.5.4) for the server and the `page2ai` CLI: values inside popover buttons stay in the
  text (P2A-148), and a cached older core cannot be kept with this release.

### Added

- A robots.txt Disallow rule now gets a line of its own: this server follows robots.txt, so the same request will be
  refused again while the site keeps the rule. It names no other route to the page. A Crawl-delay wait and an
  unreadable robots.txt keep core's line, which says how long they last.
- A bot wall gets its own line whatever its status: the site's bot protection answered in place of the page, so the
  same request will get the same answer (on the local server, followed by what else it can do). Read by status
  before, one that answered 200 or 202 got no line and one that answered 503 was told it might work later.

## 0.15.0 - 2026-12-31

### Added

- **`read_pages_with_code` (local server only).** A second tool: the model writes a short JavaScript program that
  reads pages with `await page2ai.read(url, options)` inside a QuickJS-WASM sandbox (quickjs-emscripten-core and the
  release-sync variant, both pinned 0.32.0; a fresh runtime per call) and returns only its result, so the pages'
  text stays out of the model's context. Every read goes through `page_to_markdown`'s handler: the same address
  guard, robots.txt reading, Agent Bridge path and refusals. Per call: 10 reads (3 at a time), 2 s of the program's
  own running time (waiting for pages does not count), 64 MiB, 60 s in all, a result or an error cut at 24,000
  characters. `PAGE2AI_CODE=off` hides it. The hosted endpoint is unchanged.
- Measured on three multi-page tasks (README, «Reading several pages with a program»): 947, 715 and 2,417 characters
  against 83,960, 54,273 and 39,627 for direct calls with the defaults, and 14,033, 10,888 and 7,580 with `query`
  and `max_length: 4000`. On the third task the first program returned an empty list and took two more calls.

### Notes

- QuickJS's stack limit is 128 KiB: at 512 KiB an endless recursion overflowed V8's own stack under the wasm frames
  before QuickJS raised its error. Any host-side failure now drops the module; the next call loads a fresh one.
- A program that fills its memory stops after about 7 s (QuickJS checks the budget between bytecodes, not inside its
  allocator), on the server's main thread.
- Copilot's review of the pull request found that a thrown object's `toJSON`, or a replaced `JSON.stringify`,
  `String`, `Promise.resolve` or `Promise.prototype.then`, ran outside the budget and could hang the server; the
  wrapper now takes those built-ins before the program runs, and the program's value is read inside the budget.
  With `query` or `start_index` a read now keeps the page's title and meta, and a read still queued when the
  program ends is not started.

### Changed

- `server.json` lists the hosted endpoint `https://page2ai.igorsaevets.com/api/mcp`
  (Streamable HTTP, no sign-in) under `remotes`, points `websiteUrl` at `https://page2ai.net/mcp/`
  (the old github.io address redirects there) and no longer says "Local, no external API calls".
  The description says PDFs are read by the local server only: the hosted endpoint reads none.
  The MCP Registry shows it from the next release on; no code change.

## 0.14.0 - 2026-12-14

### Fixed

- **`query` keeps to `max_length` (P2A-110).** Up to 0.13.1 the best-ranked section always came back whole, however
  long: 1,232 characters for `max_length` 300 on the bug's synthetic page, 89,981 for 3,000 on a real page whose one
  section held 88,514, and 3,372 for 3,000 on a documentation page. Now the result is never longer than `max_length`
  (the notes after it aside). A matching section that does not fit whole comes back as its part where the query
  matches best: it starts at the best-matching block (a paragraph, a list item, a table row with its table's header,
  a code block whole), at the section's heading when the match is near it, or at the title row of the record the
  match belongs to; it never starts inside a paragraph or a code block.

### Changed

- **The query note says where to read on.** For a section cut to a part, the note names the section's `start_index`
  and length, the part's characters, and the `start_index` to read on from without `query`; matching sections left
  out are listed best first with their `start_index` and length (up to 10, then a count). The local server keeps the
  page for those calls, as it does for parts. «Showing N of M sections» now counts the sections that match the query
  (it counted every heading of the page), and the characters include the blank lines between sections. A later
  section gets a part of its own only while a quarter of `max_length` is left. The hosted endpoint has no
  `max_length`, so it still returns every matching section whole.

## 0.13.1 - 2026-12-12

### Fixed

- **A page whose `<base href>` names another address is no longer reported as redirected (P2A-105).** The tool
  compares the address core gives as `baseUrl` with the one asked for and says «The page redirected to …» when they
  differ. `@page2ai/core` 0.5.3 and earlier returned the page's `<base href>` there, and wrote it as the frontmatter
  `source`, so a page served in place came back with its site's home page as `source` and a redirect note: measured on
  7 of 236 pages agents opened (core 0.5.4's A/B). Core 0.5.4 returns the address the fetch ended on, as a browser keeps
  `document.URL` apart from the base; links still resolve against the `<base href>`. This release requires core
  `^0.5.4` (the server and the `page2ai` CLI), and its test runs core's own conversion of a synthetic page with a
  `<base href>`: no redirect note and `source` = the address asked for, and a real redirect still named.

## 0.13.0 - 2026-12-08

### Added

- **The local server reads PDFs (P2A-098).** Agents doing legal and government research pass `page_to_markdown` PDF
  addresses (court opinions, USCIS manuals, the Federal Register), and until 0.12.0 each was refused, «content-type
  "application/pdf" not in accepted set». The server now asks `@page2ai/core` 0.5.1 to read a PDF's text layer (core's
  `pdf` option; unpdf 3.0.0, now a dependency of this package, in a worker thread with core's caps: 32 MiB, 500 pages,
  2,000,000 characters, 20 s). The text comes page by page, each page opening with `<!-- page N -->`; lines are as
  pdf.js extracts them, with no layout, pictures or OCR. `PAGE2AI_PDF=off` (or `0`, `false`, `no`) restores the old
  refusal, and the refusal then says why.
- **`pages`**: the pages to read, `"4"`, `"4-9"` or `"120-"` (core's `pdfPages`). A read cut by a cap names the pages it
  left and the `pages` value that reads them.
- **The first part of a long PDF lists its pages** («Pages, as start_index (length): page»), at most 40 entries, so an
  agent opens page 120 of a 207-page rule without reading the pages before it. The entries come from core's own page
  markers only: a line of the PDF that looks like a marker or a heading comes with a backslash (core's escapePdfLine)
  and is never listed.
- **A line for every `pdf-` refusal code** (encrypted, no text layer, broken, page range, timeout, memory, not a PDF,
  too large, reader missing or another version, Node too old), chosen by the code.
- **What the server says about PDFs is decided at start-up**: on Node below 22.13.0, or with `PAGE2AI_PDF=off`, the
  tool description and the instructions say it reads no PDFs and why, and a PDF address is refused with that reason.
- An address whose path ends in `.pdf` is read by the server while Agent Bridge is connected: the extension reads no
  PDFs (yet). A PDF at another address still goes to the browser first, as before.
- CI runs the built server over stdio on a PDF served behind a local proxy (`scripts/pdf-stdio.mjs`): the pages come
  back, a forged marker line comes back escaped, `PAGE2AI_PDF=off` refuses, and every stdout line is JSON-RPC, also
  when the reader's thread writes to its stdout, stderr and console (a stand-in thread loaded through core's test
  hooks). A control arm whose thread writes straight to file descriptor 1 fails the check; the script fails on 0.12.0.

### Unchanged

- The hosted endpoint (`remote/`) reads no PDFs and keeps its reviewed description and schema: it never passes core's
  `pdf` option, and its content-type line is word for word the same (DECISIONS T375: the directory reviews first).

## 0.12.0 - 2026-12-08

### Added

- **`PAGE2AI_BRIDGE=off` keeps a local server off every port (P2A-087).** Until 0.11.1 every local server opened an
  Agent Bridge listener on 127.0.0.1, key or no key, and nothing turned it off: `PAGE2AI_BRIDGE_PORT` only moved it.
  Each running server (every Claude Code session, Claude Desktop, Cursor, a `claude -p` job) held one port of
  3025–3032, the extension with Agent Bridge on connected to each one and was refused by those without a key, and a
  ninth server got no bridge, even one with a key. With `PAGE2AI_BRIDGE=off` (or `0`, `false`, `no`) the server opens
  no port, logs `bridge off (PAGE2AI_BRIDGE=off)` (and that a `PAGE2AI_BRIDGE_KEY` set beside it is not used), and a
  result that lists what else the server can do says «Agent Bridge is not available to this server: it is turned off
  in this server's settings (PAGE2AI_BRIDGE=off).» Unset, nothing changes: a server without a key still listens, so
  the extension's popup can say «the server has no key» and the agent's result that the browser tried to connect.

### Changed

- `PAGE2AI_BRIDGE_PORT` takes a port number (1–65535) only. Until 0.11.1 `3040abc` was read as 3040, and `0` or `off`
  meant the first free port of 3025–3032 without a word; a value that is not a port number is now ignored with a log
  line naming `PAGE2AI_BRIDGE=off`. A value either variable does not understand is logged by the variable's name,
  never by its value: the value most often pasted into the wrong variable is the bridge key.
- CI starts the built server with `PAGE2AI_BRIDGE=off` and checks that nothing listens (`scripts/bridge-off.mjs`; a
  control arm proves the probe sees a listener). The same check fails on 0.11.1.
- The Claude Code plugin runs `page2ai-mcp@0.12.0`; `server.json` lists `PAGE2AI_BRIDGE` beside `PAGE2AI_BRIDGE_KEY`.

## 0.11.1 - 2026-12-07

### Added

- **A refusal of an answer that is not the page says what it means (P2A-091).** `@page2ai/core` 0.4.37 refuses a
  text the server itself labels as written for AI clients (`X-Human-Access: not-intended`, `X-Content-Audience: llm`,
  `X-Content-Type: llm-instruction`; docs.jina.ai sends such a prompt to every client that is not a browser) with
  code `ai-document`, and gives its older refusal of a Markdown copy the code `markdown-copy`. Neither message
  carries a status or a content-type, so 0.11.0 added nothing after «Fetch failed: …». Now the next line reads «Some
  sites answer requests that do not come from a browser with a text written for AI clients in place of their page,
  so the same request will get the same text again.» («… with a Markdown copy …, … the same copy again.»), followed
  on the local server by what else this server can do (`html`, Agent Bridge). The line is chosen by the error's code,
  not by its words.

### Changed

- `@page2ai/core` ^0.4.37 (was ^0.4.35) for the server and for the `page2ai` CLI, so a fresh install gets these
  refusals and core 0.4.36's fixes (the address guard decides IPv6 on the parsed address; frontmatter every YAML
  parser reads).
- The Claude Code plugin runs `page2ai-mcp@0.11.1`.
- `context7.json` for Context7, and the OpenCode, Grok Build and Hermes steps in `llms-install.md`.

## 0.11.0 - 2026-12-06

### Added

- **A sign-in form served in place of the page is named (P2A-115).** `@page2ai/core` 0.4.35 marks a sign-in wall
  on a page it fetches (`result.signIn`: a redirect to a sign-in address, a password form with little else at the
  address asked for, or a sign-in title over no text); 0.10.1 never read it, so such a form came back as the page
  with nothing to say so. Core's sentence now follows the page, for example «The site answered with a sign-in form
  (a password field and <n> characters of text in all), not with the page's content. This server sends no cookies
  or credentials.» A URL that itself names a sign-in page (`/login`) gets no note, as in core.

### Changed

- **What a result says about a page that was not read states facts only (BL-70, BL-74).** What happened, why, and
  on the local server what else this server can do (`html`, Agent Bridge); no instruction to the model and no other
  tool named. Until 0.10.1 the hosted endpoint's texts ended «Read the page through a browser tool instead.», and
  others read «wait before trying again», «check the URL», «ask the user to sign in …, then try again» and, after a
  `query`, «For the full page, call again without `query`.» Google's Connected Apps policy rules out results that
  «reference other tools or create new rules for when or how other tools should be used» or «return system
  instructions through app responses». The paging notes of the local server still name the next `start_index`.
- **`@page2ai/core` ^0.4.35** (was ^0.4.0) in this package and in the `page2ai` CLI: robots.txt on the server path
  (0.4.31), the `page2ai-core` User-Agent link (0.4.32), named bot walls and sign-in walls (0.4.35), for every
  install, including one whose npx cache still held an older core.
- **The hosted tool definition** carries `annotations.title` and no sentence naming another tool (the Claude
  directory's connector review, 2026-11-22); the hosted endpoint applied the same change to 0.10.1 by itself.
- The publish workflow retries `npm audit signatures` 12 times, as page2ai-core's does: v0.8.0's run went red on a
  good release when the attestation of a version published seconds earlier still answered 404.

## 0.10.1 - 2026-11-03

Written in 0.11.0 from the commit history (no entry was made at release time): the wrapper `page2ai-mcp` depends
on `@page2ai/mcp` ^0.10.1; the hosted endpoint takes `query`.

## 0.10.0 - 2026-11-02

Written in 0.11.0 from the commit history (no entry was made at release time): output safety from `@page2ai/core`
0.4.2, and the `page2ai` command-line tool (`npx page2ai <url>`), published from this repository.

## 0.9.0 - 2026-11-03

### Added

- **`query` parameter (BM25 local search).** When the agent passes a free-text `query`, only
  the page sections whose text matches the query are returned, ranked by BM25 relevance and
  fitted into `max_length`. No external API call — scoring is local. This saves agents
  50–200K tokens on large documentation pages (Python stdtypes 285K chars, MDN Array 72K)
  by returning only the sections that answer the question.

## 0.8.3 - 2026-11-03

### Changed

- **`@page2ai/core` 0.4.1:** the `User-Agent` header now tracks the actual core version
  (`page2ai-core/0.4.1`) instead of the stale `page2ai-core/0.1` it had since the first release.
  Back-to-back fetches to the same hostname are now spaced at least 1 second apart (plus random
  jitter), preventing a looping agent from hammering a single site.

## 0.8.2 - 2026-11-03

### Changed

- **All redirects reported.** When the fetched page is on a different host or path from the
  requested URL, the tool result now carries a note naming the final URL. Previously, only
  sign-in redirects were reported; other redirects (e.g. `http://` → `https://www.`) were
  silent. Sign-in landings still get the extra session advice.
- **Table header in parts.** When a long page is returned in parts and a part starts inside a
  GFM table, the table's header row and separator are prepended so the agent knows which column
  is which. Character offsets in the `start_index` note stay based on the original text.

## 0.8.1 - 2026-11-02

### Changed

- **`@page2ai/core` 0.4.0:** `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` environment variables are now
  honoured by the page fetch. Corporate networks and self-hosted CI runners behind a proxy can set
  these variables and `page_to_markdown` will route through the proxy while keeping SSRF checks.
  undici upgraded to 7.30.1 (fixes CVE-2026-87018). Node.js >=20.18.1 required.

## 0.8.0 - 2026-11-02

Multiple MCP clients (Claude Desktop, Cursor, `claude -p`) can now share the user's browser through Agent Bridge simultaneously.

### Changed

- **Auto-port selection.** When `PAGE2AI_BRIDGE_PORT` is not set, the bridge tries ports 3025 through 3032 in order instead of only 3025. The first free port wins. A second Page2AI server started while the first is running picks the next port; the extension (1.7.0 or later) scans the range and connects to all of them. Explicit `PAGE2AI_BRIDGE_PORT` still uses only that port (backward compat).
- The Claude Code plugin runs `page2ai-mcp@0.8.0`.

## 0.7.0 - 2026-11-02

Results an agent can act on without a person watching (BL-59 b, c, f; T200 measurements). The hosted endpoint's contract is unchanged.

### Added

- **Long pages come back in parts.** The local tool takes `max_length` (default 30,000 characters, about 8,000 tokens: under Claude Code's 10,000-token warning) and `start_index`. A part ends at a block boundary, never inside a code block or the frontmatter, and never right after a heading. The first part of a long page ends with a note naming the next `start_index` and a list of the page's sections as `start_index (length): heading`, so an agent can read the one section it needs. Later parts come from the text the first part was cut from, kept in the server's memory for 10 minutes after the last part was read: no new request to the site, no second tab in the user's browser through Agent Bridge, and offsets that do not move. A part asked for with `html` is cut from that HTML, which then becomes the kept copy. A page that fits in one part comes back exactly as before. Measured: Python's built-in types page, 285,604 characters in one result on 0.6.3, now comes as a 29,662-character first part with a 1,278-character list of sections.
- **Every dead end names the next step.** The error's first line stays as before; a second line says what to do: an HTTP 401/403 (npm, Stack Overflow, Medium and OpenAI refuse the server, T200) points to the page's HTML from a browser tool as `html` or to Agent Bridge, and says the same request will be refused again; 404 and 410 say there is no page there; 429 says to wait; 5xx to try later; a timeout names a larger `timeout_ms`; a PDF or other non-page type, the 10 MB cap and a redirect loop say so. A host name that does not resolve no longer reads only as an address-guard block. A successful result with no readable text (a page built by scripts, such as reddit) and a fetch that landed on a sign-in page carry a note with the same next steps; HTML with no text in it gets a note asking for the rendered DOM.
- **The bridge state is in the next step.** A server whose bridge could not start (its port held by another Page2AI server) says Agent Bridge is not available to it, and why; a bridge without `PAGE2AI_BRIDGE_KEY` says the key is needed.
- **Server `instructions`.** A 365-character text tells a client what the server is for: Claude Code reads it to decide when to look for the tool once tool search has deferred it.

### Changed

- `@page2ai/core` range raised to `^0.3.2`, so a warm npx cache picks up core 0.3.2 with this release.
- The Registry entry declares `PAGE2AI_BRIDGE_KEY` (optional, secret), and its website is the documentation page. `PAGE2AI_BRIDGE_PORT` and `PAGE2AI_BRIDGE_ORIGINS` stay undeclared on purpose: the extension connects to port 3025 only, and a client that shows declared variables as settings would invite a user to break the bridge.
- The Claude Code plugin runs `page2ai-mcp@0.7.0`, and its skill and README describe the parts, the list of sections and the next steps. They change only now, with the pin: 0.6.3 drops arguments it does not know, so a skill naming `start_index` while the plugin still ran 0.6.3 would have had agents read the first part again as the next one.
- PRIVACY.md and the README say what the server keeps: the Markdown of a long page, in memory only, until 10 minutes after its last part was read (at most 8 pages or 16 million characters).
- llms-install and the MCPB description no longer say the stores serve extension 1.5.1: the Chrome Web Store serves 1.6.0 since 2026-10-26, while Firefox Add-ons still serves 1.5.1.

## 0.6.3 - 2026-10-25

The bridge texts stop sending users of the store extension to a switch that is not in it yet (BL-58 gate 1(a), 1(c)).

### Fixed

- **Every bridge instruction now names extension 1.6.0.** The stores serve 1.5.1, which has no Agent Bridge switch and no key to copy, but the tool description told agents to "ask the user to turn on Agent Bridge", the startup log told them to copy the key from the popup, and each refusal note said the same. All of them now say 1.6.0 or later and what an older install means: if the popup has no Agent Bridge section, the extension must be updated first. `llms-install.md` says the same and no longer forbids the one environment variable the bridge needs.
- **The schema no longer claims the extension's own output settings apply through the bridge.** Since extension 1.6.0 the bridge stages the call's own `include_images` and `include_frontmatter`; both descriptions now say they apply on every path.

## 0.6.2 - 2026-10-24

How a version mismatch or a key problem reaches the agent, from the review of the update system (T179).

### Fixed

- **The agent learns why the browser did not serve its page.** When this server refused an extension's handshake (a newer or older bridge protocol, no `PAGE2AI_BRIDGE_KEY`, a key it does not hold, a proof that does not match), no extension was connected, so `page_to_markdown` fetched the page by itself and said nothing: a page behind a sign-in came back as the sign-in page, and the reason was only in the MCP client's log. For five minutes after such a refusal (an extension with the switch on retries every 30 seconds), each result now carries one line after the Markdown, `Fetched without the browser: the Page2AI extension tried to connect …`, saying what to ask the user: quit and reopen the MCP client (a name-only `npx -y page2ai-mcp` then starts the newest server), update the extension, or copy the key from the popup. A pairing that succeeds clears it. The line is built from this server's own words and numbers only: any local program can send a `hello`, and nothing from its message reaches the agent.

### Added

- **`--version`** prints the version and exits before anything listens: `npx -y page2ai-mcp --version` shows which server a name-only install runs today.

### Docs

- README and llms-install.md: quitting and reopening the MCP client is the update; a version named in the config stays; agents should not pin a version or wrap `@page2ai/core` in their own package for a task (a `^0.x` range admits patches only), and can pass a local file's text as `html`.

## 0.6.1 - 2026-10-24

Fixes from the review panel of 0.6.0.

### Fixed

- **A refused bridge connection is not read any more.** 0.6.0 kept reading a socket it had refused until the socket closed: each further `hello` wrote another refusal line into the MCP client's log, and a client that failed the proof could try again on the same socket (it still needed the key).
- **`PAGE2AI_BRIDGE_KEY="<key>"` is read.** 0.6.0 removed the quotes before the variable's name, so the value kept a quote and was refused. Also read now: spaces around `=`, a JSON pair `"PAGE2AI_BRIDGE_KEY": "<key>"`, `export PAGE2AI_BRIDGE_KEY=<key>`.
- **Firefox's stable origin form** (`moz-extension://` and 64 letters a-p, added in Firefox 150 for WebAuthn) may start the handshake too, so a later switch of extension pages to it does not shut Firefox out. The key still decides.

### Docs

- README: `PAGE2AI_BRIDGE_PORT` is for tests, since the extension connects to 3025 only; with several MCP clients the one started first holds the port, so each needs the key; a new key replaces the old one. SECURITY.md: what a local program can still do (keep the bridge from connecting, not read from it), and that the key does not encrypt.

### Tests

- `tests/bridge-fallback.test.ts` no longer reaches the machine's DNS, which failed it once in five runs.

## 0.6.0 - 2026-10-24

### Security

- **Agent Bridge pairs with a key (protocol `page2ai-bridge/2`).** Any local program could listen on port 3025 while no server ran, and the extension obeyed its `convert` with the user's signed-in browser; a program could also connect to the server under a forged `Origin`. The extension now makes a key, the user pastes it into `PAGE2AI_BRIDGE_KEY` (in the `.mcpb`: the *Agent Bridge key* setting), and on every connection both sides prove they know it with HMAC-SHA256 over two nonces and the port, the server first. Without a key the server connects no browser and says so in its log. A connection takes the single slot only after the proof; at most 4 wait in the handshake, 5 s each. Breaking: extensions speaking `page2ai-bridge/1` get `PROTOCOL_MISMATCH` (no released extension does).

### Changed

- **Firefox needs no origin setting.** Any `moz-extension://` origin may start the handshake and the key admits Page2AI; `PAGE2AI_BRIDGE_ORIGINS` remains for unpacked Chrome builds.
- The per-session token of `page2ai-bridge/1` is gone: the authenticated connection is the session.

## 0.5.4 - 2026-10-23

### Security

- **Agent Bridge keeps the SSRF guard.** The tool's description says private ranges, loopback and cloud metadata endpoints are blocked, and the server's own fetch blocks them; 0.5.0 to 0.5.3 sent such a URL to the extension, which opened it in the user's browser (`http://192.168.1.1/`, `http://169.254.169.254/…`, a name resolving to `10.x`). The server now checks the URL with the same guard, DNS included, before the browser opens it, and refuses a result whose page, after a redirect the browser followed, is at a blocked address. A name this server cannot resolve still goes to the browser, which may reach it through a proxy.

### Fixed

- **A blank bridge result, or one from a page that is not a web address, is refused** (`BAD_RESULT`) and answered by the server's fetch. 0.5.3 refused a missing `markdown` but returned `""` as the page, and Firefox reports a new tab's `about:blank` complete before the page loads.
- **The server exits when stdin closes even while a client is connected that never answers.** 0.5.3 waited for the WebSocket close handshake, up to 30 s; `scripts/stdin-exit.mjs` now connects such a client first, and the process ends at most 3 s after stdin closes.
- **No `provenance` line inside the text when frontmatter is off.** HTML that opens with `<hr>` renders as `---`, and 0.5.3 inserted the line into the page's text under `include_frontmatter: false`.

### Changed

- **A redirect on the same host is reported too**: a sign-in page at another path, or another port. An http-to-https upgrade, a trailing slash or a changed query is not.

## 0.5.3 - 2026-10-23

### Security

- **Agent Bridge no longer accepts every Firefox extension.** 0.5.0 to 0.5.2 accepted any `moz-extension://` origin, because Firefox gives each install a random one; any Firefox extension could then hold the bridge, read the URLs the agent asks for and write what the agent reads. A Firefox install is now accepted only by its exact origin listed in `PAGE2AI_BRIDGE_ORIGINS`, and the server's log names the variable when it refuses one.

### Fixed

- **The server exits when its client closes stdin.** Since 0.5.0 the bridge's listening socket kept the process running after that (0.5.2 was still running 6 s later), holding port 3025, so the client's next instance started without the bridge. CI now checks it (`scripts/stdin-exit.mjs`).
- **An empty `html` is an error.** With a `url`, `html: ""` fetched the URL instead and a blank `html` converted to an empty page; both now answer `Invalid input: html: empty`.
- **`url` must be http(s).** zod's `url()` accepted `javascript:`, `file:` and `data:` addresses; the fetch refused them, but as the base of `html` they resolved links and filled `source`.
- **Bridge failures are classified by their protocol code**, not by words in the message: only `TIMEOUT` ends the call without the server's own fetch. 0.5.2 matched "timed out", so a tab that failed to load was not retried by fetch.
- **A bridge result without Markdown** is refused (`BAD_RESULT`) and answered by the server's fetch instead of returning an empty text.

### Changed

- **Markdown made from caller-supplied HTML says so**: its frontmatter adds `provenance: "HTML supplied by the caller; the source URL was not fetched"`, so it does not pass for a fetch of `source`.
- **Through Agent Bridge, a redirect to another host is reported** in a second text block naming the page the browser ended on (a sign-in page, most often).
- PRIVACY.md describes Agent Bridge (pages open in the user's own browser; content stays on the machine and goes to the MCP client); SECURITY.md supports 0.5.x and states what the bridge's origin check does and does not stop.

### Hosted endpoint (remote 0.1.3)

- `html` with a `url` is refused instead of being dropped (the reviewed contract has no `html`, and parsing stripped it, so the caller got a fetch of `url`). The production smoke now also pins the whole `inputSchema` JSON, `title` and `annotations` as served on 2026-10-23.

## 0.5.2 - 2026-10-23

### Changed

- **`url` and `html` together**: the HTML is converted and the URL is its address, never fetched; relative links and image sources resolve against it, and it fills the frontmatter's `source`. Up to 0.5.1 the pair was refused, so links in HTML from a browser tool stayed relative.
- **The tool description is accurate again.** 0.5.0 dropped the sentences saying the server reads only the page (no Markdown copy of a docs page) and why tab groups are split, and said a connected extension converts every page; it now says when Agent Bridge is used and that a page the extension declines is fetched by the server. Through the bridge the extension's own output settings apply, and `include_images` / `include_frontmatter` say so.
- **The hosted endpoint keeps the tool contract reviewed for the ChatGPT plugin**: `pageToMarkdownHostedDefinition` and `pageToMarkdownHostedInputSchema` are the 0.4.1 definition (a URL only, no Agent Bridge, which a hosted server never reaches). 0.5.0 had changed what ChatGPT runs by changing the shared definition; a test now pins the hosted one.

### Fixed

- **A refusing extension no longer breaks `page_to_markdown`.** With the Agent Bridge connected, any extension error was returned as the tool's answer. Now a refusal (no site access, a sign-in page, a non-web URL) or a failed tab falls back to the server's own fetch, as with no extension, and the answer says why; a bridge timeout is still an error, so the caller's time is not spent twice.
- **A request no longer waits for its timeout when the extension disconnects**: it fails at once with `EXTENSION_DISCONNECTED`.

### Security

- **The bridge accepts Page2AI only**: its Chrome Web Store origin, any `moz-extension://` (Firefox gives each install a random UUID), and the exact origins in `PAGE2AI_BRIDGE_ORIGINS` (an unpacked build). Before, any installed extension could open the connection without a permission, read every URL the agent asked for and write what the agent read.

## 0.5.1 - 2026-10-22

### Fixed
- **Agent Bridge no longer crashes on `EADDRINUSE` when another MCP instance holds port 3025.**
  In 0.5.0 the bridge attached a `WebSocketServer` to the HTTP server before `listen()` was called;
  on a second `page2ai-mcp` instance (e.g. a user running the MCP in Claude Desktop and Cursor at
  once) the listen failed with `EADDRINUSE`, `ws` re-emitted the error on the WSS, and the process
  crashed with an unhandled `error` event. The server now binds the HTTP server first, attaches the
  WSS only on success, logs `bridge failed to start: ... (the server continues without it)`, and
  keeps serving stdio (fetch path). Regression test added.

### Changed
- **MCPB bundle excludes non-runtime files** (`src/`, `tests/`, `scripts/`, `remote/`, `wrapper/`,
  `.github/`, docs, config files) via a new `.mcpbignore`. The 0.5.0 bundle was 33.6 MB packed /
  115.8 MB unpacked / 3,874 files, because `remote/node_modules` and dev dependencies leaked in;
  the 0.5.1 bundle targets ~3.7 MB packed / ~13 MB unpacked / ~1,500 files, back in line with
  0.4.x. Build the bundle after `npm run build && npm prune --omit=dev`.

## 0.5.0 - 2026-10-22

### Added
- **Agent Bridge: localhost WebSocket server for the Page2AI browser extension.** When the
  user enables "Agent Bridge" in the extension popup, `page_to_markdown` routes through the
  user's real browser — cookies, JavaScript rendering and extension-quality extraction —
  instead of a cookieless fetch. The bridge binds `127.0.0.1:3025` (override with
  `PAGE2AI_BRIDGE_PORT`), validates the extension's `chrome-extension://` or
  `moz-extension://` Origin, and authenticates with a per-session 32-byte token. Protocol:
  `page2ai-bridge/1`. Skipped on serverless (Vercel, Lambda).
- **`html` input parameter** (closes #1): pass raw HTML directly instead of fetching a URL.
  Use it when you already have the page HTML from a browser tool; the server converts it
  locally via `htmlToMarkdown` from `@page2ai/core`. Provide either `url` or `html`, not
  both; when both are absent the tool returns an error.

### Changed
- **3-path routing for `page_to_markdown`:** (1) `html` parameter → local conversion,
  (2) bridge connected → extension, (3) `url` → fetch. When the extension is connected,
  a `url` request goes through the browser automatically; a `url` + `html` request is
  rejected. The fetch path is unchanged from 0.4.1.
- `ws` added as a production dependency (`^8.22.0`) for the bridge WebSocket server.
- Tool description updated to mention the bridge and the `html` parameter.
- MCPB manifest `long_description` updated to mention the bridge.

## 0.4.1 - 2026-10-20

### Fixed
- **`@page2ai/core` 0.3.1: layout tables convert as blocks, not as one table cell** (P2A-024), and
  the dependency range starts there (`^0.3.1`, was `^0.3.0`). An HTML e-mail or newsletter built
  from nested `<table role="presentation">` came out as one Markdown table cell on one line, its
  heading and paragraphs run together (the IronMemo letter, one 1,415-character cell holding its
  `<h1>` and 14 paragraphs). Such a table now converts as the blocks in its cells, in source order;
  a data table inside it stays a table. Images in a layout table keep the cell rule, so spacers and
  open-tracking pixels (empty alt) add nothing. The range moves for the reason given in 0.3.1: with
  a warm npx cache `page2ai-mcp` 0.4.0 still ran core 0.3.0.
- **`@page2ai/mcp` 0.4.0, P2A-023: the hosted endpoint clamps `timeout_ms`** to 20 s under the
  30 s Vercel function limit. A request with `timeout_ms` above 20 000 previously kept the
  connection alive past the function's hard limit and returned only keepalive comments.
- **SECURITY.md** no longer says the DNS-rebinding window is open (P2A-022). Core 0.3.0 closed it
  with DNS pinning; the published SECURITY.md of 0.4.0 still described it as a known limitation.
  Supported-versions table updated to 0.4.x.

## 0.4.0 - 2026-10-18

### Security
- **`@page2ai/core` 0.3.0: SSRF guard hardening (BL-22).** DNS pinning closes the rebinding
  window where `fetch()` could re-resolve a hostname to an internal address between the guard's
  check and the connect. Extended blocklists cover multicast, broadcast, TEST-NET, NAT64, 6to4,
  Teredo, documentation and discard IPv6 ranges. `undici` added as a transitive dependency through
  core (zero transitive deps of its own). Core engines raised from >=18.0 to >=18.17 (mcp stays
  >=20.0, unaffected).

## 0.3.2 - 2026-10-17

### Fixed
- **`@page2ai/core` 0.2.2: the review fix for 0.2.1's button rule** (P2A-019), and the dependency range starts there
  (`^0.2.2`, was `^0.2.1`). A page with thousands of sibling buttons converts in tens of milliseconds again (core
  0.2.1 took 1.0 to 5.7 s for 3,000 sibling buttons, measured on 2026-10-18), and the page text 0.2.1 left out
  comes back: an accordion's question with neither `aria-expanded` nor a heading (the session titles of a
  W3Schools-style accordion), a definition
  term, a question under `role="heading"`, a link written inside a button, and a command whose button is named «Copy
  command: <command>» (core CHANGELOG, 0.2.2). The range moves for the reason given under 0.3.1: measured again on
  2026-10-18, with core 0.2.2 out, an `npx` cache filled before it still ran `page2ai-mcp` 0.3.1 on core 0.2.1, and an
  empty cache ran core 0.2.2.
- README: the example output stays as captured on core 0.2.1: on 2026-10-18 core 0.2.2 converted that page byte for
  byte as 0.2.1 did, without the front matter.

## 0.3.1 - 2026-10-17

### Fixed
- **`@page2ai/core` 0.2.1: interface buttons no longer print as text** (P2A-019), and the dependency range starts
  there (`^0.2.1`, was `^0.2.0`). The header's «Copy page» with the glyph of its icon and the code-sample switcher
  («cURL …») of Mintlify, Vercel and Claude docs pages are gone from the tool's output; buttons that hold the page's
  own text stay (an accordion's question, a table column's name, a word of a sentence: core CHANGELOG, 0.2.1).
  The range moves because `npx` reuses a cached install while the server's own version stays the same: measured on
  2026-10-18 with an npx cache filled before core 0.2.1 came out, `npx -y page2ai-mcp` (0.3.0) still ran core
  0.2.0 after the release, and a cold cache ran 0.2.1.
- README: the example output is a new capture on core 0.2.1, without the buttons.

## 0.3.0 - 2026-10-17

### Changed (breaking)
- **`@page2ai/core` 0.2.0: the server reads only the page you name** (BL-49), and the dependency
  range starts there (`^0.2.0`, was `^0.1.13`). It no longer asks for `<url>.md` first, and its
  Accept header is the one Firefox sends when it opens a page, so Fumadocs, Mintlify, Vercel,
  Supabase, Cloudflare, Stripe and the Claude docs answer with the HTML page instead of their own
  Markdown copy, which can be older than the page. Measured live on 2026-10-17 with core 0.1.13
  (what 0.2.8 runs) against 0.2.0: on those seven platforms 0.2.8 returned the copy and 0.3.0
  converts the page, 1,301 to 57,887 characters, with every heading and code block of the copy
  except navigation lists and Cloudflare's JSON-LD (core CHANGELOG, 0.2.0). Content that Mintlify
  shows only to agents (`<Visibility for="agents">`) is gone, and what the page shows people is
  there, buttons inside the article included («Copy page», «cURL» on Mintlify, Vercel and the
  Claude docs).
- **Markdown sent for a page address is an error.** The request asks for HTML, so a server that
  still answers `text/markdown` picked its copy by something else (User-Agent, a cache). The tool
  returns `isError` with "Fetch failed: the server answered with Markdown ... for a page address",
  where 0.2.8 returned the copy as the page.
- `extractor_source` in the frontmatter is `markdown-response` for a Markdown or text file;
  `md-suffix` and `content-negotiation` no longer occur.

### Fixed
- **A Markdown or text file comes back as written.** A URL that names a `.md`, `.markdown`,
  `.mdown`, `.mkd`, `.mdx` or `.txt` file is returned as is whether the server sends
  `text/markdown`, `text/x-markdown`, `text/plain` or `application/octet-stream`. In 0.2.8 a
  `README.md` from raw.githubusercontent.com came out as one line from the middle of the file
  (3,468 of 11,408 characters, no heading), and an `llms.txt` lost its line breaks.
- **What the server says about itself matches the page-only fetch.** The tool description no
  longer says it tries `URL.md` first, and the MCPB manifest no longer says it requests a `.md`
  twin. PRIVACY.md said the server requests only the URLs you pass, while up to 0.2.8 it also
  requested `<url>.md`; it now says so, and its source links point at this repository and core
  instead of a directory of the extension's.
- README: the extension converts pages with its own pipeline, not `@page2ai/core` (BACKLOG
  BL-47), and the example output is a new capture on core 0.2.0.
- Lockfile: of what the server runs, only `@page2ai/core` moves (0.1.13 to 0.2.0);
  `@modelcontextprotocol/server` and `/core` stay 2.3.1, `zod` 4.5.4, `linkedom` 0.18.13.

## 0.2.8 - 2026-10-16

### Changed
- **`@page2ai/core` 0.1.13**, and the dependency range starts there (`^0.1.13`, was `^0.1.12`).
  What `page_to_markdown` returns changes on some pages (core CHANGELOG, 0.1.13):
  - a page streamed by React (Next.js App Router, Remix, Mintlify) returns its article instead
    of the `Loading...` fallback (Anthropic's extended-thinking docs gave 212 characters of
    `Loading...` for a 12,270-character article);
  - hidden text no longer reaches the agent through code, link names or a hidden `<main>`;
  - cells that span columns or rows no longer push later cells out from under their headers, a
    `<br>` in code breaks the line (every Docusaurus code block printed as one line), and an
    image in a table cell is written as its alt text;
  - `include_frontmatter: false` is honoured on docs sites that serve a `.md` twin or answer
    `text/markdown`; both paths added the frontmatter whatever the option said.
- Lockfile: of what the server runs, only `@page2ai/core` moves (0.1.12 to 0.1.13);
  `@modelcontextprotocol/server` and `/core` stay 2.3.1, `zod` 4.5.4, `linkedom` 0.18.13. The lock
  decides what the MCPB bundle carries. In the test tooling `source-map-js` moves from 1.2.1 to
  1.2.2 (GHSA-68fv-2mgg-jv7q, a denial of service through indexed source-map offsets; it came in
  through vitest, vite and postcss and was never in the published package).

### Fixed
- **What the server says about itself now matches what it does.** `server.json` (shown by the MCP
  Registry and the directories that copy it), the server's `serverInfo` and the hosted variant's said
  it converts "web pages or HTML": its one tool takes a URL. The tool description and the MCPB
  manifest said it "strips ads ... and cookie banners": it has no ad or cookie-banner filter; it keeps
  the page's main content and drops navigation, headers, footers and sidebars, which they now say. The
  manifest no longer says the server shares the browser extension's extraction core (the extension
  runs its own in-page pipeline), and the tool description now tells the model that a page behind a
  sign-in, or one rendered only by JavaScript, is out of this tool's reach.

## 0.2.7 - 2026-10-16

### Changed
- **`@page2ai/core` 0.1.12**, and the dependency range starts there (`^0.1.12`, was `^0.1.7`),
  so no install of this version resolves an older core. What `page_to_markdown` returns
  changes on most pages (core CHANGELOG, 0.1.12):
  - text sitting directly in a `<div>`, `<section>` or `<span>` is no longer dropped (on a
    server-rendered admin page 25 of 26 labels and values were missing while every heading
    and table survived);
  - code blocks, tables and paragraphs inside a list item stay in the item;
  - table cells keep their links, code and emphasis, and a table nested in a cell stays in
    that cell instead of repeating its rows in the outer table;
  - content under the `hidden` attribute is left out, except tab panels, hidden blocks
    holding code, `hidden="until-found"` sections and React streaming segments. Hidden text
    can carry instructions the person reading the page never sees; ordinary hidden content
    no longer reaches the agent, the kinds kept above still do.
- Lockfile: only `@page2ai/core` moves (0.1.11 to 0.1.12); `@modelcontextprotocol/server`
  and `/core` stay 2.3.1, `zod` 4.5.4. The lock decides what the MCPB bundle carries.

## 0.2.6 - 2026-10-11

### Added
- `serverInfo` carries `title` ("Page2AI"), `description` and `websiteUrl`, so clients that
  render server metadata show a name and a link instead of the bare package name.

### Changed
- **Releases are published through npm trusted publishing (OIDC)**, for `@page2ai/mcp` and
  for the `page2ai-mcp` wrapper alike. The publish workflow holds no npm token; the registry
  records GitHub Actions as the publisher, and the workflow fails when it records anyone else.
- Lockfile refreshed to what a fresh install already resolves: `@page2ai/core` 0.1.11 (was
  0.1.10; the 0.2.5 MCPB bundle carried 0.1.8), `@modelcontextprotocol/server` and
  `@modelcontextprotocol/core` 2.3.1 (was 2.0.0), `zod` 4.5.4. Dependency ranges are
  unchanged, so `npx` users get the same tree as before; the lock decides what the MCPB
  bundle carries, and the 0.2.6 bundle now matches it.
- README header leads with the LLM context use case (ChatGPT, Claude, Gemini); install notes
  added for Antigravity and the Claude Desktop one-click bundle.
- README restyled after a 10-reviewer documentation audit (2026-08-29): badges, quick start
  first, per-client install blocks for Claude Code / Claude Desktop / Cursor (deeplink) /
  VS Code / Codex CLI / Gemini CLI / Windsurf / Zed, and a verbatim output sample. Two
  long-standing README bugs fixed: the Windsurf config path (now
  `~/.codeium/windsurf/mcp_config.json`) and the Zed `context_servers` schema (flat
  `command`/`args`, the nested `command.path` form is legacy). Node.js 20+ requirement now
  stated up front. The "Zero external API calls" phrasing replaced with the accurate "the
  only network requests are to the URLs you pass it".
- MCPB `manifest.json` refreshed: version kept in step with `package.json`, node runtime
  `>=20`, description overclaim fixed, the real tool arguments documented.
- Personal email removed from README, `manifest.json` and `package.json` author metadata —
  same one-policy cleanup as the 0.2.4 Code of Conduct change; contact routes through the
  GitHub handle.

## 0.2.5 - 2026-08-29

### Fixed
- **The npx wrapper always ran the previous release.** `page2ai-mcp`'s dependency on
  `@page2ai/mcp` was exact-pinned during each release to the version published *before* it —
  wrapper 0.2.3 served 0.2.2, wrapper 0.2.4 served 0.2.3 — so `npx -y page2ai-mcp` reported
  and ran one version behind `npx -y @page2ai/mcp`. The pin is now a caret range, and the
  publish workflow fails when the wrapper's dependency is not `^<release version>`. Practical
  impact was small (0.2.3's own `@page2ai/core: ^0.1.4` resolved to 0.1.7 on fresh installs),
  but `serverInfo.version` over the wire was wrong for every wrapper user.

### Changed
- Releases now push `server.json` to the **MCP Registry** via `mcp-publisher` (GitHub OIDC),
  with a guard that `server.json` matches `package.json`. The registry had been stale at 0.1.1
  since July while npm moved to 0.2.4; 0.2.4 was published to it manually on 2026-08-29.
- npm descriptions (scoped and wrapper) no longer say "100% local" — the server fetches
  exactly the URLs you pass it. Now: processing is local and SSRF-guarded; no external APIs,
  no telemetry.

## 0.2.4 - 2026-08-17 *(entry backfilled 2026-08-29)*

### Changed
- `@page2ai/core` raised to `^0.1.7`; lockfile regenerated to match.
- Repository hygiene batch: full Contributor Covenant v2.1 (previous copy was truncated),
  CONTRIBUTING.md, SUPPORT.md, AGENTS.md, PR template with AI disclosure, CODEOWNERS, bug
  report form, .editorconfig, Dependabot version updates; SECURITY.md states the actual
  SSRF-guard coverage after core 0.1.6; Code of Conduct enforcement contact routed through
  the GitHub handle instead of a personal email.
- CI actions checkout/setup-node 5 → 7; dev deps vitest 3.2.7 → 4.1.10, @types/node 22 → 26.

## 0.2.3 - 2026-08-02 *(entry backfilled 2026-08-29)*

### Fixed
- MCPB manifest `author.url` now points at the GitHub profile — a stated requirement of the
  Anthropic desktop-extension submission form the manifest did not meet.

## 0.2.2 - 2026-08-02

### Fixed
- Requires `@page2ai/core` 0.1.4, which closes three holes an external review panel found in the
  0.1.2 content-root fix. None was found by testing; all three were predicted from the diff and
  then reproduced. The worst: pages with no `<main>` at all still hit the original bug, so a card
  grid inside `<div class="sl-main">` returned 32 characters for the whole page. Also: a page
  whose content is a form lost its article to an unrelated sidebar card, and a real post under a
  large related-posts rail was demoted in favour of the rail.

## 0.2.1 - 2026-08-02

### Fixed
- Pages built with a card grid lost almost all of their content. `@page2ai/core` chose the
  conversion root with the FIRST `<article>` in document order, and HTML5 allows that tag on any
  self-contained component, so a decorative card outranked the page. `docs.astro.build` returned
  208 characters of body where it now returns 3,494; `blog.cloudflare.com` returned 927 where it
  now returns 15,068. An `<article>` is now used only when it carries at least half its
  container's content text. Requires `@page2ai/core` 0.1.2.
- The server reported the wrong version over the wire. `SERVER_VERSION` was a hardcoded constant
  beside `package.json` and `manifest.json`, and it drifted on the first release after it was
  written. It is now read from `package.json`, with a fallback so a missing file can never stop
  the server from starting.

## [0.2.0] - 2026-07-29

Adopts MCP protocol revision **2026-07-28**, published 2026-07-28, one day after the
v2 TypeScript SDK packages landed on npm.

### Breaking

- **Node.js 20 or newer is required** (was 18). `@modelcontextprotocol/core` and
  `@modelcontextprotocol/server` both declare `engines.node: ">=20"`.
- `zod` moved from `^3.24.0` to `^4.2.0`. The v2 SDK's floor is `zod >= 4.2.0`; an
  older range installs cleanly and then fails at type-check or at the first
  `tools/list`, depending on which zod entry point is imported.

### Added

- Serves protocol revision `2026-07-28` alongside `2025-11-25`. A client that opens
  with `server/discover` and a `io.modelcontextprotocol/protocolVersion` claim in
  `_meta` gets the 2026 era; a client that opens with `initialize` gets the 2025 era,
  byte for byte as before. `serveStdio` owns the decision and pins one server
  instance per connection.
- `SIGINT` / `SIGTERM` handlers that close the connection through the
  `StdioServerHandle` returned by `serveStdio`.

### Changed

- Migrated from the monolithic `@modelcontextprotocol/sdk@^1.29.0` to
  `@modelcontextprotocol/server@^2.0.0`. This removes 90 transitive packages:
  117 production dependencies down to 26. The v1 package pulled the HTTP and OAuth
  server stack into every install, including stdio-only servers like this one.
- Server registration moved into a factory (`buildServer`) so the same tool
  registrations serve both eras.

### Fixed

- The version reported over the wire and on stderr was hardcoded to `0.1.0` while
  the package published as `0.1.2`. It now tracks the package version. This was
  visible to any client reading `serverInfo`.
- `server.json` declared `0.1.1` while npm carried `0.1.2`.

### Notes

- Wiring a `Server` directly to a `StdioServerTransport` serves only the 2025 era,
  no matter which SDK version is installed. Upgrading the dependency is not enough;
  the entry point has to change.

## [0.1.2] - 2026-07-27

- Packaging and metadata fixes.

## [0.1.0] - 2026-07-24

- First release: stdio MCP server exposing a single `page_to_markdown` tool backed
  by `@page2ai/core`. SSRF guard, 10 MB size cap, 15 s default timeout.
