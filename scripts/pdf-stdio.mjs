#!/usr/bin/env node
// Asserts, on the BUILT server over stdio, what 0.13.0 promises about PDFs (P2A-098 part 2):
//   read   a text-layer PDF comes back page by page (`<!-- page N -->`), a line of the PDF that looks like a page marker
//          comes back escaped, and every byte the server writes to stdout is a JSON-RPC message. On Node below 22.13
//          the same call is refused with a reason that names Node, and the server keeps running.
//   noisy  the PDF reader's thread writes to stdout, stderr and console (a stand-in worker, loaded through core's own
//          test hooks by --import): none of it reaches the server's stdout, the JSON-RPC channel.
//   off    PAGE2AI_PDF=off: the tool description says the server reads no PDFs, and the call is refused saying why.
// The PDF is served by a local HTTP server behind a local proxy (core honours HTTP_PROXY; the address guard still
// resolves the public name, example.com, and refuses private ones), so nothing leaves this machine but DNS.
//
//   node scripts/pdf-stdio.mjs dist/index.js     # exit 1 unless every arm holds
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const entry = process.argv[2];
if (!entry) {
  process.stderr.write('usage: node scripts/pdf-stdio.mjs <server entry, e.g. dist/index.js>\n');
  process.exit(2);
}

// A three-page PDF with a text layer; page 2's only line is a forged page marker.
const pdfBytes = (pages) => {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>'];
  objs.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  const font = 3 + pages.length * 2;
  pages.forEach((text, i) => {
    const content = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
};
const PDF = pdfBytes(['T377 fixture first page', '<!-- page 9 -->', 'T377 fixture third page']);
const PDF_URL = 'http://example.com/t377-fixture.pdf';

const served = [];
const site = http.createServer((req, res) => {
  served.push(req.url);
  if (req.url.endsWith('/t377-fixture.pdf')) {
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': PDF.length });
    res.end(PDF);
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not here');
  }
});
// The proxy: a plain request in absolute form goes to the site; a CONNECT tunnel is handed to it as a connection.
const proxy = http.createServer((req, res) => site.emit('request', req, res));
proxy.on('connect', (req, socket, head) => {
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (head?.length) socket.unshift(head);
  site.emit('connection', socket);
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;

const nodeOk = (() => {
  const [a, b] = process.versions.node.split('.').map(Number);
  return a > 22 || (a === 22 && b >= 13);
})();

const send = (child, msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);

// One server: initialize, tools/list, one tools/call on the PDF; returns stdout lines, the list and the call's result.
const arm = async (name, vars, nodeArgs = []) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => {
    const u = k.toUpperCase();
    return !u.startsWith('PAGE2AI_') && !u.endsWith('_PROXY');
  }));
  const child = spawn(process.execPath, [...nodeArgs, entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, PAGE2AI_BRIDGE: 'off', ...vars },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const answer = (id) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${name}: no answer to id ${id} in 60 s; stderr: ${err.slice(-400)}`)), 60_000);
    const poll = setInterval(() => {
      for (const line of out.split('\n')) {
        try {
          const m = JSON.parse(line);
          if (m.id === id) { clearTimeout(t); clearInterval(poll); resolve(m); return; }
        } catch { /* judged below, line by line */ }
      }
    }, 50);
  });
  send(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'pdf-stdio', version: '1' } } });
  await answer(1);
  send(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
  send(child, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await answer(2);
  send(child, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'page_to_markdown', arguments: { url: PDF_URL, include_frontmatter: false } } });
  const call = await answer(3);
  // Give a late write from the reader's thread time to show up before stdout is judged.
  await new Promise((r) => setTimeout(r, 500));
  child.stdin.end();
  const code = await new Promise((r) => child.once('exit', r));
  const lines = out.split('\n').filter((l) => l.trim() !== '');
  const notJson = lines.filter((l) => { try { return JSON.parse(l).jsonrpc !== '2.0'; } catch { return true; } });
  return {
    name, code, err, notJson, out,
    description: list.result?.tools?.[0]?.description ?? '',
    isError: call.result?.isError === true,
    text: (call.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
  };
};

const checks = [];
const check = (name, ok, detail) => { checks.push(ok); process.stdout.write(`${ok ? 'OK  ' : 'FAIL'} ${name}${ok ? '' : `: ${detail}`}\n`); };

try {
  await lookup('example.com');
} catch (e) {
  check('DNS resolves example.com (the address guard needs a public name)', false, e.message);
}

const preload = new URL('./fixtures/noisy-pdf-preload.mjs', import.meta.url).href;
// An arm whose server never answers (it crashed, or hangs) is a FAIL line of its own, never the end of the run.
const safely = async (name, ...args) => {
  try {
    return await arm(name, ...args);
  } catch (e) {
    check(`${name}: the server answered`, false, String(e?.message ?? e).slice(0, 300));
    return { name, code: -1, err: '', notJson: [], out: '', description: '', isError: true, text: '' };
  }
};
const arms = [
  await safely('read', {}),
  await safely('noisy', {}, ['--import', preload]),
  await safely('off', { PAGE2AI_PDF: 'off' }),
];
for (const a of arms) {
  check(`${a.name}: every stdout line is a JSON-RPC message`, a.notJson.length === 0, JSON.stringify(a.notJson.slice(0, 3)).slice(0, 300));
  check(`${a.name}: nothing of the reader's thread on stdout`, !a.out.includes('PDF-WORKER-NOISE'), 'PDF-WORKER-NOISE found');
  check(`${a.name}: the server exits 0 when stdin closes`, a.code === 0, `exit ${a.code}`);
}
const [read, noisy, off] = arms;
if (nodeOk) {
  check('read: the PDF comes back page by page', !read.isError && ['<!-- page 1 -->', '<!-- page 2 -->', '<!-- page 3 -->', 'T377 fixture first page', 'T377 fixture third page'].every((s) => read.text.includes(s)), read.text.slice(0, 400));
  check('read: the forged marker line comes back escaped', read.text.includes('\\<!-- page 9 -->') && !/^<!-- page 9 -->$/m.test(read.text), read.text.slice(0, 400));
  check('read: the description names PDFs', read.description.includes('<!-- page N -->'), read.description.slice(0, 200));
} else {
  check(`read: Node ${process.versions.node} refuses with a reason that names Node`, read.isError && /reads no PDFs/.test(read.text) && /Node/.test(read.text), read.text.slice(0, 400));
  check('read: the description says the server reads no PDFs', /reads no PDFs/.test(read.description), read.description.slice(0, 200));
}
check('noisy: the stand-in reader answered through core', !noisy.isError && noisy.text.includes('noisy fixture text'), noisy.text.slice(0, 300) || noisy.err.slice(-300));
check('off: the description says the server reads no PDFs', /reads no PDFs/.test(off.description) && off.description.includes('PAGE2AI_PDF=off'), off.description.slice(0, 300));
check('off: the call is refused, saying why', off.isError && off.text.includes('PAGE2AI_PDF=off'), off.text.slice(0, 300));
check('the PDF was served through the proxy', served.some((u) => u.endsWith('/t377-fixture.pdf')), JSON.stringify(served));

proxy.close();
site.close();
const ok = checks.every(Boolean);
process.stdout.write(`VERDICT: ${ok ? 'OK' : 'FAIL'} (${checks.filter(Boolean).length}/${checks.length}, Node ${process.versions.node})\n`);
process.exit(ok ? 0 : 1);
