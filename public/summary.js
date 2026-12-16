// Turns an agent's approval summary into safe HTML. The text is escaped first, so
// the only tags in the output are the ones built here.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);
const bold = (s) => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
// Code spans are lifted out before bolding, so `**x**` stays literal and bold can wrap code.
const inline = (s) => {
  const codes = [];
  const lifted = s.replace(/`([^`]+)`/g, (_, code) => `\0${codes.push(code) - 1}\0`);
  return bold(lifted).replace(/\0(\d+)\0/g, (_, i) => `<code>${codes[i]}</code>`);
};
const isBullet = (line) => /^\s*- /.test(line);
const normalize = (text) => escapeHtml(String(text ?? '')).replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();

function blockHtml(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const bullets = isBullet(lines[i]);
    const run = [];
    while (i < lines.length && isBullet(lines[i]) === bullets) run.push(lines[i++]);
    out.push(
      bullets
        ? `<ul>${run.map((l) => `<li>${inline(l.replace(/^\s*- /, ''))}</li>`).join('')}</ul>`
        : `<p>${run.map(inline).join('<br>')}</p>`,
    );
  }
  return out.join('');
}

export function summaryHtml(text) {
  const clean = normalize(text);
  if (!clean) return '';
  return clean
    .split(/\n{2,}/)
    .map((block) => blockHtml(block.split('\n')))
    .join('');
}

// One flowing line for places too small for paragraphs and lists, such as board cards.
export function summaryInlineHtml(text) {
  const lines = normalize(text)
    .split('\n')
    .map((l) => l.trim().replace(/^- /, '• '))
    .filter(Boolean);
  return inline(lines.join(' '));
}
