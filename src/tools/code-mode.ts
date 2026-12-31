// read_pages_with_code (0.15.0, T414b): the model writes a short JavaScript program, the program reads pages with
// `page2ai.read()` inside a QuickJS-WASM sandbox, and only the program's result comes back to the model, so the
// pages' text stays out of the model's context. Cloudflare calls the pattern Code Mode
// (https://blog.cloudflare.com/code-mode-mcp/, 2026-02-20); its executor runs on Workers' Dynamic Workers, so this one
// runs QuickJS (quickjs-emscripten-core + the release-sync variant, pinned) inside this Node process instead
// (D:\WEB to MD\.memory\DECISIONS.md, T414).
//
// Every read goes through the page_to_markdown handler the caller passes in: the same URL guards, robots.txt reading,
// Agent Bridge path and refusals as a direct call. The sandbox holds nothing else: QuickJS-WASM has no network, files,
// timers, modules or Node APIs, and this file adds only `page2ai.read` and `console`. One runtime per call, disposed
// when the call ends. The local stdio server lists the tool (PAGE2AI_CODE=off hides it); the hosted endpoint does not.
import type { CallToolResult } from '@modelcontextprotocol/server';
import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSSyncVariant,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import { z } from 'zod';

export const CODE_TOOL_NAME = 'read_pages_with_code';
export const CODE_SWITCH_ENV = 'PAGE2AI_CODE';

export interface CodeLimits {
  /** page2ai.read calls one program may make. */
  reads: number;
  /** Reads in flight at once; the others wait for a free slot. */
  concurrency: number;
  /** The program's own running time; time spent waiting for pages does not count. */
  cpuMs: number;
  /** The whole call, waiting for pages included. */
  wallMs: number;
  memoryBytes: number;
  stackBytes: number;
  /** The result handed back to the model. */
  resultChars: number;
  /** One page's Markdown as the program gets it. */
  readChars: number;
  /** console output kept for the model. */
  logChars: number;
  /** The program's source. */
  codeChars: number;
}

// Measured in T414b before they were set (D:\AI_Scratch\web-to-md\t414b-work\limits_t414b.json): a warm call starts in
// about 2 ms; ten pages of 1,000,000 characters each, kept at once, fit in the memory cap (0.3 s); a pass of a regex
// over every line of a 628,000-character page took 72 ms in all; an endless loop stops at 2.0 s and a catastrophic
// regex at 2.0 s. Two stops are slower than the CPU budget: QuickJS checks the budget between bytecodes, not inside
// its allocator, so a program that fills its memory stopped after 7.4 s. The stack: with QuickJS's limit at 512 KiB,
// a plain endless recursion overflowed V8's own stack (the wasm frames run on it) before QuickJS noticed; at 128 KiB
// QuickJS stops it (depth 738) and still parses JSON nested 5,000 deep on Node's default stack.
export const CODE_LIMITS: Readonly<CodeLimits> = Object.freeze({
  reads: 10,
  concurrency: 3,
  cpuMs: 2_000,
  wallMs: 60_000,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 128 * 1024,
  resultChars: 24_000,
  readChars: 1_000_000,
  logChars: 4_000,
  codeChars: 20_000,
});

const OFF = new Set(['off', '0', 'false', 'no']);

/** Unset, empty or any other value lists the tool; off, 0, false or no hide it and refuse its calls. */
export const codeToolOn = (env: Record<string, string | undefined>): boolean =>
  !OFF.has((env[CODE_SWITCH_ENV] ?? '').trim().toLowerCase());

/** The options page2ai.read passes on to page_to_markdown; any other key is refused with this list. */
export const READ_OPTIONS = ['query', 'max_length', 'start_index', 'pages', 'include_images', 'timeout_ms'] as const;

const n = (x: number): string => x.toLocaleString('en-US');

const CODE_TEXT =
  'JavaScript run as the body of an async function: use `await` and end with `return <value>` (a string, or anything ' +
  'JSON can hold); `async () => { ... }` works too. Example: `const urls = ["https://example.com/a", ' +
  '"https://example.com/b"]; const pages = await Promise.all(urls.map((u) => page2ai.read(u, { query: "pricing" }))); ' +
  'return pages.map((p) => p.ok ? p.title + ": " + p.markdown.slice(0, 600) : p.url + ": " + p.error);`';

export const readPagesWithCodeDefinition = {
  name: CODE_TOOL_NAME,
  title: 'Read Pages with Code',
  description:
    'Run a short JavaScript program that reads web pages with `await page2ai.read(url, options)` and returns only ' +
    'what you need: the pages\' text stays inside the program, out of your context. It pays off when a task needs two ' +
    'or more pages (compare them, collect a value from each, follow a link) or a few facts from a long page; to read ' +
    'one page whole, call page_to_markdown. page2ai.read reads a page the way page_to_markdown does and takes its ' +
    `options (${READ_OPTIONS.join(', ')}); without max_length it gives the whole page, up to ${n(CODE_LIMITS.readChars)} ` +
    'characters. It resolves to {ok: true, url, title, meta, markdown, length, notes} or, when the page cannot be ' +
    'read, to {ok: false, url, error}: check ok. console.log output comes back too. The program runs in a QuickJS ' +
    'sandbox with no network, files, timers or modules besides page2ai.read. One call allows at most ' +
    `${CODE_LIMITS.reads} reads (${CODE_LIMITS.concurrency} at a time), ${CODE_LIMITS.cpuMs / 1000} s of the program's ` +
    `own running time, ${CODE_LIMITS.memoryBytes / 1024 / 1024} MiB of memory and ${CODE_LIMITS.wallMs / 1000} s in ` +
    `all; a result over ${n(CODE_LIMITS.resultChars)} characters is cut, with a TRUNCATED line.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      code: { type: 'string', minLength: 1, maxLength: CODE_LIMITS.codeChars, description: CODE_TEXT },
    },
    required: ['code'],
    additionalProperties: false,
  },
  annotations: {
    title: 'Read Pages with Code',
    readOnlyHint: true,
    openWorldHint: true,
    idempotentHint: false, // the pages it reads may change between calls
    destructiveHint: false,
  },
};

/** Reads one page: the local server passes page_to_markdown's handler with its own serve options. */
export type PageReader = (args: Record<string, unknown>) => Promise<CallToolResult>;

export interface ReadOk {
  ok: true;
  url: string;
  title: string | null;
  meta: Record<string, string>;
  markdown: string;
  /** The page's Markdown before any cut to readChars. */
  length: number;
  truncated: boolean;
  notes: string[];
}
export interface ReadFail {
  ok: false;
  url: string;
  error: string;
}

// The frontmatter core writes: `key: "<JSON string>"` lines between two `---` lines.
export const splitFrontmatter = (text: string): { meta: Record<string, string>; body: string } => {
  if (!text.startsWith('---\n')) return { meta: {}, body: text };
  const end = text.indexOf('\n---\n', 3);
  if (end < 0) return { meta: {}, body: text };
  const entries: Array<[string, string]> = [];
  for (const line of text.slice(4, end).split('\n')) {
    const m = /^([A-Za-z_][\w-]*):\s?(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[2]!.trim();
    let value = raw;
    if (raw.startsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'string') value = parsed;
      } catch {
        // not a JSON string: keep it as written
      }
    }
    entries.push([m[1]!, value]);
  }
  return { meta: Object.fromEntries(entries), body: text.slice(end + 5).replace(/^\n+/, '') };
};

const textsOf = (r: CallToolResult): string[] =>
  r.content.flatMap((c) => (c.type === 'text' ? [c.text] : []));

const readOne = async (url: string, options: Record<string, unknown>, read: PageReader, limits: CodeLimits):
Promise<ReadOk | ReadFail> => {
  const unknown = Object.keys(options).filter((k) => !(READ_OPTIONS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      url,
      error: `page2ai.read: unknown option ${unknown.map((k) => JSON.stringify(k)).join(', ')}; it takes ${READ_OPTIONS.join(', ')}`,
    };
  }
  const args: Record<string, unknown> = { url, include_frontmatter: true };
  for (const k of READ_OPTIONS) if (options[k] !== undefined) args[k] = options[k];
  let result: CallToolResult;
  try {
    result = await read(args);
  } catch (e) {
    return { ok: false, url, error: `page2ai.read: ${e instanceof Error ? e.message : String(e)}` };
  }
  const texts = textsOf(result);
  if (result.isError) return { ok: false, url, error: texts.join('\n') };
  const [first = '', ...notes] = texts;
  const { meta, body } = splitFrontmatter(first);
  const truncated = body.length > limits.readChars;
  return {
    ok: true,
    url,
    title: meta.title ?? null,
    meta,
    markdown: truncated ? cut(body, limits.readChars) : body,
    length: body.length,
    truncated,
    notes,
  };
};

// A cut never splits a surrogate pair.
const cut = (s: string, max: number): string => {
  const end = max > 0 && /[\uD800-\uDBFF]/.test(s.charAt(max - 1)) ? max - 1 : max;
  return s.slice(0, end);
};

// The guest's own setup, run before the program. The host functions are taken into a closure and removed from the
// global object, so the program reaches the host only through page2ai.read and console.
const PRELUDE = `(() => {
  'use strict';
  const hostRead = globalThis.__p2a_read;
  const hostLog = globalThis.__p2a_log;
  delete globalThis.__p2a_read;
  delete globalThis.__p2a_log;
  const show = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return String(v);
    try { const s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }
  };
  const writer = (level) => (...args) => { hostLog(level, args.map(show).join(' ')); };
  globalThis.console = Object.freeze({
    log: writer('log'), info: writer('info'), warn: writer('warn'), error: writer('error'), debug: writer('debug'),
  });
  const read = async (url, options) => {
    if (typeof url !== 'string') throw new TypeError('page2ai.read(url, options): url must be a string');
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
      throw new TypeError('page2ai.read(url, options): options must be an object');
    }
    return JSON.parse(await hostRead(url, JSON.stringify(options === undefined ? {} : options)));
  };
  globalThis.page2ai = Object.freeze({ read });
})();`;

// `async () => ...`, `async function ...`, `() => ...`, `x => ...` or `function ...`: a function to call. Anything
// else is the body of one. A body that opens with an async helper fails to compile as an expression and runs as a body.
const FUNCTION_START = /^(async\b|function\b|\(\s*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;

// The user's first line stays line 1 of the evaluated source, so QuickJS's line numbers are the program's own.
// The wrapper's first statements run before any of the program's own code and take the built-ins it needs, so a
// program that replaces JSON, String, Reflect or Promise.prototype.then cannot get code of its own run outside its
// running-time budget (Copilot on PR #135): the result is always a string or undefined, and it reaches the host
// through DONE_HOOK, called from the sandbox's own job queue, inside the budget. The program's line 1 stays line 1.
const DONE_HOOK = '__p2a_done';
const wrap = (code: string, asFunction: boolean): string => {
  const fn = asFunction ? `(${code.trim().replace(/;+\s*$/, '')}\n)` : `(async () => {${code}\n})`;
  return '(() => { const __then = Promise.prototype.then, __apply = Reflect.apply, __stringify = JSON.stringify,' +
    ` __String = String, __done = globalThis.${DONE_HOOK}; delete globalThis.${DONE_HOOK};` +
    ` const __run = async () => { const __main = ${fn};` +
    ' if (typeof __main !== \'function\') throw new TypeError(\'code must be the body of a function or an async function\');' +
    ' const __value = await __main();' +
    ' if (__value === undefined || typeof __value === \'string\') return __value;' +
    ' const __json = __stringify(__value, null, 2); return __json === undefined ? __String(__value) : __json; };' +
    ' __apply(__then, __run(), [(v) => { __done(1, v); }, (e) => { __done(0, e); }]); })()';
};

let quickjs: Promise<QuickJSWASMModule> | null = null;
const loadQuickJS = (): Promise<QuickJSWASMModule> => {
  quickjs ??= (async () => {
    const [{ newQuickJSWASMModuleFromVariant }, variant] = await Promise.all([
      import('quickjs-emscripten-core'),
      import('@jitl/quickjs-wasmfile-release-sync'),
    ]);
    // The variant's package points "types" at a CommonJS .d.ts for both conditions, so TypeScript types the ESM
    // namespace's default as that module; at run time import() loads dist/index.mjs and the default IS the variant
    // (`type: 'sync'`, checked in T414b).
    return newQuickJSWASMModuleFromVariant(variant.default as unknown as QuickJSSyncVariant);
  })().catch((e: unknown) => {
    quickjs = null; // the next call tries again
    throw e;
  });
  return quickjs;
};

type Outcome = { kind: 'value'; text: string | undefined } | { kind: 'error'; text: string };

// The stack keeps the program's own frames: the prelude's, the wrapper's (past the program's last line) and <eval> go.
const ownFrame = (line: string, userLines: number): boolean => {
  if (line.includes('page2ai-prelude') || line.includes('<eval>')) return false;
  const at = /program\.js:(\d+)/.exec(line);
  return !at || Number(at[1]) <= userLines;
};

const describe = (vm: QuickJSContext, h: QuickJSHandle, userLines = Number.MAX_SAFE_INTEGER): string => {
  try {
    const d: unknown = vm.dump(h);
    if (d !== null && typeof d === 'object') {
      const o = d as { name?: unknown; message?: unknown; stack?: unknown };
      const head = `${typeof o.name === 'string' ? o.name : 'Error'}: ${typeof o.message === 'string' ? o.message : JSON.stringify(d)}`;
      const stack = typeof o.stack === 'string'
        ? o.stack.split('\n').map((l) => l.trim()).filter((l) => l && ownFrame(l, userLines)).slice(0, 4).join('\n')
        : '';
      return stack ? `${head}\n${stack}` : head;
    }
    return String(d) || 'a thrown value that could not be read';
  } catch (e) {
    return `an error that could not be read (${e instanceof Error ? e.message : String(e)})`;
  }
};

const textResult = (texts: string[], isError = false): CallToolResult => ({
  ...(isError ? { isError: true } : {}),
  content: texts.map((text) => ({ type: 'text' as const, text })),
});

/** Runs one program. Exported for tests, which pass small limits and a stub reader. */
export const runProgram = async (code: string, read: PageReader, limits: CodeLimits = CODE_LIMITS):
Promise<CallToolResult> => {
  let QuickJS: QuickJSWASMModule;
  try {
    QuickJS = await loadQuickJS();
  } catch (e) {
    return textResult([
      `${CODE_TOOL_NAME}: the sandbox could not start (${e instanceof Error ? e.message : String(e)}); ` +
      'page_to_markdown still reads pages one by one.',
    ], true);
  }

  const started = performance.now();
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(limits.memoryBytes);
  rt.setMaxStackSize(limits.stackBytes);
  // The program's running time is counted in slices: while QuickJS runs it (evalCode, executePendingJobs), not while
  // it waits for a page. A slice over the budget interrupts the program, and QuickJS's interrupt cannot be caught.
  let cpu = 0;
  let slice = -1;
  rt.setInterruptHandler(() => slice >= 0 && cpu + (performance.now() - slice) > limits.cpuMs);
  const vm = rt.newContext();

  const stats = { reads: 0, failed: 0 };
  const logs: string[] = [];
  let logSize = 0;
  let logsCut = false;
  const deferreds = new Set<QuickJSDeferredPromise>();
  let closed = false;
  let over = false;
  let settle!: (o: Outcome) => void;
  const outcome = new Promise<Outcome>((resolve) => { settle = resolve; });
  const end = (o: Outcome): void => {
    if (over) return;
    over = true;
    settle(o);
  };

  const guest = <T>(fn: () => T): T => {
    const outer = slice < 0;
    if (outer) slice = performance.now();
    try {
      return fn();
    } finally {
      if (outer) {
        cpu += performance.now() - slice;
        slice = -1;
      }
    }
  };

  const mib = limits.memoryBytes / 1024 / 1024;
  const failure = (err: string): Outcome => {
    // The message first: an allocation that fails late in a long run is still a memory stop, not a CPU one.
    if (/out of memory/i.test(err)) {
      return {
        kind: 'error',
        text: `The program ran out of its ${mib} MiB of memory and was stopped (${err.split('\n')[0]}). ` +
          'Keep less: cut each page\'s markdown to the part you need before keeping it, or read with query.',
      };
    }
    if (/stack overflow/i.test(err)) {
      return {
        kind: 'error',
        text: `The program went too deep and was stopped: ${err}\nUse a loop instead of deep recursion.`,
      };
    }
    if (cpu >= limits.cpuMs) {
      return {
        kind: 'error',
        text: `The program used up its ${limits.cpuMs / 1000} s of running time and was stopped (${err.split('\n')[0]}). ` +
          'Do less work in it: fewer passes over each page, no loop that waits by spinning.',
      };
    }
    return { kind: 'error', text: `The program threw: ${err}` };
  };

  // QuickJS raised nothing, the host did: V8's own stack ran out under the wasm frames, or the module failed. The
  // module's memory may be half-written, so this runtime is never touched again and the next call loads a new module.
  let poisoned = false;
  const hostFailure = (e: unknown): void => {
    poisoned = true;
    quickjs = null;
    end({
      kind: 'error',
      text: `The program was stopped: the sandbox itself failed (${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}), ` +
        'most likely from deep recursion or deeply nested data; the next call starts a fresh sandbox. Use a loop ' +
        'instead of deep recursion.',
    });
  };

  // Free slots for reads: release() hands its slot straight to the next waiting read.
  let active = 0;
  const waiting: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < limits.concurrency) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  // A program that waits on a promise nothing will settle (no read in flight, no job queued) ends at once instead of
  // at the wall limit.
  const watchStall = (): void => {
    setImmediate(() => {
      if (over || closed || poisoned) return;
      let jobs: boolean;
      try {
        jobs = rt.hasPendingJob();
      } catch (e) {
        hostFailure(e);
        return;
      }
      if (deferreds.size === 0 && !jobs) {
        end({
          kind: 'error',
          text: 'The program stopped waiting on a promise that nothing will settle: there are no timers or events in ' +
            'this sandbox, only page2ai.read. Await page2ai.read calls and end with `return`.',
        });
      }
    });
  };

  const runJobs = (): void => {
    if (closed || over) return;
    let r: ReturnType<typeof rt.executePendingJobs>;
    try {
      r = guest(() => rt.executePendingJobs());
    } catch (e) {
      hostFailure(e);
      return;
    }
    if (r.error) {
      const err = describe(vm, r.error);
      r.error.dispose();
      end(failure(err));
      return;
    }
    watchStall();
  };

  const hostRead = vm.newFunction('__p2a_read', (urlH, optsH) => {
    const url = vm.getString(urlH);
    const optsJson = vm.getString(optsH);
    if (stats.reads >= limits.reads) {
      throw new Error(
        `page2ai.read: this program already made ${limits.reads} reads, the most one call of ${CODE_TOOL_NAME} may ` +
        'make: read fewer pages per call, or pass query to get only the parts you need',
      );
    }
    stats.reads += 1;
    let options: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(optsJson);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) options = parsed as Record<string, unknown>;
    } catch {
      // the prelude sends JSON.stringify's output
    }
    const d = vm.newPromise();
    deferreds.add(d);
    void (async () => {
      await acquire();
      let result: ReadOk | ReadFail;
      try {
        // A read still queued when the program ended does not start: its page would be fetched for nobody, and the
        // fetch would outlast the call (Copilot on PR #135). Inside the try, so finally hands its slot on.
        if (over || closed || poisoned) return;
        result = await readOne(url, options, read, limits);
      } catch (e) {
        result = { ok: false, url, error: `page2ai.read: ${e instanceof Error ? e.message : String(e)}` };
      } finally {
        release();
      }
      if (poisoned) return;
      if (!result.ok) stats.failed += 1;
      if (closed || over) return;
      try {
        const h = vm.newString(JSON.stringify(result));
        try {
          d.resolve(h);
        } finally {
          h.dispose();
        }
      } catch (e) {
        hostFailure(e);
        return;
      } finally {
        deferreds.delete(d);
        if (!poisoned) d.dispose();
      }
      runJobs();
    })().catch(hostFailure);
    return d.handle;
  });

  const hostLog = vm.newFunction('__p2a_log', (levelH, textH) => {
    if (logsCut) return;
    const level = vm.getString(levelH);
    const text = vm.getString(textH);
    const line = level === 'log' || level === 'info' ? text : `[${level}] ${text}`;
    if (logSize + line.length + 1 > limits.logChars) {
      logsCut = true;
      const room = limits.logChars - logSize;
      if (room > 0) logs.push(cut(line, room));
      logs.push(`--- console output cut at ${n(limits.logChars)} characters ---`);
      return;
    }
    logs.push(line);
    logSize += line.length + 1;
  });

  vm.setProp(vm.global, '__p2a_read', hostRead);
  vm.setProp(vm.global, '__p2a_log', hostLog);
  hostRead.dispose();
  hostLog.dispose();

  const wallTimer = setTimeout(() => end({
    kind: 'error',
    text: `The call ran out of its ${limits.wallMs / 1000} s and was stopped, with ${deferreds.size} page2ai.read ` +
      'call(s) still waiting: read fewer pages per call, or pass a smaller timeout_ms to page2ai.read.',
  }), limits.wallMs);

  const userLines = code.trim().split('\n').length;
  const programError = (h: QuickJSHandle): string => describe(vm, h, userLines);
  try {
    startProgram();
  } catch (e) {
    hostFailure(e);
  }

  function startProgram(): void {
    const prelude = guest(() => vm.evalCode(PRELUDE, 'page2ai-prelude.js'));
    if (prelude.error) {
      const err = guest(() => describe(vm, prelude.error));
      prelude.error.dispose();
      end({ kind: 'error', text: `${CODE_TOOL_NAME}: the sandbox's setup failed: ${err}` });
      return;
    }
    prelude.value.dispose();
    // The wrapper reports the program's end here. It is called from the sandbox's job queue, so reading the value
    // (a thrown object's toJSON or getters included) runs inside the program's running-time budget.
    const done = vm.newFunction(DONE_HOOK, (okH, valueH) => {
      if (over || closed || poisoned) return;
      try {
        if (vm.getNumber(okH) !== 1) {
          end(failure(programError(valueH)));
          return;
        }
        const kind = vm.typeof(valueH);
        if (kind === 'undefined') end({ kind: 'value', text: undefined });
        else if (kind === 'string') end({ kind: 'value', text: vm.getString(valueH) });
        else end({ kind: 'error', text: `${CODE_TOOL_NAME}: the program's result could not be read (a ${kind}).` });
      } catch (e) {
        hostFailure(e);
      }
    });
    vm.setProp(vm.global, DONE_HOOK, done);
    done.dispose();
    const modes = FUNCTION_START.test(code.trim()) ? [true, false] : [false];
    let firstError: string | null = null;
    for (const asFunction of modes) {
      const r = guest(() => vm.evalCode(wrap(code, asFunction), 'program.js'));
      if (r.error) {
        const err = guest(() => programError(r.error));
        r.error.dispose();
        firstError ??= err;
        // A SyntaxError means it did not compile: nothing ran, so the next reading of the code is safe to try.
        if (err.startsWith('SyntaxError') && asFunction && modes.length > 1) continue;
        end(err.startsWith('SyntaxError')
          ? { kind: 'error', text: `The code did not compile: ${firstError}` }
          : failure(err));
        return;
      }
      // The wrapper's own value is undefined: the program's end comes through DONE_HOOK.
      r.value.dispose();
      runJobs();
      return;
    }
  }

  const o = await outcome;
  clearTimeout(wallTimer);
  closed = true;
  if (!poisoned) {
    try {
      for (const d of deferreds) d.dispose();
      vm.dispose();
      rt.dispose();
    } catch (e) {
      // A handle left alive: start the next call from a fresh module rather than one in an unknown state.
      quickjs = null;
      process.stderr.write(`[page2ai-mcp] ${CODE_TOOL_NAME}: sandbox teardown: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  deferreds.clear();

  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const footer = `Ran ${seconds} s; page2ai.read calls: ${stats.reads}` +
    `${stats.failed ? ` (${stats.failed} could not read their page)` : ''}.`;
  const logBlock = logs.length > 0 ? [`console output:\n${logs.join('\n')}`] : [];
  // Every text a program shapes keeps to resultChars, a thrown message included (Copilot on PR #135).
  const capped = (text: string, what: string, hint: string): string => text.length > limits.resultChars
    ? `${cut(text, limits.resultChars)}\n--- TRUNCATED: ${what} ${n(text.length)} characters and this tool returns ` +
      `at most ${n(limits.resultChars)}. ${hint} ---`
    : text;
  if (o.kind === 'error') {
    return textResult([capped(o.text, 'the error ran to', 'Throw a short message, not the page text.'), ...logBlock, footer], true);
  }
  if (o.text === undefined) {
    if (logs.length > 0) return textResult(['The program returned nothing; its console output follows.', ...logBlock, footer]);
    return textResult([
      'The program returned undefined: end it with `return` and the value you need (a string, or anything JSON can hold).',
      footer,
    ], true);
  }
  const body = capped(o.text, 'the program returned', 'Return less: only the fields, lines or slices you need.');
  return textResult([body, ...logBlock, footer]);
};

const inputSchema = (limits: CodeLimits) => z.object({ code: z.string().min(1).max(limits.codeChars) });

export const handleReadPagesWithCode = async (rawInput: unknown, read: PageReader, limits: CodeLimits = CODE_LIMITS):
Promise<CallToolResult> => {
  const parsed = inputSchema(limits).safeParse(rawInput);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return textResult([`Invalid input: ${msg}`], true);
  }
  return runProgram(parsed.data.code, read, limits);
};
