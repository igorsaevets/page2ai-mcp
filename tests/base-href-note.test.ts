import { beforeEach, describe, expect, it, vi } from 'vitest';

// The server's own fetch answers here with core's own conversion of a synthetic page, as fetchAndConvert hands it the
// address the fetch ended on (`baseUrl: finalUrl`), without the network.
const ownFetch = vi.hoisted(() => vi.fn());
vi.mock('@page2ai/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@page2ai/core')>()),
  fetchAndConvert: ownFetch,
}));
import { htmlToMarkdown } from '@page2ai/core';
import { handlePageToMarkdown } from '../src/tools/page-to-markdown.js';

type Result = Awaited<ReturnType<typeof handlePageToMarkdown>>;
const texts = (r: Result): string[] => r.content.map((c) => ('text' in c ? c.text : ''));

// P2A-105 (found in Page2AI T319 on an app studio's support article whose head holds a <base href> naming the site
// root): core 0.5.3 and earlier returned the <base href> as the result's `baseUrl`, the address this server compares
// with the one asked for, so the tool said «The page redirected to <site root>» for a page served in place (curl: 200,
// no redirect). Core 0.5.4 keeps the page's address and the base apart, as a browser does. Unlike the sign-in tests in
// agent-results.test.ts, nothing here overrides the `baseUrl` core returns: that value is what the fix changed.
describe('page_to_markdown: a <base href> is not a redirect (P2A-105)', () => {
  const asked = 'https://app.example.invalid/support/article-1';
  const PAGE = '<!doctype html><html><head><title>Article</title><base href="https://www.example.invalid/"></head>' +
    `<body><main><h1>Article</h1>${'<p>Plenty of text about the subject of this article. </p>'.repeat(60)}` +
    '<p><a href="help/contact">Contact</a></p></main></body></html>';
  beforeEach(() => ownFetch.mockReset());

  it('no redirect: no redirect note, the source is the address asked for, links resolve against the base', async () => {
    ownFetch.mockImplementation(async () => htmlToMarkdown(PAGE, { baseUrl: asked }));
    const r = await handlePageToMarkdown({ url: asked });
    expect(r.isError).toBeFalsy();
    const [body, ...notes] = texts(r);
    expect(notes.filter((n) => /redirect/i.test(n))).toEqual([]);
    expect(body).toContain(`source: "${asked}"`);
    expect(body).toContain('[Contact](https://www.example.invalid/help/contact)');
  });

  it('a real redirect is still named, with the address the fetch ended on', async () => {
    const landed = 'https://app.example.invalid/support/article-1-moved';
    ownFetch.mockImplementation(async () => htmlToMarkdown(PAGE, { baseUrl: landed }));
    const notes = texts(await handlePageToMarkdown({ url: asked })).slice(1);
    expect(notes).toContain(`The page redirected to ${landed}; the Markdown is of that page.`);
  });
});
