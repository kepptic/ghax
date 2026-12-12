/**
 * `ghax fetch <url> --query <q>`: split a page's markdown into heading
 * sections and rank them per query with BM25, so an agent reads the 1-2 KB
 * that answers its question instead of a 100 KB page. Pure: no browser, no
 * daemon state (test/fetch-rank-unit.ts covers it).
 */

export interface Chunk {
  /** Heading trail, e.g. "Install > macOS". Empty before the first heading. */
  path: string;
  text: string;
  bytes: number;
}

export interface RankedChunk extends Chunk {
  score: number;
}

export const MAX_CHUNK_BYTES = 4096;
export const MAX_SNIPPET_BYTES = 800;

const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

/**
 * Fence state after `line`: the open fence's backtick count, 0 when outside.
 * As in CommonMark, only a run at least as long as the opener closes it, so
 * a ``` line inside a ```` block is code, not a fence.
 */
export function fenceAfter(line: string, open: number): number {
  const m = /^\s*(`{3,})/.exec(line);
  if (!m) return open;
  const n = m[1].length;
  if (open === 0) return n;
  return n >= open && line.trim() === m[1] ? 0 : open;
}

/**
 * Split markdown by heading. A section over MAX_CHUNK_BYTES is cut at blank
 * lines; a fenced code block stays whole when it fits in one chunk.
 */
export function chunkMarkdown(md: string): Chunk[] {
  const lines = md.split('\n');
  const trail: string[] = [];
  const chunks: Chunk[] = [];
  let buf: string[] = [];
  let path = '';

  const flush = (): void => {
    const body = buf.join('\n').trim();
    buf = [];
    if (!body) return;
    for (const piece of splitBySize(body)) chunks.push({ path, text: piece, bytes: byteLen(piece) });
  };

  let fence = 0;
  for (const line of lines) {
    fence = fenceAfter(line, fence);
    // Linear match (no `\s+(.*\S)\s*$`, which backtracks quadratically on a
    // long run of spaces a hostile page can send).
    const h = fence ? null : /^(#{1,6})[ \t]+(\S.*)$/.exec(line);
    if (h) {
      flush();
      const level = h[1].length;
      trail.length = level - 1;
      trail[level - 1] = h[2].trim();
      path = trail.filter(Boolean).join(' > ');
      continue;
    }
    buf.push(line);
  }
  flush();
  return chunks;
}

/** Cut a section into ≤MAX_CHUNK_BYTES pieces at paragraph breaks, fences whole. */
function splitBySize(body: string): string[] {
  if (byteLen(body) <= MAX_CHUNK_BYTES) return [body];
  // Paragraphs, with each fenced block kept as one unit.
  const units: string[] = [];
  let cur: string[] = [];
  let fence = 0;
  for (const line of body.split('\n')) {
    fence = fenceAfter(line, fence);
    if (!fence && line.trim() === '' && cur.length) {
      units.push(cur.join('\n'));
      cur = [];
      continue;
    }
    cur.push(line);
  }
  if (cur.length) units.push(cur.join('\n'));

  const out: string[] = [];
  let acc = '';
  for (const u of units) {
    const next = acc ? `${acc}\n\n${u}` : u;
    if (byteLen(next) <= MAX_CHUNK_BYTES) {
      acc = next;
      continue;
    }
    if (acc) out.push(acc);
    // A single unit bigger than a chunk (a huge paragraph or code block) is
    // hard-cut; nothing else can keep it inside the budget.
    // Walk an offset: each cut only looks at the next MAX_CHUNK_BYTES code
    // units, so a multi-MB paragraph is linear, not quadratic.
    let off = 0;
    while (byteLen(u.slice(off, off + MAX_CHUNK_BYTES + 1)) > MAX_CHUNK_BYTES) {
      const cut = truncateBytes(u.slice(off, off + MAX_CHUNK_BYTES), MAX_CHUNK_BYTES);
      if (!cut.length) break;
      out.push(cut);
      off += cut.length;
    }
    acc = u.slice(off);
  }
  if (acc.trim()) out.push(acc);
  return out;
}

/** Longest prefix of `s` within `max` UTF-8 bytes, never splitting a code point. */
export function truncateBytes(s: string, max: number): string {
  // Every code unit is at least one byte, so only the first `max` can fit:
  // the search never measures more than that, whatever the input size.
  if (s.length <= max && byteLen(s) <= max) return s;
  s = s.slice(0, max);
  let lo = 0;
  let hi = s.length;
  if (byteLen(s) <= max) lo = hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (byteLen(s.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  // Don't end on a lone high surrogate.
  if (lo > 0 && /[\uD800-\uDBFF]/.test(s[lo - 1])) lo--;
  return s.slice(0, lo);
}

export function tokenize(s: string): string[] {
  return s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

/**
 * BM25 (k1 1.2, b 0.75) over the chunks; the heading path counts as text so
 * a query that names a section finds it. Chunks scoring 0 are dropped.
 */
export function rankChunks(chunks: Chunk[], query: string, top: number): RankedChunk[] {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length || !chunks.length) return [];
  const docs = chunks.map((c) => tokenize(`${c.path} ${c.text}`));
  const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const N = docs.length;
  const k1 = 1.2;
  const b = 0.75;
  const scored = chunks.map((c, i) => {
    const d = docs[i];
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
    }
    return { ...c, score };
  });
  return scored
    .filter((c) => c.score > 0)
    .sort((a, b2) => b2.score - a.score)
    .slice(0, Math.max(1, top));
}

export interface FetchQueryResult {
  query: string;
  chunks: Array<{ path: string; bytes: number; score: number; text: string; truncated: boolean }>;
}

export function answerQueries(md: string, queries: string[], top: number): {
  chunkCount: number; results: FetchQueryResult[];
} {
  const chunks = chunkMarkdown(md);
  const results = queries.map((query) => ({
    query,
    chunks: rankChunks(chunks, query, top).map((c) => {
      const text = truncateBytes(c.text, MAX_SNIPPET_BYTES);
      return { path: c.path, bytes: c.bytes, score: Math.round(c.score * 100) / 100, text, truncated: text.length < c.text.length };
    }),
  }));
  return { chunkCount: chunks.length, results };
}

/** Page text on one line, so it can't start a line of its own. */
const oneLine = (s: string): string => stripControls(s).replace(/\s+/g, ' ').trim();

/** C0/C1 controls (ESC included) except tab and \n: they could move a terminal cursor. */
// oxlint-disable-next-line no-control-regex -- matching controls is the point
const stripControls = (s: string): string => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** Split on every line terminator a terminal or a model may honour, not just \n. */
const pageLines = (s: string): string[] =>
  stripControls(s.replace(/\r\n|[\r\v\f\u0085\u2028\u2029]/g, '\n')).split('\n');

/**
 * Plain-text rendering for the CLI. Every line of page text is prefixed
 * `| `, so a page can't print something that looks like ghax's own
 * `## query:` / `### section:` / footer lines to the agent reading it.
 */
export function renderFetch(r: {
  url: string; title: string; totalBytes: number; capped?: boolean; chunkCount: number; results: FetchQueryResult[];
}): string {
  const out: string[] = [];
  for (const q of r.results) {
    out.push(`## query: ${oneLine(q.query)}`);
    if (!q.chunks.length) out.push('(no matching section)');
    for (const c of q.chunks) {
      out.push(`### section: ${oneLine(c.path) || '(top of page)'}  [${c.bytes} B, score ${c.score}]`);
      for (const line of pageLines(c.text + (c.truncated ? '\n…' : ''))) out.push(`| ${line}`);
    }
    out.push('');
  }
  const cap = r.capped ? ' (page cut at 2 MB before ranking)' : '';
  out.push(`-- ${oneLine(r.title) || oneLine(r.url)}: ${r.totalBytes} B in ${r.chunkCount} sections${cap}. Lines starting "| " are page text. More: --top N, or --full for the whole page as markdown.`);
  return out.join('\n');
}
