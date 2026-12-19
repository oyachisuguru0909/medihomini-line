// 規約などのページ用の、小さなMarkdown変換（見出し・段落・箇条書き・番号付き・表・太字・リンクだけ）。
// 外部のパッケージは使わない。文字はすべてエスケープしてから、決まった書き方だけをタグにする。

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const LIST_RE = /^( *)(-|\d+\.) (.*)$/;
const HEADING_RE = /^(#{1,4}) (.+)$/;
const isTableLine = (line) => line.trimStart().startsWith('|');

/** 行の中の書き方：**太字** と [文字](https://… または /…) */
export function inline(text) {
  let s = escapeHtml(text);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, url) => {
    const raw = url.replace(/&amp;/g, '&');
    if (!/^(https?:\/\/|\/|#)/.test(raw)) return whole;
    return `<a href="${escapeHtml(raw)}">${label}</a>`;
  });
  return s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function parseList(items, start, indent) {
  const list = { ordered: items[start].ordered, items: [] };
  let i = start;
  while (i < items.length && items[i].indent >= indent) {
    if (items[i].indent === indent) {
      list.items.push({ text: items[i].text, sub: null });
      i += 1;
      continue;
    }
    const { node, next } = parseList(items, i, items[i].indent);
    const last = list.items.at(-1);
    if (!last) list.items.push({ text: '', sub: node });
    else if (!last.sub) last.sub = node;
    else last.sub.items.push(...node.items);
    i = next;
  }
  return { node: list, next: i };
}

function renderList(list) {
  const tag = list.ordered ? 'ol' : 'ul';
  const items = list.items.map((it) => `<li>${inline(it.text)}${it.sub ? renderList(it.sub) : ''}</li>`);
  return `<${tag}>${items.join('')}</${tag}>`;
}

function renderTable(rows) {
  const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const hasHeader = rows.length > 1 && /^\|?\s*:?-{3,}/.test(rows[1].trim());
  const head = hasHeader ? `<thead><tr>${cells(rows[0]).map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` : '';
  const body = (hasHeader ? rows.slice(2) : rows)
    .map((r) => `<tr>${cells(r).map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)
    .join('');
  return `<table>${head}<tbody>${body}</tbody></table>`;
}

/** Markdown → HTML */
export function markdownToHtml(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const heading = line.match(HEADING_RE);
    if (heading) {
      const n = heading[1].length;
      out.push(`<h${n}>${inline(heading[2].trim())}</h${n}>`);
      i += 1;
      continue;
    }
    if (isTableLine(line)) {
      const rows = [];
      while (i < lines.length && isTableLine(lines[i])) rows.push(lines[i++]);
      out.push(renderTable(rows));
      continue;
    }
    if (LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length && LIST_RE.test(lines[i])) {
        const [, spaces, marker, text] = lines[i].match(LIST_RE);
        items.push({ indent: spaces.length, ordered: marker !== '-', text });
        i += 1;
      }
      let pos = 0;
      while (pos < items.length) {
        const { node, next } = parseList(items, pos, items[pos].indent);
        out.push(renderList(node));
        pos = next;
      }
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !HEADING_RE.test(lines[i]) && !LIST_RE.test(lines[i]) && !isTableLine(lines[i])) {
      para.push(lines[i].trim());
      i += 1;
    }
    out.push(`<p>${para.map(inline).join('<br>')}</p>`);
  }
  return out.join('\n');
}
