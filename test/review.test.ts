import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { Kanban, KanbanError } from '../src/service.ts';
import { ApprovalRequests } from '../src/approvals.ts';
import { ReviewDesk } from '../src/review.ts';

function freshDesk() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const db = openDb(join(dir, 'k.db'));
  const requests = new ApprovalRequests(db);
  const k = new Kanban(db, dir, { requests });
  return { k, desk: new ReviewDesk(db, requests, k) };
}

function throwsCode(fn: () => unknown, code: string) {
  assert.throws(fn, (e: unknown) => e instanceof KanbanError && e.code === code);
}


const REQ = { name: 'Requester', host_session_id: 'local_aaaaaaaa-1111', resume_session_id: 'a41c7e52-0d1b-4c8e-9f27-5b60e8d3c914' };
const REV = { name: 'Reviewer 1', host_session_id: 'local_bbbbbbbb-2222', resume_session_id: 'c93f1b08-7a46-4e2d-b1f5-28d7a09e6c43' };

function waitingTask(k: Kanban, board?: string) {
  const t = k.createTask({ title: 'Reviewed work', ...(board ? { board } : {}) }, 'claude');
  k.claim(t.id, REQ, {}, 'claude');
  k.requestApproval(t.id, 'done, tests pass', 'claude');
  return t.id;
}

test('review: the board setting defaults to always and can be changed without a restart', () => {
  const { k, desk } = freshDesk();
  const board = k.boards()[0]!;
  assert.equal(board.review_mode, 'always');
  assert.equal(k.setBoardReviewMode(board.id, 'when_escalated').review_mode, 'when_escalated');
  throwsCode(() => k.setBoardReviewMode(board.id, 'sometimes'), 'invalid');
  assert.equal(k.boards()[0]!.review_mode, 'when_escalated');
});

test('review: a reviewer must give a real session id and a known token', () => {
  const { k, desk } = freshDesk();
  throwsCode(() => desk.register({ name: 'R' }), 'invalid');
  throwsCode(() => desk.register({ name: '', host_session_id: REV.host_session_id }), 'invalid');
  throwsCode(() => desk.register({ name: 'R', host_session_id: 'nope' }), 'invalid');
  throwsCode(() => desk.listPending('not-a-token'), 'forbidden');
  const { reviewer_token } = desk.register(REV);
  assert.match(reviewer_token, /^[0-9a-f]{48}$/);
  assert.deepEqual(desk.listPending(reviewer_token), []);
});

test('review: the agent that asked can never review, by resume id, host id or name', () => {
  const { k, desk } = freshDesk();
  const id = waitingTask(k);
  const cases = [
    { name: 'Someone else', resume_session_id: REQ.resume_session_id },
    { name: 'Someone else', host_session_id: REQ.host_session_id },
    { name: 'requester', resume_session_id: REV.resume_session_id },
  ];
  for (const c of cases) {
    const { reviewer_token } = desk.register(c);
    assert.deepEqual(desk.listPending(reviewer_token), []);
    throwsCode(() => desk.context(reviewer_token, id), 'forbidden');
    const request_id = k.view(id).review!.request_id!;
    throwsCode(() => desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'ok' }), 'forbidden');
  }
  assert.equal(k.view(id).gate, 'awaiting_approval');
});

test('review: on an always board a verdict is only shown, and Mario still decides', () => {
  const { k, desk } = freshDesk();
  const id = waitingTask(k);
  const { reviewer_token } = desk.register(REV);
  const [pending] = desk.listPending(reviewer_token);
  assert.equal(pending!.task_id, id);
  assert.equal(pending!.reviewers_decide, false);
  const ctx = desk.context(reviewer_token, id);
  assert.equal(ctx.your_verdict_decides, false);
  assert.match(ctx.how_to_review, /Judge the work, not the summary/);

  const res = desk.submit(reviewer_token, { task_id: id, request_id: pending!.request_id, verdict: 'approve', reasons: 'ran the tests' });
  assert.equal(res.effect, 'advisory');
  const t = k.view(id);
  assert.equal(t.stage, 'design');
  assert.equal(t.gate, 'awaiting_approval');
  assert.deepEqual(t.review!.reviews.map((r) => [r.reviewer, r.verdict, r.effect]), [['Reviewer 1', 'approve', 'advisory']]);
  throwsCode(() => desk.submit(reviewer_token, { task_id: id, request_id: pending!.request_id, verdict: 'deny', reasons: 'again' }), 'conflict');

  k.approve(id, 'you');
  assert.equal(k.view(id).stage, 'build');
  assert.equal(k.view(id).review, null);
});

test('review: when reviewers decide, approve moves the task and is marked as an agent decision', () => {
  const { k, desk } = freshDesk();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  const { reviewer_token } = desk.register(REV);
  const request_id = desk.listPending(reviewer_token)[0]!.request_id;
  const res = desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'criteria met, verified' });
  assert.equal(res.effect, 'applied');
  const t = k.view(id);
  assert.equal(t.stage, 'build');
  assert.equal(t.marks.design, 'agent');
  assert.equal(t.activity[0]!.actor, 'agent');
  assert.match(t.activity[0]!.text, /Reviewer "Reviewer 1" approved Design/);
});

test('review: deny sends the stage back with the reasons, and a fresh request gets a fresh id', () => {
  const { k, desk } = freshDesk();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  const { reviewer_token } = desk.register(REV);
  const first = desk.listPending(reviewer_token)[0]!.request_id;
  const res = desk.submit(reviewer_token, { task_id: id, request_id: first, verdict: 'deny', reasons: 'criterion 2 has no test' });
  assert.equal(res.effect, 'applied');
  let t = k.view(id);
  assert.equal(t.gate, 'changes_requested');
  assert.equal(t.feedback, 'criterion 2 has no test');

  k.requestApproval(id, 'fixed', 'claude');
  const second = k.view(id).review!.request_id!;
  assert.notEqual(second, first);
  // A verdict written for the old request is refused.
  const other = desk.register({ name: 'Reviewer 2', host_session_id: 'local_cccccccc-3333' });
  throwsCode(() => desk.submit(other.reviewer_token, { task_id: id, request_id: first, verdict: 'approve', reasons: 'late' }), 'conflict');
  t = k.view(id);
  assert.equal(t.gate, 'awaiting_approval');
});

test('review: escalate leaves the task waiting, shows the reason and tells the requester', () => {
  const { k, desk } = freshDesk();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  const { reviewer_token } = desk.register(REV);
  const request_id = desk.listPending(reviewer_token)[0]!.request_id;
  const res = desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'escalate', reasons: 'touches access control' });
  assert.equal(res.effect, 'escalated');
  const t = k.view(id);
  assert.equal(t.gate, 'awaiting_approval');
  assert.equal(t.review!.escalated_reason, 'touches access control');
  assert.match(t.next_action, /escalated this to him: touches access control/);
  assert.equal(desk.listPending(reviewer_token)[0]!.escalated, true);
  k.approve(id, 'you');
  assert.equal(k.view(id).stage, 'build');
});

test('review: the fourth deny of one stage goes to Mario instead of sending it back again', () => {
  const { k, desk } = freshDesk();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  for (let i = 1; i <= 3; i++) {
    const rev = desk.register({ name: `Reviewer ${i}`, host_session_id: `local_dddddddd-${i}` });
    const request_id = k.view(id).review!.request_id!;
    assert.equal(desk.submit(rev.reviewer_token, { task_id: id, request_id, verdict: 'deny', reasons: `problem ${i}` }).effect, 'applied');
    k.requestApproval(id, 'redone', 'claude');
  }
  const rev = desk.register({ name: 'Reviewer 4', host_session_id: 'local_dddddddd-4' });
  const ctx = desk.context(rev.reviewer_token, id);
  assert.equal(ctx.agent_denials_so_far, 3);
  assert.equal(ctx.denials_before_escalation, 0);
  const res = desk.submit(rev.reviewer_token, { task_id: id, request_id: ctx.request.request_id, verdict: 'deny', reasons: 'still wrong' });
  assert.equal(res.effect, 'escalated');
  assert.equal(res.verdict, 'escalate');
  const t = k.view(id);
  assert.equal(t.gate, 'awaiting_approval');
  assert.match(t.review!.escalated_reason!, /sent this stage back 3 times/);
});

test('review: the setting is read on every verdict, so a change applies at once', () => {
  const { k, desk } = freshDesk();
  const board = k.boards()[0]!;
  const id = waitingTask(k);
  const { reviewer_token } = desk.register(REV);
  const request_id = desk.listPending(reviewer_token)[0]!.request_id;
  k.setBoardReviewMode(board.id, 'when_escalated');
  assert.equal(desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'ok' }).effect, 'applied');
  assert.equal(k.view(id).stage, 'build');
});

test('review: reasons and a valid verdict are required, and a task that is not waiting has nothing to review', () => {
  const { k, desk } = freshDesk();
  const id = waitingTask(k);
  const { reviewer_token } = desk.register(REV);
  const request_id = desk.listPending(reviewer_token)[0]!.request_id;
  throwsCode(() => desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: '  ' }), 'invalid');
  throwsCode(() => desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'maybe', reasons: 'x' }), 'invalid');
  k.approve(id, 'you');
  throwsCode(() => desk.context(reviewer_token, id), 'conflict');
  throwsCode(() => desk.submit(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'x' }), 'conflict');
});

test('review: a task that was already waiting before requests were recorded can still be reviewed', () => {
  const { k, desk } = freshDesk();
  const id = waitingTask(k);
  k.db.prepare('DELETE FROM approval_requests').run();
  const { reviewer_token } = desk.register(REV);
  const [p] = desk.listPending(reviewer_token);
  assert.equal(p!.task_id, id);
});
