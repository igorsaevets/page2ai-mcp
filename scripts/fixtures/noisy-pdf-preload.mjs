// Loaded by `node --import` before the server (scripts/pdf-stdio.mjs, arm «noisy»): points core's PDF reader at a
// stand-in thread that writes to stdout, stderr and console before it answers, through core's own test hooks
// (`_pdfInternals`, the same object core's pdf-limits.test.ts sets). The module is imported by its file path, so it is
// the instance the server's `@page2ai/core` loads. Node 24 is claimed and the reader stubbed, so the arm runs on the
// Node 20 leg too: what it proves is where the thread's output goes, not that pdf.js runs.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const pdf = await import(pathToFileURL(resolve('node_modules/@page2ai/core/dist/node/pdf.js')).href);
pdf._pdfInternals.workerUrl = new URL('./noisy-pdf-worker.mjs', import.meta.url);
pdf._pdfInternals.nodeVersion = '24.0.0';
pdf._pdfInternals.findReader = () => ({ url: 'file:///not-loaded-by-the-stand-in.mjs', version: '3.0.0' });
