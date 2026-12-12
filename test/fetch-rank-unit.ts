/**
 * Unit checks for src/fetch-rank.ts (`ghax fetch --query`): heading split,
 * size cap, code fences kept whole, BM25 picks the right section.
 */
import { answerQueries, chunkMarkdown, MAX_CHUNK_BYTES, rankChunks, renderFetch, truncateBytes } from '../src/fetch-rank';

let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`);
  if (!ok) failed++;
}

const filler = (word: string, n: number): string => Array.from({ length: n }, (_, i) => `${word} sentence ${i} about general topics.`).join(' ');
const md = [
  '# Guide', 'Intro text about the product.',
  '## Install', '### macOS', 'Run the installer pkg and approve the system extension.',
  '### Windows', 'Run the msi as administrator.',
  '## Proxy settings', 'Set HTTPS_PROXY before starting the agent.', '```', 'export HTTPS_PROXY=http://proxy:8080', '```',
  '## Big', filler('lorem', 200),
].join('\n');

const chunks = chunkMarkdown(md);
check('heading paths are nested', chunks.some((c) => c.path === 'Guide > Install > macOS'), JSON.stringify(chunks.map((c) => c.path)));
check('a sibling heading resets the trail', chunks.some((c) => c.path === 'Guide > Proxy settings'));
check('no chunk exceeds the cap', chunks.every((c) => c.bytes <= MAX_CHUNK_BYTES));
check('the big section was split', chunks.filter((c) => c.path === 'Guide > Big').length > 1);
check('the code fence stays in its section', chunks.some((c) => c.path === 'Guide > Proxy settings' && c.text.includes('export HTTPS_PROXY')));

const fenceHash = chunkMarkdown('## A\n```\n# not a heading\n```\n');
check('a # inside a fence is not a heading', fenceHash.length === 1 && fenceHash[0].path === 'A');

const nested = chunkMarkdown('## Docs\n````\n```js\nx\n```\n# fake heading\n````\n## After\ntext');
check('a ``` line inside a ```` fence neither closes it nor lets # become a heading',
  nested.map((c) => c.path).join('|') === 'Docs|After', JSON.stringify(nested.map((c) => c.path)));

const top = rankChunks(chunks, 'proxy https', 1);
check('BM25 ranks the proxy section first', top[0]?.path === 'Guide > Proxy settings', top[0]?.path);
check('heading words count', rankChunks(chunks, 'windows', 1)[0]?.path === 'Guide > Install > Windows');
check('no match gives no chunks', rankChunks(chunks, 'zebra', 3).length === 0);

const ans = answerQueries(md, ['lorem'], 2);
check('snippets are capped at 800 B', ans.results[0].chunks.every((c) => Buffer.byteLength(c.text) <= 800 && c.truncated));
const rendered = renderFetch({ url: 'https://x', title: 'T', totalBytes: md.length, chunkCount: ans.chunkCount, results: ans.results });
check('rendered output names the footer hint', rendered.includes('--top N') && rendered.includes('## query: lorem'));
check('rendered is far smaller than the page', Buffer.byteLength(rendered) < md.length);

check('truncateBytes never splits a surrogate pair', !/[\uD800-\uDBFF]$/.test(truncateBytes('ab😀cd', 4)));

if (failed) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log('fetch-rank: all checks passed');
