import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fieldViewHtml } from '../public/fields.js';

test('the title shows formatted text on one line', () => {
  assert.equal(fieldViewHtml('title', 'Fix `parse` **now**'), 'Fix <code>parse</code> <strong>now</strong>');
});

test('a text field shows lists and paragraphs', () => {
  assert.equal(fieldViewHtml('problem', 'Why:\n- one\n- two'), '<p>Why:</p><ul><li>one</li><li>two</li></ul>');
});

test('an empty field shows nothing, so its placeholder can show', () => {
  assert.equal(fieldViewHtml('solution', ''), '');
  assert.equal(fieldViewHtml('title', ''), '');
});

test('html in a field is escaped', () => {
  assert.equal(fieldViewHtml('testing', '<img onerror=x>'), '<p>&lt;img onerror=x&gt;</p>');
});
