#!/usr/bin/env node
// Asserts that PAGE2AI_BRIDGE=off keeps the built server off every port (P2A-087). Until 0.11.1 every local
// server opened an Agent Bridge listener on 127.0.0.1, key or no key, and nothing turned it off:
// PAGE2AI_BRIDGE_PORT only moved it. Each Claude Code session, Claude Desktop, Cursor and `claude -p` job took one
// port of 3025-3032.
//
// Two arms, each on a free port of its own:
//   control  PAGE2AI_BRIDGE_PORT=<p>                     the server listens on <p>: proves the probe sees a listener
//   off      PAGE2AI_BRIDGE=off, PAGE2AI_BRIDGE_PORT=<q>, nothing listens on <q>, the log says «bridge off» and that
//            and a PAGE2AI_BRIDGE_KEY made for the run   the key is not used (never the key), the server still
//                                                        answers initialize and exits 0 when stdin closes
//
//   node scripts/bridge-off.mjs dist/index.js     # exit 1 unless both arms hold
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

const entry = process.argv[2];
if (!entry) {
  process.stderr.write('usage: node scripts/bridge-off.mjs <server entry, e.g. dist/index.js>\n');
  process.exit(2);
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

// 'open' when something accepts a connection on the port, else the error code (ECONNREFUSED when nothing listens).
const probe = (port) => new Promise((resolve) => {
  const sock = net.connect({ host: '127.0.0.1', port });
  const done = (result) => { sock.destroy(); resolve(result); };
  sock.once('connect', () => done('open'));
  sock.once('error', (e) => done(e.code ?? e.message));
  setTimeout(() => done('timeout'), 3000).unref();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Starts the server with these bridge variables (and none of this shell's PAGE2AI_*), sends initialize, waits for
// `until` in its log, probes the port, closes stdin and waits for the exit.
const arm = async (vars, port, until) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('PAGE2AI_')));
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...env, ...vars } });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge-off', version: '0' } },
  }) + '\n');

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !(out.includes('"result"') && err.includes(until))) await sleep(100);
  await sleep(500); // a listener that would still open has had its turn
  const port_ = await probe(port);
  child.stdin.end();
  const code = await Promise.race([exited, sleep(5000).then(() => 'still running')]);
  if (code === 'still running') child.kill('SIGKILL');
  return { answered: out.includes('"result"'), err, probe: port_, code };
};

const p = await freePort();
const q = await freePort();
const fails = [];

const control = await arm({ PAGE2AI_BRIDGE_PORT: String(p) }, p, `bridge ready on ws://127.0.0.1:${p}`);
if (control.probe !== 'open') fails.push(`control: nothing accepted a connection on ${p} (${control.probe}), so the probe proves nothing`);
if (!control.answered) fails.push('control: the server did not answer initialize');

// A key made for this run: the switch wins over it, and the log says the key is not used without printing it.
const key = randomBytes(32).toString('base64url');
const off = await arm({ PAGE2AI_BRIDGE: 'off', PAGE2AI_BRIDGE_PORT: String(q), PAGE2AI_BRIDGE_KEY: key }, q, 'ready on stdio');
if (off.probe !== 'ECONNREFUSED') fails.push(`off: port ${q} answered ${off.probe}; expected ECONNREFUSED (nothing listening)`);
if (!off.err.includes('bridge off (PAGE2AI_BRIDGE=off)')) fails.push('off: the log has no «bridge off (PAGE2AI_BRIDGE=off)» line');
if (!off.err.includes('PAGE2AI_BRIDGE_KEY is set and not used')) fails.push('off: the log does not say that the key set is not used');
if (off.err.includes(key)) fails.push('off: the log holds the key');
if (off.err.includes('bridge listening')) fails.push('off: the log says «bridge listening»');
if (!off.answered) fails.push('off: the server did not answer initialize');
if (off.code !== 0) fails.push(`off: exit ${off.code} after stdin closed; expected 0`);

if (fails.length) {
  for (const f of fails) console.log(`FAIL: ${f}`);
  process.exit(1);
}
console.log(`OK: with PAGE2AI_BRIDGE=off nothing listened on ${q} (${off.probe}), the log said «bridge off», the server ` +
  `answered initialize and exited ${off.code}; the control arm listened on ${p}`);
