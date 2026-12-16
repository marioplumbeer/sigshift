import type { DatabaseSync } from 'node:sqlite';
import { isGated } from './machine.ts';
import type { Stage } from './machine.ts';
import { REVIEW_MODES, isReviewMode } from './review-mode.ts';
import type { Effect, ReviewModeName } from './review-mode.ts';

type Row = Record<string, any>;

export interface ReviewRecord {
  reviewer: string;
  verdict: string;
  effect: string;
  reasons: string;
  at: string;
}

/** The approval requests of tasks and what reviewers said about each. Knows nothing about who may review. */
export class ApprovalRequests {
  private db: DatabaseSync;
  private now: () => string;

  constructor(db: DatabaseSync, now: () => string = () => new Date().toISOString()) {
    this.db = db;
    this.now = now;
  }

  /** The request that is open now: the latest one, while the task is still waiting. */
  current(taskId: number): Row | undefined {
    return this.db
      .prepare(
        `SELECT q.* FROM approval_requests q JOIN tasks t ON t.id = q.task_id
         WHERE q.task_id = ? AND q.closed_at IS NULL AND t.gate = 'awaiting_approval'
         ORDER BY q.id DESC LIMIT 1`,
      )
      .get(taskId) as Row | undefined;
  }

  /** Open a request for a task that just began waiting, closing any older one left open. */
  openFor(task: Row): Row {
    this.db
      .prepare(`UPDATE approval_requests SET closed_at = ?, outcome = 'withdrawn' WHERE task_id = ? AND closed_at IS NULL`)
      .run(this.now(), task.id);
    const res = this.db
      .prepare(
        `INSERT INTO approval_requests (task_id, stage, requester_name, requester_host_id, requester_resume_id, created_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(task.id, task.stage, task.session_name ?? null, task.host_session_id ?? null, task.resume_session_id ?? null, this.now());
    return this.db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(Number(res.lastInsertRowid)) as Row;
  }

  /** The current request, creating it for a task that was already waiting before requests were recorded. */
  ensureCurrent(taskId: number): Row | undefined {
    const open = this.current(taskId);
    if (open) return open;
    const task = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Row | undefined;
    return task && task.gate === 'awaiting_approval' && isGated(task.stage as Stage) ? this.openFor(task) : undefined;
  }

  close(taskId: number, outcome: 'approved' | 'denied'): void {
    this.db
      .prepare('UPDATE approval_requests SET closed_at = ?, outcome = ? WHERE task_id = ? AND closed_at IS NULL')
      .run(this.now(), outcome, taskId);
  }

  escalate(requestId: number, reason: string): void {
    this.db.prepare('UPDATE approval_requests SET escalated_reason = ? WHERE id = ?').run(reason, requestId);
  }

  record(requestId: number, reviewer: { name: string; token_hash: string }, verdict: string, effect: Effect, reasons: string): void {
    this.db
      .prepare('INSERT INTO reviews (request_id, reviewer_name, reviewer_token_hash, verdict, effect, reasons, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(requestId, reviewer.name, reviewer.token_hash, verdict, effect, reasons, this.now());
  }

  reviewsOf(requestId: number): ReviewRecord[] {
    const rows = this.db
      .prepare('SELECT reviewer_name, verdict, effect, reasons, created_at FROM reviews WHERE request_id = ? ORDER BY id')
      .all(requestId) as Row[];
    return rows.map((v) => ({ reviewer: v.reviewer_name, verdict: v.verdict, effect: v.effect, reasons: v.reasons, at: v.created_at }));
  }

  verdictBy(requestId: number, tokenHash: string): string | null {
    const r = this.db.prepare('SELECT verdict FROM reviews WHERE request_id = ? AND reviewer_token_hash = ?').get(requestId, tokenHash) as Row | undefined;
    return r ? (r.verdict as string) : null;
  }

  /** Denials by deciding reviewers that already sent this stage of this task back. */
  agentDenials(taskId: number, stage: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM reviews v JOIN approval_requests q ON q.id = v.request_id
         WHERE q.task_id = ? AND q.stage = ? AND v.verdict = 'deny' AND v.effect = 'applied'`,
      )
      .get(taskId, stage) as Row;
    return Number(r.n);
  }

  modeNameOf(boardId: number): ReviewModeName {
    const r = this.db.prepare('SELECT review_mode FROM boards WHERE id = ?').get(boardId) as Row | undefined;
    return isReviewMode(r?.review_mode) ? r.review_mode : 'always';
  }

  /** What reviewers said about the request that is waiting now; null when the task is not waiting for approval. */
  infoFor(task: Row) {
    if (task.parent_id || task.gate !== 'awaiting_approval' || !isGated(task.stage as Stage)) return null;
    const mode = this.modeNameOf(task.board_id);
    const req = this.current(task.id);
    return {
      request_id: (req?.id ?? null) as number | null,
      mode,
      reviewers_decide: REVIEW_MODES[mode].decides,
      escalated_reason: (req?.escalated_reason ?? null) as string | null,
      reviews: req ? this.reviewsOf(req.id) : [],
    };
  }
}
