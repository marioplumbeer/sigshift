import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, renderInlineMarkdown } from '../public/markdown.js';

test('a note shows bold text and inline code', () => {
  assert.equal(renderMarkdown('Build **finished** in `src/app.ts`'), '<p>Build <strong>finished</strong> in <code>src/app.ts</code></p>');
});

test('a note shows bullet and numbered lists', () => {
  assert.equal(renderMarkdown('- one\n- two'), '<ul><li>one</li><li>two</li></ul>');
  assert.equal(renderMarkdown('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>');
});

test('a note shows fenced code without formatting its content', () => {
  assert.equal(renderMarkdown('```\n**not bold**\n```'), '<pre><code>**not bold**</code></pre>');
});

test('a note shows links, and drops the link when the address is unsafe', () => {
  assert.match(renderMarkdown('[PR](https://example.com/1)'), /<a href="https:\/\/example.com\/1"/);
  assert.doesNotMatch(renderMarkdown('[x](javascript:alert(1))'), /<a /);
});

test('HTML typed in a note is shown as text', () => {
  assert.equal(renderMarkdown('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
});

test('a note separates paragraphs and keeps single line breaks', () => {
  assert.equal(renderMarkdown('a\nb\n\nc'), '<p>a<br>b</p><p>c</p>');
});

test('a card line flows on one line with bold and code', () => {
  assert.equal(renderInlineMarkdown('**Files (`a.js`):**\n\n- one\n- two'), '<strong>Files (<code>a.js</code>):</strong> • one • two');
});

test('a card line drops heading marks and code fences', () => {
  assert.equal(renderInlineMarkdown('## Title\n```\nnpm test\n```'), 'Title npm test');
});

test('a card line shows a link as its label only', () => {
  assert.equal(renderInlineMarkdown('see [the PR](https://x.test/1) now'), 'see the PR now');
});

test('a card line escapes html', () => {
  assert.equal(renderInlineMarkdown('<img onerror=x> `<b>`'), '&lt;img onerror=x&gt; <code>&lt;b&gt;</code>');
});

test('an empty card line renders nothing', () => {
  assert.equal(renderInlineMarkdown(''), '');
  assert.equal(renderInlineMarkdown(undefined), '');
});

test('a pipe table renders as a table with a header row', () => {
  assert.equal(
    renderMarkdown('| Case | Result |\n|---|---|\n| Login | Pass |\n| Logout | Fail |'),
    '<div class="table-wrap"><table><thead><tr><th>Case</th><th>Result</th></tr></thead><tbody><tr><td>Login</td><td>Pass</td></tr><tr><td>Logout</td><td>Fail</td></tr></tbody></table></div>',
  );
});

test('table columns follow the alignment marks', () => {
  assert.equal(
    renderMarkdown('|a|b|c|d|\n|:--|:-:|--:|---|\n|1|2|3|4|'),
    '<div class="table-wrap"><table><thead><tr><th class="al-l">a</th><th class="al-c">b</th><th class="al-r">c</th><th>d</th></tr></thead><tbody><tr><td class="al-l">1</td><td class="al-c">2</td><td class="al-r">3</td><td>4</td></tr></tbody></table></div>',
  );
});

test('table cells show bold, code and links', () => {
  assert.match(renderMarkdown('|x|\n|-|\n|**ok** `a` [l](https://x.test)|'), /<td><strong>ok<\/strong> <code>a<\/code> <a href="https:\/\/x.test"/);
});

test('html typed in a table cell is shown as text', () => {
  const html = renderMarkdown('|<img src=x onerror=alert(1)>|\n|-|\n|<b>hi</b>|');
  assert.ok(!html.includes('<img') && !html.includes('<b>'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('a pipe inside code stays in its table cell', () => {
  assert.equal(
    renderMarkdown('|cmd|why|\n|-|-|\n|`a|b`|pipe|'),
    '<div class="table-wrap"><table><thead><tr><th>cmd</th><th>why</th></tr></thead><tbody><tr><td><code>a|b</code></td><td>pipe</td></tr></tbody></table></div>',
  );
});

test('a table row with too few or too many cells keeps the header width', () => {
  assert.equal(
    renderMarkdown('|a|b|\n|-|-|\n|1|\n|1|2|3|'),
    '<div class="table-wrap"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td></td></tr><tr><td>1</td><td>2</td></tr></tbody></table></div>',
  );
});

test('a table sits between paragraphs and ends at the first blank line', () => {
  const html = renderMarkdown('before\n\n|a|\n|-|\n|1|\n\nafter');
  assert.match(html, /^<p>before<\/p><div class="table-wrap"><table>.*<\/table><\/div><p>after<\/p>$/);
});

test('lines with pipes but no separator row stay a paragraph', () => {
  assert.equal(renderMarkdown('a | b\nc | d'), '<p>a | b<br>c | d</p>');
});
