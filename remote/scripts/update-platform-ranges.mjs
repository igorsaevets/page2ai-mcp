#!/usr/bin/env node
// Refreshes lib/platform-ranges.json: the published egress ranges of the AI platforms whose servers
// call this endpoint for many users at once (ChatGPT, Claude, Gemini). The Node server (server.mts) gives
// those addresses a larger rate-limit bucket. Run before a deploy: node scripts/update-platform-ranges.mjs
// With --check it writes nothing: it prints how the published lists differ from the file and ends with
// «VERDICT: OK» (they are equal) or «VERDICT: DRIFT» (exit 1); the krokit gate's G8 runs it that way.
//
// Sources (official):
// - OpenAI, "IP egress ranges": ChatGPT integrations (plugins, connectors, GPT Actions) call from the
//   ranges in https://openai.com/chatgpt-connectors.json, which "can change as OpenAI infrastructure
//   changes" (https://developers.openai.com/api/docs/guides/ip-addresses).
// - Anthropic, "IP addresses", section "Outbound IP addresses" (read 2026-12-12: "Anthropic sends
//   requests to your systems from these fixed IP addresses (for example, tool calls to your MCP
//   server)"): https://platform.claude.com/docs/en/api/ip-addresses. The section ends at the next
//   level-2 heading ("Inbound IP addresses" are the API's own addresses, not callers). Its ranges were
//   inline code when read on 2026-12-07 and a fenced code block on 2026-12-12, so both are read.
// - Google, Connected Apps MCP server guide, "Appendix: Infrastructure and network allowlisting": the
//   outbound CIDR blocks "applicable Google products" (Gemini's apps) reach MCP servers from:
//   https://developers.google.com/connected-apps/mcp/server-optimization (no machine-readable list;
//   the section's <code> items are read, and a page without that section stops the update).
import { readFile, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';

const OPENAI_URL = 'https://openai.com/chatgpt-connectors.json';
const ANTHROPIC_URL = 'https://platform.claude.com/docs/en/api/ip-addresses.md';
const GOOGLE_URL = 'https://developers.google.com/connected-apps/mcp/server-optimization?hl=en';
const GOOGLE_SECTION = 'Appendix: Infrastructure and network allowlisting';
const OUT = new URL('../lib/platform-ranges.json', import.meta.url);
const CHECK = process.argv.includes('--check');

const get = async (url) => {
  const res = await fetch(url, {
    headers: {
      'user-agent': 'page2ai-mcp-remote (+https://github.com/igorsaevets/page2ai-mcp)',
      // developers.google.com may answer in another language by the caller's address (P2A-104).
      'accept-language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
};

const cidrOk = (cidr) => {
  const [addr, bits] = cidr.split('/');
  const family = isIP(addr);
  return family !== 0 && /^\d{1,3}$/.test(bits ?? '') && Number(bits) <= (family === 4 ? 32 : 128);
};

const openai = JSON.parse(await get(OPENAI_URL));
const openaiRanges = openai.prefixes.map((p) => p.ipv4Prefix ?? p.ipv6Prefix).filter(Boolean);

const anthropicPage = await get(ANTHROPIC_URL);
const outbound = anthropicPage.split(/^## Outbound IP addresses[ \t]*$/m)[1]?.split(/^(?:## |### Phased[- ]out)/m)[0] ?? '';
const outboundCode = [
  ...[...outbound.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((m) => m[1]),
  ...[...outbound.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]),
].join('\n');
const anthropicRanges = [...new Set(outboundCode.split(/\s+/).filter((t) => /^[0-9a-f.:]+\/\d{1,3}$/i.test(t)))];

// The section runs from its heading (data-text holds the English title) to the next heading or the end of
// the article body.
const googlePage = await get(GOOGLE_URL);
const googleSection = googlePage.split(`data-text="${GOOGLE_SECTION}"`)[1]?.split(/<h[1-6][\s>]|<\/article>|<devsite-(?:recommendations|thumb-rating)/)[0] ?? '';
const googleRanges = [...googleSection.matchAll(/<code[^>]*>\s*([0-9a-f.:]+\/\d{1,3})\s*<\/code>/gi)].map((m) => m[1]);

const lists = { openai: openaiRanges, anthropic: anthropicRanges, google: googleRanges };
for (const [name, list] of Object.entries(lists)) {
  if (list.length === 0) throw new Error(`${name}: no ranges found; the source changed its shape`);
  const bad = list.filter((c) => !cidrOk(c));
  if (bad.length) throw new Error(`${name}: not CIDR: ${bad.join(', ')}`);
}

// What changed against the file on disk, per platform (a platform the file lacks counts as all added).
let old = {};
try {
  old = JSON.parse(await readFile(OUT, 'utf8'));
} catch {
  // no file yet
}
let drift = 0;
for (const [name, list] of Object.entries(lists)) {
  const before = new Set(old[name] ?? []);
  const now = new Set(list);
  const added = [...now].filter((c) => !before.has(c));
  const removed = [...before].filter((c) => !now.has(c));
  drift += added.length + removed.length;
  console.log(`${name}: ${now.size} ranges, ${added.length} added, ${removed.length} removed` +
    (added.length + removed.length > 0 && added.length + removed.length <= 12
      ? ` (${[...added.map((c) => '+' + c), ...removed.map((c) => '-' + c)].join(' ')})`
      : ''));
}

if (CHECK) {
  console.log(drift === 0
    ? `VERDICT: OK (the file equals the published lists; fetched ${old.fetched ?? '?'})`
    : `VERDICT: DRIFT (${drift} ranges differ; run node scripts/update-platform-ranges.mjs and redeploy)`);
  process.exit(drift === 0 ? 0 : 1);
}

const data = {
  fetched: new Date().toISOString().slice(0, 10),
  sources: {
    openai: { url: OPENAI_URL, creationTime: openai.creationTime, doc: 'https://developers.openai.com/api/docs/guides/ip-addresses' },
    anthropic: { url: 'https://platform.claude.com/docs/en/api/ip-addresses', section: 'Outbound IP addresses' },
    google: { url: 'https://developers.google.com/connected-apps/mcp/server-optimization', section: GOOGLE_SECTION },
  },
  openai: openaiRanges,
  anthropic: anthropicRanges,
  google: googleRanges,
};
await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
console.log(`written: openai ${openaiRanges.length} (creationTime ${openai.creationTime}), anthropic ${anthropicRanges.length}, ` +
  `google ${googleRanges.length}`);
