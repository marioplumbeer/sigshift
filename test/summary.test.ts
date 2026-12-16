import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summaryHtml } from '../public/summary.js';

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

test('an empty summary renders nothing', () => {
  assert.equal(summaryHtml(undefined), '');
});
