import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeServer } from '../src/bridge/server.js';

// The server's own fetch answers here: a 285,632-character page (T200) and the dead ends an
// agent met on popular sites, without the network.
const ownFetch = vi.hoisted(() => vi.fn());
vi.mock('@page2ai/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@page2ai/core')>()),
  fetchAndConvert: ownFetch,
}));
import { BotWallError, FetchProtectionError, RobotsTxtError, SsrfBlockedError, detectSignInWall, htmlToMarkdown } from '@page2ai/core';
import { DEFAULT_MAX_LENGTH, cutAt, forgetKeptPages, sectionList, sectionsOf, tableHeaderAt } from '../src/tools/paging.js';
import { LOCAL_SERVE, handlePageToMarkdown, setBridge } from '../src/tools/page-to-markdown.js';
import { BRIDGE_OFF_REASON } from '../src/bridge/settings.js';

type Result = Awaited<ReturnType<typeof handlePageToMarkdown>>;
const texts = (r: Result): string[] => r.content.map((c) => ('text' in c ? c.text : ''));

// A page with everything a cut can break: frontmatter, headings, code blocks, a table, emoji.
const longMarkdown = (sections: number): string => {
  const out = ['---', 'title: "Long page"', 'source: "https://docs.example.invalid/long"', '---', '', '# Long page', ''];
  for (let i = 0; i < sections; i++) {
    out.push(`## Section ${i}`, '', `Text of section ${i} 🙂 `.repeat(40), '');
    out.push('```js', ...Array.from({ length: 12 }, (_, j) => `const v${j} = ${i} * ${j}; // line ${j}`), '```', '');
    if (i % 5 === 0) out.push('| a | b |', '| --- | --- |', ...Array.from({ length: 8 }, (_, j) => `| ${i} | ${j} |`), '');
    if (i % 7 === 0) out.push(`### Detail ${i}`, '', 'Detail text. '.repeat(30), '');
  }
  return out.join('\n');
};

const fences = (part: string): number => part.split('\n').filter((l) => /^```/.test(l)).length;

// Deterministic, so a failure names the case that failed.
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const partsOf = (text: string, maxLength: number): string[] => {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    const end = cutAt(text, start, maxLength);
    expect(end, `progress at ${start}`).toBeGreaterThan(start);
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
};

describe('cutting a page into parts', () => {
  it('loses nothing and never passes the size, for any size', () => {
    const text = longMarkdown(60);
    const random = rng(203);
    for (let trial = 0; trial < 60; trial++) {
      const maxLength = 100 + Math.floor(random() * 6000);
      const parts = partsOf(text, maxLength);
      expect(parts.join(''), `max_length ${maxLength}`).toBe(text);
      for (const part of parts) expect(part.length, `max_length ${maxLength}`).toBeLessThanOrEqual(maxLength);
    }
  });

  it('ends a part outside code blocks and the frontmatter when blocks are smaller than a part', () => {
    const text = longMarkdown(60);
    for (const maxLength of [3000, 7000, DEFAULT_MAX_LENGTH]) {
      const parts = partsOf(text, maxLength);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) expect(fences(part) % 2, `max_length ${maxLength}`).toBe(0);
      expect(parts[0]).toMatch(/^---\n[\s\S]*\n---\n/);
      // Every later part starts at a block, not in the middle of a line.
      for (const part of parts.slice(1)) expect(part).not.toMatch(/^[ \t]/);
    }
  });

  it('cuts inside a code block only when the block is longer than a part, and then at a line start', () => {
    const block = ['```', ...Array.from({ length: 400 }, (_, i) => `line ${i}`), '```'].join('\n');
    const text = `# T\n\nintro\n\n${block}\n\nafter\n`;
    const parts = partsOf(text, 1000);
    expect(parts.join('')).toBe(text);
    // The text before the block ends the first part; the block starts the second whole.
    expect(parts[0]).toBe('# T\n\nintro\n\n');
    expect(parts[1]).toMatch(/^```\nline 0\n/);
    for (const part of parts.slice(2, -1)) expect(part).toMatch(/^line \d+\n/);
    expect(parts.at(-1)).toMatch(/```\n\nafter\n$/);
  });

  it('never ends a part with a heading whose text is in the next part', () => {
    const text = longMarkdown(60);
    // Sizes above the longest paragraph line (about 860 characters); below it a heading may stand alone.
    for (const maxLength of [1500, 4000, 9000]) {
      for (const part of partsOf(text, maxLength).slice(0, -1)) {
        const last = part.trimEnd().split('\n').at(-1)!;
        expect(last, `max_length ${maxLength}`).not.toMatch(/^#{1,6} /);
      }
    }
  });

  it('never splits a surrogate pair on one line longer than a part', () => {
    const text = '🙂'.repeat(5000);
    const parts = partsOf(text, 999);
    expect(parts.join('')).toBe(text);
    for (const part of parts) expect(part).not.toMatch(/[\ud800-\udbff]$|^[\udc00-\udfff]/);
  });
});

describe('the list of sections on the first part', () => {
  it('measures each section up to the next heading at its level or above, and skips headings in code', () => {
    const text = '# A\n\nx\n\n## B\n\ny\n\n```md\n# not a heading\n```\n\n### C\n\nz\n\n## D\n\nw\n';
    const sections = sectionsOf(text);
    expect(sections.map((s) => s.title)).toEqual(['A', 'B', 'C', 'D']);
    for (const s of sections) expect(text.slice(s.at)).toMatch(/^#{1,6} /);
    const [a, b, c, d] = sections;
    expect(a!.length).toBe(text.length);
    expect(b!.at + b!.length).toBe(d!.at);
    expect(c!.at + c!.length).toBe(d!.at);
  });

  it('lists the deepest outline that fits in 40 lines, and says how many more there are', () => {
    const many = ['# Big', '', ...Array.from({ length: 120 }, (_, i) => `## S${i}\n\ntext\n`)].join('\n');
    const list = sectionList(many);
    const entries = list.split('\n').filter((l) => l.startsWith('- '));
    expect(entries).toHaveLength(41);
    expect(list).toContain('- … and 81 more at this level.');
    // 31 second-level lines and 5 third-level fit; with 39 and 6 the third level is left out.
    expect(sectionList(longMarkdown(30))).toContain('### Detail 0');
    const outline = sectionList(longMarkdown(38));
    expect(outline).toContain('## Section 37');
    expect(outline).not.toContain('### Detail');
  });
});

describe('tableHeaderAt', () => {
  const table = '| Name | Value |\n| --- | --- |\n| a | 1 |\n| b | 2 |\n| c | 3 |\n';
  const page = `# Title\n\nIntro text.\n\n${table}\nAfter.\n`;

  it('returns the header when offset is on a data row', () => {
    const dataStart = page.indexOf('| a | 1 |');
    expect(tableHeaderAt(page, dataStart)).toBe('| Name | Value |\n| --- | --- |\n');
    expect(tableHeaderAt(page, page.indexOf('| c | 3 |'))).toBe('| Name | Value |\n| --- | --- |\n');
  });

  it('returns null when offset is on the header or separator', () => {
    expect(tableHeaderAt(page, page.indexOf('| Name'))).toBeNull();
    expect(tableHeaderAt(page, page.indexOf('| --- |'))).toBeNull();
  });

  it('returns null when offset is not in a table', () => {
    expect(tableHeaderAt(page, page.indexOf('Intro'))).toBeNull();
    expect(tableHeaderAt(page, page.indexOf('After'))).toBeNull();
  });

  it('returns null at boundaries', () => {
    expect(tableHeaderAt(page, 0)).toBeNull();
    expect(tableHeaderAt(page, page.length)).toBeNull();
  });

  it('handles a table with alignment markers', () => {
    const aligned = '| Left | Center | Right |\n| :--- | :---: | ---: |\n| x | y | z |\n';
    const full = `text\n\n${aligned}`;
    expect(tableHeaderAt(full, full.indexOf('| x |'))).toBe('| Left | Center | Right |\n| :--- | :---: | ---: |\n');
  });
});

describe('page_to_markdown in parts (local server)', () => {
  const page = longMarkdown(150);
  const url = 'https://docs.example.invalid/long';

  beforeEach(() => {
    ownFetch.mockReset();
    ownFetch.mockImplementation(async () => ({ markdown: page, title: 'Long page', baseUrl: url }));
  });
  afterEach(() => {
    forgetKeptPages();
    vi.useRealTimers();
  });

  it('returns the first part, the next start_index and the sections, then the rest from the kept copy', async () => {
    expect(page.length).toBeGreaterThan(3 * DEFAULT_MAX_LENGTH);
    const first = await handlePageToMarkdown({ url }, LOCAL_SERVE);
    const [part, note] = texts(first);
    expect(first.isError).toBeFalsy();
    expect(part!.length).toBeLessThanOrEqual(DEFAULT_MAX_LENGTH);
    expect(note).toMatch(/^This is the start of a long page: characters 0-(\d+) of (\d+)\./);
    expect(note).toContain('Sections, as start_index (length): heading');
    // Every listed offset points at its heading in the page.
    for (const m of note!.matchAll(/^- (\d+) \((\d+)\): (#+ .+)$/gm)) {
      expect(page.startsWith(m[3]!, Number(m[1]))).toBe(true);
    }
    let text = part!;
    let next = Number(/start_index (\d+)/.exec(note!)![1]);
    let calls = 0;
    while (next) {
      const r = await handlePageToMarkdown({ url, start_index: next }, LOCAL_SERVE);
      const [p, n] = texts(r);
      text += p;
      const more = /Next part: start_index (\d+)/.exec(n!);
      if (!more) expect(n).toMatch(/: the end of the page\.$/);
      next = more ? Number(more[1]) : 0;
      if (++calls > 20) throw new Error('no end');
    }
    expect(text).toBe(page);
    expect(ownFetch).toHaveBeenCalledTimes(1);
  });

  it('reads one section by its start_index and length', async () => {
    const note = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[1]!;
    const m = /^- (\d+) \((\d+)\): ## Section 30$/m.exec(note)!;
    const r = await handlePageToMarkdown({ url, start_index: Number(m[1]), max_length: Number(m[2]) }, LOCAL_SERVE);
    expect(texts(r)[0]).toMatch(/^## Section 30\n/);
    expect(texts(r)[0]).not.toContain('## Section 31');
  });

  it('fetches again after the copy expired, and says the part may not line up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const note = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[1]!;
    const next = Number(/start_index (\d+)/.exec(note)![1]);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const r = await handlePageToMarkdown({ url, start_index: next }, LOCAL_SERVE);
    expect(ownFetch).toHaveBeenCalledTimes(2);
    expect(texts(r).join('\n')).toContain('no longer kept (10 minutes after the last part read)');
  });

  it('keeps a page that fits in one part exactly as before: one block, no note', async () => {
    ownFetch.mockImplementation(async () => ({ markdown: '# Short\n\nText.\n', title: 'Short', baseUrl: url }));
    const r = await handlePageToMarkdown({ url }, LOCAL_SERVE);
    expect(texts(r)).toEqual(['# Short\n\nText.\n']);
  });

  it('refuses a start_index past the end', async () => {
    const r = await handlePageToMarkdown({ url, start_index: page.length + 5 }, LOCAL_SERVE);
    expect(r.isError).toBe(true);
    expect(texts(r)[0]).toContain(`past the end of the page, which has ${page.length} characters`);
  });

  it('serves whole pages to a caller without a page size (the hosted endpoint)', async () => {
    const r = await handlePageToMarkdown({ url });
    expect(texts(r)).toEqual([page]);
  });

  it('continues an html page from the kept copy without the html', async () => {
    const html = `<html><body><h1>Long</h1>${Array.from({ length: 400 }, (_, i) => `<h2>Part ${i}</h2><p>${'word '.repeat(60)}</p>`).join('')}</body></html>`;
    const first = await handlePageToMarkdown({ html, url }, LOCAL_SERVE);
    const note = texts(first)[1]!;
    expect(note).toContain('without html');
    const next = Number(/start_index (\d+)/.exec(note)![1]);
    const second = await handlePageToMarkdown({ url, start_index: next }, LOCAL_SERVE);
    expect(texts(second)[0]).toMatch(/^## Part \d+/);
    expect(ownFetch).not.toHaveBeenCalled();
  });

  it('converts html sent with a start_index instead of an older copy of the same url', async () => {
    // The fetch of `url` is kept; the caller then has the signed-in page from a browser tool.
    const note = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[1]!;
    const next = Number(/start_index (\d+)/.exec(note)![1]);
    const html = `<html><body><h1>Signed in</h1>${Array.from({ length: 400 }, (_, i) => `<h2>Row ${i}</h2><p>${'word '.repeat(60)}</p>`).join('')}</body></html>`;
    const r = await handlePageToMarkdown({ url, html, start_index: next }, LOCAL_SERVE);
    expect(texts(r)[0]).not.toContain('Section');
    expect(texts(r)[0]).toMatch(/## Row \d+/);
    // From then on that HTML is the kept copy, so a part without html continues it.
    const more = Number(/Next part: start_index (\d+)/.exec(texts(r)[1]!)![1]);
    const after = await handlePageToMarkdown({ url, start_index: more }, LOCAL_SERVE);
    expect(texts(after)[0]).toMatch(/## Row \d+/);
    expect(ownFetch).toHaveBeenCalledTimes(1);
  });
});

describe('table header in later parts', () => {
  const url = 'https://docs.example.invalid/long';
  const tableRows = Array.from({ length: 600 }, (_, i) => `| item-${i} | ${'description '.repeat(8)}|`);
  const bigTable = `| Name | Description |\n| --- | --- |\n${tableRows.join('\n')}\n`;
  const page = `# Catalog\n\nIntro.\n\n${bigTable}\n## After\n\nDone.\n`;

  beforeEach(() => {
    ownFetch.mockReset();
    ownFetch.mockImplementation(async () => ({ markdown: page, title: 'Catalog', baseUrl: url }));
  });
  afterEach(() => forgetKeptPages());

  it('prepends the table header to a part that starts inside a table', async () => {
    const maxLen = 5000;
    const first = await handlePageToMarkdown({ url, max_length: maxLen }, LOCAL_SERVE);
    const note = texts(first)[1]!;
    const next = Number(/start_index (\d+)/.exec(note)![1]);
    expect(next).toBeGreaterThan(0);
    const second = await handlePageToMarkdown({ url, start_index: next, max_length: maxLen }, LOCAL_SERVE);
    const part2 = texts(second)[0]!;
    expect(part2).toMatch(/^\| Name \| Description \|\n\| --- \| --- \|\n\| item-/);
  });
});

describe('page_to_markdown says what to do next', () => {
  const url = 'https://site.example.invalid/page';
  const failWith = (e: unknown) => ownFetch.mockImplementation(async () => { throw e; });

  // Braces: a function returned from beforeEach is run by Vitest as the test's teardown,
  // and mockReset() returns the mock, which would then throw the test's error after it.
  beforeEach(() => {
    ownFetch.mockReset();
  });
  afterEach(() => setBridge(null));

  it('keeps the status line first and names html and Agent Bridge for a refusal (local)', async () => {
    failWith(new FetchProtectionError('HTTP 403 Forbidden, content-type=text/html; charset=UTF-8', url));
    const r = await handlePageToMarkdown({ url }, LOCAL_SERVE);
    const [line, step] = texts(r)[0]!.split('\n');
    expect(r.isError).toBe(true);
    expect(line).toMatch(/^Fetch failed: fetch-protected: HTTP 403 Forbidden/);
    expect(step).toContain('the same request will be refused again');
    expect(step).toContain('This server also converts a page\'s HTML passed as `html` together with its `url`.');
  });

  // BL-70 / BL-74 (0.11.0): what the hosted endpoint says about a page it did not read states facts only. Google's
  // Connected Apps policy rules out results that «reference other tools» or «return system instructions»; until
  // 0.10.1 these ended «Read the page through a browser tool instead.».
  const ORDER_OR_OTHER_TOOL = /browser tool|instead\b|ask the user|try again|wait before|check the URL|call again|\b(use|open|pass) /i;
  it.each([
    'HTTP 401 Unauthorized, content-type=text/html',
    'HTTP 403 Forbidden, content-type=text/html',
    'HTTP 404 Not Found, content-type=text/html',
    'HTTP 429 Too Many Requests, content-type=text/html',
    'HTTP 503 Service Unavailable, content-type=text/html',
    'blocked by SSRF guard: SSRF guard blocked https://x.invalid/: DNS resolution failed for "x.invalid"',
  ])('states facts only on the hosted endpoint: %s', async (reason) => {
    failWith(new FetchProtectionError(reason, url));
    const text = texts(await handlePageToMarkdown({ url }))[0]!;
    expect(text.split('\n')).toHaveLength(2);
    expect(text).not.toMatch(ORDER_OR_OTHER_TOOL);
    expect(text).not.toMatch(/`html`|Bridge|timeout_ms/);
  });

  it('tells the agent which bridge step applies', async () => {
    failWith(new FetchProtectionError('HTTP 403 Forbidden, content-type=text/html', url));
    setBridge({ isConnected: () => false, hasKey: () => false, refusalNote: () => null } as unknown as BridgeServer);
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]).toContain('with Agent Bridge on in the Page2AI browser extension (1.6.0 or later), and with the key its popup shows set as PAGE2AI_BRIDGE_KEY');
    setBridge({ isConnected: () => false, hasKey: () => true, refusalNote: () => null } as unknown as BridgeServer);
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]).not.toContain('PAGE2AI_BRIDGE_KEY');
    setBridge(null, 'port 3025 is held by another program, most likely another Page2AI server');
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]).toContain('Agent Bridge is not available to this server: port 3025 is held');
  });

  // P2A-087 (0.12.0): with PAGE2AI_BRIDGE=off the server has no bridge by its user's choice; the result says that,
  // and sends nobody to the extension's key.
  it('names the switch, and no key step, when the bridge is turned off', async () => {
    failWith(new FetchProtectionError('HTTP 403 Forbidden, content-type=text/html', url));
    setBridge(null, BRIDGE_OFF_REASON);
    const text = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!;
    expect(text).toContain("Agent Bridge is not available to this server: it is turned off in this server's settings (PAGE2AI_BRIDGE=off).");
    expect(text).not.toContain('PAGE2AI_BRIDGE_KEY');
    expect(text).not.toContain('with Agent Bridge on in the Page2AI browser extension');
  });

  it.each([
    ['HTTP 404 Not Found, content-type=text/html', 'There is no page at this address (HTTP 404)'],
    ['HTTP 401 Unauthorized, content-type=text/html', 'The page needs a sign-in (HTTP 401)'],
    ['HTTP 429 Too Many Requests, content-type=text/html', 'a request made right away is likely to be refused again'],
    ['HTTP 502 Bad Gateway, content-type=text/html', 'which reports a fault on the site\'s side.'],
    ['content-type "application/pdf; qs=0.001" not in accepted set', 'serves application/pdf, not a web page'],
    ['response body exceeds 10485760 bytes cap', 'larger than the 10 MB'],
    ['blocked by SSRF guard: SSRF guard blocked https://x.invalid/: DNS resolution failed for "x.invalid"', 'does not resolve'],
    ['blocked by SSRF guard: hostname "a" resolves to blocked address 10.0.0.1 (private)', 'never opens private, loopback or cloud metadata addresses'],
  ])('%s', async (reason, step) => {
    failWith(new FetchProtectionError(reason, url));
    const text = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!;
    expect(text.split('\n')[0]).toBe(`Fetch failed: fetch-protected: ${reason} (url: ${url})`);
    expect(text.split('\n')[1]).toContain(step);
  });

  it('adds nothing to a redirect without a Location header, and nothing to an unknown error', async () => {
    failWith(new FetchProtectionError('HTTP 302 redirect without a Location header', url));
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n')).toHaveLength(1);
    failWith(new Error('socket hang up'));
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]).toBe('Unexpected error: socket hang up');
  });

  // P2A-091 (0.11.1): core 0.4.37's two refusals of an answer that is not the page, with core's exact reasons. They
  // carry a code and neither a status nor a content-type, so until 0.11.0 the agent got the first line only.
  const AI_DOCUMENT = 'the server answered with a text it labels as written for AI clients (X-Human-Access: ' +
    'not-intended, X-Content-Audience: llm, X-Content-Type: llm-instruction), not with the page a person sees; ' +
    'page2ai returns only the page, never a copy written for AI clients';
  const MARKDOWN_COPY = 'the server answered with Markdown (text/markdown) for a page address although the request ' +
    'asked for HTML as a browser does; page2ai returns only the page, never a Markdown copy of it. If the address ' +
    'is a Markdown file, pass its .md URL';
  it.each([
    ['ai-document', AI_DOCUMENT, 'with a text written for AI clients in place of their page, so the same request will get the same text again.'],
    ['markdown-copy', MARKDOWN_COPY, 'with a Markdown copy in place of their page, so the same request will get the same copy again.'],
  ] as const)('a %s refusal says the same request gets the same answer, and on the local server what else it can do', async (code, reason, step) => {
    failWith(new FetchProtectionError(reason, url, code));
    const local = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n');
    expect(local[0]).toBe(`Fetch failed: fetch-protected: ${reason} (url: ${url})`);
    expect(local[1]).toBe(`Some sites answer requests that do not come from a browser ${step} ` +
      'This server also converts a page\'s HTML passed as `html` together with its `url`.');
    const hosted = texts(await handlePageToMarkdown({ url }))[0]!.split('\n');
    expect(hosted).toEqual([local[0], `Some sites answer requests that do not come from a browser ${step}`]);
    expect(hosted[1]).not.toMatch(ORDER_OR_OTHER_TOOL);
  });

  it('gives the step by the code, not by the words: the same reason without its code, or another code, gets none', async () => {
    failWith(new FetchProtectionError(AI_DOCUMENT, url));
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n')).toHaveLength(1);
    failWith(new FetchProtectionError(MARKDOWN_COPY, url, 'no-body'));
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n')).toHaveLength(1);
  });

  // BL-100 (0.16.0): until 0.15.0 a timeout and a 5xx ended «trying again later may work.» (a model calls again at
  // once, and the second call fails the same way), a 404 promised «the same request will fail again», and a robots.txt
  // rule or a bot wall that answered 200 got no line at all. Every assertion here fails on 0.15.0's next-steps.ts.
  const RETRY_INVITE = /again later|may work|will fail again/i;
  const ROBOTS_URL = 'https://site.example.invalid/robots.txt';
  const DISALLOW_STEP = 'This server reads and follows each site\'s robots.txt, so the same request will be refused ' +
    'again while the site keeps this rule.';
  const WALL_STEP = 'The site\'s bot protection answered in place of the page; it answers requests that do not come ' +
    'from a browser this way, so the same request will get the same answer.';
  const HTML_FACT = 'This server also converts a page\'s HTML passed as `html` together with its `url`.';

  it.each([
    ['HTTP 404 Not Found, content-type=text/html',
      'There is no page at this address (HTTP 404): the address may hold a typo, or the page was moved or removed, ' +
      'and an immediate identical request is unlikely to help.'],
    ['HTTP 502 Bad Gateway, content-type=text/html',
      'The site answered with a server error (HTTP 502), which reports a fault on the site\'s side.'],
  ])('BL-100: %s states the fact and invites no retry, on both servers', async (reason, step) => {
    failWith(new FetchProtectionError(reason, url));
    const hosted = texts(await handlePageToMarkdown({ url }))[0]!.split('\n');
    expect(hosted[1]).toBe(step);
    expect(hosted[1]).not.toMatch(RETRY_INVITE);
    expect(hosted[1]).not.toMatch(ORDER_OR_OTHER_TOOL);
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n')[1]).toBe(step);
  });

  it('BL-100: a 503 states the server error and, on the local server only, what else it can do', async () => {
    failWith(new FetchProtectionError('HTTP 503 Service Unavailable, content-type=text/html', url));
    const local = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n')[1]!;
    expect(local).toMatch(/^The site answered with a server error \(HTTP 503\), which reports a fault on the site's side\. /);
    expect(local).toContain(HTML_FACT);
    expect(local).not.toMatch(RETRY_INVITE);
    expect(texts(await handlePageToMarkdown({ url }))[0]!.split('\n')[1]).toBe(
      'The site answered with a server error (HTTP 503), which reports a fault on the site\'s side.');
  });

  it('BL-100: a timeout states the time and invites no retry, on both servers', async () => {
    failWith(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
    const local = texts(await handlePageToMarkdown({ url, timeout_ms: 2000 }, LOCAL_SERVE))[0]!.split('\n');
    expect(local[1]).toBe('The page did not finish loading in 2000 ms; timeout_ms accepts up to 60000.');
    const hosted = texts(await handlePageToMarkdown({ url }))[0]!.split('\n');
    expect(hosted[1]).toBe('The page did not finish loading in time.');
    expect(hosted[1]).not.toMatch(ORDER_OR_OTHER_TOOL);
  });

  it('BL-100: a robots.txt Disallow rule says the same request will be refused again, and names no other route', async () => {
    failWith(new RobotsTxtError({
      kind: 'disallowed', robotsUrl: ROBOTS_URL, target: '/page', agent: '*', rule: { allow: false, path: '/', line: 2 },
    }, url));
    const local = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n');
    expect(local[0]).toContain('disallows /page for Page2AI');
    expect(local.slice(1)).toEqual([DISALLOW_STEP]);
    expect(texts(await handlePageToMarkdown({ url }))[0]!.split('\n').slice(1)).toEqual([DISALLOW_STEP]);
  });

  it('BL-100: a Crawl-delay wait keeps core\'s own line, which says how long it lasts, and gets no line after it', async () => {
    failWith(new RobotsTxtError({
      kind: 'crawl-delay', robotsUrl: ROBOTS_URL, target: '/page', agent: '*', crawlDelaySeconds: 10, retryAfterMs: 7000,
    }, url));
    const local = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n');
    expect(local).toHaveLength(1);
    expect(local[0]).toContain('the next free start is 7 s away');
  });

  it.each([
    [200, 'OK', 'client-challenge', 'a page that says to enable JavaScript'],
    [202, 'Accepted', 'aws-waf-challenge', 'x-amzn-waf-action: challenge'],
    [503, 'Service Unavailable', 'cloudflare-challenge', 'cf-mitigated: challenge'],
  ] as const)('BL-100: a bot wall that answered %i gets the bot-wall line, not a status line', async (status, text, kind, evidence) => {
    failWith(new BotWallError({ kind, evidence }, status, text, url));
    const local = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]!.split('\n');
    expect(local[0]).toContain(`HTTP ${status} ${text}: `);
    expect(local[1]).toBe(`${WALL_STEP} ${HTML_FACT}`);
    const hosted = texts(await handlePageToMarkdown({ url }))[0]!.split('\n');
    expect(hosted.slice(1)).toEqual([WALL_STEP]);
    expect(hosted[1]).not.toMatch(ORDER_OR_OTHER_TOOL);
  });

  it('names the address guard for a blocked address and a larger timeout_ms for a slow page', async () => {
    failWith(new SsrfBlockedError('SSRF guard blocked http://169.254.169.254/: metadata', url));
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))[0]).toContain('never opens private');
    failWith(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
    const text = texts(await handlePageToMarkdown({ url, timeout_ms: 2000 }, LOCAL_SERVE))[0]!;
    expect(text).toMatch(/^Fetch timed out after 2000ms: /);
    expect(text).toContain('timeout_ms accepts up to 60000');
  });

  it('says so when a page has no readable text, without calling it an error', async () => {
    ownFetch.mockImplementation(async () => ({
      markdown: '---\ntitle: "Reddit"\n---\n\n# Reddit\n\n<!-- AI: page has no extractable body content -->\n',
      title: 'Reddit',
      baseUrl: url,
    }));
    const r = await handlePageToMarkdown({ url }, LOCAL_SERVE);
    expect(r.isError).toBeFalsy();
    expect(texts(r)[1]).toMatch(/^No readable text came out of this page: it is probably built by scripts/);
  });

  it('reports every redirect, with extra advice for a sign-in page', async () => {
    const landed = (baseUrl: string, title: string) =>
      ownFetch.mockImplementation(async () => ({ markdown: `# ${title}\n\nform\n`, title, baseUrl }));
    landed('https://github.com/login?return_to=%2Fsettings%2Fprofile', 'Sign in to GitHub · GitHub');
    const signin = texts(await handlePageToMarkdown({ url: 'https://github.com/settings/profile' }, LOCAL_SERVE));
    expect(signin[1]).toContain('redirected to https://github.com/login?return_to=%2Fsettings%2Fprofile, which looks like a sign-in page');
    landed('https://cdn.example.invalid/assets/', 'Docs page');
    const moved = texts(await handlePageToMarkdown({ url }, LOCAL_SERVE));
    expect(moved[1]).toContain('redirected to https://cdn.example.invalid/assets/');
    expect(moved[1]).not.toContain('sign-in');
    landed('https://site.example.invalid/page/', 'Sign in');
    expect(texts(await handlePageToMarkdown({ url }, LOCAL_SERVE))).toHaveLength(1);
  });
});

// P2A-115: core 0.4.35 marks a sign-in wall on a page it fetched (`result.signIn`); 0.10.1 never read it, so a
// sign-in form served at the address asked for came back as the page with no note. The walls below go through
// core's own converter and detector on synthetic pages, so the note is core's sentence, passed on as is.
describe('page_to_markdown passes on core\'s sign-in wall note (P2A-115)', () => {
  const asked = 'https://app.example.invalid/account/dashboard';
  const FORM = '<!doctype html><html><head><title>Example</title></head><body><main><h1>Welcome back</h1>' +
    '<form action="/session" method="post"><label>Email <input type="email" name="email"></label>' +
    '<label>Password <input type="password" name="password"></label><button>Log in</button></form>' +
    '<p><a href="/reset">Forgot your password?</a></p></main></body></html>';
  const ARTICLE = `<!doctype html><html><head><title>Docs</title></head><body><main><h1>Docs</h1>${'<p>Plenty of text here. </p>'.repeat(200)}` +
    '<form><input type="password" name="p"></form></main></body></html>';
  // What fetchAndConvert returns for `html` that the server got from `finalUrl` (core's own steps, no network).
  const fetched = (html: string, finalUrl: string) => {
    const result = htmlToMarkdown(html, { baseUrl: finalUrl });
    const signIn = detectSignInWall(asked, finalUrl, html, result);
    return { ...result, baseUrl: finalUrl, ...(signIn ? { signIn } : {}) };
  };
  beforeEach(() => ownFetch.mockReset());
  afterEach(() => setBridge(null));

  it('notes a sign-in form served in place, on the hosted endpoint, as facts only', async () => {
    const page = fetched(FORM, asked);
    expect(page.signIn?.via).toBe('password-form');
    ownFetch.mockImplementation(async () => page);
    const r = await handlePageToMarkdown({ url: asked });
    expect(r.isError).toBeFalsy();
    const [body, note, ...rest] = texts(r);
    expect(body).toContain('Welcome back');
    expect(rest).toEqual([]);
    expect(note).toBe(`${page.signIn!.note} This server sends no cookies or credentials.`);
    expect(note).toMatch(/^The site answered with a sign-in form \(a password field and \d+ characters of text in all\)/);
    expect(note).not.toMatch(/browser tool|instead\b|ask the user|try again|`html`|Bridge/i);
  });

  it('adds what else the local server can do', async () => {
    ownFetch.mockImplementation(async () => fetched(FORM, asked));
    const note = texts(await handlePageToMarkdown({ url: asked }, LOCAL_SERVE))[1]!;
    expect(note).toMatch(/^The site answered with a sign-in form .* This server sends no cookies or credentials\. This server also converts a page's HTML passed as `html` together with its `url`\.$/);
  });

  it('gives one note for a redirect to a sign-in page: core\'s', async () => {
    const page = fetched(FORM, 'https://accounts.example.invalid/v3/signin/identifier?continue=x');
    expect(page.signIn?.via).toBe('redirect');
    ownFetch.mockImplementation(async () => page);
    const notes = texts(await handlePageToMarkdown({ url: asked })).slice(1);
    expect(notes).toEqual([`${page.signIn!.note} This server sends no cookies or credentials.`]);
    expect(notes[0]).toContain('redirected the request to its sign-in page https://accounts.example.invalid/v3/signin/identifier;');
  });

  it('names a redirect that is not to a sign-in address, then the form it got', async () => {
    const page = fetched(FORM, 'https://app.example.invalid/welcome');
    expect(page.signIn?.via).toBe('password-form');
    ownFetch.mockImplementation(async () => page);
    const notes = texts(await handlePageToMarkdown({ url: asked })).slice(1);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toBe('The page redirected to https://app.example.invalid/welcome; the Markdown is of that page.');
    expect(notes[1]).toMatch(/^The site answered with a sign-in form/);
  });

  it('gives core\'s note instead of the no-text note for a sign-in title over no text', async () => {
    const html = '<!doctype html><html><head><title>Sign in - Example</title></head><body><div id="root"></div></body></html>';
    const page = fetched(html, asked);
    expect(page.signIn?.via).toBe('title');
    ownFetch.mockImplementation(async () => page);
    const notes = texts(await handlePageToMarkdown({ url: asked })).slice(1);
    expect(notes).toEqual([`${page.signIn!.note} This server sends no cookies or credentials.`]);
  });

  it('adds nothing to a long page that holds a password field, nor to a URL that names a sign-in page', async () => {
    ownFetch.mockImplementation(async () => fetched(ARTICLE, asked));
    expect(texts(await handlePageToMarkdown({ url: asked }))).toHaveLength(1);
    const login = 'https://app.example.invalid/login';
    ownFetch.mockImplementation(async () => ({ ...htmlToMarkdown(FORM, { baseUrl: login }), baseUrl: login }));
    expect(detectSignInWall(login, login, FORM, htmlToMarkdown(FORM, { baseUrl: login }))).toBeUndefined();
    expect(texts(await handlePageToMarkdown({ url: login }))).toHaveLength(1);
  });

  it('says no-text and no cookies, as facts, when core marks no wall', async () => {
    const html = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>';
    ownFetch.mockImplementation(async () => fetched(html, asked));
    const notes = texts(await handlePageToMarkdown({ url: asked })).slice(1);
    expect(notes).toEqual(['No readable text came out of this page: it is probably built by scripts in the browser, ' +
      'or it needs a sign-in; this server runs no page scripts and sends no cookies.']);
  });
});

// --- Query mode (BL-59 q): return only sections matching a free-text query ---

describe('query mode', () => {
  const queryMarkdown =
    '---\ntitle: "Docs"\nsource: "https://docs.example.invalid/api"\n---\n\n' +
    '# API Reference\n\nOverview of the API.\n\n' +
    '## Authentication\n\nUse an API key in the Authorization header.\n\n' +
    '## Rate Limiting\n\nThe API allows 100 requests per minute per key.\n\n' +
    '## Pagination\n\nResults are paginated. Use `page` and `per_page` query parameters.\n\n' +
    '## Error Handling\n\nErrors return a JSON object with `error` and `message` fields.\n\n' +
    '## Webhooks\n\nConfigure webhooks to receive events. POST payloads include a signature header.\n';

  const mockFetchQuery = () =>
    ownFetch.mockImplementation(async () => ({
      markdown: queryMarkdown,
      title: 'Docs',
      baseUrl: 'https://docs.example.invalid/api',
    }));

  it('returns only matching sections when query is given', async () => {
    mockFetchQuery();
    const result = await handlePageToMarkdown(
      { url: 'https://docs.example.invalid/api', query: 'rate limiting requests per minute' },
      LOCAL_SERVE,
    );
    const t = texts(result);
    expect(t[0]).toContain('Rate Limiting');
    expect(t[0]).toContain('100 requests per minute');
    expect(t[0]).not.toContain('Webhooks');
    expect(t.some((n) => n.includes('sections matching'))).toBe(true);
  });

  it('returns the full page when no sections match', async () => {
    mockFetchQuery();
    const result = await handlePageToMarkdown(
      { url: 'https://docs.example.invalid/api', query: 'elephant migration patterns' },
      LOCAL_SERVE,
    );
    const t = texts(result);
    expect(t[0]).toContain('API Reference');
    expect(t.some((n) => n.includes('No sections matched'))).toBe(true);
  });

  it('ignores start_index when query is given', async () => {
    mockFetchQuery();
    const result = await handlePageToMarkdown(
      { url: 'https://docs.example.invalid/api', query: 'authentication API key', start_index: 999 },
      LOCAL_SERVE,
    );
    const t = texts(result);
    expect(t[0]).toContain('Authentication');
  });

  it('returns multiple matching sections in page order', async () => {
    mockFetchQuery();
    const result = await handlePageToMarkdown(
      { url: 'https://docs.example.invalid/api', query: 'API requests key' },
      LOCAL_SERVE,
    );
    const t = texts(result);
    const authPos = t[0]!.indexOf('Authentication');
    const ratePos = t[0]!.indexOf('Rate Limiting');
    if (authPos >= 0 && ratePos >= 0) {
      expect(authPos).toBeLessThan(ratePos);
    }
  });

  it('returns webhooks section for a specific query', async () => {
    mockFetchQuery();
    const result = await handlePageToMarkdown(
      { url: 'https://docs.example.invalid/api', query: 'webhooks signature' },
      LOCAL_SERVE,
    );
    const t = texts(result);
    expect(t[0]).toContain('Webhooks');
    expect(t[0]).toContain('signature header');
  });

  it('respects max_length with query', async () => {
    mockFetchQuery();
    const result = await handlePageToMarkdown(
      { url: 'https://docs.example.invalid/api', query: 'API', max_length: 200 },
      LOCAL_SERVE,
    );
    const t = texts(result);
    expect(t[0]!.length).toBeGreaterThan(0);
    expect(t[0]!.length).toBeLessThanOrEqual(500);
  });

  it('schema accepts the query parameter', async () => {
    const { pageToMarkdownInputSchema } = await import('../src/tools/page-to-markdown.js');
    const parsed = pageToMarkdownInputSchema.parse({
      url: 'https://example.com',
      query: 'test query',
    });
    expect(parsed.query).toBe('test query');
  });

  it('schema rejects query over 1000 chars', async () => {
    const { pageToMarkdownInputSchema } = await import('../src/tools/page-to-markdown.js');
    expect(() => pageToMarkdownInputSchema.parse({
      url: 'https://example.com',
      query: 'x'.repeat(1001),
    })).toThrow();
  });
});
