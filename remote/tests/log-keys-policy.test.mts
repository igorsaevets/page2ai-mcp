// P2A-108 (T388): the privacy policy (public/privacy.html) names every field the hosted server can write to its
// log, and no field it no longer writes. The server's fields are read from server.mts with the TypeScript parser:
// the object of log() itself and of every log({...}) call, and the request line's `entry` (its initializer and
// every `entry.x = ...`); for `...hostOnlyEntry(e)`, every field core's hostOnlyEntry() can return, read the same
// way from core's own code. The policy's fields are its data-log-key attributes. The controls plant a field in the
// server's code and one in the policy, and both must be reported, so the test cannot pass by reading nothing; a
// live server's lines must hold only documented fields. Also checked: stdout is written by log() alone, and every
// value written to stderr passes withoutUrls(), which cuts a web address to its host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { hostOnlyEntry } from '@page2ai/core';
import { withoutUrls } from '../lib/log-safe.mts';

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

interface Found { keys: Set<string>; problems: string[] }

const nameOf = (name: ts.PropertyName): string | undefined =>
  ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;

/** The top-level keys an object literal writes; `spread` answers a spread with its keys or with a problem. */
const objectKeys = (obj: ts.ObjectLiteralExpression, spread: (e: ts.Expression) => string[] | string, out: Found): void => {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p)) {
      const key = nameOf(p.name);
      if (key === undefined) out.problems.push(`a key this test cannot read: ${p.getText()}`);
      else out.keys.add(key);
    } else if (ts.isShorthandPropertyAssignment(p)) {
      out.keys.add(p.name.text);
    } else if (ts.isSpreadAssignment(p)) {
      const keys = spread(p.expression);
      if (typeof keys === 'string') out.problems.push(keys);
      else keys.forEach((k) => out.keys.add(k));
    } else {
      out.problems.push(`a property this test cannot read: ${p.getText()}`);
    }
  }
};

const isCallOf = (node: ts.Node, name: string): node is ts.CallExpression =>
  ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;

/** `process.<stream>.write` */
const isWrite = (node: ts.Expression, stream: 'stdout' | 'stderr'): boolean =>
  ts.isPropertyAccessExpression(node) && node.name.text === 'write'
  && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === stream
  && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'process';

const isAssignment = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node)
  && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

const within = (node: ts.Node, outer: ts.Node | undefined): boolean => {
  for (let n: ts.Node | undefined = node; n; n = n.parent) if (n === outer) return true;
  return false;
};

/** Every field core's hostOnlyEntry() can return: `const out = {...}` and every `out.x = ...` in its code. */
const hostOnlyKeys = (): Found => {
  const found: Found = { keys: new Set(), problems: [] };
  const entry = fileURLToPath(import.meta.resolve('@page2ai/core'));
  const pkg = join('@page2ai', 'core');
  const root = entry.slice(0, entry.lastIndexOf(pkg) + pkg.length);
  const files = readdirSync(join(root, 'dist'), { recursive: true })
    .map((f) => join(root, 'dist', String(f)))
    .filter((f) => f.endsWith('.js') && readFileSync(f, 'utf8').includes('export const hostOnlyEntry'));
  if (files.length !== 1) {
    found.problems.push(`hostOnlyEntry is defined in ${files.length} files of core's dist, expected 1`);
    return found;
  }
  const file = ts.createSourceFile(files[0], readFileSync(files[0], 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let fn: ts.Node | undefined;
  const findFn = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'hostOnlyEntry') fn = node.initializer;
    ts.forEachChild(node, findFn);
  };
  findFn(file);
  if (!fn) {
    found.problems.push(`no \`const hostOnlyEntry = \` in ${files[0].split(sep).slice(-3).join('/')}`);
    return found;
  }
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'out' && node.initializer
      && ts.isObjectLiteralExpression(node.initializer)) {
      objectKeys(node.initializer, (e) => `a spread in hostOnlyEntry's out: ...${e.getText()}`, found);
    }
    if (isAssignment(node) && ts.isPropertyAccessExpression(node.left)
      && ts.isIdentifier(node.left.expression) && node.left.expression.text === 'out') {
      found.keys.add(node.left.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  if (found.keys.size === 0) found.problems.push("no `const out = {...}` read from core's hostOnlyEntry");
  return found;
};

/** Every field server.mts can write to stdout, and every way it writes that this test cannot vouch for. */
const serverLogKeys = (source: string, hostOnly: ReadonlySet<string>): Found => {
  const found: Found = { keys: new Set(), problems: [] };
  const file = ts.createSourceFile('server.mts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let logFn: ts.Node | undefined;
  const findLog = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'log') logFn = node.initializer;
    ts.forEachChild(node, findLog);
  };
  findLog(file);
  if (!logFn) found.problems.push('no `const log = ...` in server.mts');

  const spreadInLog = (e: ts.Expression): string[] | string => {
    if (ts.isIdentifier(e) && e.text === 'entry') return []; // the request line: its fields are read below
    if (isCallOf(e, 'hostOnlyEntry')) return [...hostOnly];
    return `a spread this test cannot read: ...${e.getText()}`;
  };
  const withoutUrlsCall = (e: ts.Expression): boolean => isCallOf(e, 'withoutUrls');

  const visit = (node: ts.Node): void => {
    // log() itself: the object it writes (`t` and the caller's fields)
    if (logFn && node.parent && within(node, logFn) && ts.isObjectLiteralExpression(node)) {
      objectKeys(node, (e) => (ts.isIdentifier(e) && e.text === 'entry' ? [] : `a spread in log(): ...${e.getText()}`), found);
    }
    // log({...})
    if (isCallOf(node, 'log')) {
      const [arg] = node.arguments;
      if (arg && ts.isObjectLiteralExpression(arg)) objectKeys(arg, spreadInLog, found);
      else found.problems.push(`log() called with something other than an object literal: ${node.getText()}`);
    }
    // const entry = {...}
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'entry' && node.initializer) {
      if (ts.isObjectLiteralExpression(node.initializer)) {
        objectKeys(node.initializer, (e) => `a spread into entry: ...${e.getText()}`, found);
      } else {
        found.problems.push(`entry set from something other than an object literal: ${node.getText()}`);
      }
    }
    // entry.x = ... / entry['x'] = ...
    if (isAssignment(node)) {
      const left = node.left;
      if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === 'entry') {
        found.keys.add(left.name.text);
      } else if (ts.isElementAccessExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === 'entry') {
        if (ts.isStringLiteral(left.argumentExpression)) found.keys.add(left.argumentExpression.text);
        else found.problems.push(`a field of entry this test cannot read: ${left.getText()}`);
      }
    }
    // Object.assign(entry, ...)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'assign'
      && node.arguments.length > 0 && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === 'entry') {
      found.problems.push(`fields copied into entry: ${node.getText()}`);
    }
    // stdout and console: log() alone (api/mcp.ts writes with console.log inside its log(), T406)
    if (ts.isCallExpression(node) && isWrite(node.expression, 'stdout') && !within(node, logFn)) {
      found.problems.push(`stdout written outside log(): ${node.getText()}`);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'console' && !within(node, logFn)) {
      found.problems.push(`console used: ${node.getText()}`);
    }
    // stderr: every value it gets passes withoutUrls()
    if (ts.isCallExpression(node) && isWrite(node.expression, 'stderr')) {
      const [arg] = node.arguments;
      if (arg && ts.isTemplateExpression(arg)) {
        for (const span of arg.templateSpans) {
          if (!withoutUrlsCall(span.expression)) found.problems.push(`stderr gets ${span.expression.getText()} without withoutUrls()`);
        }
      } else if (arg && !ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg) && !withoutUrlsCall(arg)) {
        found.problems.push(`stderr gets ${arg.getText()} without withoutUrls()`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
};

const policyKeys = (html: string): Set<string> => new Set([...html.matchAll(/data-log-key="([^"]+)"/g)].map((m) => m[1]));

const compare = (logged: ReadonlySet<string>, documented: ReadonlySet<string>): { undocumented: string[]; stale: string[] } => ({
  undocumented: [...logged].filter((k) => !documented.has(k)).sort(),
  stale: [...documented].filter((k) => !logged.has(k)).sort(),
});

test('every field the server can log is named in the privacy policy, and the policy names no other', () => {
  const core = hostOnlyKeys();
  assert.deepEqual(core.problems, []);
  const server = serverLogKeys(read('../server.mts'), core.keys);
  assert.deepEqual(server.problems, []);
  // A floor, so that a parser that reads nothing cannot pass: 13 request-line fields, 10 server-line fields and
  // core's not-read fields were read on 2026-12-14.
  assert.ok(server.keys.size >= 35, `only ${server.keys.size} fields read: ${[...server.keys].join(', ')}`);
  // The policy covers both hosts, and since T410 the Vercel function writes fields the container does not (field, issue,
  // scheme): a field the policy names is stale only when neither writes it.
  const vercel = serverLogKeys(read('../api/mcp.ts'), core.keys);
  assert.deepEqual(vercel.problems, []);
  const documented = policyKeys(read('../public/privacy.html'));
  assert.deepEqual(compare(server.keys, documented).undocumented, []);
  assert.deepEqual(compare(new Set([...server.keys, ...vercel.keys]), documented).stale, []);
});

test('control: a field planted in the server, one the policy names in vain, and an unchecked write are all reported', () => {
  const core = hostOnlyKeys();
  const planted = `${read('../server.mts')}
const plantedT388 = (entry: Record<string, unknown>): void => {
  entry.planted_entry_t388 = 1;
  log({ planted_line_t388: 1 });
  process.stdout.write('planted');
  process.stderr.write(\`\${String(entry)}\`);
  console.log('planted');
};
`;
  const server = serverLogKeys(planted, core.keys);
  assert.equal(server.problems.length, 3, server.problems.join('\n'));
  const html = `${read('../public/privacy.html')}<code data-log-key="gone_t388">gone_t388</code>`;
  const vercel = serverLogKeys(read('../api/mcp.ts'), core.keys);
  assert.deepEqual(compare(new Set([...server.keys, ...vercel.keys]), policyKeys(html)), {
    undocumented: ['planted_entry_t388', 'planted_line_t388'],
    stale: ['gone_t388'],
  });
});

test("core's hostOnlyEntry: what it returns for a full entry is read from its code, and holds hosts only", () => {
  const core = hostOnlyKeys();
  const full = {
    time: '2026-12-14T00:00:00.000Z', kind: 'failed', url: 'https://example.com/private-t388?token=SECRET-T388#frag-t388',
    site: 'example.com', reason: 'bot-wall', wall: 'cloudflare-challenge', message: 'HTTP 403 for https://example.com/private-t388',
    status: 403, code: 'ECONNRESET', causes: ['Error: https://example.com/private-t388'],
    final_url: 'https://www.example.com/private-t388', redirects: [{ from: 'https://example.com/private-t388', status: 301, to: 'https://www.example.com/private-t388' }],
    headers: { server: 'cloudflare', 'cf-mitigated': 'challenge' },
    robots: { file: 'https://example.com/robots.txt', group: '*', rule: 'Disallow: /x', line: 2, crawl_delay_s: 5, retry_after_s: 60 },
    robots_unread: [{ file: 'https://example.com/robots.txt', reason: 'http-status' }],
    elapsed_ms: 5, user_agent: 'page2ai-core/0.0.0', core: '0.0.0',
  } as unknown as Parameters<typeof hostOnlyEntry>[0];
  const out = hostOnlyEntry(full);
  assert.deepEqual(Object.keys(out).filter((k) => !core.keys.has(k)), []);
  assert.ok(Object.keys(out).length >= 15, `only ${Object.keys(out).length} fields returned`);
  const text = JSON.stringify(out);
  for (const secret of ['private-t388', 'SECRET-T388', 'frag-t388']) assert.ok(!text.includes(secret), `${secret} in ${text}`);
});

test("withoutUrls: a web address keeps its host only; the stack's own file: frames stay", () => {
  const e = new Error('HTTP 403 for https://user-t388:pw-t388@example.com/private-t388/a?token=SECRET-T388#frag-t388 '
    + '(see wss://socket.example.net/live-t388)');
  const text = withoutUrls(e.stack ?? '');
  for (const secret of ['user-t388', 'pw-t388', 'private-t388', 'SECRET-T388', 'frag-t388', 'live-t388']) {
    assert.ok(!text.includes(secret), `${secret} in ${text}`);
  }
  assert.ok(text.includes('https://example.com/...'), text);
  assert.ok(text.includes('wss://socket.example.net/...'), text);
  assert.match(text, /log-keys-policy\.test\.mts:\d+:\d+/, 'the stack frame of this test survives');
  assert.equal(withoutUrls('no address here'), 'no address here');
  assert.equal(withoutUrls('at http://[::1]:9/x-t388.'), 'at http://[::1]:9/...');
});

const freePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
};

test('server.mts: the lines a running server writes hold only fields the policy names', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => { out += d; });
  child.stderr.on('data', (d: string) => { out += d; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${out.slice(-400)}`)), 30_000);
    const poll = setInterval(() => {
      if (out.includes('"event":"listening"')) { clearTimeout(timer); clearInterval(poll); resolve(); }
    }, 50);
    child.on('exit', (code) => { clearTimeout(timer); clearInterval(poll); reject(new Error(`server exited ${code}: ${out.slice(-400)}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const rpc = (body: unknown): Promise<Response> => fetch(`${base}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'Google' },
    body: JSON.stringify(body),
  });
  await (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).text();
  await (await rpc({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'page_to_markdown', arguments: { url: 'http://page2ai-log-test-t388.invalid/private-t388?token=SECRET-T388' } },
  })).text();
  await (await fetch(`${base}/privacy.html?from=query-t388`)).text();
  await (await fetch(`${base}/missing-t388`)).text();

  const lines = (): Record<string, unknown>[] => out.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && lines().filter((l) => 's' in l).length < 4) await new Promise((r) => setTimeout(r, 50));
  const all = lines();
  assert.ok(all.filter((l) => 's' in l).length >= 4, `four request lines, got: ${out.slice(-800)}`);
  assert.ok(all.some((l) => l.event === 'not-read'), 'a not-read line for the .invalid host');
  assert.ok(all.some((l) => l.ua === 'google' && l.rpc === 'tools/call'), 'the request line marks the Google user agent');
  const documented = policyKeys(read('../public/privacy.html'));
  const seen = new Set(all.flatMap((l) => Object.keys(l)));
  assert.deepEqual([...seen].filter((k) => !documented.has(k)).sort(), []);
  for (const secret of ['private-t388', 'SECRET-T388', 'query-t388']) assert.ok(!out.includes(secret), `${secret} in the log`);
});

// P2A-147 (T406): on Vercel the function writes "not-read" lines of its own (api/mcp.ts, vercelNotRead and
// logRateLimited); they too may hold only the fields the policy names. Read with the same parser as server.mts.
test('every field the Vercel function can log is named in the privacy policy', () => {
  const core = hostOnlyKeys();
  assert.deepEqual(core.problems, []);
  const api = serverLogKeys(read('../api/mcp.ts'), core.keys);
  assert.deepEqual(api.problems, []);
  // A floor: t, event, kind, reason, site, url, scope and core's not-read fields were read on 2026-12-25; field, issue
  // and scheme since T410 (2026-12-26), for the calls refused before a page is read.
  assert.ok(api.keys.size >= 18, `only ${api.keys.size} fields read: ${[...api.keys].join(', ')}`);
  for (const key of ['t', 'event', 'kind', 'reason', 'site', 'url', 'scope', 'field', 'issue', 'scheme']) {
    assert.ok(api.keys.has(key), `${key} not read from api/mcp.ts: ${[...api.keys].join(', ')}`);
  }
  assert.deepEqual(compare(api.keys, policyKeys(read('../public/privacy.html'))).undocumented, []);
});
