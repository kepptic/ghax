/**
 * Page-side half of `ghax fetch`: an expression evaluated in the fetched tab
 * that waits for the load to settle, then turns the main content into
 * markdown with headings, list items and fenced code, so fetch-rank.ts can
 * split it by section. Reads rendered text only: no cookies, no storage.
 */

export function pageMarkdownExpression(settleMs: number, timeoutMs: number): string {
  return `(async () => {
  const deadline = Date.now() + ${Math.max(0, timeoutMs)};
  while (document.readyState !== 'complete' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  // Let client-side rendering fill the page; stop once the text stops growing.
  let last = -1;
  while (Date.now() < deadline) {
    const n = (document.body && document.body.innerText || '').length;
    if (n === last && n > 0) break;
    last = n;
    await new Promise((r) => setTimeout(r, ${Math.max(50, settleMs)}));
  }
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','NAV','FOOTER','ASIDE','IFRAME','CANVAS']);
  const root = document.querySelector('main, article, [role=main]') || document.body;
  const out = [];
  const clean = (s) => s.replace(/[ \\t\\u00a0]+/g, ' ').replace(/\\s*\\n\\s*/g, ' ').trim();
  const hidden = (el) => {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  };
  const walk = (el) => {
    for (const node of el.childNodes) {
      if (node.nodeType === 3) {
        const t = clean(node.textContent || '');
        if (t) out.push({ inline: t });
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = node.tagName.toUpperCase();
      if (SKIP.has(tag) && root !== node) continue;
      // display:none is skipped (menus, modals, templates). Accordions that
      // collapse with max-height or a closed <details> still hold the answer,
      // so they are read.
      if (hidden(node) && !node.closest('details')) continue;
      const h = /^H([1-6])$/.exec(tag);
      if (h) { out.push({ block: '#'.repeat(Number(h[1])) + ' ' + clean(node.textContent || '') }); continue; }
      if (tag === 'PRE') {
        // A fence one backtick longer than any backtick run in the code, so
        // a code sample that itself shows a fence can't close this one.
        const code = (node.textContent || '').replace(/\\n+$/, '');
        const longest = Math.max(2, ...(code.match(/\\u0060+/g) || []).map((r) => r.length));
        const fence = '\\u0060'.repeat(longest + 1);
        out.push({ block: fence + '\\n' + code + '\\n' + fence });
        continue;
      }
      if (tag === 'LI') { out.push({ block: '- ' + clean(node.textContent || '') }); continue; }
      if (tag === 'TR') { out.push({ block: '| ' + [...node.children].map((c) => clean(c.textContent || '')).join(' | ') + ' |' }); continue; }
      if (tag === 'BR') { out.push({ block: '' }); continue; }
      const isBlock = /^(P|DIV|SECTION|ARTICLE|MAIN|BLOCKQUOTE|DL|DT|DD|TABLE|UL|OL|DETAILS|SUMMARY|FIGURE|FIGCAPTION)$/.test(tag);
      if (isBlock) out.push({ block: '' });
      walk(node);
      if (isBlock) out.push({ block: '' });
    }
  };
  walk(root);
  const lines = [];
  let para = '';
  for (const item of out) {
    if (item.inline !== undefined) { para += (para ? ' ' : '') + item.inline; continue; }
    if (para) { lines.push(para, ''); para = ''; }
    if (item.block) lines.push(item.block, '');
  }
  if (para) lines.push(para);
  const md = lines.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  return { url: location.href, title: document.title, markdown: md };
})()`;
}
