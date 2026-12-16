import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summaryHtml, summaryInlineHtml } from '../public/summary.js';

test('a plain one-line summary becomes a single paragraph', () => {
  assert.equal(summaryHtml('Build finished.'), '<p>Build finished.</p>');
});

test('bold markers render as bold', () => {
  assert.equal(summaryHtml('**Files:** two'), '<p><b>Files:</b> two</p>');
});

test('lines starting with a dash render as a bullet list', () => {
  assert.equal(summaryHtml('- one\n- **two**'), '<ul><li>one</li><li><b>two</b></li></ul>');
});

test('a blank line starts a new paragraph', () => {
  assert.equal(summaryHtml('First\n\nSecond'), '<p>First</p><p>Second</p>');
});

test('a single line break is kept inside a paragraph', () => {
  assert.equal(summaryHtml('First\nSecond'), '<p>First<br>Second</p>');
});

test('text before a list and the list stay separate blocks', () => {
  assert.equal(summaryHtml('Checks:\n- one\n- two'), '<p>Checks:</p><ul><li>one</li><li>two</li></ul>');
});

test('windows line breaks behave like unix ones', () => {
  assert.equal(summaryHtml('a\r\n\r\nb'), '<p>a</p><p>b</p>');
});

test('html in the summary is escaped', () => {
  assert.equal(summaryHtml('<img src=x onerror=alert(1)> & "q"'), '<p>&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;</p>');
});

test('text between backticks renders as code', () => {
  assert.equal(summaryHtml('run `npm test` now'), '<p>run <code>npm test</code> now</p>');
});

test('bold markers inside backticks stay literal', () => {
  assert.equal(summaryHtml('`**x**`'), '<p><code>**x**</code></p>');
});

test('html inside backticks is escaped', () => {
  assert.equal(summaryHtml('`<b>&</b>`'), '<p><code>&lt;b&gt;&amp;&lt;/b&gt;</code></p>');
});

test('bold and code sit side by side in a bullet', () => {
  assert.equal(summaryHtml('- **Files:** `a.js`'), '<ul><li><b>Files:</b> <code>a.js</code></li></ul>');
});

test('bold can wrap code', () => {
  assert.equal(summaryHtml('**Files (branch `a/b`):**'), '<p><b>Files (branch <code>a/b</code>):</b></p>');
});

test('a null character in the text cannot forge a code span', () => {
  assert.equal(summaryHtml('\x000\x00 and `x`'), '<p>0 and <code>x</code></p>');
});

test('a backtick without a pair stays as typed', () => {
  assert.equal(summaryHtml('a ` b'), '<p>a ` b</p>');
});

test('an empty summary renders nothing', () => {
  assert.equal(summaryHtml(undefined), '');
});

test('inline: line breaks become spaces in one flowing line', () => {
  assert.equal(summaryInlineHtml('First\nSecond\n\nThird'), 'First Second Third');
});

test('inline: dash bullets become bullet marks', () => {
  assert.equal(summaryInlineHtml('Checks:\n- one\n- two'), 'Checks: • one • two');
});

test('inline: bold and code are formatted', () => {
  assert.equal(summaryInlineHtml('**Files (`a.js`):** done'), '<b>Files (<code>a.js</code>):</b> done');
});

test('inline: html is escaped', () => {
  assert.equal(summaryInlineHtml('<img onerror=x> `<b>`'), '&lt;img onerror=x&gt; <code>&lt;b&gt;</code>');
});

test('inline: a plain short line is returned as typed', () => {
  assert.equal(summaryInlineHtml('Build finished.'), 'Build finished.');
});

test('inline: empty text renders nothing', () => {
  assert.equal(summaryInlineHtml(''), '');
});
