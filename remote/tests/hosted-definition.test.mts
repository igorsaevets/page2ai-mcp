// The tool definition this endpoint lists (api/mcp.ts): the published @page2ai/mcp copy, as is. From T293 to T359
// api/mcp.ts patched two changes the Claude directory's connector review asks for (2026-11-22) into the published
// 0.10.1; 0.11.0 carries both, so the copy is listed unpatched. It must equal the repo's src copy, which
// tests/hosted-contract.test.ts pins to the same sha.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { pageToMarkdownHostedDefinition as published } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import { CHATGPT_DESCRIPTION, hostedToolConfig, pageToMarkdownHostedDefinition } from '../api/mcp.ts';

const sha12 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);

// @page2ai/mcp 0.16.0 (T417): `query` comes back in page order, not «ranked by BM25», and the text-file sentence names
// a raw GitHub README.md, not llms.txt (777959437edc, 953 chars, before it).
test('the container lists the src copy (2373eedd4593, 947 chars), which names no other tool', () => {
  const d = pageToMarkdownHostedDefinition.description;
  assert.deepEqual([sha12(d), d.length], ['2373eedd4593', 947]);
  assert.doesNotMatch(d, /browser tool/i);
  assert.match(d, /comes back as its login page or with no content\. It requests only the URL given/);
  assert.match(d, /only the matching sections come back, in page order\./);
  assert.doesNotMatch(d, /ranked|llms/i);
});

// The query parameter is listed by both hosts (one schema): until 0.16.0 it said the sections «are returned, ranked by
// BM25», on the ChatGPT route too, while the endpoint returns them in page order (and the whole page when none match).
test('both hosts describe query as it works: page order, the whole page on no match, no ranking claim', () => {
  for (const onVercel of [true, false]) {
    const q = (hostedToolConfig(onVercel).inputSchema as { shape: { query: { description?: string } } }).shape.query;
    assert.match(q.description ?? '', /come back, in page order; when none matches, the whole page comes back with a note\./);
    assert.doesNotMatch(q.description ?? '', /ranked|BM25/i);
  }
});

test('annotations carry the title beside the hints', () => {
  assert.equal(pageToMarkdownHostedDefinition.title, 'Convert Page to Markdown');
  assert.equal(pageToMarkdownHostedDefinition.annotations.title, 'Convert Page to Markdown');
  assert.equal(pageToMarkdownHostedDefinition.annotations.readOnlyHint, true);
  assert.equal(pageToMarkdownHostedDefinition.name, 'page_to_markdown');
});

test('the endpoint lists the published copy unchanged (no patch left in api/mcp.ts)', () => {
  assert.equal(pageToMarkdownHostedDefinition, published);
});

// T407: the Vercel deployment serves the published ChatGPT plugin and lists CHATGPT_DESCRIPTION; the container (the
// Claude and Gemini directories) lists the published copy. Title, schema and annotations are the same on both.
test('Vercel lists the ChatGPT description, the container the published copy; nothing else differs', () => {
  assert.equal(hostedToolConfig(true).description, CHATGPT_DESCRIPTION);
  assert.equal(hostedToolConfig(false).description, published.description);
  for (const onVercel of [true, false]) {
    const c = hostedToolConfig(onVercel);
    assert.equal(c.title, published.title);
    assert.equal(c.annotations, published.annotations);
  }
  assert.equal(hostedToolConfig(true).inputSchema, hostedToolConfig(false).inputSchema);
});

test('the ChatGPT description (db3b96e2d79b, 915 chars) says when to use the tool and what it refuses, and names no other tool', () => {
  const d = CHATGPT_DESCRIPTION;
  assert.deepEqual([sha12(d), d.length], ['db3b96e2d79b', 915]);
  // T407's copy (eaf1100907c8, 946 chars) offered «a text file such as llms.txt»: Page2AI reads the page itself, never
  // an llms.txt in its place (the owner's rule of 2026-10-17), so the description invites none (T408c).
  assert.doesNotMatch(d, /llms/i);
  assert.match(d, /^Use this when you need the content of a specific public web page and have its URL/);
  // `query` keeps the matching sections in page order, and a query that matches nothing returns the whole page
  // (@page2ai/mcp querySections and partOf; Copilot's note on PR #127): no claim of a relevance order.
  assert.match(d, /only the sections that match it, in page order, or the whole page when none match\./);
  assert.doesNotMatch(d, /ranked|relevance/i);
  assert.match(d, /PDFs, images and JSON are refused\./);
  assert.match(d, /honors robots\.txt/);
  // The 20 s is the page's own timer; core reads robots.txt and waits for the host before it starts (Codex, T407).
  assert.match(d, /gives up on a page that takes more than 20 seconds\./);
  assert.match(d, /a guessed URL often does not exist\.$/);
  // No other tool, product or comparison, and no implementation names (OpenAI 3.4 / 6.1, Anthropic 2.D-E, Google).
  assert.doesNotMatch(d, /browser|web search|search tool|ChatGPT|OpenAI|Claude|Gemini|instead|rather than|prefer|fall ?back|\bfails?\b|linkedom|BM25/i);
  assert.ok(d.length <= 1000);
});
