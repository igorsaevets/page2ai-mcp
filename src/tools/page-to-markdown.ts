// page_to_markdown tool: fetches a URL and returns clean Markdown for LLM context.
// Uses @page2ai/core under the hood — inherits SSRF protection, 10MB size cap,
// 15s AbortController timeout, the page-only fetch (no `.md` twin, a browser's
// Accept header; core 0.2.0, BL-49), and static tab discovery (emits
// `### Tab: {label}` sections for docs sites).

import { lookup } from 'node:dns/promises';
import {
  fetchAndConvert,
  htmlToMarkdown,
  assertSafeUrl,
  findIpBlockReason,
  SsrfBlockedError,
  FetchProtectionError,
  parsePdfPages,
} from '@page2ai/core';
import type { PdfState } from './pdf-settings.js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { BridgeServer } from '../bridge/server.js';
import { BridgeError } from '../bridge/protocol.js';
import {
  DEFAULT_MAX_LENGTH,
  KEEP_MINUTES,
  MAX_MAX_LENGTH,
  MIN_MAX_LENGTH,
  cutAt,
  keepPage,
  keptPage,
  pageList,
  querySections,
  sectionList,
  tableHeaderAt,
} from './paging.js';
import { NO_BODY_MARKER, looksLikeSignin, nextStepForError } from './next-steps.js';

const URL_TEXT =
  'Absolute HTTP or HTTPS URL of the web page to convert. Blocks private ranges, loopback, and cloud metadata endpoints. ' +
  'Given with `html`, it is not fetched: it names the page the HTML came from, and relative links resolve against it.';
const HTML_TEXT =
  'Raw HTML of the page to convert instead of fetching it, e.g. from a browser tool. ' +
  'Pass the page\'s `url` with it so relative links resolve. Either `url` or `html` is required.';
const BRIDGE_SETTINGS_TEXT = ' Applies on every path, including through Agent Bridge.';
const MAX_LENGTH_TEXT =
  'Return at most this many characters of the page\'s Markdown. A longer page comes back in parts: each part ' +
  'names the start_index of the next one, and the first part lists the page\'s sections with their start_index. ' +
  `Range: ${MIN_MAX_LENGTH}-${MAX_MAX_LENGTH}.`;
const START_INDEX_TEXT =
  'Character offset to read from: the start_index a part named for the next one, or a section\'s from the list ' +
  `on the first part. Later parts come from the text the first part was cut from, kept for ${KEEP_MINUTES} minutes.`;
// 0.16.0 (BL-107): until 0.15.0 this said «ranked by BM25», while querySections scores the sections with BM25, keeps
// the best-scoring ones that fit and returns them in page order (tests/query-sections.test.ts «returns sections in
// page order, not score order»).
const QUERY_TEXT =
  'A free-text query to filter the page by relevance. When given, the page\'s sections are scored against it with ' +
  'BM25 on this machine (no API call), and the best-scoring ones that fit in max_length come back in page order; ' +
  'the best one comes back even when it does not fit whole, as its part where the query matches best, with the ' +
  'start_index to read on from without query. The note lists the other matching sections, best first. When no ' +
  'section matches, or the page has no headings, the page comes back unfiltered, with a note. Ignores ' +
  'start_index. For the full page, omit this parameter.';
// core's own name for it is pdfPages (0.5.0); the tool says `pages` (P2A-098 part 2).
const PAGES_TEXT =
  'PDFs only: the pages to read, counting from 1: "4", "4-9", or "120-" for page 120 to the end. Without it a PDF ' +
  'is read from page 1 up to 500 pages or 2,000,000 characters, and a cut read names the pages it left. ' +
  'A web page ignores it.';

export const pageToMarkdownInputSchema = z.object({
  url: z.string().url().optional().describe(URL_TEXT),
  html: z.string().max(10_000_000).optional().describe(HTML_TEXT),
  query: z.string().max(1000).optional().describe(QUERY_TEXT),
  include_images: z.boolean().optional().default(true).describe(
    'Include image references (![alt](src)) in the output. Default: true.' + BRIDGE_SETTINGS_TEXT,
  ),
  include_frontmatter: z.boolean().optional().default(true).describe(
    'Prepend a YAML frontmatter block with title, source URL, capture timestamp, language, description, and canonical URL. Default: true.' + BRIDGE_SETTINGS_TEXT,
  ),
  timeout_ms: z.number().int().min(1000).max(60000).optional().default(15000).describe(
    'Abort the fetch after N milliseconds. Range: 1000-60000. Default: 15000.',
  ),
  // No zod default: the page size comes from the server that serves the tool (ServeOptions).
  max_length: z.number().int().min(MIN_MAX_LENGTH).max(MAX_MAX_LENGTH).optional().describe(
    `${MAX_LENGTH_TEXT} Default: ${DEFAULT_MAX_LENGTH}.`,
  ),
  start_index: z.number().int().min(0).optional().default(0).describe(`${START_INDEX_TEXT} Default: 0.`),
  pages: z.string().max(40).optional().describe(PAGES_TEXT),
  // BL-134 (T419): per-call tab filter. Only the bridge path (browser-rendered
  // pages) clicks tabs; the local html path has no DOM to mutate, so the same
  // parameters are accepted but ignored there.
  tabs_mode: z.enum(['preferred', 'active', 'all']).optional().describe(
    'How many code/language tabs to capture on a grouped tablist (Mintlify CodeGroup, Docusaurus Tabs, ' +
    'Headless UI Tab.Group…). "preferred" (default): one button per group, chosen by ' +
    '`tabs_preferred_languages`, plus every `tabs_include` entry; a footer names the skipped tabs and ' +
    'how to switch. "active": only the tab that is selected on page load. "all": every tab (the ' +
    'pre-T419 default; use it when the caller really wants 10 language copies).',
  ),
  tabs_preferred_languages: z.array(z.string().max(40)).max(10).optional().describe(
    'Ordered list of preferred language labels for `tabs_mode="preferred"`; the first one whose tab ' +
    'exists on the page wins. Default: ["python","typescript","javascript"]. Names match case- and ' +
    'punctuation-insensitive; "C#"/"csharp", "Node.js"/"nodejs", "cURL"/"curl" all refer to the ' +
    'same canonical tab.',
  ),
  tabs_include: z.array(z.string().max(40)).max(10).optional().describe(
    'Extra tab labels to ALSO capture alongside the preferred one (same matching rules). Use this to ' +
    'get Python AND C# in one call; ignored in "active"/"all" modes.',
  ),
}).refine((data) => data.url !== undefined || data.html !== undefined, {
  message: 'Provide `url`, `html`, or both.',
});

export type PageToMarkdownInput = z.infer<typeof pageToMarkdownInputSchema>;

// Alias to the MCP SDK type so the shape stays in sync with protocol changes.
export type PageToMarkdownResult = CallToolResult;

// What the local server's description says about PDFs (0.13.0, P2A-098), decided at start-up (pdf-settings.ts). The
// hosted definition below has no such sentence: the hosted endpoint reads no PDFs (DECISIONS T375).
export const pdfSentence = (pdf: PdfState): string => (pdf.read
  ? 'It also reads a PDF that carries a text layer (court opinions, government documents, papers): the text comes ' +
    'page by page, each page opening with a `<!-- page N -->` line, without layout, pictures or OCR; `pages` reads ' +
    'a page range, and the first part of a long PDF lists its pages. A scanned PDF, a password-protected one or one ' +
    'over 32 MiB is refused with the reason. '
  : `This server reads no PDFs (${pdf.why ?? 'PDF reading is off'}), so a PDF address is refused with that reason. `);

export const pageToMarkdownDefinition = {
  name: 'page_to_markdown',
  title: 'Convert Page to Markdown',
  description:
    'Fetch a web page URL and convert it to clean Markdown optimized for LLM context. ' +
    'Preserves headings, code blocks (with language hints), links, and tables; keeps the ' +
    'main content and drops navigation, headers, footers, and sidebars. ' +
    'It fetches without cookies and runs no page scripts, so a page behind a sign-in or one ' +
    'rendered only by JavaScript comes back as its login page or with no content. For those, ' +
    'pass the page HTML you already have from a browser tool as `html` (with its `url`, relative ' +
    'links resolve and nothing is fetched), or ask the user to turn on Agent Bridge in the ' +
    'Page2AI browser extension 1.6.0 or later (if its popup has no Agent Bridge switch, ' +
    'that install is an older store version and the extension must be updated first): ' +
    'while it is connected, `url` pages open in the user\'s own ' +
    'browser with its cookies and scripts, and a page the extension declines is fetched by the ' +
    'server, with a note saying why. ' +
    'It requests only the URL given, as a browser opens a page, so docs sites return the page ' +
    'itself, not a Markdown copy of it; a URL that names a Markdown or text file (such as a raw ' +
    'GitHub README.md) comes back as written. ' +
    pdfSentence({ read: true }) +
    'A long page comes back in parts (`max_length`, `start_index`), the first part listing the page\'s ' +
    'sections; pass `query` to get only the sections that match a question, in page order (BM25 scoring ' +
    'on this machine, no API call). ' +
    'A page the server cannot read comes back with a note saying why, and what else this server can do. ' +
    'Discovers tab groups statically and emits each panel as a `### Tab: {label}` section ' +
    'instead of concatenating (prevents Python+TypeScript examples merging into one broken block). ' +
    'Zero external API calls: pages are parsed locally (linkedom) or in the user\'s browser.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      url: {
        type: 'string' as const,
        format: 'uri',
        description: URL_TEXT,
      },
      html: {
        type: 'string' as const,
        maxLength: 10_000_000,
        description: HTML_TEXT,
      },
      query: {
        type: 'string' as const,
        maxLength: 1000,
        description: QUERY_TEXT,
      },
      include_images: {
        type: 'boolean' as const,
        default: true,
        description: 'Include image references (![alt](src)) in the output.' + BRIDGE_SETTINGS_TEXT,
      },
      include_frontmatter: {
        type: 'boolean' as const,
        default: true,
        description:
          'Prepend a YAML frontmatter block with title, source URL, capture timestamp, language, description, and canonical URL.' +
          BRIDGE_SETTINGS_TEXT,
      },
      timeout_ms: {
        type: 'integer' as const,
        minimum: 1000,
        maximum: 60000,
        default: 15000,
        description: 'Abort the fetch after N milliseconds. Range: 1000-60000.',
      },
      max_length: {
        type: 'integer' as const,
        minimum: MIN_MAX_LENGTH,
        maximum: MAX_MAX_LENGTH,
        default: DEFAULT_MAX_LENGTH,
        description: MAX_LENGTH_TEXT,
      },
      start_index: {
        type: 'integer' as const,
        minimum: 0,
        default: 0,
        description: START_INDEX_TEXT,
      },
      pages: {
        type: 'string' as const,
        maxLength: 40,
        description: PAGES_TEXT,
      },
      tabs_mode: {
        type: 'string' as const,
        enum: ['preferred', 'active', 'all'],
        description:
          'How many code/language tabs to capture on a grouped tablist (Mintlify CodeGroup, ' +
          'Docusaurus Tabs, Headless UI Tab.Group…). "preferred" (default) returns one button per ' +
          'group plus a footer naming the others; "active" returns the selected tab only; "all" ' +
          'captures every tab (the pre-T419 default).',
      },
      tabs_preferred_languages: {
        type: 'array' as const,
        items: { type: 'string' as const, maxLength: 40 },
        maxItems: 10,
        description:
          'Ordered preference list for tabs_mode="preferred". Default: ["python","typescript","javascript"]. ' +
          'Matching is case- and punctuation-insensitive ("C#"/"csharp", "Node.js"/"nodejs", "cURL"/"curl").',
      },
      tabs_include: {
        type: 'array' as const,
        items: { type: 'string' as const, maxLength: 40 },
        maxItems: 10,
        description:
          'Extra tab labels to capture alongside the preferred one; same matching rules. Ignored in "active"/"all" modes.',
      },
    },
    additionalProperties: false,
  },
  // `title` here as well as at the top level: the Claude directory's connector checklist flags a
  // tool whose annotations carry no title (claude.com/docs/connectors/building/submission, 2026-11-22).
  annotations: {
    title: 'Convert Page to Markdown',
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: false,   // the fetched page may change between calls
    destructiveHint: false,
  },
};

/** The local definition as this server states it: the PDF sentence follows the state found at start-up. */
export const pageToMarkdownDefinitionFor = (pdf: PdfState): typeof pageToMarkdownDefinition => ({
  ...pageToMarkdownDefinition,
  description: pageToMarkdownDefinition.description.replace(pdfSentence({ read: true }), pdfSentence(pdf)),
});

// The hosted endpoint (remote/) serves the contract for directory-reviewed plugins
// (ChatGPT approved 2026-09-11). OpenAI rescans the live server and, after its automated
// checks, replaces a reviewed tool definition with the changed one. The hosted contract
// exposes url + query (BM25 search) but not html, max_length, start_index or Agent Bridge
// (which a hosted server can never reach). tests/hosted-contract.test.ts pins the schema.
export const pageToMarkdownHostedInputSchema = z.object({
  url: z.string().url().describe(
    'Absolute HTTP or HTTPS URL of the web page to convert. Blocks private ranges, loopback, and cloud metadata endpoints.',
  ),
  query: z.string().max(1000).optional().describe(
    'A free-text query to filter the page by relevance. When given, only the sections whose text ' +
    'matches the query come back, in page order; when none matches, the whole page comes back with a ' +
    'note. For the full page, omit this parameter.',
  ),
  include_images: z.boolean().optional().default(true).describe(
    'Include image references (![alt](src)) in the output. Default: true.',
  ),
  include_frontmatter: z.boolean().optional().default(true).describe(
    'Prepend a YAML frontmatter block with title, source URL, capture timestamp, language, description, and canonical URL. Default: true.',
  ),
  timeout_ms: z.number().int().min(1000).max(60000).optional().default(15000).describe(
    'Abort the fetch after N milliseconds. Range: 1000-60000. Default: 15000.',
  ),
});

export const pageToMarkdownHostedDefinition = {
  name: pageToMarkdownDefinition.name,
  title: pageToMarkdownDefinition.title,
  description:
    'Fetch a web page URL and convert it to clean Markdown optimized for LLM context. ' +
    'Preserves headings, code blocks (with language hints), links, and tables; keeps the ' +
    'main content and drops navigation, headers, footers, and sidebars. ' +
    // The sign-in sentence states what comes back and no longer names another tool to use: the
    // Claude directory asks for descriptions with no instructions about other tools (review
    // criteria, «Avoid prompt-injection patterns»; 2026-11-22). remote/api/mcp.ts applies the same
    // change to the copy it imports from the published package until a release carries this one.
    'It fetches without cookies and runs no page scripts, so a page behind a sign-in or one ' +
    'rendered only by JavaScript comes back as its login page or with no content. ' +
    'It requests only the URL given, as a browser opens a page, so docs sites return the page ' +
    'itself, not a Markdown copy of it; a URL that names a Markdown or text file (such as a raw ' +
    'GitHub README.md) comes back as written. ' +
    'Discovers tab groups statically and emits each panel as a `### Tab: {label}` section ' +
    'instead of concatenating (prevents Python+TypeScript examples merging into one broken block). ' +
    'Pass `query` to search a page by relevance: only the matching sections come back, in page order. ' +
    'Zero external API calls — parses locally via linkedom.',
  annotations: pageToMarkdownDefinition.annotations,
};

// Wraps a plain-text error into an MCP tool result with isError:true so the
// LLM sees the error message instead of a JSON-RPC failure.
const errorResult = (message: string): PageToMarkdownResult => ({
  isError: true,
  content: [{ type: 'text' as const, text: message }],
});

let bridgeRef: BridgeServer | null = null;
// Why a local server has no bridge (another server holds its port): the agent is told that,
// instead of being sent to a switch that cannot help this server.
let bridgeUnavailable: string | null = null;

export const setBridge = (bridge: BridgeServer | null, unavailable: string | null = null): void => {
  bridgeRef = bridge;
  bridgeUnavailable = bridge ? null : unavailable;
};

// What the local stdio server adds to the shared handler (src/index.ts passes it): a page size
// for a call that names none, and next steps that name `html` and Agent Bridge. The hosted
// endpoint (remote/) calls the handler without it: its contract has no `max_length`,
// `start_index` or `html` and no bridge; it keeps whole pages (query mode returns all
// matching sections), and next steps name what the local server can do.
export interface ServeOptions {
  defaultMaxLength?: number;
  local?: boolean;
  /** The local server only (0.13.0): whether it reads PDFs. The hosted endpoint passes none and reads none. */
  pdf?: PdfState;
  /** read_pages_with_code's reads only (0.15.0): a query's sections and a later part open with the page's
   *  frontmatter block too, so a program gets the title and meta whatever it reads. Direct calls pass none. */
  metaEveryPart?: boolean;
}

export const LOCAL_SERVE: ServeOptions = { defaultMaxLength: DEFAULT_MAX_LENGTH, local: true, pdf: { read: true } };

// core's option is named pdfPages; this tool's input is `pages`, so core's own text says `pages` here too.
const toolWords = (s: string): string => s.replace(/\bpdfPages\b/g, 'pages');

export const handlePageToMarkdown = async (
  rawInput: unknown,
  serve: ServeOptions = {},
): Promise<PageToMarkdownResult> => {
  let input: PageToMarkdownInput;
  try {
    input = pageToMarkdownInputSchema.parse(rawInput);
  } catch (e) {
    // zod 4 renamed ZodError.errors to .issues; v2 of the MCP SDK requires zod >= 4.2.
    const msg = e instanceof z.ZodError
      ? e.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
      : String(e);
    return errorResult(`Invalid input: ${msg}`);
  }

  // zod's url() takes any scheme (javascript:, file:, data:). The fetch would refuse
  // them, but as the base of `html` one would resolve links and fill `source` unchecked.
  if (input.url !== undefined && !/^https?:$/.test(new URL(input.url).protocol)) {
    return errorResult('Invalid input: url: only http:// and https:// addresses are accepted');
  }

  // `pages` is checked by core's own parser before anything is fetched; a web page ignores it.
  const readPdf = serve.local === true && serve.pdf?.read === true;
  if (input.pages !== undefined) {
    try {
      parsePdfPages(input.pages);
    } catch (e) {
      return errorResult(`Invalid input: pages: ${toolWords(e instanceof Error ? e.message : String(e))}`);
    }
  }

  const parts: Parts = {
    maxLength: input.max_length ?? serve.defaultMaxLength,
    start: input.query ? 0 : input.start_index,
    key: input.url === undefined
      ? null
      : JSON.stringify([input.url, input.include_images, input.include_frontmatter, input.pages ?? null]),
    again: input.url === undefined ? 'html' : input.html === undefined ? 'url' : 'url+html',
    query: input.query?.trim() || undefined,
    metaEveryPart: serve.metaEveryPart === true && input.include_frontmatter === true,
  };

  // A later part of a long page comes from the text its first part was cut from (paging.ts).
  // HTML given with the call is converted instead: it is what the caller has now, and the
  // kept copy of the same url may come from a fetch or from other HTML.
  if (parts.start > 0 && parts.key && input.html === undefined) {
    const kept = keptPage(parts.key);
    if (kept !== undefined) return partOf(kept, [], parts);
  }

  // --- Path 1: raw HTML provided → convert locally via htmlToMarkdown (mcp#1) ---
  // A `url` given with it is the page's address, never fetched: relative links resolve
  // against it and it fills the frontmatter's `source`. An empty `html` is an error, not
  // a reason to fetch `url` instead: the caller chose the HTML route (0.5.2 fetched on "").
  if (input.html !== undefined) {
    if (input.html.trim() === '') {
      return errorResult('Invalid input: html: empty. Send the page\'s HTML, or leave html out to fetch url.');
    }
    try {
      const result = htmlToMarkdown(input.html, {
        baseUrl: input.url,
        includeImages: input.include_images,
        includeFrontmatter: input.include_frontmatter,
      });
      // Only a frontmatter block can carry the line: without one, a page that opens
      // with <hr> starts with `---` too, and 0.5.3 put the line into its text.
      const markdown = input.include_frontmatter ? markSuppliedHtml(result.markdown) : result.markdown;
      // HTML with no text in it is most often a page's source before its scripts ran.
      const notes = markdown.includes(NO_BODY_MARKER)
        ? ['No readable text came out of this HTML: it may be the page\'s source before its scripts filled it in; ' +
            'the text is in the rendered page\'s HTML (its DOM, as document.documentElement.outerHTML gives it).']
        : [];
      return partOf(markdown, notes, parts);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return errorResult(`HTML conversion failed: ${msg}`);
    }
  }

  // url is guaranteed present here by the schema refinement (url || html required).
  const url = input.url!;

  // --- Path 2: extension bridge connected → route through the user's browser ---
  // A refusal (no site access, a sensitive or non-web URL) or a failed tab falls
  // through to the server's own fetch, as if no extension were connected, with a
  // note saying why; a timeout does not, since the fetch would spend the caller's
  // time a second time. The protocol's code decides, never the message's wording
  // (0.5.2 matched /timed out/, so a tab-load failure worded so was not retried).
  let bridgeNote: string | null = null;
  // 0.13.0: an address whose path ends in .pdf is read by this server's PDF reader, not in the browser: the
  // extension (1.7.11) reads no PDFs (BL-79). A PDF at another address still goes to the browser, as before.
  const pdfByName = readPdf && /\.pdf$/i.test(new URL(url).pathname);
  if (pdfByName && bridgeRef?.isConnected()) {
    bridgeNote = 'Fetched without the browser: the Page2AI extension reads no PDFs, and this server reads their text layer.';
  } else if (bridgeRef?.isConnected()) {
    const blocked = await bridgeBlock(url);
    if (blocked) return errorResult(`URL blocked by SSRF guard: ${blocked.message}`);
    try {
      const result = await bridgeRef.convert({
        url,
        includeImages: input.include_images,
        includeFrontmatter: input.include_frontmatter,
        timeoutMs: input.timeout_ms,
        // BL-134 (T419): forward the tab-filter knobs to the extension. The
        // extension ignores unknown fields when it is an older build, so a
        // stale 1.7.x still answers (with its own all-tabs behaviour).
        tabsMode: input.tabs_mode,
        tabsPreferredLanguages: input.tabs_preferred_languages,
        tabsInclude: input.tabs_include,
      });
      // The browser follows redirects before anyone sees them: a page it ended on at a
      // blocked address is not handed to the agent.
      const landedBlock = await bridgeBlock(result.url);
      if (landedBlock) {
        return errorResult(`URL blocked by SSRF guard: the page redirected to ${result.url}. ${landedBlock.message}`);
      }
      // A redirect (a sign-in page, most often) is still a success for the browser;
      // the agent is told which page it got.
      const notes = pageOf(result.url) !== pageOf(url)
        ? [`Opened in the browser, the page redirected to ${result.url}; the Markdown is of that page.` +
            (looksLikeSignin(result.url, result.title)
              ? ' It looks like a sign-in page, so that browser is probably not signed in to the site.'
              : '')]
        : [];
      if (parts.start > 0) notes.push(REFETCHED);
      return partOf(result.markdown, notes, parts);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof BridgeError && e.code === 'TIMEOUT') return errorResult(`Bridge conversion failed: ${msg}`);
      process.stderr.write(`[page2ai-mcp] bridge: ${msg}; fetching without the browser\n`);
      bridgeNote = `Fetched without the browser: the Page2AI extension answered ${msg}`;
    }
  } else {
    // A handshake this server refused leaves no connection: the note is the agent's only
    // sign that the browser was meant to serve this page, and of what the user must fix.
    bridgeNote = bridgeRef?.refusalNote() ?? null;
  }

  // --- Path 3: fetch + linkedom (current behavior) ---
  try {
    const result = await fetchAndConvert(url, {
      timeoutMs: input.timeout_ms,
      includeImages: input.include_images,
      includeFrontmatter: input.include_frontmatter,
      // 0.13.0 (P2A-098): the local server reads PDFs unless PAGE2AI_PDF=off or core cannot on this Node.
      ...(readPdf ? { pdf: true, ...(input.pages !== undefined ? { pdfPages: input.pages } : {}) } : {}),
    });
    const notes: string[] = [];
    if (result.source === 'pdf' && result.pdf) {
      // A PDF has no headings to list: its first part lists its pages instead (paging.ts pageList).
      parts.pdf = true;
      const cut = result.pdf.truncated;
      if (cut) {
        result.markdown = result.markdown.replace(
          /^(\[pages? [^\]\n]* not read: [^\]\n]*; pass )pdfPages( "[^"\n]*" to read (?:it|them)\])$/m,
          '$1pages$2',
        );
        notes.push(`This PDF has ${result.pdf.pages} pages and pages ${cut.next} were not read: ${toolWords(cut.reason)}. ` +
          `Calling page_to_markdown again with the same url and pages "${cut.next}" reads them.`);
      }
    } else if (input.pages !== undefined) {
      notes.push(readPdf
        ? '`pages` applies to PDFs only, and this address served a web page, so it was not used.'
        : `\`pages\` was not used: this server reads no PDFs (${serve.pdf?.why ?? 'PDF reading is off'}).`);
    }
    // core's baseUrl is the address the fetch ended on. Core 0.5.3 and earlier gave the page's <base href> there
    // instead, which this check took for a redirect that never happened (P2A-105); 0.5.4 keeps the two apart, as a
    // browser does (document.URL against document.baseURI), so the range is ^0.5.4.
    // A redirect is always reported: the agent needs to know which page it got, whether or
    // not the landing is a sign-in page (the bridge path has done this since 0.5.3).
    // core 0.4.35 marks a sign-in wall itself (`signIn`, P2A-115): a redirect to a sign-in address, a
    // password form with little else served at the address asked for, or a sign-in title over no text.
    // Its sentence is passed on as is and replaces this server's own guess about the same page; core
    // logs the page as not read (reason `sign-in-wall`), so the note and the log agree.
    const signIn = result.signIn;
    const landed = result.baseUrl ?? '';
    const redirected = landed !== '' && pageOf(landed) !== pageOf(url);
    if (signIn) {
      if (redirected && signIn.via !== 'redirect') {
        notes.push(`The page redirected to ${landed}; the Markdown is of that page.`);
      }
      notes.push(`${signIn.note} ${NO_SESSION}${serverFact(serve)}`);
    } else if (redirected) {
      if (looksLikeSignin(landed, result.title)) {
        notes.push(`The request was redirected to ${landed}, which looks like a sign-in page: ` +
          `the page needs the user's session. ${NO_SESSION}${serverFact(serve)}`);
      } else {
        notes.push(`The page redirected to ${landed}; the Markdown is of that page.`);
      }
    }
    if (!signIn && result.markdown.includes(NO_BODY_MARKER)) {
      notes.push('No readable text came out of this page: it is probably built by scripts in the browser, ' +
        `or it needs a sign-in; this server runs no page scripts and sends no cookies.${serverFact(serve)}`);
    }
    if (bridgeNote) notes.push(bridgeNote);
    if (parts.start > 0) notes.push(REFETCHED);
    return partOf(result.markdown, notes, parts);
  } catch (e: unknown) {
    const step = nextStepForError(e, {
      serverFact: serverFact(serve),
      timeoutMs: input.timeout_ms,
      local: serve.local === true,
      ...(serve.local === true && serve.pdf ? { pdf: serve.pdf } : {}),
    });
    if (e instanceof SsrfBlockedError) {
      return fetchError(`URL blocked by SSRF guard: ${e.message}`, step, bridgeNote);
    }
    if (e instanceof FetchProtectionError) {
      const message = e.code?.startsWith('pdf-') ? toolWords(e.message) : e.message;
      return fetchError(`Fetch failed: ${message}`, step, bridgeNote);
    }
    if (e instanceof Error && e.name === 'AbortError') {
      return fetchError(`Fetch timed out after ${input.timeout_ms}ms: ${url}`, step, bridgeNote);
    }
    const msg = e instanceof Error ? e.message : String(e);
    return fetchError(`Unexpected error: ${msg}`, step, bridgeNote);
  }
};

// A fetch error names its next step and, after a bridge refusal, the refusal too, so the
// agent can tell the user what to change in the extension.
const fetchError = (message: string, step: string | null, bridgeNote: string | null): PageToMarkdownResult =>
  errorResult([message, step, bridgeNote].filter((line) => line).join('\n'));

// Why a page that needs the user's session comes back without it: a fact about this server, on both endpoints.
const NO_SESSION = 'This server sends no cookies or credentials.';

// What else this server can do for a page it could not read, as facts after a leading space (BL-70: no orders,
// no other tool named). The hosted endpoint has no `html` and no bridge, so it adds nothing.
const serverFact = (serve: ServeOptions): string => {
  if (!serve.local) return '';
  const html = ' This server also converts a page\'s HTML passed as `html` together with its `url`';
  if (!bridgeRef) {
    return `${html}.${bridgeUnavailable ? ` Agent Bridge is not available to this server: ${bridgeUnavailable}.` : ''}`;
  }
  // A connected extension has already declined this page; the note after this one says why.
  if (bridgeRef.isConnected()) return `${html}.`;
  const key = bridgeRef.hasKey() ? '' : ', and with the key its popup shows set as PAGE2AI_BRIDGE_KEY for this server';
  return `${html}; with Agent Bridge on in the Page2AI browser extension (1.6.0 or later)${key}, it opens pages ` +
    'in the user\'s own browser.';
};

const REFETCHED =
  `The earlier parts' text was no longer kept (${KEEP_MINUTES} minutes after the last part read), so this part comes ` +
  'from a new copy of the page: if the page changed, it may not continue the previous part exactly.';

interface Parts {
  /** None: the whole page (the hosted endpoint). */
  maxLength: number | undefined;
  start: number;
  /** Where the page's text is kept between parts: the url and the options that shape the text. */
  key: string | null;
  /** What the next call must carry. */
  again: 'url' | 'url+html' | 'html';
  /** BM25 query: when set, only matching sections are returned. */
  query?: string;
  /** The text is a PDF's (core's `source: 'pdf'`): the first part lists its pages, not its headings. */
  pdf?: boolean;
  /** ServeOptions.metaEveryPart, with the frontmatter asked for. */
  metaEveryPart?: boolean;
}

// The page's frontmatter block (core's `---` lines and the blank line after them), or '' when the text has none.
const frontmatterOf = (text: string): string => {
  if (!text.startsWith('---\n')) return '';
  const end = text.indexOf('\n---\n', 3);
  return end < 0 ? '' : `${text.slice(0, end + 5)}\n`;
};

const withNotes = (text: string, notes: string[]): PageToMarkdownResult => ({
  content: [text, ...notes].map((t) => ({ type: 'text' as const, text: t })),
});

// One part of the page and its notes. A page that fits in one part comes back as before 0.7.0,
// with no word about parts.
const partOf = (text: string, notes: string[], parts: Parts): PageToMarkdownResult => {
  // Query mode: return only sections matching the query, chosen by BM25 score and returned in page order.
  // When max_length is unset (hosted endpoint), return all matching sections.
  if (parts.query) {
    const ranked = querySections(text, parts.query, parts.maxLength ?? text.length);
    if (ranked) {
      // The note names offsets to read on from without query (P2A-110): they point into this copy of the page.
      if (parts.key && (ranked.cut.length > 0 || ranked.left.length > 0)) keepPage(parts.key, text);
      const meta = parts.metaEveryPart ? frontmatterOf(text) : '';
      return withNotes(meta + ranked.body, [...notes, ranked.note]);
    }
    // No sections matched or no headings on the page: fall through to normal paging
    // with a note, so the agent still gets the page content.
    notes = [...notes, parts.pdf
      ? `A PDF has no headings for query "${parts.query}" to rank, so the PDF comes back without filtering; a long one lists its pages on its first part.`
      : `No sections matched the query "${parts.query}". Returning the page without filtering.`];
  }

  const { maxLength, start } = parts;
  if (start > 0 && start >= text.length) {
    return errorResult(`Invalid input: start_index: ${start} is past the end of the page, which has ${text.length} characters.`);
  }
  const end = maxLength === undefined ? text.length : cutAt(text, start, maxLength);
  if (start === 0 && end === text.length) return withNotes(text, notes);
  if (parts.key && end < text.length) keepPage(parts.key, text);
  const header = start > 0 ? tableHeaderAt(text, start) : null;
  const meta = parts.metaEveryPart && start > 0 ? frontmatterOf(text) : '';
  const part = meta + (header ? header + text.slice(start, end) : text.slice(start, end));
  return withNotes(part, [...notes, partNote(text, start, end, parts.again, parts.pdf === true)]);
};

const partNote = (text: string, start: number, end: number, again: Parts['again'], pdf = false): string => {
  const total = text.length;
  if (end >= total) return `Characters ${start}-${total} of ${total}: the end of the page.`;
  if (start > 0) return `Characters ${start}-${end} of ${total}. Next part: start_index ${end}.`;
  const how = again === 'html'
    ? `call page_to_markdown again with the same html and options and start_index ${end}`
    : `call page_to_markdown again with the same url and options and start_index ${end}` +
      (again === 'url+html'
        ? `, without html: the text is kept for ${KEEP_MINUTES} minutes (after that, send the html again)`
        : `; the text is kept for ${KEEP_MINUTES} minutes, so every part comes from this same copy`);
  const pages = pdf ? pageList(text) : null;
  if (pages) {
    return `This is the start of a long PDF: characters 0-${end} of ${total}. For the next part, ${how}. ` +
      'To read some pages only, pass their start_index, and their length as max_length.\n' + pages;
  }
  return `This is the start of a long page: characters 0-${end} of ${total}. For the next part, ${how}. ` +
    'To read one section only, pass its start_index, and its length as max_length.\n' + sectionList(text);
};

// The page a URL names, to tell a redirect from the same page: host, port and path,
// without an http-to-https upgrade, a trailing slash, the query or the fragment. 0.5.3
// compared hosts only, so a same-host sign-in page (`/doc` to `/login`) went unnoted.
const pageOf = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/\.$/, '').toLowerCase()}:${u.port}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
};

// The tool promises to block private, loopback and metadata addresses, and the server's
// own fetch does; through the bridge the browser must not open them for the agent either
// (0.5.0-0.5.3 sent them to the extension). A name this server cannot resolve still goes
// to the browser, which may reach it through a proxy: only an address the guard names is
// refused. A browser resolving a name differently (DNS rebinding) is not covered.
const bridgeBlock = async (url: string): Promise<SsrfBlockedError | null> => {
  let host: string;
  try {
    host = assertSafeUrl(url).hostname;
  } catch (e) {
    return e instanceof SsrfBlockedError ? e : new SsrfBlockedError(String(e), url);
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return null;
  }
  for (const { address } of addresses) {
    const reason = findIpBlockReason(address);
    if (reason) return new SsrfBlockedError(`hostname "${host}" resolves to blocked address ${address} (${reason})`, url);
  }
  return null;
};

// Markdown made from the caller's HTML names `url` as its source without having fetched
// it, so the frontmatter says where the content came from: a copy saved beside fetched
// pages must not pass for one (any caller can pair any HTML with any URL).
const PROVENANCE_LINE = 'provenance: "HTML supplied by the caller; the source URL was not fetched"';

export const markSuppliedHtml = (markdown: string): string => {
  if (!markdown.startsWith('---\n')) return markdown;
  const end = markdown.indexOf('\n---', 4);
  if (end < 0) return markdown;
  return `${markdown.slice(0, end)}\n${PROVENANCE_LINE}${markdown.slice(end)}`;
};
