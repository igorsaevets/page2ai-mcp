#!/usr/bin/env node
// @page2ai/mcp — MCP server entry point.
// Runs as a stdio subprocess spawned by Claude Desktop, Cursor, Windsurf, Zed.
// Registers a single tool `page_to_markdown` that converts URLs to Markdown
// via @page2ai/core (SSRF-guarded, 10MB size cap, 15s timeout by default).
//
// Protocol: serves BOTH the 2025-11-25 and 2026-07-28 revisions. `serveStdio`
// owns the era decision per connection: the opening exchange selects it, one
// instance from the factory is pinned for the connection's lifetime. Clients on
// older SDKs still send `initialize` and are served exactly as before; clients
// that probe with `server/discover` get the 2026-07-28 era. Wiring a `Server`
// straight to a `StdioServerTransport` — as this file did through v0.1.2 —
// serves only the 2025 era no matter which SDK version is installed.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Server } from '@modelcontextprotocol/server';
import { LOCAL_SERVE, handlePageToMarkdown, pageToMarkdownDefinitionFor, setBridge } from './tools/page-to-markdown.js';
import { PDF_SWITCH_ENV, pdfStateAtStart } from './tools/pdf-settings.js';
import {
  CODE_SWITCH_ENV,
  CODE_TOOL_NAME,
  codeToolOn,
  handleReadPagesWithCode,
  readPagesWithCodeDefinition,
} from './tools/code-mode.js';
import { BridgeServer } from './bridge/server.js';
import { DEFAULT_BRIDGE_PORT, BRIDGE_PORT_RANGE } from './bridge/protocol.js';
import { BRIDGE_KEY_ENV, parseBridgeKeys } from './bridge/keys.js';
import { BRIDGE_OFF_REASON, BRIDGE_SWITCH_ENV, parseBridgeSettings } from './bridge/settings.js';

const SERVER_NAME = 'page2ai-mcp';

// Read the version from package.json instead of restating it here.
//
// This used to be `const SERVER_VERSION = '0.2.0'`, a third source of truth beside
// package.json and manifest.json, kept in sync by remembering to. It drifted on the very next
// release: 0.2.1 shipped while the running server still introduced itself over the wire as
// 0.2.0, so a client asking what it was talking to got the wrong answer and nothing failed.
//
// Wrapped because a version string is not worth crashing a server over: if the layout ever
// changes and the file is not where dist/index.js expects it, an unknown version is a far
// better outcome than a server that will not start.
const SERVER_VERSION = ((): string => {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.0.0-unknown';
  } catch {
    return '0.0.0-unknown';
  }
})();

// Claude Code reads server instructions to decide when to look for a server's tools once tool
// search has deferred them, and cuts them at 4,096 characters (code.claude.com/docs/en/mcp,
// «Tool search for MCP server authors», read 2026-10-31). Every session that connects the
// server pays for them, so they stay short: what the tool is for, and when to reach for it.
// Log to stderr — stdio transport uses stdout for JSON-RPC frames, so anything
// written to stderr is safe (Claude Desktop logs it to the debug console).
const log = (msg: string): void => {
  process.stderr.write(`[${SERVER_NAME}] ${msg}\n`);
};

// PDFs (0.13.0, P2A-098 part 2): read unless PAGE2AI_PDF=off, and only where core can (Node 22.13.0+, unpdf 3.0.0).
// Decided once here; the description, the instructions and the refusals all say the same.
const pdfStart = pdfStateAtStart(process.env);
for (const problem of pdfStart.problems) log(problem);
const PDF_STATE = pdfStart.state;
log(PDF_STATE.read
  ? `PDFs: read (text layer, in a worker thread); ${PDF_SWITCH_ENV}=off turns this off`
  : `PDFs: not read: ${PDF_STATE.why}`);
const LOCAL = { ...LOCAL_SERVE, pdf: PDF_STATE };
const TOOL_DEFINITION = pageToMarkdownDefinitionFor(PDF_STATE);

// read_pages_with_code (0.15.0): listed unless PAGE2AI_CODE=off. Its reads go through the same handler with the same
// options as a direct call, except the page size: a program gets the whole page unless it passes max_length.
const CODE_ON = codeToolOn(process.env);
log(CODE_ON
  ? `${CODE_TOOL_NAME}: on (programs read pages in a QuickJS sandbox); ${CODE_SWITCH_ENV}=off hides it`
  : `${CODE_TOOL_NAME}: off (${CODE_SWITCH_ENV}=off)`);
// A program's read: the whole page unless it passes max_length, and the frontmatter on every part, a query's
// sections included, so page2ai.read gives the title and meta whatever the program reads.
const { defaultMaxLength: _pageSize, ...LOCAL_REST } = LOCAL;
const CODE_READ = { ...LOCAL_REST, metaEveryPart: true };
const readForCode = (args: Record<string, unknown>) => handlePageToMarkdown(args, CODE_READ);

const INSTRUCTIONS =
  'Page2AI reads web pages as clean Markdown. Use page_to_markdown when a task needs the text of a web ' +
  `page (documentation, an article, a README, a reference page)${PDF_STATE.read ? ' or of a PDF with a text layer' : ''}, ` +
  'or Markdown from HTML you already have, e.g. from a browser tool. A long page comes back in parts with a list of ' +
  'its sections to jump to; when a site refuses the server, the result says why.' +
  (CODE_ON
    ? ` When a task needs two or more pages, or a few facts from a long one, ${CODE_TOOL_NAME} runs a short ` +
      'JavaScript program that reads them with page2ai.read() and returns only what the program returns.'
    : '');

// Called once per connection by serveStdio, after the era is known. Registration
// is identical for both eras — the SDK adapts the wire format underneath.
const buildServer = (): Server => {
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: 'Page2AI',
      description:
        'Convert any webpage URL to clean Markdown for ChatGPT, Claude, and Gemini ' +
        'context. Preserves code blocks with language hints, tables, and reading structure. ' +
        'Zero telemetry, MIT-licensed.',
      websiteUrl: 'https://github.com/igorsaevets/page2ai-mcp',
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: INSTRUCTIONS,
    },
  );

  server.setRequestHandler('tools/list', async () => ({
    tools: CODE_ON ? [TOOL_DEFINITION, readPagesWithCodeDefinition] : [TOOL_DEFINITION],
  }));

  server.setRequestHandler('tools/call', async (request) => {
    const toolName = request.params.name;
    const toolArgs = request.params.arguments ?? {};
    if (toolName === 'page_to_markdown') {
      return handlePageToMarkdown(toolArgs, LOCAL);
    }
    if (toolName === CODE_TOOL_NAME && CODE_ON) {
      return handleReadPagesWithCode(toolArgs, readForCode);
    }
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `Unknown tool: ${toolName}` }],
    };
  });

  return server;
};

// `npx -y page2ai-mcp --version` prints the version and exits, before anything listens:
// the one way for a user or an agent to see which server a name-only install runs today.
if (process.argv.slice(2).includes('--version')) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

const handle = serveStdio(buildServer, {
  // 'serve' is the default and is stated here on purpose: rejecting the 2025
  // era would break every client still on an older SDK, which is most of them.
  legacy: 'serve',
  onerror: (err) => log(`transport error: ${err.message}`),
});

// --- Agent Bridge: localhost WS for the Page2AI browser extension ---
// Starts only in local mode (not on Vercel/serverless) and not with PAGE2AI_BRIDGE=off. The extension connects
// when the user enables "Agent Bridge" in its popup and this server holds the key
// the popup shows. When connected, page_to_markdown routes through the user's browser.
const isServerless = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
let bridge: BridgeServer | null = null;
// PAGE2AI_BRIDGE=off and PAGE2AI_BRIDGE_PORT (src/bridge/settings.ts); a value it does not understand is logged
// by name, never by value.
const bridgeSettings = isServerless ? null : parseBridgeSettings(process.env);
for (const problem of bridgeSettings?.problems ?? []) log(problem);

if (bridgeSettings?.off) {
  // P2A-087: without this, every local server took a port of 3025-3032 whether or not its client would ever
  // use the bridge. Off means no listener on any port; the agent's results say why there is no bridge.
  const keySet = parseBridgeKeys(process.env[BRIDGE_KEY_ENV]).keys.length > 0;
  log(`bridge off (${BRIDGE_SWITCH_ENV}=off): this server opens no port, so the Page2AI extension cannot reach it ` +
    `and the server fetches every page itself${keySet ? `; ${BRIDGE_KEY_ENV} is set and not used` : ''}`);
  setBridge(null, BRIDGE_OFF_REASON);
} else if (bridgeSettings) {
  const explicitPort = bridgeSettings.port;
  // An unpacked or self-built Chrome extension has its own ID: list its exact
  // origin(s), comma-separated, e.g. PAGE2AI_BRIDGE_ORIGINS=chrome-extension://<id>.
  const extraOrigins = (process.env.PAGE2AI_BRIDGE_ORIGINS ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  // The key(s) the extension shows in its popup; without one the bridge refuses every browser.
  const { keys, problems } = parseBridgeKeys(process.env[BRIDGE_KEY_ENV]);
  for (const problem of problems) log(`${BRIDGE_KEY_ENV}: ${problem}; ignored`);

  const makeBridge = (port: number): BridgeServer =>
    new BridgeServer({ port, serverVersion: SERVER_VERSION, log, extraOrigins, keys });

  if (explicitPort !== null) {
    // User pinned a specific port — use it or fail.
    bridge = makeBridge(explicitPort);
    setBridge(bridge);
    bridge.start().then(
      () => log(`bridge ready on ws://127.0.0.1:${explicitPort}`),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        log(`bridge failed to start: ${msg} (the server continues without it)`);
        bridge = null;
        setBridge(null, (err as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE'
          ? `port ${explicitPort} is held by another program`
          : `it failed to start (${msg})`);
      },
    );
  } else {
    // Try ports in order: the first free port wins. Multiple MCP clients
    // (Claude Desktop, Cursor, claude -p) each get their own port; the
    // extension scans the range and connects to all of them.
    (async () => {
      const lastPort = DEFAULT_BRIDGE_PORT + BRIDGE_PORT_RANGE - 1;
      for (let port = DEFAULT_BRIDGE_PORT; port <= lastPort; port++) {
        const candidate = makeBridge(port);
        try {
          await candidate.start();
          bridge = candidate;
          setBridge(bridge);
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
            log(`bridge: port ${port} in use, trying next`);
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          log(`bridge failed to start: ${msg} (the server continues without it)`);
          setBridge(null, `it failed to start (${msg})`);
          return;
        }
      }
      log(`bridge: all ports ${DEFAULT_BRIDGE_PORT}-${lastPort} in use (the server continues without it)`);
      setBridge(null, `all bridge ports (${DEFAULT_BRIDGE_PORT}-${lastPort}) are held by other programs`);
    })();
  }
}

log(`server ${SERVER_VERSION} ready on stdio (tools: page_to_markdown)`);

let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, closing`);
  // Whatever still holds the event loop after this (a close that never completes),
  // the process ends: its client has gone.
  setTimeout(() => process.exit(0), 3000).unref();
  const bridgeStop = bridge ? bridge.stop() : Promise.resolve();
  Promise.all([handle.close(), bridgeStop]).then(
    () => process.exit(0),
    (err: unknown) => {
      log(`close failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// A client ends a stdio session by closing stdin (the MCP spec's first shutdown step).
// The bridge's listening socket would keep this process alive after that, holding the
// port against the client's next instance: 0.5.0-0.5.2 were still running 6 s later.
process.stdin.once('end', () => shutdown('stdin closed'));
process.stdin.once('close', () => shutdown('stdin closed'));
