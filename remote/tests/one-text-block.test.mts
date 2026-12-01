// P2A-109: every tool result leaves the hosted endpoint as ONE text block, the notes first, then the body
// (api/mcp.ts oneTextBlock + handleHosted). On 2026-11-30 the Gemini app passed its model only the last block of
// a [body, note] result, so a query-mode call reached the model as «Showing 24 of 39 sections…» without the page.
// The query and «no readable text» cases run the published package's own handler on HTML held here, so nothing
// is fetched; the redirect note comes only from a fetch, so that case uses the package's [body, note] shape.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handlePageToMarkdown } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import { handleHosted, oneTextBlock } from '../api/mcp.ts';

const FIXTURE = [
  '<!doctype html><html lang="en"><head><title>Fixture page</title></head><body><main>',
  '<h1>Fixture page</h1><p>Opening paragraph BODYSTART-7f3a without the query word.</p>',
  '<h2>Alpha</h2><p>The zebra section holds MARK-ALPHA-19c2 in its text.</p>',
  '<h2>Beta</h2><p>Plain text without the word, MARK-BETA-55d0.</p>',
  '<h2>Gamma</h2><p>A second zebra paragraph, MARK-GAMMA-a81e, ends the page.</p>',
  '</main></body></html>',
].join('\n');
const EMPTY = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>';

// The shared handler, converting the HTML given here instead of fetching `url`.
const viaHtml = (html: string): typeof handlePageToMarkdown => (input) => handlePageToMarkdown({ ...(input as object), html });
// A handler that answers with a fixed result.
const fixed = (result: Awaited<ReturnType<typeof handlePageToMarkdown>>): typeof handlePageToMarkdown => async () => result;
const text = (t: string) => ({ type: 'text' as const, text: t });
// The text of a result that must be exactly one text block.
const onlyText = (r: { content: { type: string }[] }): string => {
  assert.equal(r.content.length, 1);
  const b = r.content[0] as { type: string; text?: unknown };
  assert.equal(b.type, 'text');
  assert.equal(typeof b.text, 'string');
  return b.text as string;
};
const NOTE_QUERY = /^Showing \d+ of \d+ sections matching "zebra" \([\d,]+ characters\)\./;

test('control: the published handler answers a query with two text blocks, the body and then the note', async () => {
  const r = await viaHtml(FIXTURE)({ url: 'https://example.com/fixture', query: 'zebra', include_images: true, include_frontmatter: true, timeout_ms: 15000 });
  const [body, note, ...rest] = r.content.map((b) => (b.type === 'text' ? b.text : `<${b.type}>`));
  assert.equal(rest.length, 0);
  assert.match(body, /MARK-ALPHA-19c2[\s\S]*MARK-GAMMA-a81e/);
  assert.doesNotMatch(body, /MARK-BETA-55d0/);
  assert.match(note, NOTE_QUERY);
});

test('a query through the hosted handler is one text block: the note first, then the matching sections', async () => {
  const r = await handleHosted({ url: 'https://example.com/fixture', query: 'zebra' }, viaHtml(FIXTURE));
  assert.equal(r.isError, undefined);
  const t = onlyText(r);
  assert.match(t, NOTE_QUERY);
  assert.match(t, /For the full page, call again without `query`\.\n\n/);
  assert.ok(t.indexOf('Showing') < t.indexOf('MARK-ALPHA-19c2'), 'the note comes before the body');
  assert.match(t, /MARK-ALPHA-19c2[\s\S]*MARK-GAMMA-a81e/);
  assert.doesNotMatch(t, /MARK-BETA-55d0/);
});

test('a page with no readable text is one text block: the note, then the body with its frontmatter', async () => {
  const t = onlyText(await handleHosted({ url: 'https://example.com/app' }, viaHtml(EMPTY)));
  assert.match(t, /^No readable text came out of this HTML/);
  assert.match(t, /\n\n---\ntitle: "App"/);
});

test('a redirect note and the page are one text block, the note first', async () => {
  const body = '---\ntitle: "B"\nsource: "https://example.org/b"\n---\n\n# B\n\nBODY-B-3c9d';
  const note = 'The page redirected to https://example.org/b; the Markdown is of that page.';
  const r = await handleHosted({ url: 'https://example.com/a' }, fixed({ content: [text(body), text(note)] }));
  assert.deepEqual(r.content, [text(`${note}\n\n${body}`)]);
});

test('a page without notes comes back as the handler returned it', async () => {
  const t = onlyText(await handleHosted({ url: 'https://example.com/fixture' }, viaHtml(FIXTURE)));
  assert.match(t, /^---\ntitle: "Fixture page"[\s\S]*MARK-BETA-55d0/);
  const one = { content: [text('only')] };
  assert.equal(oneTextBlock(one), one);
});

test('an error stays one block, and a clamped timeout keeps the cap sentence', async () => {
  const bad = await handleHosted({ url: 'not a url' });
  assert.equal(bad.isError, true);
  assert.equal(bad.content.length, 1);
  const slow = await handleHosted(
    { url: 'https://example.com/slow', timeout_ms: 60000 },
    fixed({ isError: true, content: [text('Fetch timed out after 20000ms: https://example.com/slow')] }),
  );
  assert.equal(slow.isError, true);
  assert.match(onlyText(slow), /^Fetch timed out after 20000ms: https:\/\/example\.com\/slow This hosted endpoint caps timeout_ms at 20000 \(60000 was requested\)/);
});

test('oneTextBlock joins at the first text block and keeps non-text blocks, their order and every other field', () => {
  const img = (n: number) => ({ type: 'image', data: `AAA${n}`, mimeType: 'image/png' });
  const result = {
    isError: true,
    structuredContent: { k: 1 },
    content: [img(1), { ...text('BODY'), annotations: { audience: ['assistant'] } }, img(2), text('NOTE 1'), text('NOTE 2')],
  };
  const r = oneTextBlock(result);
  assert.deepEqual(r, {
    isError: true,
    structuredContent: { k: 1 },
    content: [img(1), { type: 'text', text: 'NOTE 1\n\nNOTE 2\n\nBODY', annotations: { audience: ['assistant'] } }, img(2)],
  });
  assert.equal(result.content.length, 5, 'the input is not changed');
});
