// BL-121: the container's log store (lib/log-store.mts) keeps the "not-read" lines and the request lines with a note
// across a restart; each kept line carries one `id`, printed and stored alike; a new run prints the kept lines inside
// {"event":"replay"}. With no store (no mount, no PAGE2AI_LOG_STORE) every line is the one printed before.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DAY_MAX_BYTES, KEEP_DAYS, MAX_BYTES, isMountPoint, openLogStore, storable } from '../lib/log-store.mts';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'p2a-store-'));
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const notRead = (site: string, t = '2026-12-29T12:00:00.000Z') =>
  ({ t, event: 'not-read', kind: 'refused', reason: 'not-http', site, url: site, p: '/api/mcp' });
const lines = (file: string): Record<string, unknown>[] =>
  readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

test('storable: a not-read line whole, a noted request line without its client tag, nothing else', () => {
  const nr = notRead('example.com');
  assert.equal(storable(nr), nr);
  assert.equal(storable(notRead('127.0.0.1')), null);
  assert.equal(storable(notRead('[::1]')), null);
  const req = { t: 'x', m: 'POST', p: '/api/mcp', c: 'tag', ua: 'google', wait: 3, pf: 'openai', rpc: 'tools/call',
    host: 'example.org', note: 'busy', s: 200, ms: 5 };
  assert.deepEqual(storable(req), { t: 'x', m: 'POST', p: '/api/mcp', s: 200, ms: 5, note: 'busy', pf: 'openai',
    rpc: 'tools/call', host: 'example.org' });
  assert.deepEqual(storable({ ...req, host: '10.0.0.1' }), { t: 'x', m: 'POST', p: '/api/mcp', s: 200, ms: 5,
    note: 'busy', pf: 'openai', rpc: 'tools/call' });
  assert.equal(storable({ t: 'x', m: 'POST', p: '/api/mcp', s: 200 }), null);
  assert.equal(storable({ t: 'x', event: 'listening' }), null);
  assert.equal(storable({ t: 'x', event: 'replay', of: nr }), null);
});

test('isMountPoint reads field 5 of mountinfo, escapes undone; no file means no mount', () => {
  const dir = tmp();
  const info = join(dir, 'mountinfo');
  writeFileSync(info, '22 1 0:20 / / rw - overlay overlay rw\n'
    + '41 22 8:1 /var/lib/docker/volumes/v/_data /app/log-store rw,relatime - ext4 /dev/sda1 rw\n'
    + '42 22 8:1 /x /data/with\\040space rw - ext4 /dev/sda1 rw\n');
  assert.equal(isMountPoint('/app/log-store', info), true);
  assert.equal(isMountPoint('/data/with space', info), true);
  assert.equal(isMountPoint('/app', info), false);
  assert.equal(isMountPoint('/app/log-store', join(dir, 'missing')), false);
  rmSync(dir, { recursive: true, force: true });
});

test('off: no mount and no PAGE2AI_LOG_STORE, or =off, or a path that is no directory; nothing is written', () => {
  const notes: string[] = [];
  const none = openLogStore({}, (w) => notes.push(w));
  // This test cannot run where /app/log-store is a mount point (it is not, on a developer's machine or in CI).
  assert.deepEqual(none.info, { state: 'off', why: 'not-mounted' });
  assert.equal(none.keep(notRead('example.com')), undefined);
  assert.deepEqual(none.replay(), []);
  assert.equal(openLogStore({ PAGE2AI_LOG_STORE: 'off' }, () => {}).info.state, 'off');
  const dir = tmp();
  writeFileSync(join(dir, 'a-file'), '');
  const file = openLogStore({ PAGE2AI_LOG_STORE: join(dir, 'a-file') }, () => {});
  assert.equal(file.info.state, 'off');
  assert.equal(file.info.why, 'unusable: ENOTDIR');
  assert.equal(openLogStore({ PAGE2AI_LOG_STORE: join(dir, 'missing') }, () => {}).info.why, 'unusable: ENOENT');
  assert.deepEqual(notes, []);
  rmSync(dir, { recursive: true, force: true });
});

test('on: one id per kept line, the same in the day file; two identical lines keep two ids; a new run replays them', () => {
  const dir = tmp();
  const a = openLogStore({ PAGE2AI_LOG_STORE: dir }, () => {}, () => NOW);
  assert.equal(a.info.state, 'on');
  assert.equal(a.info.replay, 0);
  const one = a.keep(notRead('example.com'));
  const two = a.keep(notRead('example.com'));
  assert.match(one ?? '', /^[0-9a-f]{8}-1$/);
  assert.match(two ?? '', /^[0-9a-f]{8}-2$/);
  assert.equal(a.keep({ t: '2026-12-29T12:00:01.000Z', event: 'listening' }), undefined);
  const kept = lines(join(dir, '2026-12-29.jsonl'));
  assert.deepEqual(kept, [{ ...notRead('example.com'), id: one }, { ...notRead('example.com'), id: two }]);

  const b = openLogStore({ PAGE2AI_LOG_STORE: dir }, () => {}, () => NOW + 1000);
  assert.deepEqual(b.replay(), kept);
  assert.equal(b.info.replay, 2);
  assert.deepEqual(b.later(), []);
  // A run that is still stopping keeps a line after b's start: b prints it once, a minute on; b's own lines never.
  const late = a.keep(notRead('late.example'));
  b.keep(notRead('mine.example'));
  assert.deepEqual(b.later().map((l) => l.id), [late]);
  assert.deepEqual(b.later(), []);
  rmSync(dir, { recursive: true, force: true });
});

test(`retention: days past ${KEEP_DAYS} and the oldest days past ${MAX_BYTES} bytes are deleted, never today`, () => {
  const dir = tmp();
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  writeFileSync(join(dir, `${day(NOW - KEEP_DAYS * DAY)}.jsonl`), JSON.stringify(notRead('old.example')) + '\n');
  const pad = 'x'.repeat(Math.floor(MAX_BYTES / 3));
  for (const back of [3, 2, 1]) {
    writeFileSync(join(dir, `${day(NOW - back * DAY)}.jsonl`), JSON.stringify({ ...notRead('a.example'), pad }) + '\n');
  }
  writeFileSync(join(dir, 'other.txt'), 'not ours');
  const s = openLogStore({ PAGE2AI_LOG_STORE: dir }, () => {}, () => NOW);
  assert.deepEqual(readdirSync(dir).sort(), [`${day(NOW - 2 * DAY)}.jsonl`, `${day(NOW - DAY)}.jsonl`, 'other.txt']);
  assert.equal(s.info.files, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('a full day keeps no more lines and says so once; a failed write turns the store off and says so once', () => {
  const dir = tmp();
  writeFileSync(join(dir, '2026-12-29.jsonl'), 'x'.repeat(DAY_MAX_BYTES - 10) + '\n');
  const notes: string[] = [];
  const s = openLogStore({ PAGE2AI_LOG_STORE: dir }, (w) => notes.push(w), () => NOW);
  assert.equal(s.keep(notRead('example.com')), undefined);
  assert.equal(s.keep(notRead('example.com')), undefined);
  assert.deepEqual(notes, ['day-full']);
  // The next day takes lines again; then the directory goes away under the store.
  assert.ok(s.keep(notRead('example.com', '2026-12-30T00:00:01.000Z')));
  rmSync(dir, { recursive: true, force: true });
  assert.equal(s.keep(notRead('example.com', '2026-12-30T00:00:02.000Z')), undefined);
  assert.equal(s.keep(notRead('example.com', '2026-12-30T00:00:03.000Z')), undefined);
  assert.deepEqual(notes, ['day-full', 'write-failed: ENOENT']);
});

// The four findings of Copilot's review of PR #134; each case fails on the store as first pushed (9be85d1).
test('a cut line spares the next; the day cap reads the disk; the byte cap holds after an append; quiet days age out', () => {
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  // 1. A crash cut the last line short (no newline): the next kept line still reads back whole.
  const d1 = tmp();
  writeFileSync(join(d1, '2026-12-29.jsonl'), '{"t":"2026-12-29T11:00:00.000Z","event":"not-re');
  const id = openLogStore({ PAGE2AI_LOG_STORE: d1 }, () => {}, () => NOW).keep(notRead('example.com'));
  assert.deepEqual(openLogStore({ PAGE2AI_LOG_STORE: d1 }, () => {}, () => NOW).replay().map((l) => l.id), [id]);
  // 2. Another run filled today's file after this one wrote to it: this run reads the size on disk, not its own view.
  const d2 = tmp();
  const notes: string[] = [];
  const b = openLogStore({ PAGE2AI_LOG_STORE: d2 }, (w) => notes.push(w), () => NOW);
  assert.ok(b.keep(notRead('example.com')));
  appendFileSync(join(d2, '2026-12-29.jsonl'), '\n' + 'x'.repeat(DAY_MAX_BYTES - 100));
  assert.equal(b.keep(notRead('example.com')), undefined);
  assert.deepEqual(notes, ['day-full']);
  // 3. Four days just under the cap together; today's lines push the store past MAX_BYTES: the oldest day goes.
  const d3 = tmp();
  for (const back of [4, 3, 2, 1]) writeFileSync(join(d3, `${day(NOW - back * DAY)}.jsonl`), 'x'.repeat(DAY_MAX_BYTES - 64));
  const c = openLogStore({ PAGE2AI_LOG_STORE: d3 }, () => {}, () => NOW);
  assert.equal(c.info.files, 4);
  for (let i = 0; i < 4; i++) c.keep(notRead('example.com'));
  assert.deepEqual(readdirSync(d3).sort(), [1, 2, 3].map((back) => `${day(NOW - back * DAY)}.jsonl`).reverse()
    .concat(['2026-12-29.jsonl']).sort());
  // 4. A day that ages out while nothing is written goes all the same (maintain(), which runs once an hour).
  const d4 = tmp();
  let clock = NOW;
  writeFileSync(join(d4, `${day(NOW - (KEEP_DAYS - 1) * DAY)}.jsonl`), JSON.stringify(notRead('old.example')));
  const q = openLogStore({ PAGE2AI_LOG_STORE: d4 }, () => {}, () => clock);
  assert.equal(readdirSync(d4).length, 1);
  clock = NOW + 2 * DAY;
  q.maintain();
  assert.deepEqual(readdirSync(d4), []);
  for (const d of [d1, d2, d3, d4]) rmSync(d, { recursive: true, force: true });
});

// The container: server.mts over HTTP, a store directory named by PAGE2AI_LOG_STORE, then a second run on it.
const freePort = async (): Promise<number> => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
};
async function serve(env: Record<string, string>): Promise<{ port: number; out: () => Record<string, unknown>[]; stop: () => Promise<void> }> {
  const port = await freePort();
  const { PAGE2AI_LOG_STORE: _drop, ...rest } = process.env;
  const child = spawn(process.execPath, ['server.mts'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...rest, PORT: String(port), HOST: '127.0.0.1', PAGE2AI_SHUTDOWN_GRACE_MS: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => { text += d; });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no 'listening' line in 30 s: ${text.slice(-400)}`)), 30_000);
    child.stdout.on('data', (d: string) => {
      text += d;
      if (text.includes('"event":"listening"')) { clearTimeout(timer); resolve(); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${text.slice(-400)}`)); });
  });
  const out = (): Record<string, unknown>[] => text.split('\n').filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { port, out, stop: async () => { child.removeAllListeners('exit'); child.kill(); await once(child, 'exit'); } };
}
const batch = (port: number): Promise<Response> => fetch(`http://127.0.0.1:${port}/api/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify(['a.example', 'b.example'].map((h, i) => ({
    jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'page_to_markdown', arguments: { url: `https://${h}/` } },
  }))),
});
const waitFor = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 100));
};

test('server.mts with a store: kept lines carry their id; the next run replays them inside "replay" lines', async () => {
  const dir = tmp();
  const first = await serve({ PAGE2AI_LOG_STORE: dir });
  try {
    assert.equal(first.out().find((l) => l.event === 'listening')?.store
      && (first.out().find((l) => l.event === 'listening')?.store as { state: string }).state, 'on');
    assert.equal((await batch(first.port)).status, 200);
    const kept = (): Record<string, unknown>[] => first.out().filter((l) => l.event === 'not-read' || l.note);
    await waitFor(() => kept().length >= 3);
    const printed = kept();
    // The batch's two refused calls (one line each) and its request line, noted «refused».
    assert.equal(printed.length, 3, JSON.stringify(first.out()));
    assert.ok(printed.every((l) => typeof l.id === 'string'), JSON.stringify(printed));
    assert.equal(new Set(printed.map((l) => l.id)).size, 3);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const stored = lines(join(dir, files[0]));
    assert.deepEqual(stored.map((l) => l.id), printed.map((l) => l.id));
    // A not-read line is kept as printed; the request line without its client tag.
    for (const l of printed.filter((p) => p.event === 'not-read')) assert.deepEqual(stored.find((s) => s.id === l.id), l);
    const req = stored.find((s) => s.note === 'refused');
    assert.ok(req && !('c' in req), JSON.stringify(req));
  } finally {
    await first.stop();
  }
  const second = await serve({ PAGE2AI_LOG_STORE: dir });
  try {
    const listening = second.out().find((l) => l.event === 'listening');
    assert.equal((listening?.store as { replay: number }).replay, 3);
    await waitFor(() => second.out().filter((l) => l.event === 'replay').length >= 3);
    const replayed = second.out().filter((l) => l.event === 'replay').map((l) => l.of);
    assert.deepEqual(replayed, lines(join(dir, readdirSync(dir)[0])));
    // A replay line is printed, not kept again.
    assert.equal(lines(join(dir, readdirSync(dir)[0])).length, 3);
  } finally {
    await second.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server.mts with no store: the start line says why, and no line carries an id', async () => {
  const s = await serve({});
  try {
    assert.deepEqual(s.out().find((l) => l.event === 'listening')?.store, { state: 'off', why: 'not-mounted' });
    await batch(s.port);
    await waitFor(() => s.out().filter((l) => l.event === 'not-read' || l.note).length >= 3);
    const out = s.out();
    assert.equal(out.filter((l) => l.event === 'not-read').length, 2, JSON.stringify(out));
    assert.ok(out.every((l) => !('id' in l)), JSON.stringify(out));
    assert.equal(out.filter((l) => l.event === 'replay').length, 0);
  } finally {
    await s.stop();
  }
});
