// The tool definition this endpoint lists (api/mcp.ts): the published @page2ai/mcp copy, as is. From T293 to T359
// api/mcp.ts patched two changes the Claude directory's connector review asks for (2026-11-22) into the published
// 0.10.1; 0.11.0 carries both, so the copy is listed unpatched. It must equal the repo's src copy, which
// tests/hosted-contract.test.ts pins to the same sha.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { pageToMarkdownHostedDefinition as published } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import { pageToMarkdownHostedDefinition } from '../api/mcp.ts';

const sha12 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);

test('the listed description is the src copy (777959437edc, 953 chars) and names no other tool', () => {
  const d = pageToMarkdownHostedDefinition.description;
  assert.deepEqual([sha12(d), d.length], ['777959437edc', 953]);
  assert.doesNotMatch(d, /browser tool/i);
  assert.match(d, /comes back as its login page or with no content\. It requests only the URL given/);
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
