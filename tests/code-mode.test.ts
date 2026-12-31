// read_pages_with_code (0.15.0, T414b): the sandbox, its limits, its errors, and the reads going through the same
// page_to_markdown handler as a direct call. Small limits keep the slow stops quick.
import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  CODE_LIMITS,
  CODE_TOOL_NAME,
  READ_OPTIONS,
  codeToolOn,
  handleReadPagesWithCode,
  readPagesWithCodeDefinition,
  runProgram,
  splitFrontmatter,
  type CodeLimits,
  type PageReader,
} from '../src/tools/code-mode.js';
import { LOCAL_SERVE, handlePageToMarkdown } from '../src/tools/page-to-markdown.js';

const texts = (r: CallToolResult): string[] => r.content.map((c) => (c.type === 'text' ? c.text : ''));
const first = (r: CallToolResult): string => texts(r)[0] ?? '';

interface Stub extends PageReader { calls: Array<Record<string, unknown>>; maxInFlight: number }
const stub = (opts: { delay?: number; body?: string; fail?: string; never?: boolean } = {}): Stub => {
  let inFlight = 0;
  const fn = (async (args: Record<string, unknown>) => {
    fn.calls.push(args);
    inFlight += 1;
    fn.maxInFlight = Math.max(fn.maxInFlight, inFlight);
    if (opts.never) await new Promise(() => {});
    await new Promise((r) => setTimeout(r, opts.delay ?? 5));
    inFlight -= 1;
    if (opts.fail) return { isError: true, content: [{ type: 'text' as const, text: opts.fail }] };
    const md = opts.body ?? `# Page ${String(args.url)}\n\nPrice: 10 USD\n`;
    return {
      content: [
        { type: 'text' as const, text: `---\ntitle: "T \\"${String(args.url)}\\""\nsource: "${String(args.url)}"\n---\n\n${md}` },
        { type: 'text' as const, text: 'a note' },
      ],
    };
  }) as Stub;
  fn.calls = [];
  fn.maxInFlight = 0;
  return fn;
};

const quick: CodeLimits = { ...CODE_LIMITS, cpuMs: 300, wallMs: 2_000 };
const run = (code: string, reader: PageReader = stub(), limits: CodeLimits = quick) => runProgram(code, reader, limits);

describe(`${CODE_TOOL_NAME} — definition and switch`, () => {
  it('is read-only, open-world, and needs code', () => {
    expect(readPagesWithCodeDefinition.name).toBe('read_pages_with_code');
    expect(readPagesWithCodeDefinition.annotations.readOnlyHint).toBe(true);
    expect(readPagesWithCodeDefinition.annotations.openWorldHint).toBe(true);
    expect(readPagesWithCodeDefinition.annotations.destructiveHint).toBe(false);
    expect(readPagesWithCodeDefinition.inputSchema.required).toEqual(['code']);
    expect(readPagesWithCodeDefinition.inputSchema.additionalProperties).toBe(false);
  });

  it('states when it pays off and every limit, from the limits themselves', () => {
    const d = readPagesWithCodeDefinition.description;
    expect(d).toContain('two or more pages');
    expect(d).toContain('call page_to_markdown');
    expect(d).toContain(`at most ${CODE_LIMITS.reads} reads (${CODE_LIMITS.concurrency} at a time)`);
    expect(d).toContain(`${CODE_LIMITS.cpuMs / 1000} s of the program's own running time`);
    expect(d).toContain('64 MiB');
    expect(d).toContain('24,000 characters is cut');
    for (const o of READ_OPTIONS) expect(d).toContain(o);
  });

  it('PAGE2AI_CODE=off, 0, false or no hide it; anything else lists it', () => {
    expect(codeToolOn({})).toBe(true);
    expect(codeToolOn({ PAGE2AI_CODE: '' })).toBe(true);
    expect(codeToolOn({ PAGE2AI_CODE: 'on' })).toBe(true);
    for (const v of ['off', 'OFF', ' off ', '0', 'false', 'no']) expect(codeToolOn({ PAGE2AI_CODE: v })).toBe(false);
  });

  it('refuses input without code, empty code, and code over the size cap', async () => {
    for (const bad of [{}, { code: '' }, { code: 'x'.repeat(CODE_LIMITS.codeChars + 1) }, { code: 42 }]) {
      const r = await handleReadPagesWithCode(bad, stub());
      expect(r.isError).toBe(true);
      expect(first(r)).toMatch(/^Invalid input: code/);
    }
  });
});

describe(`${CODE_TOOL_NAME} — programs`, () => {
  it('runs a function body, an async arrow, and a body that opens with an async helper', async () => {
    expect(first(await run('return 1 + 1'))).toBe('2');
    expect(first(await run('async () => { return "arrow" };'))).toBe('arrow');
    expect(first(await run('async function f() { return 3 }\nreturn await f();'))).toBe('3');
  });

  it('returns a string as it is and anything else as JSON', async () => {
    expect(first(await run('return "plain"'))).toBe('plain');
    expect(JSON.parse(first(await run('return { a: [1, 2] }')))).toEqual({ a: [1, 2] });
  });

  it('says the code did not compile, with its own line', async () => {
    const r = await run('const a = 1;\nreturn (;');
    expect(r.isError).toBe(true);
    expect(first(r)).toMatch(/^The code did not compile: SyntaxError/);
    expect(first(r)).toContain('program.js:2');
  });

  it('reports a throw with the program\'s own frames only', async () => {
    const r = await run('const x = 1;\nthrow new Error("boom");');
    expect(r.isError).toBe(true);
    expect(first(r)).toBe('The program threw: Error: boom\nat __main (program.js:2:16)');
  });

  it('asks for a return when the program returns nothing and logged nothing', async () => {
    const r = await run('const x = 1;');
    expect(r.isError).toBe(true);
    expect(first(r)).toContain('end it with `return`');
    const logged = await run('console.log("only this")');
    expect(logged.isError).toBeUndefined();
    expect(texts(logged)[1]).toBe('console output:\nonly this');
  });

  it('keeps console output, cut at its cap', async () => {
    const r = await run('console.log("a", { b: 1 }); console.warn("w"); return "done"');
    expect(texts(r).slice(0, 2)).toEqual(['done', 'console output:\na {"b":1}\n[warn] w']);
    const long = await run('for (let i = 0; i < 100; i++) console.log("x".repeat(100)); return 1', stub(), { ...quick, logChars: 500 });
    const logs = texts(long)[1]!;
    expect(logs).toContain('--- console output cut at 500 characters ---');
    expect(logs.length).toBeLessThan(700);
  });

  it('cuts a long result at resultChars with a TRUNCATED line', async () => {
    const r = await run('return "x".repeat(30000)');
    const body = first(r);
    expect(body.startsWith('x'.repeat(CODE_LIMITS.resultChars) + '\n--- TRUNCATED: the program returned 30,000 characters')).toBe(true);
    expect(body.indexOf('\n')).toBe(CODE_LIMITS.resultChars);
  });

  it('starts every call with a fresh sandbox, and two calls can run at once', async () => {
    await run('globalThis.leftover = 1; return 1');
    expect(first(await run('return typeof leftover'))).toBe('undefined');
    const [a, b] = await Promise.all([
      run('const p = await page2ai.read("https://a.example/"); return p.title', stub({ delay: 50 })),
      run('const p = await page2ai.read("https://b.example/"); return p.title', stub({ delay: 20 })),
    ]);
    expect([first(a), first(b)]).toEqual(['T "https://a.example/"', 'T "https://b.example/"']);
  });
});

describe(`${CODE_TOOL_NAME} — page2ai.read`, () => {
  it('reads in parallel, in order, with title, meta, markdown, length and notes', async () => {
    const s = stub({ delay: 30 });
    const r = await run('const r = await Promise.all(["https://a.example/", "https://b.example/"].map((u) => page2ai.read(u))); return r;', s);
    const pages = JSON.parse(first(r));
    expect(pages.map((p: { url: string }) => p.url)).toEqual(['https://a.example/', 'https://b.example/']);
    expect(pages[0]).toMatchObject({ ok: true, title: 'T "https://a.example/"', truncated: false, notes: ['a note'] });
    expect(pages[0].meta.source).toBe('https://a.example/');
    expect(pages[0].markdown).toBe('# Page https://a.example/\n\nPrice: 10 USD\n');
    expect(pages[0].length).toBe(pages[0].markdown.length);
    expect(texts(r).at(-1)).toMatch(/^Ran \d+\.\d s; page2ai\.read calls: 2\.$/);
  });

  it('passes the options on, with frontmatter on, and refuses any other option', async () => {
    const s = stub();
    await run('return await page2ai.read("https://a.example/", { query: "price", max_length: 500, timeout_ms: 3000 })', s);
    expect(s.calls[0]).toEqual({ url: 'https://a.example/', include_frontmatter: true, query: 'price', max_length: 500, timeout_ms: 3000 });
    const r = await run('return await page2ai.read("https://a.example/", { html: "<p>x</p>" })', s);
    expect(JSON.parse(first(r))).toEqual({
      ok: false,
      url: 'https://a.example/',
      error: `page2ai.read: unknown option "html"; it takes ${READ_OPTIONS.join(', ')}`,
    });
    expect(s.calls).toHaveLength(1);
  });

  it('a page that cannot be read resolves to ok: false with the reason, and the footer counts it', async () => {
    const r = await run('return await page2ai.read("https://x.example/")', stub({ fail: 'HTTP 403 from the site' }));
    expect(JSON.parse(first(r))).toEqual({ ok: false, url: 'https://x.example/', error: 'HTTP 403 from the site' });
    expect(texts(r).at(-1)).toContain('page2ai.read calls: 1 (1 could not read their page)');
  });

  it('refuses a url that is not a string and options that are not an object', async () => {
    expect(first(await run('return await page2ai.read(42)'))).toContain('url must be a string');
    expect(first(await run('return await page2ai.read("https://a.example/", "x")'))).toContain('options must be an object');
  });

  it('keeps to the read cap and to the concurrency cap', async () => {
    const s = stub({ delay: 40 });
    const ok = await run('const u = Array.from({ length: 7 }, (_, i) => "https://x.example/" + i); return (await Promise.all(u.map((x) => page2ai.read(x)))).length', s, { ...quick, concurrency: 3, reads: 7 });
    expect(first(ok)).toBe('7');
    expect(s.maxInFlight).toBe(3);
    const over = await run('const u = Array.from({ length: 4 }, (_, i) => "https://x.example/" + i); return (await Promise.all(u.map((x) => page2ai.read(x)))).length', stub(), { ...quick, reads: 3 });
    expect(over.isError).toBe(true);
    expect(first(over)).toContain('this program already made 3 reads, the most one call of read_pages_with_code may make');
  });

  it('cuts one page to readChars inside the sandbox and says so', async () => {
    const r = await run('const p = await page2ai.read("https://a.example/"); return { length: p.length, kept: p.markdown.length, truncated: p.truncated }', stub({ body: 'y'.repeat(5000) }), { ...quick, readChars: 1000 });
    expect(JSON.parse(first(r))).toEqual({ length: 5000, kept: 1000, truncated: true });
  });

  it('goes through page_to_markdown\'s own guards: a private address and a file: url are refused', async () => {
    const { defaultMaxLength: _size, ...serve } = LOCAL_SERVE;
    const reader: PageReader = (a) => handlePageToMarkdown(a, serve);
    const r = await handleReadPagesWithCode({ code: 'return [await page2ai.read("http://127.0.0.1:8080/admin"), await page2ai.read("file:///etc/passwd")]' }, reader);
    const [loopback, file] = JSON.parse(first(r));
    expect(loopback.ok).toBe(false);
    expect(loopback.error).toMatch(/SSRF|private|blocked/i);
    expect(file.ok).toBe(false);
    expect(file.error).toMatch(/Invalid input: url/);
  });
});

describe(`${CODE_TOOL_NAME} — limits`, () => {
  it('stops an endless loop at its running-time budget', async () => {
    const t0 = Date.now();
    const r = await run('while (true) {}');
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(r.isError).toBe(true);
    expect(first(r)).toMatch(/^The program used up its 0\.3 s of running time and was stopped \(InternalError: interrupted\)/);
  });

  it('does not count waiting for a page as running time', async () => {
    // Work after the wait: QuickJS polls the budget every few thousand bytecodes, so a short tail would never be asked.
    const r = await run('const p = await page2ai.read("https://slow.example/"); let s = 0; for (let i = 0; i < 300000; i++) s += i; return String(p.ok && s > 0)', stub({ delay: 600 }));
    expect(first(r)).toBe('true');
  });

  it('stops a catastrophic regex', async () => {
    const r = await run('return /^(a+)+$/.test("a".repeat(34) + "!")');
    expect(r.isError).toBe(true);
    expect(first(r)).toContain('running time');
  });

  it('stops a program that fills its memory', async () => {
    const r = await run('const a = []; while (true) a.push("x".repeat(1e5));', stub(), { ...quick, cpuMs: 20_000, memoryBytes: 4 * 1024 * 1024 });
    expect(r.isError).toBe(true);
    expect(first(r)).toMatch(/^The program ran out of its 4 MiB of memory and was stopped/);
  }, 30_000);

  it('stops deep recursion inside QuickJS, before V8\'s own stack runs out', async () => {
    const r = await run('const f = (n) => f(n + 1) + 1; return f(0);', stub(), CODE_LIMITS);
    expect(r.isError).toBe(true);
    expect(first(r)).toMatch(/^The program went too deep and was stopped: InternalError: stack overflow/);
    const depth = await run('let d = 0; const f = () => { d++; f(); }; try { f(); } catch (e) { return d; }', stub(), CODE_LIMITS);
    expect(Number(first(depth))).toBeGreaterThan(500);
  });

  it('ends at the wall limit with the reads still waiting, and a read that lands later is ignored', async () => {
    const r = await run('return await page2ai.read("https://slow.example/")', stub({ delay: 1_500 }), { ...quick, wallMs: 400 });
    expect(r.isError).toBe(true);
    expect(first(r)).toContain('ran out of its 0.4 s and was stopped, with 1 page2ai.read call(s) still waiting');
    await new Promise((resolve) => setTimeout(resolve, 1_300)); // the read lands on a closed sandbox: no throw
  });

  it('ends at once when the program waits on a promise nothing will settle', async () => {
    const t0 = Date.now();
    const r = await run('await new Promise(() => {}); return 1');
    expect(Date.now() - t0).toBeLessThan(300);
    expect(first(r)).toContain('waiting on a promise that nothing will settle');
  });
});

describe(`${CODE_TOOL_NAME} — the sandbox holds nothing of the host (negative control)`, () => {
  it('has no fetch, require, process, timers, WebAssembly, XHR, QuickJS std/os, or the host hooks', async () => {
    const names = ['fetch', 'require', 'process', 'setTimeout', 'setInterval', 'WebAssembly', 'XMLHttpRequest', 'std', 'os', '__p2a_read', '__p2a_log', 'Buffer', 'module'];
    const r = await run(`return [${names.map((x) => `typeof ${x}`).join(', ')}].join(',')`);
    expect(first(r)).toBe(names.map(() => 'undefined').join(','));
  });

  it('import(), eval, Function and constructor chains reach nothing of the host', async () => {
    expect(first(await run('return await import("node:fs").then(() => "loaded", (e) => "refused: " + e)'))).toBe("refused: ReferenceError: could not load module 'node:fs'");
    expect(first(await run('return [eval("typeof require"), Function("return typeof process")(), (0, eval)("typeof globalThis.__p2a_read")].join(",")'))).toBe('undefined,undefined,undefined');
    expect(first(await run('return [({}).constructor.constructor("return typeof process")(), page2ai.read.constructor("return typeof require")].map(String).join(",")'))).toMatch(/^undefined,/);
    expect(first(await run('return Object.getOwnPropertyNames(globalThis).filter((k) => k.startsWith("__")).join(",")'))).toBe('');
  });
});

describe(`${CODE_TOOL_NAME} — a hostile program stays inside its budget (Copilot's review of PR #135)`, () => {
  it('a thrown object whose toJSON never ends is stopped, not left to hang the server', async () => {
    const t0 = Date.now();
    const r = await run('throw { toJSON() { while (true) {} } }');
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(r.isError).toBe(true);
  }, 15_000);

  it('replacing JSON.stringify, String, Promise.resolve or Promise.prototype.then does not reach the host', async () => {
    const t0 = Date.now();
    const loop = '() => ({ toString() { while (true) {} } })';
    const r = await run(`JSON.stringify = ${loop}; String = ${loop}; return { a: 1 }`);
    expect(JSON.parse(first(r))).toEqual({ a: 1 });
    const p = await run('Promise.resolve = () => { while (true) {} }; Promise.prototype.then = function () { while (true) {} }; return "ok"');
    expect(first(p)).toBe('ok');
    expect(Date.now() - t0).toBeLessThan(3_000);
  }, 15_000);

  it('a long thrown message is cut at resultChars like a returned value', async () => {
    const r = await run('throw new Error("x".repeat(30000))');
    expect(r.isError).toBe(true);
    expect(first(r)).toContain('--- TRUNCATED: the error ran to 30,');
    expect(first(r).length).toBeLessThan(CODE_LIMITS.resultChars + 300);
  });

  it('reads still queued when the program ends are never started', async () => {
    const s = stub({ delay: 20 });
    const r = await run('for (let i = 0; i < 5; i++) page2ai.read("https://q.example/" + i); return "early"', s, { ...quick, concurrency: 1 });
    expect(first(r)).toBe('early');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(s.calls).toHaveLength(0);
  });
});

describe(`${CODE_TOOL_NAME} — the title and meta come with every read`, () => {
  const PLANS = '<html><head><title>Plans</title></head><body><h1>Plans</h1><p>Intro text here.</p>' +
    '<h2>Pricing</h2><p>Price: 10 USD a month.</p><h2>Support</h2><p>Mail us any day.</p></body></html>';
  const { defaultMaxLength: _size, ...rest } = LOCAL_SERVE;
  const url = 'https://shop.example/plans';

  it('a query read keeps the page\'s title and source', async () => {
    const reader: PageReader = (a) => handlePageToMarkdown({ ...a, html: PLANS }, { ...rest, metaEveryPart: true });
    const r = await handleReadPagesWithCode({ code: `const q = await page2ai.read("${url}", { query: "price" }); return [q.title, q.meta.source, q.markdown.includes("10 USD"), q.markdown.includes("Mail us")]` }, reader);
    expect(JSON.parse(first(r))).toEqual(['Plans', url, true, false]);
  });

  it('a later part opens with the frontmatter when metaEveryPart is on, and only then', async () => {
    const whole = first(await handlePageToMarkdown({ url, html: PLANS }, rest) as CallToolResult);
    const fm = whole.slice(0, whole.indexOf('\n---\n', 3) + 5);
    const at = whole.length - 30;
    const on = first(await handlePageToMarkdown({ url, html: PLANS, start_index: at }, { ...rest, metaEveryPart: true }) as CallToolResult);
    const off = first(await handlePageToMarkdown({ url, html: PLANS, start_index: at }, rest) as CallToolResult);
    // Each call converts the page again, so only captured_at differs between them.
    const sameTime = (s: string) => s.replace(/captured_at: "[^"]*"/, 'captured_at: "T"');
    expect(fm.startsWith('---\ntitle: "Plans"')).toBe(true);
    expect(sameTime(on)).toBe(sameTime(`${fm}\n${whole.slice(at)}`));
    expect(off).toBe(whole.slice(at));
  });
});

describe('splitFrontmatter', () => {
  it('reads core\'s JSON-quoted values and returns the body after the frontmatter', () => {
    const { meta, body } = splitFrontmatter('---\ntitle: "A \\"q\\": b"\nsource: "https://example.com/a"\n---\n\n# A\n\ntext\n');
    expect(meta).toEqual({ title: 'A "q": b', source: 'https://example.com/a' });
    expect(body).toBe('# A\n\ntext\n');
  });

  it('leaves a text without frontmatter as it is', () => {
    expect(splitFrontmatter('# A\n')).toEqual({ meta: {}, body: '# A\n' });
    expect(splitFrontmatter('---\nno end')).toEqual({ meta: {}, body: '---\nno end' });
  });
});
