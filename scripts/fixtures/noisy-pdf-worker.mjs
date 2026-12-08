// A stand-in PDF reader thread (scripts/pdf-stdio.mjs): it writes to stdout, stderr and console, then answers with
// one page, as core's own worker would. None of the writes may reach the server's stdout, the JSON-RPC channel.
import { parentPort } from 'node:worker_threads';

console.log('PDF-WORKER-NOISE console.log');
console.info('PDF-WORKER-NOISE console.info');
console.error('PDF-WORKER-NOISE console.error');
process.stdout.write('PDF-WORKER-NOISE stdout\n');
process.stderr.write('PDF-WORKER-NOISE stderr\n');
setTimeout(() => {
  parentPort.postMessage({ type: 'done', total: 1, pages: [{ n: 1, text: 'noisy fixture text' }], stop: null, title: '', pdfjs: '0.0.0' });
}, 50);
