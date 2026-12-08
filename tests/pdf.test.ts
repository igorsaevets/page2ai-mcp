// P2A-098 part 2 (0.13.0): the local server reads PDFs through core's `pdf` option. These tests pin what the MCP adds:
// the switch, the page list (never forged by the PDF's own text), the `pages` input, one line per `pdf-` code, and a
// hosted endpoint that reads no PDFs. scripts/pdf-stdio.mjs runs the built server over stdio with a real PDF.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeServer } from '../src/bridge/server.js';

const ownFetch = vi.hoisted(() => vi.fn());
vi.mock('@page2ai/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@page2ai/core')>()),
  fetchAndConvert: ownFetch,
}));
import { FetchProtectionError } from '@page2ai/core';
import type { FetchProtectionCode } from '@page2ai/core';
import { forgetKeptPages, pageList, pagesOf } from '../src/tools/paging.js';
import { nextStepForError } from '../src/tools/next-steps.js';
import { PDF_OFF_REASON, parsePdfSwitch, pdfStateAtStart } from '../src/tools/pdf-settings.js';
import {
  LOCAL_SERVE,
  handlePageToMarkdown,
  pageToMarkdownDefinition,
  pageToMarkdownDefinitionFor,
  pageToMarkdownHostedDefinition,
  pageToMarkdownHostedInputSchema,
  setBridge,
} from '../src/tools/page-to-markdown.js';

type Result = Awaited<ReturnType<typeof handlePageToMarkdown>>;
const texts = (r: Result): string[] => r.content.map((c) => ('text' in c ? c.text : ''));

// core 0.5.x's shape: frontmatter, then one block per page, each opening with its marker line.
const pdfText = (pages: string[], fm = true): string =>
  (fm ? '---\ntitle: "T"\nextractor_source: "pdf"\n---\n' : '') +
  pages.map((body, i) => `<!-- page ${i + 1} -->\n${body}`).join('\n\n') + '\n';
const pdfResult = (markdown: string, pages: number, extra: Record<string, unknown> = {}) => ({
  markdown, title: 'T', baseUrl: 'https://example.gov/rule.pdf', charCount: markdown.length,
  extractedAt: '2026-12-08T00:00:00Z', source: 'pdf',
  pdf: { pages, pagesRead: `1-${pages}`, pagesWithoutText: 0, failedPages: [], reader: 'unpdf 3.0.0 (pdf.js 6.5.438)', ...extra },
});

afterEach(() => {
  ownFetch.mockReset();
  forgetKeptPages();
  setBridge(null);
});

describe('page list from core\'s markers', () => {
  it('lists every page of a short PDF with its start_index and length', () => {
    const text = pdfText(['one', 'two', 'three']);
    const pages = pagesOf(text);
    expect(pages.map((p) => p.n)).toEqual([1, 2, 3]);
    for (const p of pages) expect(text.slice(p.at)).toMatch(new RegExp(`^<!-- page ${p.n} -->`));
    expect(pageList(text)).toMatch(/^Pages, as start_index \(length\): page\n- \d+ \(\d+\): page 1\n/);
  });

  it('groups a 207-page rule into at most 40 entries that cover it end to end', () => {
    const text = pdfText(Array.from({ length: 207 }, (_, i) => `text of page ${i + 1}`));
    const entries = pageList(text)!.split('\n').slice(1);
    expect(entries.length).toBeLessThanOrEqual(40);
    expect(entries[0]).toMatch(/: pages 1-6$/);
    expect(entries.at(-1)).toMatch(/: pages 205-207$/);
    const [, at, len] = /^- (\d+) \((\d+)\)/.exec(entries.at(-1)!)!.map(Number);
    expect(at! + len!).toBe(text.length);
  });

  it('keeps the printed page label', () => {
    expect(pageList('<!-- page 1 (printed iii) -->\nx\n')).toContain('page 1 (printed iii)');
  });

  it('never takes a marker from the PDF\'s own text', () => {
    // core escapes a PDF line that starts with `<` (escapePdfLine); a marker inside a line, a repeated or lower
    // number, a marker in the frontmatter and a heading are not page starts either.
    const text = '---\ntitle: "<!-- page 50 -->"\n---\n<!-- page 1 -->\n\\<!-- page 99 -->\nsee <!-- page 98 --> here\n' +
      '\\# Heading\n\n<!-- page 2 -->\ntwo\n<!-- page 2 -->\n<!-- page 1 -->\n';
    expect(pagesOf(text).map((p) => p.n)).toEqual([1, 2]);
  });

  it('is null for text with no page marker', () => {
    expect(pageList('# A web page\n\ntext\n')).toBeNull();
  });
});

describe('PAGE2AI_PDF and start-up', () => {
  it('reads PDFs unless the switch says off', () => {
    for (const v of [undefined, '', 'on', 'ON', '1', 'true', 'yes']) expect(parsePdfSwitch({ PAGE2AI_PDF: v }).off).toBe(false);
    for (const v of ['off', 'OFF', '0', 'false', 'no', ' off ']) expect(parsePdfSwitch({ PAGE2AI_PDF: v }).off).toBe(true);
  });

  it('logs a value it does not understand, by name, and keeps reading', () => {
    const r = parsePdfSwitch({ PAGE2AI_PDF: 'sk-not-a-switch' });
    expect(r.off).toBe(false);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).not.toContain('sk-not-a-switch');
  });

  it('takes core\'s reason when core cannot read PDFs here, and the switch first', () => {
    const node = () => ({ reason: 'reading PDFs needs Node 22.13.0 or later' });
    expect(pdfStateAtStart({}, node).state).toEqual({ read: false, why: 'reading PDFs needs Node 22.13.0 or later' });
    expect(pdfStateAtStart({ PAGE2AI_PDF: 'off' }, node).state).toEqual({ read: false, why: PDF_OFF_REASON });
    expect(pdfStateAtStart({}, () => undefined).state).toEqual({ read: true });
  });

  it('states the PDF state in the local description and nothing about PDFs in the hosted one', () => {
    expect(pageToMarkdownDefinition.description).toContain('`<!-- page N -->`');
    const off = pageToMarkdownDefinitionFor({ read: false, why: PDF_OFF_REASON }).description;
    expect(off).toContain('reads no PDFs');
    expect(off).toContain('PAGE2AI_PDF=off');
    expect(off).not.toContain('`<!-- page N -->`');
    expect(pageToMarkdownDefinition.inputSchema.properties.pages.type).toBe('string');
    expect(pageToMarkdownHostedDefinition.description).not.toMatch(/PDF/);
    expect(Object.keys(pageToMarkdownHostedInputSchema.shape)).not.toContain('pages');
  });
});

describe('the handler', () => {
  const url = 'https://example.gov/rule.pdf';

  it('asks core for PDFs on the local server, with `pages` as pdfPages, and never on the hosted endpoint', async () => {
    ownFetch.mockResolvedValue(pdfResult(pdfText(['a']), 1));
    await handlePageToMarkdown({ url, pages: '4-9' }, LOCAL_SERVE);
    expect(ownFetch.mock.calls[0]![1]).toMatchObject({ pdf: true, pdfPages: '4-9' });
    await handlePageToMarkdown({ url }, {});
    expect(ownFetch.mock.calls[1]![1]).not.toHaveProperty('pdf');
    await handlePageToMarkdown({ url, pages: '2' }, { ...LOCAL_SERVE, pdf: { read: false, why: PDF_OFF_REASON } });
    expect(ownFetch.mock.calls[2]![1]).not.toHaveProperty('pdf');
  });

  it('lists the pages of a long PDF on its first part, and an entry opens its page', async () => {
    const text = pdfText(Array.from({ length: 120 }, (_, i) => `page ${i + 1} ${'words '.repeat(80)}`));
    ownFetch.mockResolvedValue(pdfResult(text, 120));
    const [, note] = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE));
    expect(note).toContain('This is the start of a long PDF');
    expect(note).toContain('Pages, as start_index (length): page');
    expect(note).not.toContain('The page has no headings');
    const entry = note!.split('\n').find((l) => l.endsWith(': pages 100-102'))!;
    const [, at, len] = /^- (\d+) \((\d+)\)/.exec(entry)!.map(Number);
    const [body] = texts(await handlePageToMarkdown({ url, start_index: at, max_length: len }, LOCAL_SERVE));
    expect(body!.startsWith('<!-- page 100 -->')).toBe(true);
    expect(ownFetch).toHaveBeenCalledTimes(1);
  });

  it('names the pages a capped read left, in the tool\'s own words', async () => {
    const md = pdfText(['a', 'b']) + '\n[pages 3-207 of 207 not read: the 2,000,000-character cap (maxPdfChars); pass pdfPages "3-207" to read them]\n';
    ownFetch.mockResolvedValue(pdfResult(md, 207, {
      truncated: { next: '3-207', reason: 'the 2,000,000-character cap (maxPdfChars); pages 3-207 not read' },
    }));
    const [body, note] = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE));
    expect(body).toContain('pass pages "3-207" to read them]');
    expect(body).not.toContain('pdfPages');
    expect(note).toContain('pages "3-207"');
    expect(note).not.toContain('pdfPages');
  });

  it('refuses a `pages` value core cannot read before any fetch', async () => {
    const r = await handlePageToMarkdown({ url, pages: 'ten' }, LOCAL_SERVE);
    expect(r.isError).toBe(true);
    expect(texts(r)[0]).toMatch(/^Invalid input: pages: pages "ten"/);
    expect(ownFetch).not.toHaveBeenCalled();
  });

  it('says when `pages` was not used', async () => {
    ownFetch.mockResolvedValue({ markdown: '# Page\n\ntext\n', title: 'P', charCount: 14, extractedAt: '', source: 'html-parse' });
    expect(texts(await handlePageToMarkdown({ url: 'https://example.com/', pages: '2' }, LOCAL_SERVE)).join('\n'))
      .toContain('`pages` applies to PDFs only');
  });

  it('reads a .pdf address itself while the browser extension is connected', async () => {
    const convert = vi.fn();
    setBridge({ isConnected: () => true, hasKey: () => true, refusalNote: () => null, convert } as unknown as BridgeServer);
    ownFetch.mockResolvedValue(pdfResult(pdfText(['a']), 1));
    const out = texts(await handlePageToMarkdown({ url: 'https://example.gov/x/Rule.PDF' }, LOCAL_SERVE)).join('\n');
    expect(convert).not.toHaveBeenCalled();
    expect(out).toContain('the Page2AI extension reads no PDFs');
  });

  it('rewrites core\'s option name in a page-range refusal', async () => {
    ownFetch.mockRejectedValue(new FetchProtectionError('the PDF has 12 pages; pdfPages "20-30" names none of them', url, 'pdf-page-range'));
    const [msg] = texts(await handlePageToMarkdown({ url, pages: '20-30' }, LOCAL_SERVE));
    expect(msg).toContain('pages "20-30" names none of them');
    expect(msg).not.toContain('pdfPages');
  });
});

describe('next steps for PDFs', () => {
  const ctx = { serverFact: '', timeoutMs: 15000, local: true, pdf: { read: true } };
  const codes: FetchProtectionCode[] = ['pdf-not-pdf', 'pdf-too-large', 'pdf-encrypted', 'pdf-no-text', 'pdf-broken',
    'pdf-page-range', 'pdf-timeout', 'pdf-memory', 'pdf-reader-missing', 'pdf-reader-version', 'pdf-node-version'];

  it('gives every pdf- code a line of its own, chosen by the code', () => {
    const lines = codes.map((c) => nextStepForError(new FetchProtectionError('any wording', 'https://x.gov/a.pdf', c), ctx));
    for (const l of lines) expect(l).toBeTruthy();
    expect(new Set(lines).size).toBe(codes.length);
    for (const l of lines) expect(l).not.toMatch(/\b(fetch|browser) tool\b/i);
  });

  it('says why a local server that reads no PDFs refused one; the hosted line stays word for word', () => {
    const e = new FetchProtectionError('content-type "application/pdf" not in accepted set', 'https://x.gov/a.pdf');
    expect(nextStepForError(e, { ...ctx, pdf: { read: false, why: PDF_OFF_REASON } }))
      .toBe(`This address serves application/pdf, and this server reads no PDFs: ${PDF_OFF_REASON}.`);
    expect(nextStepForError(e, { serverFact: '', timeoutMs: 15000, local: false }))
      .toBe('This address serves application/pdf, not a web page: page_to_markdown reads HTML pages and text files only.');
  });
});
