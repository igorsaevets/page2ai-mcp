// PDFs on the local server (0.13.0, P2A-098 part 2). core 0.5.0 reads a PDF's text layer when asked (`pdf: true`);
// the local server asks unless PAGE2AI_PDF=off, and the hosted endpoint (remote/) never asks: its reviewed contract
// says it reads web pages and text files (DECISIONS T375). What the server says about PDFs - in its tool description,
// its instructions and its refusals - is decided once, at start-up, from this switch and from core's
// pdfSupportProblem() (Node 22.13.0 or later, unpdf 3.0.0 beside core).

import { pdfSupportProblem } from '@page2ai/core';

export const PDF_SWITCH_ENV = 'PAGE2AI_PDF';

const OFF = new Set(['off', '0', 'false', 'no']);
const ON = new Set(['on', '1', 'true', 'yes']);

/** Whether this server reads PDFs, and if not, why (a clause that reads after «this server reads no PDFs: »). */
export interface PdfState {
  read: boolean;
  why?: string;
}

export const PDF_OFF_REASON = `PDF reading is turned off in this server's settings (${PDF_SWITCH_ENV}=off)`;

/** The switch: unset, empty, on, 1, true or yes read PDFs; off, 0, false or no do not; anything else reads them and is logged. */
export const parsePdfSwitch = (env: Record<string, string | undefined>): { off: boolean; problems: string[] } => {
  const value = (env[PDF_SWITCH_ENV] ?? '').trim().toLowerCase();
  const off = OFF.has(value);
  const problems = value && !off && !ON.has(value)
    ? [`${PDF_SWITCH_ENV} is set to something other than on or off (off, 0, false or no turn it off); PDFs are read`]
    : [];
  return { off, problems };
};

/** The state the local server starts with: the switch first, then whether core can read PDFs on this Node. */
export const pdfStateAtStart = (
  env: Record<string, string | undefined>,
  problem: () => { reason: string } | undefined = pdfSupportProblem,
): { state: PdfState; problems: string[] } => {
  const { off, problems } = parsePdfSwitch(env);
  if (off) return { state: { read: false, why: PDF_OFF_REASON }, problems };
  const p = problem();
  return { state: p ? { read: false, why: p.reason } : { read: true }, problems };
};
