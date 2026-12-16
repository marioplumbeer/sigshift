import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Kanban } from '../src/service.ts';
import { UsageReader } from '../src/usage.ts';
import { UsageReport } from '../src/usage-report.ts';

const A = { name: 'Build task page', host_session_id: 'local_aaaaaaaa-1111', resume_session_id: 'a41c7e52-0d1b-4c8e-9f27-5b60e8d3c914' };
const B = { name: 'Other session', host_session_id: 'local_bbbbbbbb-2222', resume_session_id: 'c93f1b08-7a46-4e2d-b1f5-28d7a09e6c43' };

function transcript(root: string, id: string, lines: Array<{ at: string; model: string; msg: string; out: number }>) {
  mkdirSync(join(root, '-proj'), { recursive: true });
  const text = lines
    .map((l) => JSON.stringify({ type: 'assistant', timestamp: l.at, uuid: `u-${l.msg}-${l.at}`, message: { id: l.msg, model: l.model, usage: { input_tokens: 2, output_tokens: l.out, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } } }))
    .join('\n');
  writeFileSync(join(root, '-proj', `${id}.jsonl`), text + '\n');
}

function withTranscripts() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const root = join(dir, 'transcripts');
  mkdirSync(root);
  const db = openDb(join(dir, 'k.db'));
  return { k: new Kanban(db, dir, { usage: new UsageReport(db, new UsageReader(root)) }), root };
}

test('usage: none recorded gives null, not zero', () => {
  const { k } = withTranscripts();
  const t = k.createTask({ title: 'No usage' }, 'claude');
  assert.equal(k.view(t.id).usage, null);
});

test('usage: read from the transcript by model, each model call counted once', () => {
  const { k, root } = withTranscripts();
  const t = k.createTask({ title: 'Costs' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  const now = Date.now();
  const at = (ms: number) => new Date(now + ms).toISOString();
  transcript(root, A.resume_session_id, [
    { at: at(10), model: 'claude-sonnet-5-5', msg: 'm1', out: 50 },
    { at: at(10), model: 'claude-sonnet-5-5', msg: 'm1', out: 50 }, // same call, second content block
    { at: at(20), model: 'claude-opus-5-5', msg: 'm2', out: 70 },
  ]);
  k.logProgress(t.id, 'did it', 'claude', A.name);
  const u = k.view(t.id).usage!;
  assert.deepEqual(u.by_model.map((r) => [r.model, r.output]), [['claude-opus-5-5', 70], ['claude-sonnet-5-5', 50]]);
  assert.equal(u.output, 120);
  assert.equal(u.total, 120 + 4 + 200 + 20);
});

test('usage: the whole transcript of every linked session counts, and a shared session counts on each task', () => {
  const { k, root } = withTranscripts();
  const t1 = k.createTask({ title: 'First' }, 'claude');
  const t2 = k.createTask({ title: 'Second' }, 'claude');
  k.claim(t1.id, A, {}, 'claude');
  k.claim(t2.id, A, {}, 'claude');
  const t3 = k.createTask({ title: 'Other session' }, 'claude');
  k.claim(t3.id, B, {}, 'claude');
  transcript(root, A.resume_session_id, [
    { at: new Date(Date.now() - 3600_000).toISOString(), model: 'claude-sonnet-5-5', msg: 'before', out: 5 },
    { at: new Date().toISOString(), model: 'claude-sonnet-5-5', msg: 'a', out: 11 },
  ]);
  assert.equal(k.view(t1.id).usage?.output, 16);
  assert.equal(k.view(t2.id).usage?.output, 16);
  assert.equal(k.view(t3.id).usage, null);
});

test('usage: a session without a readable transcript adds nothing', () => {
  const { k } = withTranscripts();
  const t = k.createTask({ title: 'No transcript' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  assert.equal(k.view(t.id).usage, null);
});
