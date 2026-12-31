// What happened when this server could not read a page, and why (BL-59 c; Anthropic Software
// Directory Policy 5.A: "helpful feedback rather than generic error messages"). Measured T200:
// npm, Stack Overflow, Medium and OpenAI answered HTTP 403 to the server on both the local and
// the hosted path, and the agent got only the status line, with nothing to tell it that the
// same request would be refused again. The status line stays the first line, as before (the
// hosted endpoint matches its start); the explanation follows it.
// 0.11.0 (BL-70, BL-74): every such text states facts - what happened, why, and on the local
// server what else this server can do - and gives no orders and names no other tool. Google's
// Connected Apps policy rules out results that «reference other tools or create new rules for
// when or how other tools should be used» or «return system instructions through app responses»;
// until 0.10.1 these ended «Read the page through a browser tool instead.» on the hosted endpoint.

// 0.16.0 (BL-100): no line invites a retry any more. A refusal that the same request meets again says so; a timeout
// or a server error states what happened and leaves the next step to the caller (a model that is told «trying again
// later may work» calls again at once, and the second call fails the same way). A robots.txt rule and a bot wall that
// answered 200 got no line at all before.
import { DEFAULT_MAX_PDF_BYTES, FetchProtectionError, PDF_MIN_NODE, RobotsTxtError, SsrfBlockedError } from '@page2ai/core';
import type { FetchProtectionCode } from '@page2ai/core';
import type { PdfState } from './pdf-settings.js';

// 0.13.0 (P2A-098): the local server reads PDFs (core's `pdf` option) and core refuses what it cannot read with a
// `pdf-` code; each code gets its own line here, chosen by the code, never by the message's wording. The hosted
// endpoint reads no PDFs and keeps its content-type line word for word.
const PDF_MIB = Math.round(DEFAULT_MAX_PDF_BYTES / (1024 * 1024));
const PDF_STEPS: Partial<Record<FetchProtectionCode, () => string>> = {
  'pdf-encrypted': () => 'The PDF is locked with a password that is needed to open it, and this server has no password ' +
    'to give, so the same request will be refused again.',
  'pdf-no-text': () => 'The PDF has no text layer (a scan, or pages of pictures), and this server reads only the text ' +
    'layer of a PDF, with no OCR, so the same request will get the same answer.',
  'pdf-broken': () => 'The PDF reader could not read this file: it may be damaged or incomplete, so the same request ' +
    'will fail again.',
  'pdf-page-range': () => 'Pages count from 1 up to the page count of the PDF, which the line above gives; `pages` ' +
    'outside that range names no page.',
  'pdf-timeout': () => 'Reading the PDF took longer than this server allows (20 s); a shorter `pages` range takes less time.',
  'pdf-memory': () => 'Reading the PDF needed more memory than this server allows; a shorter `pages` range needs less.',
  'pdf-not-pdf': () => 'The address said it serves a PDF, but the file is not one, so the same request will be refused again.',
  'pdf-too-large': () => `The PDF is larger than the ${PDF_MIB} MiB this server reads.`,
  'pdf-reader-missing': () => 'This server\'s PDF reader (unpdf 3.0.0) is not installed beside it, so it reads no PDFs; ' +
    'a fresh install of the server brings it.',
  'pdf-reader-version': () => 'This server reads PDFs with unpdf 3.0.0 only, and another version is installed beside ' +
    'it, so it reads no PDFs; a fresh install of the server brings 3.0.0.',
  'pdf-node-version': () => `This server runs on Node ${process.versions.node}, and reading PDFs needs Node ` +
    `${PDF_MIN_NODE} or later; web pages read on this Node as before.`,
};

export interface StepContext {
  /**
   * What else this server can do for a page it could not read, as whole sentences after a leading space
   * (the local server: `html`, Agent Bridge); empty on the hosted endpoint, which can do nothing more.
   */
  serverFact: string;
  timeoutMs: number;
  /** The local server takes a longer timeout_ms; the hosted endpoint clamps it. */
  local: boolean;
  /** The local server only: whether it reads PDFs, and if not, why (0.13.0). */
  pdf?: PdfState;
}

// core's wording: `HTTP 403 Forbidden, content-type=...`; a 3xx without Location is not a status answer.
const statusOf = (message: string): number | null => {
  const m = /\bHTTP (\d{3}) (?!redirect)/.exec(message);
  return m ? Number(m[1]) : null;
};

export const nextStepForError = (e: unknown, ctx: StepContext): string | null => {
  if (e instanceof Error && e.name === 'AbortError') {
    return ctx.local
      ? `The page did not finish loading in ${ctx.timeoutMs} ms; timeout_ms accepts up to 60000.`
      : 'The page did not finish loading in time.';
  }
  if (!(e instanceof FetchProtectionError) && !(e instanceof SsrfBlockedError)) return null;
  const msg = e.message;
  // core reports a name that does not resolve through its address guard, which reads like a
  // refusal; the agent is told it is a typo or a dead host, not a policy.
  if (/DNS resolution failed/.test(msg)) {
    return 'The host name does not resolve, so there is no page to fetch: the address may hold a typo, or the host no longer exists. The address guard is not refusing it.';
  }
  if (e instanceof SsrfBlockedError || /blocked by SSRF guard/.test(msg)) {
    return 'This tool never opens private, loopback or cloud metadata addresses, so it cannot read this one.';
  }
  // 0.16.0 (BL-100): a Disallow rule refuses the same request every time. A Crawl-delay wait and a robots.txt that
  // could not be read name in core's own line how long they last, so they get no line here; and none of them gets
  // the server's other routes, which would read like a way around the site's rule.
  if (e instanceof RobotsTxtError) {
    return e.refusal.kind === 'disallowed'
      ? 'This server reads and follows each site\'s robots.txt, so the same request will be refused again while the ' +
        'site keeps this rule.'
      : null;
  }
  // 0.11.1 (P2A-091): core 0.4.37 refuses two answers that are not the page and names them by code, with a
  // message that carries no status and no content-type, so nothing below would give them a step. docs.jina.ai
  // answers every client that is not a browser with a text labelled `X-Human-Access: not-intended` (a prompt
  // for the reading model) while a browser gets the page; the request is the same every time, and so is the answer.
  const code = e instanceof FetchProtectionError ? e.code : undefined;
  // 0.16.0 (BL-100): core names a bot wall by its code whatever its status. Read by status, one that answered 200 or
  // 202 got no line, and one that answered 503 was told it might work later.
  if (code === 'bot-wall') {
    return 'The site\'s bot protection answered in place of the page; it answers requests that do not come from a ' +
      `browser this way, so the same request will get the same answer.${ctx.serverFact}`;
  }
  if (code === 'ai-document') {
    return 'Some sites answer requests that do not come from a browser with a text written for AI clients in place ' +
      `of their page, so the same request will get the same text again.${ctx.serverFact}`;
  }
  if (code === 'markdown-copy') {
    return 'Some sites answer requests that do not come from a browser with a Markdown copy in place of their page, ' +
      `so the same request will get the same copy again.${ctx.serverFact}`;
  }
  const pdfStep = code ? PDF_STEPS[code] : undefined;
  if (pdfStep) return pdfStep();
  const status = statusOf(msg);
  if (status !== null && status >= 400) {
    if (status === 404 || status === 410) {
      return `There is no page at this address (HTTP ${status}): the address may hold a typo, or the page was moved ` +
        'or removed, and an immediate identical request is unlikely to help.';
    }
    if (status === 401) {
      return `The page needs a sign-in (HTTP 401), and this server sends no cookies or credentials, so the same request ` +
        `will be refused again.${ctx.serverFact}`;
    }
    if (status === 429) {
      return `The site is limiting requests (HTTP 429); a request made right away is likely to be refused again.${ctx.serverFact}`;
    }
    if (status >= 500) {
      return `The site answered with a server error (HTTP ${status}), which reports a fault on the site's side.` +
        (status === 503 ? ctx.serverFact : '');
    }
    return `The site refused the request (HTTP ${status}). Many sites refuse requests that do not come from a browser, ` +
      `so the same request will be refused again.${ctx.serverFact}`;
  }
  const type = /content-type "([^";]+)/.exec(msg);
  if (type) {
    const served = type[1]!.trim();
    // A local server that reads no PDFs says why: its switch, or what core found missing at start-up.
    if (ctx.local && ctx.pdf && !ctx.pdf.read && /^application\/(x-)?pdf$/i.test(served)) {
      return `This address serves ${served}, and this server reads no PDFs: ${ctx.pdf.why ?? 'PDF reading is off'}.`;
    }
    return `This address serves ${served}, not a web page: page_to_markdown reads HTML pages and text files only.`;
  }
  if (/exceeds \d+ bytes cap/.test(msg)) return 'The page is larger than the 10 MB this tool reads.';
  if (/more than \d+ redirects/.test(msg)) return 'The address redirects in a loop.';
  return null;
};

// A landing that looks like a sign-in page: its host or path, or its title. Used only when the
// page that came back is not the page asked for, so a URL that is itself a sign-in page is not
// reported as one the agent was sent to.
const SIGNIN_HOST = /^(login|signin|auth|accounts?|sso|id|identity)\./i;
const SIGNIN_PATH = /(^|\/)(log-?in|sign-?in|sign-?on|sso|auth|oauth2?|authorize|session)(\/|\.|$)/i;
const SIGNIN_TITLE = /\b(sign|log)[ -]?in\b/i;

export const looksLikeSignin = (url: string, title = ''): boolean => {
  if (SIGNIN_TITLE.test(title)) return true;
  try {
    const u = new URL(url);
    return SIGNIN_HOST.test(u.hostname) || SIGNIN_PATH.test(u.pathname);
  } catch {
    return false;
  }
};

/** What core writes when the walk found no text (a page built by scripts, or one it did not understand). */
export const NO_BODY_MARKER = '<!-- AI: page has no extractable body content -->';
