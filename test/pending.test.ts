import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingIndex } from '../public/pending.js';

const log = [
  { kind: 'progress', text: 'newest' },
  { kind: 'approval_request', text: 'asked again' },
  { kind: 'gate', text: 'sent back' },
  { kind: 'approval_request', text: 'asked first' },
];

test('while the task waits for you, the newest approval request gets the buttons', () => {
  assert.equal(pendingIndex(log, true), 1);
});

test('nothing is highlighted when the task is not waiting for you', () => {
  assert.equal(pendingIndex(log, false), -1);
});

test('a waiting task with no request entry has nothing to highlight', () => {
  assert.equal(pendingIndex([{ kind: 'progress', text: 'x' }], true), -1);
});
