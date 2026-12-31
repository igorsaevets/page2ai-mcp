#!/usr/bin/env node
// Asserts read_pages_with_code over stdio on the built server (0.15.0, T414b): the local server lists it beside
// page_to_markdown, runs a program, refuses a private address through page_to_markdown's own guard inside it, and
// PAGE2AI_CODE=off hides it and refuses its calls. Fails on 0.14.0, which lists one tool. No network is used.
//
//   node scripts/code-stdio.mjs dist/index.js     # exit 1 unless every check holds
import { spawn } from 'node:child_process';

const entry = process.argv[2];
if (!entry) {
  process.stderr.write('usage: node scripts/code-stdio.mjs <server entry, e.g. dist/index.js>\n');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One server per arm: initialize, then each request in turn; returns the answers by id and the server's log.
const session = async (vars, requests) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('PAGE2AI_')));
  const child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, PAGE2AI_BRIDGE: 'off', ...vars },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const answers = new Map();
  const waitFor = async (id) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      // Only whole lines: a pipe chunk can end inside a JSON-RPC message, whose rest arrives in the next chunk.
      for (const line of out.split('\n').slice(0, -1)) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          if (m.id !== undefined) answers.set(m.id, m);
        } catch {
          answers.set('noise', line);
        }
      }
      if (answers.has(id)) return answers.get(id);
      await sleep(50);
    }
    return null;
  };
  send({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'code-stdio', version: '0' } } });
  await waitFor(0);
  send({ method: 'notifications/initialized' });
  for (const r of requests) {
    send(r);
    await waitFor(r.id);
  }
  child.stdin.end();
  const code = await Promise.race([exited, sleep(5000).then(() => 'still running')]);
  if (code === 'still running') child.kill('SIGKILL');
  return { answers, err };
};

const call = (id, code) => ({ id, method: 'tools/call', params: { name: 'read_pages_with_code', arguments: { code } } });
const text = (a) => (a?.result?.content ?? []).map((c) => c.text).join('\n');
const fails = [];

const on = await session({}, [
  { id: 1, method: 'tools/list' },
  call(2, 'const t = ["a", "b"].map((x) => x.toUpperCase()); return t.join("+")'),
  call(3, 'return await page2ai.read("http://127.0.0.1:9/private")'),
  call(4, 'while (true) {}'),
]);
const names = (on.answers.get(1)?.result?.tools ?? []).map((t) => t.name);
if (names.join(',') !== 'page_to_markdown,read_pages_with_code') fails.push(`on: tools/list gave [${names}], expected [page_to_markdown,read_pages_with_code]`);
if (!text(on.answers.get(2)).startsWith('A+B')) fails.push(`on: the program's result was ${JSON.stringify(text(on.answers.get(2)).slice(0, 120))}, expected "A+B"`);
const refused = text(on.answers.get(3));
if (!/"ok": false/.test(refused) || !/SSRF|private|blocked/i.test(refused)) fails.push(`on: a private address inside the program was not refused by the guard: ${JSON.stringify(refused.slice(0, 200))}`);
if (on.answers.get(4)?.result?.isError !== true || !/running time/.test(text(on.answers.get(4)))) fails.push('on: an endless loop did not come back as a running-time stop');
if (!on.err.includes('read_pages_with_code: on')) fails.push('on: the log has no «read_pages_with_code: on» line');
if (on.answers.has('noise')) fails.push(`on: stdout carried a line that is not JSON-RPC: ${JSON.stringify(String(on.answers.get('noise')).slice(0, 120))}`);

const off = await session({ PAGE2AI_CODE: 'off' }, [{ id: 1, method: 'tools/list' }, call(2, 'return 1')]);
const offNames = (off.answers.get(1)?.result?.tools ?? []).map((t) => t.name);
if (offNames.join(',') !== 'page_to_markdown') fails.push(`off: tools/list gave [${offNames}], expected [page_to_markdown]`);
if (off.answers.get(2)?.result?.isError !== true || !text(off.answers.get(2)).includes('Unknown tool')) fails.push('off: a call of the hidden tool was not refused as unknown');
if (!off.err.includes('read_pages_with_code: off (PAGE2AI_CODE=off)')) fails.push('off: the log has no «read_pages_with_code: off» line');

if (fails.length) {
  for (const f of fails) console.log(`FAIL: ${f}`);
  process.exit(1);
}
console.log('OK: two tools listed, a program ran, a private address was refused inside it, an endless loop stopped; PAGE2AI_CODE=off lists one tool and refuses the other');
