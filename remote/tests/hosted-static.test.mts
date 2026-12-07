// The container's server (server.mts) serves hosted/ over public/ (T363): this host's OpenAI
// domain-verification token belongs to the ChatGPT plugin whose MCP URL is this host, while Vercel keeps
// serving public/'s token for the plugin published on page2ai-mcp-remote.vercel.app. On ffe3386 (no
// hosted/ layer) the first test fails: the server answered public/'s token.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TOKEN_PATH = '.well-known/openai-apps-challenge';

const freePort = async (): Promise<number> => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
};

test('server.mts answers the challenge path with hosted/ token, as text/plain no-store, and keeps public/ pages', async (t) => {
  const hostedToken = readFileSync(new URL(`../hosted/${TOKEN_PATH}`, import.meta.url), 'utf8');
  const publicToken = readFileSync(new URL(`../public/${TOKEN_PATH}`, import.meta.url), 'utf8');
  assert.notEqual(hostedToken, publicToken, 'the two plugins have different tokens');
  assert.match(hostedToken, /^[A-Za-z0-9_-]{20,}$/, 'the exact token, no newline');

  const port = await freePort();
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill(); });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => { out += d; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${out.slice(-400)}`)), 30_000);
    child.stdout.on('data', (d: string) => {
      out += d;
      if (out.includes('"event":"listening"')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${out.slice(-400)}`)); });
  });

  const res = await fetch(`http://127.0.0.1:${port}/${TOKEN_PATH}`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), hostedToken);
  assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const privacy = await fetch(`http://127.0.0.1:${port}/privacy.html`);
  assert.equal(privacy.status, 200, 'public/ pages are still served');
  assert.equal(await privacy.text(), readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8'));
});
