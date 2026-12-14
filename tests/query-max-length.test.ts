import { beforeEach, describe, expect, it } from 'vitest';
import { handlePageToMarkdown, LOCAL_SERVE } from '../src/tools/page-to-markdown.js';
import { forgetKeptPages, querySections } from '../src/tools/paging.js';

// P2A-110 (filed 2026-11-30): with `query`, max_length was no limit. The best-ranked section came back
// whole: 1,232 characters for max_length 300 on the bug's synthetic page, 89,981 for 3,000 on a real page (one
// section of 88,514), and 3,372 for 3,000 on code.claude.com/docs/en/mcp (T391). A part now keeps to max_length:
// a section longer than that comes back as its part where the query matches best, and the result says where to
// read on and which matching sections it left out.

type Result = Awaited<ReturnType<typeof handlePageToMarkdown>>;
const texts = (r: Result): string[] => r.content.map((c) => ('text' in c ? c.text : ''));

const PHRASE = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu ';
// The bug entry's repro, verbatim.
const listingHtml =
  '<html><head><title>T</title></head><body><main><h1>Listing</h1><p>' + PHRASE.repeat(12) + 'omega.</p><p>' +
  PHRASE.repeat(6) + 'omega.</p></main></body></html>';

// The real page's shape: a long list in one section, the entry the query names deep inside it.
const decisionsHtml = (() => {
  const items = Array.from({ length: 120 }, (_, i) => i === 90
    ? '<li>Matter of Zebra Holdings, Vol. 25, No. 777 (2011)</li>'
    : `<li>Matter of Name${i}, Vol. 25, No. ${i + 1} (2010)</li>`);
  return '<html><head><title>Decisions</title></head><body><main><h1>Precedent decisions</h1><ul>' +
    items.join('') + '</ul><h2>Holdings in brief</h2><p>Holdings are summarised elsewhere.</p>' +
    '<h2>Contact</h2><p>Write to the clerk.</p></main></body></html>';
})();

// .invalid never resolves: a call that missed the kept copy would fail here instead of fetching.
const DECISIONS_URL = 'https://docs.example.invalid/decisions';

const docPage =
  '# API Reference\n\nOverview of the API.\n\n' +
  '## Authentication\n\nUse an API key in the Authorization header.\n\n' +
  '## Rate Limiting\n\nThe API allows 100 requests per minute per key.\n\n' +
  '## Pagination\n\nResults are paginated. Use `page` and `per_page` query parameters.\n\n' +
  '## Error Handling\n\nErrors return a JSON object with `error` and `message` fields.\n\n' +
  '## Webhooks\n\nConfigure webhooks to receive events. POST payloads include a signature header.\n';

beforeEach(() => forgetKeptPages());

describe('query mode keeps to max_length (P2A-110)', () => {
  it('the bug repro: at most max_length characters of page text', async () => {
    const r = texts(await handlePageToMarkdown({
      url: 'https://example.com/listing', html: listingHtml, query: 'alpha omega', max_length: 300,
      include_frontmatter: false,
    }, LOCAL_SERVE));
    expect(r[0]!.length).toBeLessThanOrEqual(300);
    expect(r[0]).toContain('alpha');
    expect(r.some((n) => n.includes('does not fit in max_length'))).toBe(true);
  });

  it('a long section comes back as its part where the query matches', async () => {
    const r = texts(await handlePageToMarkdown(
      { url: DECISIONS_URL, html: decisionsHtml, query: 'zebra holdings', max_length: 500 }, LOCAL_SERVE));
    expect(r[0]!.length).toBeLessThanOrEqual(500);
    expect(r[0]).toContain('Zebra Holdings');
  });

  it('the offsets it names read the same text, without query and without html', async () => {
    const first = texts(await handlePageToMarkdown(
      { url: DECISIONS_URL, html: decisionsHtml, query: 'zebra holdings', max_length: 500 }, LOCAL_SERVE));
    const note = first.find((n) => n.includes('does not fit in max_length'))!;
    const from = Number(/Section "Precedent decisions" at start_index (\d+)/.exec(note)![1]);
    const next = Number(/To read on, [^.]*start_index (\d+)\./.exec(note)![1]);
    expect(next).toBeGreaterThan(from);
    const section = texts(await handlePageToMarkdown({ url: DECISIONS_URL, start_index: from, max_length: 400 }, LOCAL_SERVE));
    expect(section[0]!.startsWith('# Precedent decisions')).toBe(true);
    const on = texts(await handlePageToMarkdown({ url: DECISIONS_URL, start_index: next, max_length: 400 }, LOCAL_SERVE));
    expect(on[0]).toMatch(/^- Matter of Name\d+/);
    expect(on.join('\n')).not.toContain('no longer kept');
  });

  it('a part that starts inside a table keeps the table header', () => {
    const rows = Array.from({ length: 60 }, (_, i) => `| Matter of Name${i} | Vol. 25, No. ${i + 1} |`);
    rows[45] = '| Matter of Zebra Holdings | Vol. 25, No. 777 |';
    const md = '# Cases\n\n| Case | Citation |\n| --- | --- |\n' + rows.join('\n') + '\n\n## Notes\n\nNone.\n';
    const r = querySections(md, 'zebra holdings', 300)!;
    const body = r.sections.map((s) => s.text).join('\n\n');
    expect(body.length).toBeLessThanOrEqual(300);
    expect(body.startsWith('| Case | Citation |\n| --- | --- |\n')).toBe(true);
    expect(body).toContain('Zebra Holdings');
  });

  it('counts the matching sections, and lists the ones left out with their offsets', () => {
    expect(querySections(docPage, 'webhooks', 100_000)!.note).toMatch(/^Showing 1 of 1 sections matching "webhooks"/);
    const r = querySections(docPage, 'API key requests', 120)!;
    const body = r.sections.map((s) => s.text).join('\n\n');
    expect(body.length).toBeLessThanOrEqual(120);
    expect(r.note).toContain('Other matching sections, best first, as start_index (length): heading');
    const listed = [...r.note.matchAll(/^- (\d+) \((\d+)\): (#+) (.+)$/gm)];
    expect(listed.length).toBeGreaterThan(0);
    for (const [, at, length, hashes, title] of listed) {
      const part = docPage.slice(Number(at), Number(at) + Number(length));
      expect(part.startsWith(`${hashes} ${title}\n`)).toBe(true);
      expect(body).not.toContain(`${hashes} ${title}\n`);
    }
  });

  const filler = (n: number): string =>
    Array.from({ length: n }, (_, i) => `Paragraph ${i} says nothing in particular here.`).join('\n\n');

  it('a match near the start of its section keeps the heading', () => {
    const md = '# Guide\n\nThis guide sets the output limit for a server.\n\n' + filler(30) + '\n';
    const r = querySections(md, 'output limit', 300)!;
    expect(r.body.length).toBeLessThanOrEqual(300);
    expect(r.body.startsWith('# Guide\n\nThis guide sets the output limit')).toBe(true);
  });

  it('a part never starts on the second line of a paragraph', () => {
    const md = '# Volume\n\n' + filler(40) + '\n\nThe summary of the first case.\nIt names Zebra Holdings.\n\n' +
      filler(40) + '\n';
    const r = querySections(md, 'zebra holdings', 300)!;
    expect(r.body.length).toBeLessThanOrEqual(300);
    expect(r.body.startsWith('The summary of the first case.\nIt names Zebra Holdings.')).toBe(true);
  });

  it('a paragraph of a record starts the part at the record\'s title row', () => {
    // As a page of court decisions writes one: its title is a one-row table (header row and separator) after a break.
    const md = '# Volume\n\n' + filler(40) + '\n\n---\n\n| **ZEBRA,** Vol. 25, No. 1 (2010) | [ID 1](https://x.invalid/1) |' +
      '\n| --- | --- |\n\n(1) A first holding about something else.\n\n(2) An accessory after the fact shares the offense of the ' +
      'principal.\n\n---\n\n' + filler(40) + '\n';
    const r = querySections(md, 'accessory offense principal', 300)!;
    expect(r.body.length).toBeLessThanOrEqual(300);
    expect(r.body.startsWith('| **ZEBRA,** Vol. 25, No. 1 (2010) |')).toBe(true);
    expect(r.body).toContain('(2) An accessory after the fact');
  });

  it('a weaker match gets no part of its own once less than a quarter of max_length is left', () => {
    const md = '# Limits\n\n' + 'The output limit is the limit on output. '.repeat(19) + '\n\n' +
      '# Other\n\n' + filler(60) + '\n\nOnce, an output.\n';
    const r = querySections(md, 'output limit', 1000)!;
    expect(r.body.length).toBeLessThanOrEqual(1000);
    expect(r.cut).toEqual([]);
    expect(r.left.map((s) => s.title)).toEqual(['Other']);
    expect(r.note).toMatch(/^- \d+ \(\d+\): # Other$/m);
  });

  it('the hosted endpoint (no max_length) still returns every matching section whole', async () => {
    const r = texts(await handlePageToMarkdown({
      url: 'https://example.com/listing', html: listingHtml, query: 'alpha omega', include_frontmatter: false,
    }));
    expect(r[0]!.length).toBeGreaterThan(1200);
    expect(r[1]).toMatch(/^Showing 1 of \d+ sections matching "alpha omega" \([\d,]+ characters\)\./);
    expect(r.join('\n')).not.toContain('start_index');
  });
});
