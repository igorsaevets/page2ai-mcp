// Web Bot Auth on the hosted server (core 0.4.34+; lib/web-bot-auth.mts, server.mts):
// 1. loadSigner: both variables or neither; a key it cannot read leaves the server unsigned, and the reason names
//    the kind of failure without quoting the key.
// 2. The MCP tool's own fetch carries the signature, through the same imports as server.mts: if a second
//    @page2ai/core sat under @page2ai/mcp, setRequestSigner would set a signer the tool never sees. undici's own
//    request headers (diagnostics channel) for robots.txt and the page, verified with node:crypto over a base built
//    here by hand; a control call without the signer carries none. Needs the network (example.com); skipped without.
// 3. server.mts end to end: the signed key directory at the well-known path and, on a dedicated identity host, at
//    '/'; the site keeps '/'; 404 on other hosts and without a key; the 'listening' line names the keyid, never the key.
// Every key is generated here, per run; none is printed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import diagnostics from 'node:diagnostics_channel';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ed25519Thumbprint, setRequestSigner } from '@page2ai/core';
import { handlePageToMarkdown } from '@page2ai/mcp/dist/tools/page-to-markdown.js';
import { SITE_ORIGIN } from '../api/mcp.ts';
import { directoryFor, loadSigner } from '../lib/web-bot-auth.mts';

const AGENT = 'https://fetcher.example';
const WELL_KNOWN = '/.well-known/http-message-signatures-directory';

const newKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwkText = JSON.stringify(privateKey.export({ format: 'jwk' }));
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return { publicKey, jwkText, b64: Buffer.from(jwkText).toString('base64url'), x };
};

test('loadSigner: both variables or neither; a key it cannot read is named, never quoted', () => {
  const k = newKey();
  assert.equal(loadSigner({}).state, 'off');
  assert.match(loadSigner({ PAGE2AI_WBA_KEY: k.b64 }).state, /^off: PAGE2AI_WBA_KEY is set, PAGE2AI_WBA_AGENT is not/);
  assert.match(loadSigner({ PAGE2AI_WBA_AGENT: AGENT }).state, /^off: PAGE2AI_WBA_AGENT is set, PAGE2AI_WBA_KEY is not/);
  for (const value of [k.jwkText, k.b64, `  ${k.b64}\n`]) {
    const s = loadSigner({ PAGE2AI_WBA_KEY: value, PAGE2AI_WBA_AGENT: AGENT });
    assert.equal(s.state, 'on');
    assert.equal(s.signer?.keyid, ed25519Thumbprint(k.x));
    assert.equal(s.agentHost, 'fetcher.example');
  }
  const publicOnly = JSON.stringify(k.publicKey.export({ format: 'jwk' }));
  const cases: [string, string, RegExp][] = [
    [`zz-not-a-jwk-${k.b64.slice(0, 16)}`, AGENT, /^off: PAGE2AI_WBA_KEY is not a JWK/],
    [publicOnly, AGENT, /^off: PAGE2AI_WBA_KEY was not accepted \(\w+\)$/],
    [k.b64, 'http://fetcher.example', /^off: PAGE2AI_WBA_AGENT must be an https origin/],
    [k.b64, 'https://fetcher.example/keys', /^off: PAGE2AI_WBA_AGENT must be an https origin/],
    [k.b64, 'https://Fetcher.example', /^off: PAGE2AI_WBA_AGENT must be an https origin/],
    [k.b64, 'not a url', /^off: PAGE2AI_WBA_AGENT is not a URL/],
  ];
  for (const [value, agent, why] of cases) {
    const s = loadSigner({ PAGE2AI_WBA_KEY: value, PAGE2AI_WBA_AGENT: agent });
    assert.match(s.state, why);
    assert.equal(s.signer, undefined);
    assert.ok(!s.state.includes(value.slice(0, 14)), 'the reason quotes the key');
  }
});

test('directoryFor: if the agent is the site itself, / stays the site page and the well-known path serves the key', () => {
  const k = newKey();
  const site = new URL(SITE_ORIGIN).host;
  const onSite = loadSigner({ PAGE2AI_WBA_KEY: k.b64, PAGE2AI_WBA_AGENT: SITE_ORIGIN });
  assert.equal(onSite.state, 'on');
  assert.equal(directoryFor(onSite, site, '/', 'GET', site), undefined, '/ on the site host is the site');
  assert.equal(directoryFor(onSite, site, WELL_KNOWN, 'GET', site)?.status, 200);
  assert.equal(directoryFor(onSite, 'fetcher.example', WELL_KNOWN, 'GET', site)?.status, 404);
  const dedicated = loadSigner({ PAGE2AI_WBA_KEY: k.b64, PAGE2AI_WBA_AGENT: AGENT });
  assert.equal(directoryFor(dedicated, 'FETCHER.example', '/', 'GET', site)?.status, 200, 'a dedicated host serves / too');
  assert.equal(directoryFor(dedicated, site, '/', 'GET', site), undefined);
});

const online = await lookup('example.com').then(() => true, () => false);

test("the MCP tool's own fetch carries the signature (one core copy); without the signer it carries none",
  { skip: online ? false : 'no network: example.com does not resolve' }, async () => {
    const k = newKey();
    const s = loadSigner({ PAGE2AI_WBA_KEY: k.b64, PAGE2AI_WBA_AGENT: AGENT });
    assert.ok(s.signer);
    const seen: { origin: string; path: string; method: string; headers: Map<string, string> }[] = [];
    const onCreate = (message: unknown): void => {
      const r = (message as { request: { origin: unknown; path: string; method: string; headers: unknown } }).request;
      const headers = new Map<string, string>();
      if (Array.isArray(r.headers)) {
        for (let i = 0; i + 1 < r.headers.length; i += 2) headers.set(String(r.headers[i]).toLowerCase(), String(r.headers[i + 1]));
      } else {
        for (const line of String(r.headers ?? '').split('\r\n')) {
          const colon = line.indexOf(':');
          if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
        }
      }
      seen.push({ origin: String(r.origin), path: r.path, method: r.method, headers });
    };
    const call = () => handlePageToMarkdown({ url: 'https://example.com/', timeout_ms: 15000, include_images: false, include_frontmatter: false });
    diagnostics.subscribe('undici:request:create', onCreate);
    try {
      setRequestSigner(s.signer);
      await call();
      const signed = seen.filter((r) => r.origin.includes('example.com'));
      assert.ok(signed.some((r) => r.path === '/robots.txt'), `robots.txt request seen: ${signed.map((r) => r.path)}`);
      assert.ok(signed.some((r) => r.path === '/'), 'page request seen');
      for (const r of signed) {
        const input = r.headers.get('signature-input') ?? '';
        const m = /^sig1=(\("@method" "@authority" "@path" "signature-agent"\))(;.*)$/.exec(input);
        assert.ok(m, `signature-input on ${r.path}: ${input.slice(0, 70)}`);
        assert.equal(r.headers.get('signature-agent'), `"${AGENT}"`);
        assert.ok(m[2].includes(`keyid="${ed25519Thumbprint(k.x)}"`) && m[2].includes('tag="web-bot-auth"'));
        const base = [
          `"@method": ${r.method}`,
          '"@authority": example.com',
          `"@path": ${r.path}`,
          `"signature-agent": "${AGENT}"`,
          `"@signature-params": ${m[1]}${m[2]}`,
        ].join('\n');
        const sig = Buffer.from(/^sig1=:([^:]+):$/.exec(r.headers.get('signature') ?? '')?.[1] ?? '', 'base64');
        assert.ok(verify(null, Buffer.from(base), k.publicKey, sig), `signature verifies on ${r.path}`);
      }
      seen.length = 0;
      setRequestSigner(undefined);
      await call();
      const control = seen.filter((r) => r.origin.includes('example.com'));
      assert.ok(control.length > 0, 'control call made a request');
      for (const r of control) assert.equal(r.headers.get('signature'), undefined, `unsigned control on ${r.path}`);
    } finally {
      setRequestSigner(undefined);
      diagnostics.unsubscribe('undici:request:create', onCreate);
    }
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

const startServer = async (t: TestContext, env: Record<string, string>) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_WBA_KEY: '', PAGE2AI_WBA_AGENT: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => { out += d; });
  child.stderr.on('data', (d: string) => { out += d; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no 'listening' line in 30 s")), 30_000);
    const poll = setInterval(() => {
      if (out.includes('"event":"listening"')) { clearTimeout(timer); clearInterval(poll); resolve(); }
    }, 50);
    child.on('exit', (code) => { clearTimeout(timer); clearInterval(poll); reject(new Error(`server exited ${code}`)); });
  });
  const line = out.split('\n').find((l) => l.includes('"event":"listening"')) ?? '{}';
  const listening = JSON.parse(line) as {
    wba?: { state?: string; keyid?: string; agent?: string };
    robots_unreachable?: string;
  };
  return { port, wba: listening.wba ?? {}, robotsUnreachable: listening.robots_unreachable, output: () => out };
};

const get = (port: number, path: string, host: string, method = 'GET') =>
  new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });

test('server.mts: the signed key directory at the well-known path, and at / on a dedicated identity host', async (t) => {
  const k = newKey();
  const srv = await startServer(t, { PAGE2AI_WBA_KEY: k.b64, PAGE2AI_WBA_AGENT: AGENT });
  assert.equal(srv.wba.state, 'on');
  assert.equal(srv.wba.keyid, ed25519Thumbprint(k.x));
  assert.equal(srv.wba.agent, AGENT);
  // T389: where it signs, a page whose robots.txt cannot be read is not requested (core 0.5.5).
  assert.equal(srv.robotsUnreachable, 'refuse');

  const d = await get(srv.port, WELL_KNOWN, 'fetcher.example');
  assert.equal(d.status, 200);
  assert.equal(d.headers['content-type'], 'application/http-message-signatures-directory+json');
  assert.equal(Number(d.headers['content-length']), Buffer.byteLength(d.body));
  assert.equal(d.headers['cache-control'], 'max-age=3600, no-transform', 'core\'s max-age kept, no proxy transform');
  const set = JSON.parse(d.body) as { keys: Record<string, unknown>[] };
  assert.equal(set.keys.length, 1);
  assert.equal(set.keys[0].x, k.x);
  assert.equal(set.keys[0].d, undefined, 'the private part is served');
  assert.equal(d.headers['content-digest'], `sha-256=:${createHash('sha256').update(d.body).digest('base64')}:`);
  const input = String(d.headers['signature-input']);
  const m = /^binding=(\("@authority";req "content-digest"\))(;.*)$/.exec(input);
  assert.ok(m, `one proof labelled binding: ${input.slice(0, 70)}`);
  const base = [
    '"@authority";req: fetcher.example',
    `"content-digest": ${d.headers['content-digest']}`,
    `"@signature-params": ${m[1]}${m[2]}`,
  ].join('\n');
  const sig = Buffer.from(/^binding=:([^:]+):$/.exec(String(d.headers.signature))?.[1] ?? '', 'base64');
  assert.ok(verify(null, Buffer.from(base), k.publicKey, sig), 'the directory proof verifies');

  const root = await get(srv.port, '/', 'fetcher.example');
  assert.equal(root.status, 200);
  assert.equal(root.headers['content-type'], 'application/http-message-signatures-directory+json');
  assert.equal(root.body, d.body);
  const site = await get(srv.port, '/', 'page2ai.igorsaevets.com');
  assert.equal(site.status, 200);
  assert.match(String(site.headers['content-type']), /^text\/html/, 'the site keeps its page at /');
  assert.equal((await get(srv.port, WELL_KNOWN, 'other.example')).status, 404);
  const head = await get(srv.port, WELL_KNOWN, 'fetcher.example', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(head.headers['content-length'], d.headers['content-length']);
  assert.equal((await get(srv.port, WELL_KNOWN, 'fetcher.example', 'POST')).status, 405);
  assert.ok(!srv.output().includes(k.b64.slice(10, 40)) && !srv.output().includes(k.jwkText.slice(-30)), 'the key is printed');
});

test('server.mts: without a key, or with one it cannot read, it runs unsigned and the directory is 404', async (t) => {
  const plain = await startServer(t, {});
  assert.equal(plain.wba.state, 'off');
  assert.equal(plain.wba.keyid, undefined);
  assert.equal(plain.robotsUnreachable, 'request', "unsigned keeps core's default");
  assert.equal((await get(plain.port, WELL_KNOWN, 'fetcher.example')).status, 404);

  const unreadable = `zz-not-a-jwk-${'Q'.repeat(32)}`;
  const bad = await startServer(t, { PAGE2AI_WBA_KEY: unreadable, PAGE2AI_WBA_AGENT: AGENT });
  assert.match(String(bad.wba.state), /^off: PAGE2AI_WBA_KEY is not a JWK/);
  assert.equal(bad.robotsUnreachable, 'request');
  assert.equal((await get(bad.port, WELL_KNOWN, 'fetcher.example')).status, 404);
  assert.match(String((await get(bad.port, '/', 'fetcher.example')).headers['content-type']), /^text\/html/);
  assert.ok(!bad.output().includes(unreadable), 'the unreadable key is printed');
});
