// Long pages in parts (BL-59 b). One result for Python's built-in types page was 285,632
// characters (T200), and a client may cut, refuse or spill such a result: Claude Code saves
// one over 50,000 characters to a file and warns over 10,000 tokens; others were not
// measured. A part ends where the Markdown can be cut cleanly, and the first part of a long
// page lists its sections with their offsets, so an agent can read the one it needs instead
// of the whole page (Anthropic Software Directory Policy 5.B: tokens commensurate with the task).

/** About 8,000 tokens: under Claude Code's fixed 10,000-token warning (code.claude.com/docs/en/mcp, read 2026-10-31). */
export const DEFAULT_MAX_LENGTH = 30_000;
export const MIN_MAX_LENGTH = 100;
export const MAX_MAX_LENGTH = 1_000_000;

/** How long the text of a page read in parts stays after its last part was read. */
export const KEEP_MINUTES = 10;
const KEEP_MS = KEEP_MINUTES * 60_000;
const KEEP_PAGES = 8;
const KEEP_CHARS = 16_000_000;
const SECTIONS_LISTED = 40;
const TITLE_CHARS = 80;

interface Line {
  at: number;
  text: string;
  /** A part may start here: not inside the frontmatter or a fenced code block. */
  free: boolean;
  /** The line before this one is blank. */
  afterBlank: boolean;
  /** The last non-blank line before this one is a heading: a part ending here would leave a heading without its text. */
  afterHeading: boolean;
}

// Every line start up to `until`. Fences follow CommonMark: ``` or ~~~, and the closing
// fence is the same character, at least as long, with nothing after it, so no part opens a
// code block that the next part closes.
function* linesOf(text: string, until = text.length): Generator<Line> {
  let fence: { ch: string; len: number } | null = null;
  let front = text.startsWith('---\n');
  let afterBlank = false;
  let afterHeading = false;
  let at = 0;
  while (at <= until && at < text.length) {
    const nl = text.indexOf('\n', at);
    const line = text.slice(at, nl < 0 ? text.length : nl);
    const free = !fence && !(front && at > 0);
    yield { at, text: line, free, afterBlank, afterHeading };
    if (line.trim() !== '') afterHeading = free && /^#{1,6}[ \t]/.test(line);
    if (front) {
      if (at > 0 && line === '---') front = false;
    } else if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fence.ch && close[1]!.length >= fence.len) fence = null;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open) fence = { ch: open[1]![0]!, len: open[1]!.length };
    }
    afterBlank = line.trim() === '';
    if (nl < 0) break;
    at = nl + 1;
  }
}

/**
 * Where the part that starts at `start` ends: the last block boundary (a line after a blank
 * line) in its second half; else the last line start outside a code block, even an early one,
 * so a block that fits into the next part is not split; else the last line start of any kind
 * (a code block longer than a part); else the limit itself (one line longer than a part).
 * The first two never leave a heading at the end of a part, apart from its text.
 */
export const cutAt = (text: string, start: number, maxLength: number): number => {
  const limit = start + maxLength;
  if (limit >= text.length) return text.length;
  const half = start + Math.ceil(maxLength / 2);
  let block = -1;
  let free = -1;
  let any = -1;
  for (const line of linesOf(text, limit)) {
    if (line.at <= start) continue;
    any = line.at;
    if (!line.free || line.afterHeading) continue;
    free = line.at;
    if (line.afterBlank && line.at >= half) block = line.at;
  }
  if (block > 0) return block;
  if (free > 0) return free;
  if (any > 0) return any;
  // Half of a surrogate pair is not text.
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff && limit - 1 > start ? limit - 1 : limit;
};

/**
 * If `offset` lands inside a GFM table (a `|`-row block whose second line is
 * a separator), return the header row + separator so a part that starts there
 * is still a readable table. Returns null when not in a table, or when offset
 * is on the header/separator itself (part 1 already has them).
 */
export const tableHeaderAt = (text: string, offset: number): string | null => {
  if (offset <= 0 || offset >= text.length) return null;
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const lineEnd = text.indexOf('\n', lineStart);
  const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
  if (!line.trimStart().startsWith('|')) return null;
  let tableStart = lineStart;
  while (tableStart > 0) {
    const prevEnd = tableStart - 1;
    const prevStart = text.lastIndexOf('\n', prevEnd - 1) + 1;
    const prev = text.slice(prevStart, prevEnd);
    if (!prev.trimStart().startsWith('|')) break;
    tableStart = prevStart;
  }
  const hdrEnd = text.indexOf('\n', tableStart);
  if (hdrEnd < 0) return null;
  const sepEnd = text.indexOf('\n', hdrEnd + 1);
  const sep = text.slice(hdrEnd + 1, sepEnd < 0 ? text.length : sepEnd);
  if (!/^[|\s:-]+$/.test(sep.trim()) || !sep.includes('-') || !sep.includes('|')) return null;
  if (offset < (sepEnd < 0 ? text.length : sepEnd + 1)) return null;
  return text.slice(tableStart, hdrEnd) + '\n' + sep + '\n';
};

export interface Section {
  level: number;
  title: string;
  at: number;
  length: number;
}

/** The headings outside code blocks, each with the length of its section (up to the next heading at its level or above). */
export const sectionsOf = (text: string): Section[] => {
  const found: { level: number; title: string; at: number }[] = [];
  for (const line of linesOf(text)) {
    if (!line.free) continue;
    const m = /^(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(line.text);
    if (m) found.push({ level: m[1]!.length, title: m[2]!, at: line.at });
  }
  const nextAt = Array<number>(7).fill(text.length);
  const sections: Section[] = Array(found.length);
  for (let i = found.length - 1; i >= 0; i--) {
    const h = found[i]!;
    const end = Math.min(...nextAt.slice(1, h.level + 1));
    sections[i] = { ...h, length: end - h.at };
    nextAt[h.level] = h.at;
  }
  return sections;
};

/** The deepest outline that fits in SECTIONS_LISTED lines; a page whose second level alone is longer gets its first entries. */
const outline = (sections: Section[]): { listed: Section[]; more: number } => {
  const levels = [...new Set(sections.map((s) => s.level))].sort((a, b) => a - b);
  if (levels.length === 0) return { listed: [], more: 0 };
  let listed = sections.filter((s) => s.level <= levels[0]!);
  for (const depth of levels) {
    const upTo = sections.filter((s) => s.level <= depth);
    if (upTo.length > SECTIONS_LISTED) break;
    listed = upTo;
  }
  if (listed.length <= 1 && levels.length > 1) listed = sections.filter((s) => s.level <= levels[1]!);
  return { listed: listed.slice(0, SECTIONS_LISTED), more: Math.max(0, listed.length - SECTIONS_LISTED) };
};

// A heading's links are read as their text, and a permalink mark at its end (Sphinx's
// `[¶](…#id)`, measured on Python's docs T203) is dropped: in a list of sections it is noise.
const shortTitle = (heading: string): string => {
  const title = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s*[¶#]+$/, '').trim() || heading;
  return title.length > TITLE_CHARS ? `${title.slice(0, TITLE_CHARS - 1)}…` : title;
};

/** The list of sections that goes with the first part of a long page. */
export const sectionList = (text: string): string => {
  const { listed, more } = outline(sectionsOf(text));
  if (listed.length === 0) return 'The page has no headings to jump to.';
  const lines = listed.map((s) => `- ${s.at} (${s.length}): ${'#'.repeat(s.level)} ${shortTitle(s.title)}`);
  if (more > 0) lines.push(`- … and ${more} more at this level.`);
  return ['Sections, as start_index (length): heading', ...lines].join('\n');
};

// A PDF's text (core 0.5.0 with `pdf: true`) has no headings to list: every line of the PDF's own that starts with
// `#` or `<` comes with a backslash before it (core's escapePdfLine), so no line of the PDF can pass for a heading or
// for a page marker. The page markers are core's own lines, `<!-- page 12 -->` or `<!-- page 3 (printed iii) -->`,
// each opening its page; a marker counts only as a whole line, outside the frontmatter, with a number above the last.
const PAGE_MARKER = /^<!-- page ([1-9]\d{0,5})(?: \(printed ([^()\n]{1,24})\))? -->$/;

export interface PdfPage {
  n: number;
  printed?: string;
  at: number;
}

/** The pages of a PDF's text as core wrote them: the number, the printed label if it differs, the offset. */
export const pagesOf = (text: string): PdfPage[] => {
  const pages: PdfPage[] = [];
  for (const line of linesOf(text)) {
    if (!line.free) continue;
    const m = PAGE_MARKER.exec(line.text);
    if (!m) continue;
    const n = Number(m[1]);
    if (pages.length > 0 && n <= pages[pages.length - 1]!.n) continue;
    pages.push({ n, ...(m[2] ? { printed: m[2] } : {}), at: line.at });
  }
  return pages;
};

/**
 * The list of pages that goes with the first part of a long PDF, in place of the list of sections: at most
 * SECTIONS_LISTED entries, each a page or a run of pages with its start_index and length, so an agent can open page
 * 120 of a 207-page rule without reading the 119 before it. Null when the text holds no page marker.
 */
export const pageList = (text: string): string | null => {
  const pages = pagesOf(text);
  if (pages.length === 0) return null;
  const per = Math.ceil(pages.length / SECTIONS_LISTED);
  const lines: string[] = [];
  for (let i = 0; i < pages.length; i += per) {
    const first = pages[i]!;
    const last = pages[Math.min(i + per, pages.length) - 1]!;
    const end = i + per < pages.length ? pages[i + per]!.at : text.length;
    const label = first === last
      ? `page ${first.n}${first.printed ? ` (printed ${first.printed})` : ''}`
      : `pages ${first.n}-${last.n}`;
    lines.push(`- ${first.at} (${end - first.at}): ${label}`);
  }
  return ['Pages, as start_index (length): page', ...lines].join('\n');
};

// Pages read in parts, so that a later part is cut from the same text as the first: fetching
// again would cost the site a request, would open the page in the user's browser again
// through Agent Bridge, and would shift every offset if the page changed in between. Kept in
// this process's memory only, for KEEP_MINUTES after the last part was read; no timer, since
// a timer would hold a stdio server open after its client leaves (E-500).
const kept = new Map<string, { text: string; at: number }>();

const dropExpired = (now: number): void => {
  for (const [key, page] of kept) if (now - page.at > KEEP_MS) kept.delete(key);
};

export const keepPage = (key: string, text: string, now = Date.now()): void => {
  dropExpired(now);
  kept.delete(key);
  kept.set(key, { text, at: now });
  let chars = 0;
  for (const page of kept.values()) chars += page.text.length;
  for (const [oldest, page] of kept) {
    if (kept.size <= 1 || (kept.size <= KEEP_PAGES && chars <= KEEP_CHARS)) break;
    kept.delete(oldest);
    chars -= page.text.length;
  }
};

export const keptPage = (key: string, now = Date.now()): string | undefined => {
  dropExpired(now);
  const page = kept.get(key);
  if (!page) return undefined;
  // Reading a part keeps the page for another KEEP_MINUTES.
  kept.delete(key);
  kept.set(key, { text: page.text, at: now });
  return page.text;
};

export const forgetKeptPages = (): void => {
  kept.clear();
};

// --- Query mode (BL-59 q): return only sections that match a free-text query ---

import { bm25 } from './bm25.js';

export interface RankedSection extends Section {
  score: number;
  text: string;
}

/** A matching section that did not fit whole, and the part of it that came back: characters start-end of the page. */
export interface CutSection extends Section {
  start: number;
  end: number;
}

/** The matching sections a query result leaves out that its note lists, best first. */
const LEFT_LISTED = 10;
/** Between two returned sections, which `body` joins with a blank line. */
const JOIN = '\n\n';

// A line that opens a block of its own: a heading, a table row, a list item, a quote, a code fence.
const BLOCK_LINE = /^ {0,3}(?:#{1,6}[ \t]|\||[-*+][ \t]|\d{1,9}[.)][ \t]|>|`{3,}|~{3,})/;
// The title line of a record in a list of records: a heading or a table row; and the break between two records.
const RECORD_LINE = /^ {0,3}(?:#{1,6}[ \t]|\|)/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
// A table's separator row: it belongs to the header row above it, and a part never starts at it (a page of court decisions, T391:
// a part that started there showed `| --- | --- |` without the row it separates).
const TABLE_SEPARATOR = /^ {0,3}\|[ \t:|-]*-[ \t:|-]*$/;

// The places in text[from, to) a part may start, in page order, each with the text BM25 ranks it by: a heading, a
// table row, a list item, a quote, a paragraph, a code block. A line that is none of these joins the block above
// it (a paragraph's second line, measured on a page of court decisions, T391), as a code block's lines join the line that opens
// it (linesOf's `free`), so no part starts inside a paragraph or a code block.
const unitsOf = (text: string, from: number, to: number): { at: number; text: string }[] => {
  const units: { at: number; text: string }[] = [];
  for (const line of linesOf(text, to - 1)) {
    if (line.at < from || line.text.trim() === '') continue;
    const opens = units.length === 0 || line.afterBlank || BLOCK_LINE.test(line.text);
    if (line.free && opens && !TABLE_SEPARATOR.test(line.text)) {
      units.push({ at: line.at, text: line.text });
    } else if (units.length > 0) {
      units[units.length - 1]!.text += '\n' + line.text;
    }
  }
  return units;
};

// The part of the section text[from, to) that best matches `query`, in at most `room` characters (P2A-110). It
// starts at the block BM25 ranks first among the section's blocks, so a list item or a table row deep in a long
// section comes back, and a table row gets its table's header back. A match in the first half of the room keeps
// the section's heading: the part starts there. When the rest of the section is shorter than the room, the part
// starts earlier: the text before the match fills the room up to the section's end.
const bestPart = (
  text: string,
  from: number,
  to: number,
  query: string,
  room: number,
): { start: number; end: number; text: string } => {
  const units = unitsOf(text, from, to);
  const ranked = bm25(query, units.map((u) => u.text));
  const best = ranked.length > 0 ? ranked[0]!.index : -1;
  let start = best >= 0 ? units[best]!.at : from;
  // A paragraph of a record (a decision's holding under its title row, a page of court decisions, T391): the part starts at the
  // record's title line, or after the break above the record, when that is in the first half of the room.
  if (best > 0 && !BLOCK_LINE.test(units[best]!.text)) {
    for (let i = best - 1; i >= 0 && start - units[i]!.at <= room / 2; i--) {
      if (THEMATIC_BREAK.test(units[i]!.text)) {
        start = units[i + 1]!.at;
        break;
      }
      if (RECORD_LINE.test(units[i]!.text)) {
        start = units[i]!.at;
        break;
      }
    }
  }
  if (start - from <= room / 2) {
    start = from;
  } else if (to - start < room) {
    for (const u of units) {
      if (u.at >= start) break;
      if ((tableHeaderAt(text, u.at)?.length ?? 0) + (to - u.at) <= room) {
        start = u.at;
        break;
      }
    }
  }
  const header = tableHeaderAt(text, start);
  const head = header !== null && header.length <= room / 2 ? header : '';
  const end = to - start <= room - head.length ? to : cutAt(text, start, room - head.length);
  return { start, end, text: head + text.slice(start, end) };
};

const listed = (s: Section): string =>
  `- ${s.at} (${s.length}): ${s.level > 0 ? `${'#'.repeat(s.level)} ` : ''}${shortTitle(s.title)}`;

/**
 * Sections of `text` ranked by BM25 relevance to `query`, fitted into
 * `maxLength` characters. Returns them in page order (the agent reads top
 * to bottom), joined as `body`, with a summary note.
 *
 * For scoring, each section is the text between its heading and the NEXT
 * heading at any level — not the hierarchical span `sectionsOf` computes.
 * A parent heading scored on its children's text would return the whole
 * subtree and defeat the point of filtering.
 *
 * `body` is never longer than `maxLength` (P2A-110: up to 0.13.1 the best-ranked
 * section came back whole, whatever its length). A section that does not fit whole
 * comes back as its best-matching part (`cut`): the best-ranked one always, a later
 * one while a quarter of `maxLength` is left; the others that do not fit are listed
 * in the note (`left`), with the offsets to read them without `query`.
 */
export const querySections = (
  text: string,
  query: string,
  maxLength: number,
): {
  sections: RankedSection[];
  body: string;
  totalSections: number;
  cut: CutSection[];
  left: Section[];
  note: string;
} | null => {
  const allSections = sectionsOf(text);
  if (allSections.length === 0) return null;

  // Flat sections: each runs from its heading to the next heading (any level), not to the next same-level
  // heading; `at` and `length` are that span, so the offsets a note lists read exactly that text.
  const docs: { section: Section; body: string }[] = [];

  // Preamble: the text before the first heading, without the frontmatter and the blank lines around it.
  const firstAt = allSections[0]!.at;
  if (firstAt > 0) {
    let from = 0;
    if (text.startsWith('---\n')) {
      const end = text.indexOf('\n---', 4);
      if (end >= 0 && end < firstAt) from = end + 4;
    }
    let to = firstAt;
    while (from < to && /\s/.test(text[from]!)) from++;
    while (to > from && /\s/.test(text[to - 1]!)) to--;
    if (to > from) {
      docs.push({ section: { level: 0, title: '(preamble)', at: from, length: to - from }, body: text.slice(from, to) });
    }
  }

  const sorted = [...allSections].sort((a, b) => a.at - b.at);
  for (let i = 0; i < sorted.length; i++) {
    const s = sorted[i]!;
    const nextAt = i + 1 < sorted.length ? sorted[i + 1]!.at : text.length;
    const body = text.slice(s.at, nextAt);
    if (body.trim().length === 0) continue;
    docs.push({ section: { ...s, length: nextAt - s.at }, body });
  }

  if (docs.length === 0) return null;

  const scored = bm25(query, docs.map((d) => d.body));
  if (scored.length === 0) return null;

  // Best-ranked first: a section that fits in the room left comes back whole; one that does not, as its
  // best-matching part: the first one always, a later one while a quarter of maxLength is left (MIN_MAX_LENGTH at
  // least; T391: smaller parts of weaker matches were noise on code.claude.com/docs/en/mcp). The rest are listed.
  const partRoom = Math.max(MIN_MAX_LENGTH, maxLength / 4);
  const picked: RankedSection[] = [];
  const cut: CutSection[] = [];
  const left: Section[] = [];
  let used = 0;
  for (const { index, score } of scored) {
    const { section, body } = docs[index]!;
    const join = picked.length > 0 ? JOIN.length : 0;
    const room = maxLength - used - join;
    if (body.length <= room) {
      picked.push({ ...section, score, text: body });
      used += join + body.length;
    } else if (picked.length === 0 || room >= partRoom) {
      const part = bestPart(text, section.at, section.at + section.length, query, room);
      picked.push({ ...section, score, text: part.text });
      cut.push({ ...section, start: part.start, end: part.end });
      used += join + part.text.length;
    } else {
      left.push(section);
    }
  }

  // Sort by page position so the agent reads in order.
  picked.sort((a, b) => a.at - b.at);

  const again = 'call page_to_markdown again with the same arguments, but without query and with';
  const lines = [
    `Showing ${picked.length} of ${scored.length} sections matching "${query}" ` +
    `(${used.toLocaleString('en')} characters). Without \`query\`, the whole page comes back.` +
    cut.map((c) =>
      ` Section "${shortTitle(c.title)}" at start_index ${c.at} (${c.length} characters) does not fit in ` +
      `max_length, so this is its part at characters ${c.start}-${c.end}, where the query matches best.` +
      (c.end < text.length ? ` To read on, ${again} start_index ${c.end}.` : '')).join(''),
  ];
  if (left.length > 0) {
    lines.push('Other matching sections, best first, as start_index (length): heading');
    lines.push(...left.slice(0, LEFT_LISTED).map(listed));
    if (left.length > LEFT_LISTED) lines.push(`- … and ${left.length - LEFT_LISTED} more.`);
    lines.push(`To read one, ${again} its start_index, and its length as max_length.`);
  }

  return {
    sections: picked,
    body: picked.map((s) => s.text).join(JOIN),
    totalSections: allSections.length,
    cut,
    left,
    note: lines.join('\n'),
  };
};
