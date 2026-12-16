// Renders the markdown subset agents write in notes. The input is escaped first, so
// note text can never inject HTML; only the tags produced here reach the page.

const escape = (v) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const isSafeUrl = (url) => /^(https?:\/\/|mailto:|\/|#)/i.test(url);

function inline(text) {
  const codes = [];
  let out = escape(text).replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  out = out
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => (isSafeUrl(url) ? `<a href="${url}" target="_blank" rel="noopener">${label}</a>` : m))
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s/;

export function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
    } else if (/^```/.test(line)) {
      const body = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      html.push(`<pre><code>${escape(body.join('\n'))}</code></pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(line.match(/^#+/)[0].length + 2, 6);
      html.push(`<h${level}>${inline(line.replace(/^#+\s+/, ''))}</h${level}>`);
      i++;
    } else if (LIST_ITEM.test(line)) {
      const tag = ORDERED.test(line) ? 'ol' : 'ul';
      const items = [];
      for (; i < lines.length && LIST_ITEM.test(lines[i]); i++) items.push(`<li>${inline(lines[i].match(LIST_ITEM)[1])}</li>`);
      html.push(`<${tag}>${items.join('')}</${tag}>`);
    } else {
      const para = [];
      for (; i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s)/.test(lines[i]) && !LIST_ITEM.test(lines[i]); i++) para.push(inline(lines[i]));
      html.push(`<p>${para.join('<br>')}</p>`);
    }
  }
  return html.join('');
}

// One flowing line for places too small for blocks, such as board cards. Links show only
// their label, because a card is a button and cannot hold a link.
export function renderInlineMarkdown(source) {
  const flat = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim().replace(/^#{1,6}\s+/, '').replace(LIST_ITEM, '• $1'))
    .filter((l) => l && !/^```/.test(l))
    .join(' ')
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1');
  return inline(flat);
}
