import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  pageToMarkdownDefinition,
  pageToMarkdownHostedDefinition,
  pageToMarkdownHostedInputSchema,
} from '../src/tools/page-to-markdown.js';

// The hosted endpoint is what the ChatGPT plugin runs, and OpenAI replaces its reviewed
// tool definition with whatever the live server lists. 0.5.0 changed it by changing the
// shared definition (an Agent Bridge sentence ChatGPT can never use, and `html`); these
// tests make such a change fail here instead of on the live plugin.
const sha12 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);

describe('hosted page_to_markdown = the contract reviewed for the ChatGPT plugin', () => {
  // 2026-11-22 (Claude directory, connector review): the reviewed copy (2b2d5ad05e9e, 996 chars)
  // minus «; read those through a browser tool instead», the only words naming another tool.
  // remote/api/mcp.ts patches the published 0.10.1 copy to these same bytes; its test pins this sha.
  // 0.16.0 (BL-107, BL-118): 777959437edc (953 chars) said `query` results come back «ranked by BM25» (they come back
  // in page order) and named llms.txt as a text file it returns (the owner's rule of 2026-10-17: llms.txt named
  // nowhere). The container lists this copy to Claude and Gemini once remote/ runs 0.16.0, a material description
  // change under the Anthropic Software Directory Policy 3.H (BL-102); the deploy gate's parity pin moves with it.
  it('keeps the reviewed description byte for byte', () => {
    const d = pageToMarkdownHostedDefinition.description;
    expect([sha12(d), d.length]).toEqual(['2373eedd4593', 947]);
  });

  it('says what query does: page order, no ranking claim, and names no llms.txt (BL-107, BL-118)', () => {
    const query = pageToMarkdownHostedInputSchema.shape.query.description ?? '';
    const local = pageToMarkdownDefinition.inputSchema.properties.query.description;
    for (const text of [pageToMarkdownHostedDefinition.description, pageToMarkdownDefinition.description, query, local]) {
      expect(text).toContain('in page order');
      expect(text).not.toMatch(/ranked by BM25|BM25 ranking|llms/i);
    }
    expect(query).toContain('when none matches, the whole page comes back with a note');
    expect(local).toContain('the best one comes back even when it does not fit whole, as its part where the query matches best');
    expect(local).toContain('The note lists the other matching sections, best first.');
  });

  it('names no other tool and keeps what a sign-in page returns', () => {
    const d = pageToMarkdownHostedDefinition.description;
    expect(d).not.toMatch(/browser tool|instead\.|use another/i);
    expect(d).toContain('comes back as its login page or with no content. It requests only the URL given');
  });

  it('takes a url, query and the three options, and nothing else', () => {
    expect(Object.keys(pageToMarkdownHostedInputSchema.shape)).toEqual([
      'url', 'query', 'include_images', 'include_frontmatter', 'timeout_ms',
    ]);
    expect(pageToMarkdownHostedInputSchema.safeParse({}).success).toBe(false);
    expect(pageToMarkdownHostedInputSchema.safeParse({ html: '<p>x</p>' }).success).toBe(false);
    const parsed = pageToMarkdownHostedInputSchema.parse({ url: 'https://example.com', html: '<p>x</p>' });
    expect(parsed).not.toHaveProperty('html');
    expect(pageToMarkdownHostedInputSchema.safeParse({ url: 'https://example.com', timeout_ms: 60001 }).success).toBe(false);
    const withQuery = pageToMarkdownHostedInputSchema.parse({ url: 'https://example.com', query: 'install' });
    expect(withQuery.query).toBe('install');
  });

  it('keeps name, title and annotations', () => {
    expect(pageToMarkdownHostedDefinition.name).toBe('page_to_markdown');
    expect(pageToMarkdownHostedDefinition.title).toBe('Convert Page to Markdown');
    expect(pageToMarkdownHostedDefinition.annotations).toEqual({
      title: 'Convert Page to Markdown',
      readOnlyHint: true, openWorldHint: true, idempotentHint: false, destructiveHint: false,
    });
    expect(pageToMarkdownDefinition.annotations.title).toBe(pageToMarkdownDefinition.title);
  });

  it('local description names html and Agent Bridge and keeps the page-only sentence', () => {
    const d = pageToMarkdownDefinition.description;
    expect(d).toContain('`html`');
    expect(d).toContain('Agent Bridge');
    expect(d).toContain('not a Markdown copy of it');
    expect(pageToMarkdownHostedDefinition.description).not.toMatch(/bridge|extension|`html`/i);
    expect(pageToMarkdownHostedDefinition.description).toContain('query');
    expect(pageToMarkdownDefinition.description).toContain('BM25 scoring on this machine, no API call');
  });
});
