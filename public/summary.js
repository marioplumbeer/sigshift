// Turns an agent's approval summary into safe HTML. The text is escaped first, so
// the only tags in the output are the ones built here.

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);
const bold = (s) => s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
const isBullet = (line) => /^\s*- /.test(line);

function blockHtml(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const bullets = isBullet(lines[i]);
    const run = [];
    while (i < lines.length && isBullet(lines[i]) === bullets) run.push(lines[i++]);
    out.push(
      bullets
        ? `<ul>${run.map((l) => `<li>${bold(l.replace(/^\s*- /, ''))}</li>`).join('')}</ul>`
        : `<p>${run.map(bold).join('<br>')}</p>`,
    );
  }
  return out.join('');
}

export function summaryHtml(text) {
  const clean = escapeHtml(String(text ?? '')).replace(/\r\n?/g, '\n').trim();
  if (!clean) return '';
  return clean
    .split(/\n{2,}/)
    .map((block) => blockHtml(block.split('\n')))
    .join('');
}
