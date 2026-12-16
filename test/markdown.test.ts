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
