import type { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tx } from './db.ts';
import type { UsageReport } from './usage-report.ts';
import { ApprovalRequests } from './approvals.ts';
import { REVIEW_MODES, REVIEW_MODE_NAMES, isReviewMode } from './review-mode.ts';
import type { ReviewModeName } from './review-mode.ts';
import { ListenerRegistry } from './listeners.ts';
import * as m from './machine.ts';
import type { Actor, Stage } from './machine.ts';

type Row = Record<string, any>;

/** Mario's chat words, logged in the same transaction as the decision so a waiting session never reads one without the other. */
type ChatQuote = { quote: string; sessionName?: string | null };

export type ErrorCode = 'not_found' | 'invalid' | 'conflict' | 'forbidden';

export class KanbanError extends Error {
  code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface SessionRef {
  name?: string | null;
  host_session_id?: string | null;
  resume_session_id?: string | null;
}

const HOST_ID = /^local_[A-Za-z0-9-]{1,64}$/;
const RESUME_ID = /^[A-Za-z0-9-]{8,64}$/;
const TEXT_FIELDS = ['title', 'problem', 'solution', 'testing'] as const;
const SUBTASK_STATES = ['todo', 'doing', 'done'];
export const MAX_MEDIA_BYTES = 200 * 1024 * 1024;

function clean(text: unknown, field: string, max = 20000): string {
  if (typeof text !== 'string') throw new KanbanError('invalid', `${field} must be text`);
  if (text.length > max) throw new KanbanError('invalid', `${field} is longer than ${max} characters`);
  return text;
}

function mediaKind(mime: string): 'image' | 'video' | 'audio' | 'file' {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

export class Kanban {
  db: DatabaseSync;
  dir: string;
  events = new EventEmitter();
  /** Column names in use: the defaults plus any the user renamed. */
  labels: Record<Stage, string> = { ...m.LABELS };
  /** Column order in use. */
  order: Stage[] = [...m.STAGES];
  /** Which tasks have an agent inside wait_for_approval. */
  listeners = new ListenerRegistry(20_000, (id) => !this.rowGone(id) && this.changed(id));

  requests: ApprovalRequests;
  /** Estimated tokens per task; none when the transcripts folder is not mounted. */
  usage: UsageReport | null;

  constructor(db: DatabaseSync, dataDir: string, opts: { requests?: ApprovalRequests; usage?: UsageReport | null } = {}) {
    this.db = db;
    this.requests = opts.requests ?? new ApprovalRequests(db);
    this.usage = opts.usage ?? null;
    this.labels = this.loadLabels();
    this.order = this.loadOrder();
    this.dir = join(dataDir, 'media');
    mkdirSync(this.dir, { recursive: true });
    this.events.setMaxListeners(0);
  }

  // ---------- column names ----------

  private loadLabels(): Record<Stage, string> {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'stage_labels'").get() as Row | undefined;
    const saved: Record<string, unknown> = row ? JSON.parse(row.value as string) : {};
    const out = { ...m.LABELS };
    for (const stage of m.STAGES) {
      const v = saved[stage];
      if (typeof v === 'string' && v.trim()) out[stage] = v.trim();
    }
    return out;
  }

  private loadOrder(): Stage[] {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'stage_order'").get() as Row | undefined;
    const saved = row ? JSON.parse(row.value as string) : null;
    return m.isValidOrder(saved) ? saved : [...m.STAGES];
  }

  columns() {
    return { labels: this.labels, defaults: m.LABELS, order: this.order, default_order: m.STAGES };
  }

  /**
   * Rename and/or reorder columns. `labels`: an empty name restores that column's default,
   * omitted columns keep theirs. `order`: all eight column ids, Backlog first and Done last.
   */
  setColumns(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new KanbanError('invalid', 'Send an object like {"labels": {"design": "Plan"}, "order": [...]}.');
    }
    const { labels = {}, order } = input as { labels?: unknown; order?: unknown };
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)) throw new KanbanError('invalid', 'labels must be an object.');
    if (order !== undefined && !m.isValidOrder(order)) {
      throw new KanbanError('invalid', `order must list all of ${m.STAGES.join(', ')} once each, with backlog first and done last.`);
    }
    const next = { ...this.labels };
    for (const [stage, value] of Object.entries(labels as Record<string, unknown>)) {
      if (!m.isStage(stage)) throw new KanbanError('invalid', `Unknown column "${stage}". Use one of: ${m.STAGES.join(', ')}.`);
      const name = clean(value, stage, 40).trim();
      next[stage] = name || m.LABELS[stage];
    }
    const seen = new Set<string>();
    for (const stage of m.STAGES) {
      const key = next[stage].toLowerCase();
      if (seen.has(key)) throw new KanbanError('invalid', `Two columns would be called "${next[stage]}". Give each column its own name.`);
      seen.add(key);
    }
    const overrides: Record<string, string> = {};
    for (const stage of m.STAGES) if (next[stage] !== m.LABELS[stage]) overrides[stage] = next[stage];
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES ('stage_labels', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(overrides));
    if (order) {
      this.db
        .prepare("INSERT INTO settings (key, value) VALUES ('stage_order', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(JSON.stringify(order));
      this.order = order;
    }
    this.labels = next;
    this.events.emit('change', { taskId: 0 });
    return this.columns();
  }

  // ---------- boards ----------

  boards() {
    const rows = this.db
      .prepare(
        `SELECT b.id, b.name, b.review_mode,
                COUNT(t.id) AS tasks,
                COALESCE(SUM(t.gate = 'awaiting_approval' AND t.stage != 'backlog'), 0) AS waiting
         FROM boards b LEFT JOIN tasks t ON t.board_id = b.id AND t.parent_id IS NULL
         GROUP BY b.id ORDER BY b.position, b.id`,
      )
      .all() as Row[];
    return rows.map((r, i) => ({
      id: r.id as number,
      name: r.name as string,
      tasks: Number(r.tasks),
      waiting: Number(r.waiting),
      is_default: i === 0,
      review_mode: r.review_mode as ReviewModeName,
    }));
  }

  /** Whether reviewer agents may decide on this board (`when_escalated`) or only advise Mario (`always`). Read fresh on every verdict. */
  setBoardReviewMode(id: number, mode: unknown) {
    const board = this.boardRef(id);
    if (!isReviewMode(mode)) throw new KanbanError('invalid', `review_mode must be one of: ${REVIEW_MODE_NAMES.join(', ')}.`);
    this.db.prepare('UPDATE boards SET review_mode = ? WHERE id = ?').run(mode, board.id);
    this.events.emit('change', { taskId: 0 });
    return this.boards().find((b) => b.id === board.id)!;
  }

  /** The board that takes tasks created without naming one: the first in the list. */
  defaultBoard(): { id: number; name: string } {
    const b = this.boards()[0]!;
    return { id: b.id, name: b.name };
  }

  /** Find a board by id or by name (case-insensitive). */
  boardRef(ref: unknown): { id: number; name: string } {
    const all = this.boards();
    const key = typeof ref === 'string' ? ref.trim() : ref;
    const hit = all.find((b) =>
      typeof key === 'number' || (typeof key === 'string' && /^\d+$/.test(key))
        ? b.id === Number(key)
        : typeof key === 'string' && b.name.toLowerCase() === key.toLowerCase(),
    );
    if (!hit) {
      throw new KanbanError('not_found', `Board "${String(ref)}" not found. Boards: ${all.map((b) => b.name).join(', ')}.`);
    }
    return { id: hit.id, name: hit.name };
  }

  private boardName(raw: unknown): string {
    const name = clean(raw, 'name', 60).trim();
    if (!name) throw new KanbanError('invalid', 'A board needs a name.');
    return name;
  }

  private boardNameTaken(name: string, exceptId = 0): boolean {
    return !!this.db.prepare('SELECT 1 FROM boards WHERE name = ? AND id != ?').get(name, exceptId);
  }

  createBoard(rawName: unknown) {
    const name = this.boardName(rawName);
    if (this.boardNameTaken(name)) throw new KanbanError('conflict', `A board called "${name}" already exists.`);
    const pos = (this.db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM boards').get() as Row).p as number;
    const res = this.db.prepare('INSERT INTO boards (name, position, created_at) VALUES (?,?,?)').run(name, pos + 1, this.now());
    this.events.emit('change', { taskId: 0 });
    return this.boards().find((b) => b.id === Number(res.lastInsertRowid))!;
  }

  renameBoard(id: number, rawName: unknown) {
    const board = this.boardRef(id);
    const name = this.boardName(rawName);
    if (this.boardNameTaken(name, board.id)) throw new KanbanError('conflict', `A board called "${name}" already exists.`);
    this.db.prepare('UPDATE boards SET name = ? WHERE id = ?').run(name, board.id);
    this.events.emit('change', { taskId: 0 });
    return this.boards().find((b) => b.id === board.id)!;
  }

  deleteBoard(id: number) {
    const board = this.boardRef(id);
    const b = this.boards().find((x) => x.id === board.id)!;
    if (this.boards().length === 1) throw new KanbanError('conflict', 'This is the only board. Create another before deleting it.');
    if (b.tasks > 0) throw new KanbanError('conflict', `"${b.name}" still has ${b.tasks} task(s). Move or delete them first.`);
    this.db.prepare('DELETE FROM boards WHERE id = ?').run(board.id);
    this.events.emit('change', { taskId: 0 });
  }

  // ---------- helpers ----------

  private now(): string {
    return new Date().toISOString();
  }

  private row(id: number): Row {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new KanbanError('not_found', `Task ${id} not found`);
    return r;
  }

  private log(taskId: number, actor: Actor, kind: string, text: string, sessionName?: string | null) {
    this.db
      .prepare('INSERT INTO activity (task_id, at, actor, session_name, kind, text) VALUES (?,?,?,?,?,?)')
      .run(taskId, this.now(), actor, sessionName ?? null, kind, text);
  }

  private logChatQuote(id: number, chat: ChatQuote) {
    this.log(id, 'you', 'gate', `Decided in Claude chat: "${chat.quote}"`, chat.sessionName);
  }

  private touch(id: number) {
    this.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(this.now(), id);
  }

  private changed(...ids: Array<number | null | undefined>) {
    for (const id of ids) if (id) this.events.emit('change', { taskId: id });
    this.events.emit('change', { taskId: 0 });
  }

  private topLevel(id: number): Row {
    const r = this.row(id);
    if (r.parent_id) {
      throw new KanbanError('invalid', `Task ${id} is a subtask; this applies to its parent, task ${r.parent_id}.`);
    }
    return r;
  }

  private nextPosition(stage: Stage): number {
    const r = this.db
      .prepare('SELECT COALESCE(MAX(position), 0) AS p FROM tasks WHERE stage = ? AND parent_id IS NULL')
      .get(stage) as Row;
    return Number(r.p) + 1;
  }

  private sessionLabel(r: Row): string {
    return r.session_name || 'no session';
  }

  private validateSession(s: SessionRef): SessionRef {
    const name = (s.name ?? '').toString().trim();
    if (!name) throw new KanbanError('invalid', 'session name is required');
    if (name.length > 120) throw new KanbanError('invalid', 'session name is too long');
    const host = s.host_session_id ? String(s.host_session_id).trim() : null;
    const resume = s.resume_session_id ? String(s.resume_session_id).trim() : null;
    if (host && !HOST_ID.test(host)) {
      throw new KanbanError('invalid', 'host_session_id must look like local_<uuid> (env CLAUDE_CODE_HOST_SESSION_ID)');
    }
    if (resume && !RESUME_ID.test(resume)) {
      throw new KanbanError('invalid', 'resume_session_id must be a session id (env CLAUDE_CODE_SESSION_ID)');
    }
    return { name, host_session_id: host, resume_session_id: resume };
  }

  private sameSession(r: Row, s: SessionRef): boolean {
    if (!r.session_name && !r.host_session_id && !r.resume_session_id) return false;
    if (r.resume_session_id && s.resume_session_id) return r.resume_session_id === s.resume_session_id;
    if (r.host_session_id && s.host_session_id) return r.host_session_id === s.host_session_id;
    return r.session_name === s.name;
  }

  // ---------- for the review desk ----------

  topLevelTask(id: number): Row {
    return this.topLevel(id);
  }

  stageLabel(stage: string): string {
    return this.labels[stage as Stage];
  }

  boardIdOf(ref: unknown): number {
    return this.boardRef(ref).id;
  }

  approveAs(id: number, reviewerName: string): void {
    this.approve(id, 'agent', reviewerName);
  }

  sendBackAs(id: number, note: string, reviewerName: string): void {
    this.sendBack(id, note, reviewerName);
  }

  noteReview(id: number, text: string, reviewerName: string): void {
    tx(this.db, () => {
      this.log(id, 'agent', 'review', text, reviewerName);
      this.touch(id);
    });
    this.changed(id);
  }

  // ---------- reads ----------

  private marks(taskId: number): Record<string, 'you' | 'auto' | 'agent'> {
    const rows = this.db.prepare('SELECT stage, by FROM gates WHERE task_id = ?').all(taskId) as Row[];
    return Object.fromEntries(rows.map((r) => [r.stage, r.by]));
  }

  private sessionOf(r: Row) {
    if (!r.session_name && !r.host_session_id && !r.resume_session_id) return null;
    return {
      name: r.session_name,
      host_session_id: r.host_session_id,
      resume_session_id: r.resume_session_id,
      open_url: r.host_session_id ? `claude://claude.ai/epitaxy/${r.host_session_id}` : null,
      resume_command: r.resume_session_id ? `claude --resume ${r.resume_session_id}` : null,
    };
  }

  private counts(taskId: number) {
    const c = this.db
      .prepare(
        `SELECT SUM(kind='checklist') AS cl, SUM(kind='checklist' AND done=1) AS cld
         FROM items WHERE task_id = ?`,
      )
      .get(taskId) as Row;
    const s = this.db
      .prepare(`SELECT COUNT(*) AS n, SUM(status='done') AS d FROM tasks WHERE parent_id = ?`)
      .get(taskId) as Row;
    const media = this.db.prepare('SELECT COUNT(*) AS n FROM media WHERE task_id = ?').get(taskId) as Row;
    return {
      checklist_progress: { done: Number(c.cld ?? 0), total: Number(c.cl ?? 0) },
      subtask_progress: { done: Number(s.d ?? 0), total: Number(s.n ?? 0) },
      media_count: Number(media.n),
    };
  }

  private boardNameOf(id: number): string {
    return ((this.db.prepare('SELECT name FROM boards WHERE id = ?').get(id) as Row | undefined)?.name as string) ?? '';
  }

  private base(r: Row) {
    const stage = r.stage as Stage;
    return {
      id: r.id as number,
      parent_id: (r.parent_id ?? null) as number | null,
      board_id: r.board_id as number,
      board: this.boardNameOf(r.board_id as number),
      title: r.title as string,
      stage,
      stage_label: this.labels[stage],
      gate: r.gate as m.Gate,
      status: r.status as string,
      auto_run: !!r.auto_run,
      waiting_for_you: !r.parent_id && stage !== 'backlog' && r.gate === 'awaiting_approval',
      ...this.waitClock(r),
      listening: !r.parent_id && r.gate === 'awaiting_approval' && this.listeners.isListening(r.id as number),
      turn: r.parent_id ? ('none' as m.Turn) : m.turn(stage, r.gate),
      feedback: r.feedback as string,
      summary: r.summary as string,
      session: this.sessionOf(r),
      usage: r.parent_id ? null : (this.usage?.of(r.id) ?? null),
      review: this.requests.infoFor(r),
      marks: this.marks(r.id),
      next_action: r.parent_id ? 'Subtask. Update its status with update_task (todo, doing, done).' : this.nextActionFor(r, stage),
      created_at: r.created_at as string,
      updated_at: r.updated_at as string,
    };
  }

  private nextActionFor(r: Row, stage: Stage): string {
    const base = m.nextAction({ stage, gate: r.gate, auto_run: !!r.auto_run, feedback: r.feedback }, this.labels, this.order);
    if (r.gate !== 'awaiting_approval' || !m.isGated(stage)) return base;
    const escalated = this.requests.current(r.id)?.escalated_reason;
    if (escalated) {
      return `Waiting for Mario. A reviewer escalated this to him: ${escalated} Call wait_for_approval, or stop and read this task again when resumed.`;
    }
    return REVIEW_MODES[this.requests.modeNameOf(r.board_id)].decides ? `${base} A reviewer agent may decide first.` : base;
  }

  /** `waiting_since` and `waiting_ms` of the current approval request; both null when the task is not waiting for approval. */
  private waitClock(r: Row) {
    const since = this.waitingSince(r);
    return { waiting_since: since, waiting_ms: since ? Math.max(0, Date.now() - Date.parse(since)) : null };
  }

  /** When the current approval request was made, or null if the task is not waiting for approval. */
  private waitingSince(r: Row): string | null {
    if (r.parent_id || r.gate !== 'awaiting_approval') return null;
    const a = this.db
      .prepare(`SELECT at FROM activity WHERE task_id = ? AND kind = 'approval_request' ORDER BY id DESC LIMIT 1`)
      .get(r.id) as Row | undefined;
    return (a?.at as string | undefined) ?? (r.updated_at as string);
  }

  private lastActivity(taskId: number) {
    const a = this.db
      .prepare('SELECT at, actor, session_name, text FROM activity WHERE task_id = ? ORDER BY id DESC LIMIT 1')
      .get(taskId) as Row | undefined;
    return a ?? null;
  }

  summary(id: number) {
    const r = this.row(id);
    return { ...this.base(r), ...this.counts(id), last_activity: this.lastActivity(id), position: r.position as number };
  }

  list(filter: { stage?: string; needs_approval?: boolean; session?: string; board?: string | number } = {}) {
    const where = ['parent_id IS NULL'];
    const args: Array<string | number> = [];
    if (filter.board !== undefined && filter.board !== '') {
      where.push('board_id = ?');
      args.push(this.boardRef(filter.board).id);
    }
    if (filter.stage) {
      if (!m.isStage(filter.stage)) throw new KanbanError('invalid', `Unknown stage "${filter.stage}"`);
      where.push('stage = ?');
      args.push(filter.stage);
    }
    if (filter.needs_approval) where.push(`gate = 'awaiting_approval' AND stage != 'backlog'`);
    if (filter.session) {
      where.push('(session_name = ? OR host_session_id = ? OR resume_session_id = ?)');
      args.push(filter.session, filter.session, filter.session);
    }
    const rows = this.db
      .prepare(`SELECT id FROM tasks WHERE ${where.join(' AND ')} ORDER BY position, id`)
      .all(...args) as Row[];
    return rows.map((r) => this.summary(r.id));
  }

  view(id: number) {
    const r = this.row(id);
    const items = this.db.prepare('SELECT id, kind, text, done FROM items WHERE task_id = ? ORDER BY position, id').all(id) as Row[];
    const asItem = (i: Row) => ({ id: i.id as number, text: i.text as string, done: !!i.done });
    const subtasks = (
      this.db.prepare('SELECT id, title, status FROM tasks WHERE parent_id = ? ORDER BY id').all(id) as Row[]
    ).map((s) => ({ id: s.id as number, title: s.title as string, status: s.status as string }));
    const media = (
      this.db.prepare('SELECT * FROM media WHERE task_id = ? ORDER BY id').all(id) as Row[]
    ).map((x) => ({
      id: x.id as number,
      filename: x.filename as string,
      mime: x.mime as string,
      kind: mediaKind(x.mime),
      size: x.size as number,
      caption: x.caption as string,
      url: `/media/${x.id}`,
      created_at: x.created_at as string,
    }));
    const activity = this.db
      .prepare('SELECT at, actor, session_name, kind, text FROM activity WHERE task_id = ? ORDER BY id DESC')
      .all(id) as Row[];
    const parent = r.parent_id
      ? (this.db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(r.parent_id) as Row)
      : null;
    return {
      ...this.base(r),
      problem: r.problem as string,
      solution: r.solution as string,
      testing: r.testing as string,
      criteria: items.filter((i) => i.kind === 'criteria').map(asItem),
      checklist: items.filter((i) => i.kind === 'checklist').map(asItem),
      subtasks,
      media,
      activity,
      parent: parent ? { id: parent.id as number, title: parent.title as string } : null,
      ...this.counts(id),
    };
  }

  sessions() {
    const rows = this.db
      .prepare(
        `SELECT session_name AS name, host_session_id, resume_session_id,
                COUNT(*) AS tasks,
                SUM(gate = 'awaiting_approval' AND stage != 'backlog') AS waiting
         FROM tasks
         WHERE parent_id IS NULL AND (session_name IS NOT NULL OR host_session_id IS NOT NULL OR resume_session_id IS NOT NULL)
         GROUP BY session_name, host_session_id, resume_session_id
         ORDER BY MAX(updated_at) DESC`,
      )
      .all() as Row[];
    return rows.map((r) => ({
      name: r.name as string | null,
      host_session_id: r.host_session_id as string | null,
      resume_session_id: r.resume_session_id as string | null,
      tasks: Number(r.tasks),
      waiting: Number(r.waiting ?? 0),
    }));
  }

  // ---------- writes ----------

  createTask(
    input: {
      title: string;
      problem?: string;
      solution?: string;
      testing?: string;
      parent_id?: number | null;
      board?: string | number;
      criteria?: string[];
      checklist?: string[];
      auto_run?: boolean;
    },
    actor: Actor,
    sessionName?: string | null,
  ) {
    const title = clean(input.title, 'title', 300).trim();
    if (!title) throw new KanbanError('invalid', 'title is required');
    const id = tx(this.db, () => {
      let parentId: number | null = null;
      let boardId = this.defaultBoard().id;
      if (input.parent_id) {
        const p = this.row(input.parent_id);
        if (p.parent_id) throw new KanbanError('invalid', 'A subtask cannot have subtasks.');
        parentId = p.id;
        boardId = p.board_id as number;
        if (input.board !== undefined && this.boardRef(input.board).id !== boardId) {
          throw new KanbanError('invalid', 'A subtask stays on its parent\'s board.');
        }
      } else if (input.board !== undefined && input.board !== '') {
        boardId = this.boardRef(input.board).id;
      }
      const now = this.now();
      const res = this.db
        .prepare(
          `INSERT INTO tasks (parent_id, board_id, title, problem, solution, testing, stage, auto_run, position, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          parentId,
          boardId,
          title,
          clean(input.problem ?? '', 'problem'),
          clean(input.solution ?? '', 'solution'),
          clean(input.testing ?? '', 'testing'),
          'backlog',
          input.auto_run ? 1 : 0,
          parentId ? 0 : this.nextPosition('backlog'),
          now,
          now,
        );
      const taskId = Number(res.lastInsertRowid);
      this.insertItems(taskId, 'criteria', input.criteria ?? []);
      this.insertItems(taskId, 'checklist', input.checklist ?? []);
      this.log(taskId, actor, 'created', parentId ? 'Subtask created.' : `Task created on ${this.boardNameOf(boardId)}.`, sessionName);
      if (parentId) {
        this.log(parentId, actor, 'subtask', `Subtask added: ${title}`, sessionName);
        this.touch(parentId);
      }
      return { taskId, parentId };
    });
    this.changed(id.taskId, id.parentId);
    return this.view(id.taskId);
  }

  private insertItems(taskId: number, kind: 'criteria' | 'checklist', texts: string[]) {
    const start = (
      this.db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM items WHERE task_id = ? AND kind = ?').get(taskId, kind) as Row
    ).p as number;
    texts.forEach((t, i) => {
      const text = clean(t, kind, 1000).trim();
      if (!text) return;
      this.db.prepare('INSERT INTO items (task_id, kind, text, position) VALUES (?,?,?,?)').run(taskId, kind, text, start + i + 1);
    });
  }

  updateTask(
    id: number,
    patch: {
      title?: string;
      problem?: string;
      solution?: string;
      testing?: string;
      status?: string;
      board?: string | number;
      add_criteria?: string[];
      add_checklist?: string[];
      set_items?: Array<{ id: number; done?: boolean; text?: string }>;
      remove_items?: number[];
    },
    actor: Actor,
    sessionName?: string | null,
  ) {
    const parentId = tx(this.db, () => {
      const r = this.row(id);
      const edited: string[] = [];
      for (const f of TEXT_FIELDS) {
        if (patch[f] === undefined) continue;
        const value = clean(patch[f], f, f === 'title' ? 300 : 20000);
        if (f === 'title' && !value.trim()) throw new KanbanError('invalid', 'title cannot be empty');
        if (value !== r[f]) {
          this.db.prepare(`UPDATE tasks SET ${f} = ? WHERE id = ?`).run(f === 'title' ? value.trim() : value, id);
          edited.push(f);
        }
      }
      if (edited.length) this.log(id, actor, 'edit', `Updated ${edited.join(', ')}.`, sessionName);

      if (patch.status !== undefined) {
        if (!r.parent_id) throw new KanbanError('invalid', 'status only applies to subtasks. Use request_approval to move a task forward.');
        if (!SUBTASK_STATES.includes(patch.status)) throw new KanbanError('invalid', `status must be one of ${SUBTASK_STATES.join(', ')}`);
        if (patch.status !== r.status) {
          this.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(patch.status, id);
          this.log(id, actor, 'status', `Subtask is now ${patch.status}.`, sessionName);
          this.log(r.parent_id, actor, 'subtask', `Subtask "${r.title}" is now ${patch.status}.`, sessionName);
        }
      }
      if (patch.board !== undefined) {
        if (r.parent_id) throw new KanbanError('invalid', `A subtask stays on its parent's board. Move task ${r.parent_id} instead.`);
        const to = this.boardRef(patch.board);
        if (to.id !== r.board_id) {
          this.db.prepare('UPDATE tasks SET board_id = ? WHERE id = ? OR parent_id = ?').run(to.id, id, id);
          this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?').run(this.nextPosition(r.stage as Stage), id);
          this.log(id, actor, 'board', `Moved from ${this.boardNameOf(r.board_id as number)} to ${to.name}.`, sessionName);
        }
      }
      if (patch.add_criteria?.length) this.insertItems(id, 'criteria', patch.add_criteria);
      if (patch.add_checklist?.length) this.insertItems(id, 'checklist', patch.add_checklist);
      for (const s of patch.set_items ?? []) {
        const item = this.db.prepare('SELECT * FROM items WHERE id = ? AND task_id = ?').get(s.id, id) as Row | undefined;
        if (!item) throw new KanbanError('not_found', `Item ${s.id} is not on task ${id}`);
        if (s.text !== undefined) {
          this.db.prepare('UPDATE items SET text = ? WHERE id = ?').run(clean(s.text, 'item text', 1000).trim(), s.id);
        }
        if (s.done !== undefined && !!item.done !== s.done) {
          this.db.prepare('UPDATE items SET done = ? WHERE id = ?').run(s.done ? 1 : 0, s.id);
          this.log(id, actor, 'item', `${s.done ? 'Checked' : 'Unchecked'} (${item.kind}): ${item.text}`, sessionName);
        }
      }
      for (const itemId of patch.remove_items ?? []) {
        this.db.prepare('DELETE FROM items WHERE id = ? AND task_id = ?').run(itemId, id);
      }
      this.touch(id);
      return r.parent_id as number | null;
    });
    this.changed(id, parentId);
    return this.view(id);
  }

  logProgress(id: number, text: string, actor: Actor, sessionName?: string | null) {
    const body = clean(text, 'text', 5000).trim();
    if (!body) throw new KanbanError('invalid', 'text is required');
    this.row(id);
    this.log(id, actor, actor === 'you' ? 'note' : 'progress', body, sessionName);
    this.touch(id);
    this.changed(id);
    return this.view(id);
  }

  /** Link a session to a task. Refuses to take a task owned by another session unless `swap`. */
  claim(id: number, session: SessionRef, opts: { swap?: boolean }, actor: Actor) {
    const s = this.validateSession(session);
    tx(this.db, () => {
      const r = this.topLevel(id);
      const owned = !!(r.session_name || r.host_session_id || r.resume_session_id);
      const same = owned && this.sameSession(r, s);
      if (owned && !same && !opts.swap) {
        const where = r.resume_session_id ? ` (resume id ${r.resume_session_id})` : '';
        throw new KanbanError(
          'conflict',
          `Task ${id} is owned by session "${r.session_name}"${where}. To take it over, call claim_task again with swap: true.`,
        );
      }
      this.setSession(r, s, actor);
      if (r.stage === 'backlog') {
        const first = this.order[1]!;
        this.db.prepare(`UPDATE tasks SET stage = ?, gate = 'working', position = ? WHERE id = ?`).run(first, this.nextPosition(first), id);
        this.log(id, actor, 'stage', `Started. Moved to ${this.labels[first]}.`, s.name);
      }
      this.touch(id);
    });
    this.changed(id);
    return this.view(id);
  }

  /** Mario swaps the linked session from the UI. Does not move the task. */
  swapSession(id: number, session: SessionRef, actor: Actor) {
    const s = this.validateSession(session);
    tx(this.db, () => {
      const r = this.topLevel(id);
      this.setSession(r, s, actor);
      this.touch(id);
    });
    this.changed(id);
    return this.view(id);
  }

  private setSession(r: Row, s: SessionRef, actor: Actor) {
    const owned = !!(r.session_name || r.host_session_id || r.resume_session_id);
    const same = owned && this.sameSession(r, s);
    this.db
      .prepare('UPDATE tasks SET session_name = ?, host_session_id = ?, resume_session_id = ? WHERE id = ?')
      .run(s.name!, s.host_session_id ?? null, s.resume_session_id ?? null, r.id);
    if (s.resume_session_id) {
      this.db
        .prepare('INSERT OR IGNORE INTO task_sessions (task_id, resume_session_id, session_name, since) VALUES (?,?,?,?)')
        .run(r.id, s.resume_session_id, s.name!, this.now());
    }
    if (!owned) this.log(r.id, actor, 'session', `Linked to session "${s.name}".`, s.name);
    else if (!same) this.log(r.id, actor, 'session', `Session changed from "${this.sessionLabel(r)}" to "${s.name}".`, s.name);
  }

  requestApproval(id: number, summary: string, actor: Actor, sessionName?: string | null) {
    const body = clean(summary ?? '', 'summary', 5000).trim();
    const auto = tx(this.db, () => {
      const r = this.topLevel(id);
      const stage = r.stage as Stage;
      if (!m.isGated(stage)) {
        throw new KanbanError('invalid', `${this.labels[stage]} has no approval gate. ${this.base(r).next_action}`);
      }
      if (r.gate === 'awaiting_approval') return false;
      this.db.prepare(`UPDATE tasks SET gate = 'awaiting_approval', summary = ? WHERE id = ?`).run(body, id);
      this.requests.openFor(r);
      this.log(id, actor, 'approval_request', `${this.labels[stage]} finished. Waiting for approval.${body ? ' ' + body : ''}`, sessionName);
      this.touch(id);
      return !!r.auto_run;
    });
    if (auto) return this.approve(id, 'auto');
    this.changed(id);
    return this.view(id);
  }

  /** Approve the current gate. `actor` is 'you' (Mario's click), 'auto' (Auto-run) or 'agent' (a reviewer, named in `by`). */
  approve(id: number, actor: 'you' | 'auto' | 'agent', by?: string, chat?: ChatQuote) {
    tx(this.db, () => {
      const r = this.topLevel(id);
      const stage = r.stage as Stage;
      if (!m.isGated(stage) || r.gate !== 'awaiting_approval') {
        throw new KanbanError('conflict', `Task ${id} is not waiting for approval.`);
      }
      const next = m.nextStage(stage, this.order)!;
      this.db
        .prepare('INSERT OR REPLACE INTO gates (task_id, stage, by, at) VALUES (?,?,?,?)')
        .run(id, stage, actor, this.now());
      this.db
        .prepare(`UPDATE tasks SET stage = ?, gate = 'working', feedback = '', summary = '', position = ? WHERE id = ?`)
        .run(next, this.nextPosition(next), id);
      const who = actor === 'you' ? 'Mario approved' : actor === 'agent' ? `Reviewer "${by}" approved` : 'Auto-run approved';
      this.log(id, actor, 'gate', `${who} ${this.labels[stage]}. Moved to ${this.labels[next]}.`, actor === 'agent' ? by : null);
      if (chat) this.logChatQuote(id, chat);
      this.requests.close(id, 'approved');
      this.touch(id);
    });
    this.changed(id);
    return this.view(id);
  }

  /** Mario's decision typed in the Claude chat, relayed by the agent. His verbatim words are logged next to the gate move. */
  decideInChat(id: number, decision: 'approve' | 'send_back', quote: string, note: string | undefined, sessionName?: string | null) {
    const words = clean(quote ?? '', 'quote', 2000).trim();
    if (!words) throw new KanbanError('invalid', "A quote of Mario's chat message is required.");
    const chat = { quote: words, sessionName };
    return decision === 'approve' ? this.approve(id, 'you', undefined, chat) : this.sendBack(id, note || words, undefined, chat);
  }

  sendBack(id: number, note: string, by?: string, chat?: ChatQuote) {
    const body = clean(note ?? '', 'note', 5000).trim();
    if (!body) throw new KanbanError('invalid', 'A note is required when sending a task back.');
    tx(this.db, () => {
      const r = this.topLevel(id);
      const stage = r.stage as Stage;
      if (!m.isGated(stage) || r.gate !== 'awaiting_approval') {
        throw new KanbanError('conflict', `Task ${id} is not waiting for approval.`);
      }
      const target = m.sendBackTarget(stage, this.order);
      for (const g of m.marksForMove(stage, target, this.order).clear) {
        this.db.prepare('DELETE FROM gates WHERE task_id = ? AND stage = ?').run(id, g);
      }
      this.db
        .prepare(`UPDATE tasks SET stage = ?, gate = 'changes_requested', feedback = ?, summary = '', position = ? WHERE id = ?`)
        .run(target, body, this.nextPosition(target), id);
      this.log(
        id,
        by ? 'agent' : 'you',
        'gate',
        `${by ? `Reviewer "${by}"` : 'Mario'} sent ${this.labels[stage]} back to ${this.labels[target]}: ${body}`,
        by ?? null,
      );
      if (chat) this.logChatQuote(id, chat);
      this.requests.close(id, 'denied');
      this.touch(id);
    });
    this.changed(id);
    return this.view(id);
  }

  /** Deploy has no gate; Claude moves the task on itself. */
  advanceStage(id: number, actor: Actor, sessionName?: string | null) {
    tx(this.db, () => {
      const r = this.topLevel(id);
      if (r.stage !== 'deploy') {
        throw new KanbanError('invalid', `advance_stage only applies in Deploy. ${this.base(r).next_action}`);
      }
      const next = m.nextStage('deploy', this.order)!;
      this.db
        .prepare(`UPDATE tasks SET stage = ?, gate = 'working', position = ? WHERE id = ?`)
        .run(next, this.nextPosition(next), id);
      this.log(id, actor, 'stage', `Deployed. Moved to ${this.labels[next]}.`, sessionName);
      this.touch(id);
    });
    this.changed(id);
    return this.view(id);
  }

  /** Mario moves a card (drag or stage select). */
  move(id: number, stage: string, beforeId?: number | null) {
    if (!m.isStage(stage)) throw new KanbanError('invalid', `Unknown stage "${stage}"`);
    tx(this.db, () => {
      const r = this.topLevel(id);
      const from = r.stage as Stage;
      let position = this.nextPosition(stage);
      if (beforeId) {
        const before = this.db.prepare('SELECT position FROM tasks WHERE id = ? AND stage = ? AND parent_id IS NULL').get(beforeId, stage) as Row | undefined;
        if (before) {
          const prev = this.db
            .prepare('SELECT MAX(position) AS p FROM tasks WHERE stage = ? AND parent_id IS NULL AND position < ? AND id != ?')
            .get(stage, before.position, id) as Row;
          position = prev.p == null ? Number(before.position) - 1 : (Number(prev.p) + Number(before.position)) / 2;
        }
      }
      if (from === stage) {
        this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?').run(position, id);
        return;
      }
      const { mark, clear } = m.marksForMove(from, stage, this.order);
      for (const g of mark) {
        this.db.prepare('INSERT OR IGNORE INTO gates (task_id, stage, by, at) VALUES (?,?,?,?)').run(id, g, 'you', this.now());
      }
      for (const g of clear) this.db.prepare('DELETE FROM gates WHERE task_id = ? AND stage = ?').run(id, g);
      this.db
        .prepare(`UPDATE tasks SET stage = ?, gate = 'working', feedback = '', summary = '', position = ? WHERE id = ?`)
        .run(stage, position, id);
      this.log(id, 'you', 'stage', `Mario moved it from ${this.labels[from]} to ${this.labels[stage]}.`);
      this.touch(id);
    });
    this.changed(id);
    return this.view(id);
  }

  setAuto(id: number, on: boolean) {
    const waiting = tx(this.db, () => {
      const r = this.topLevel(id);
      if (!!r.auto_run === on) return false;
      this.db.prepare('UPDATE tasks SET auto_run = ? WHERE id = ?').run(on ? 1 : 0, id);
      this.log(id, 'you', 'auto', on ? 'Auto-run turned on. Approvals pass by themselves.' : 'Auto-run turned off.');
      this.touch(id);
      return on && r.stage !== 'backlog' && r.gate === 'awaiting_approval' && m.isGated(r.stage);
    });
    if (waiting) return this.approve(id, 'auto');
    this.changed(id);
    return this.view(id);
  }

  deleteTask(id: number) {
    const ids = [id, ...(this.db.prepare('SELECT id FROM tasks WHERE parent_id = ?').all(id) as Row[]).map((r) => r.id as number)];
    const r = this.row(id);
    const files = ids.flatMap((t) => (this.db.prepare('SELECT id FROM media WHERE task_id = ?').all(t) as Row[]).map((x) => x.id as number));
    tx(this.db, () => {
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      if (r.parent_id) this.log(r.parent_id, 'you', 'subtask', `Subtask removed: ${r.title}`);
    });
    for (const f of files) rmSync(join(this.dir, String(f)), { force: true });
    this.changed(id, r.parent_id);
  }

  // ---------- media ----------

  addMedia(id: number, file: { filename: string; mime: string; data: Buffer; caption?: string }, actor: Actor, sessionName?: string | null) {
    this.row(id);
    if (file.data.length === 0) throw new KanbanError('invalid', 'The file is empty.');
    if (file.data.length > MAX_MEDIA_BYTES) throw new KanbanError('invalid', 'The file is larger than 200 MB.');
    const filename = (file.filename || 'file').replace(/[\\/\0]/g, '_').slice(0, 200);
    const mime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(file.mime) ? file.mime.toLowerCase() : 'application/octet-stream';
    const mediaId = tx(this.db, () => {
      const res = this.db
        .prepare('INSERT INTO media (task_id, filename, mime, size, caption, created_at) VALUES (?,?,?,?,?,?)')
        .run(id, filename, mime, file.data.length, (file.caption ?? '').slice(0, 500), this.now());
      const mid = Number(res.lastInsertRowid);
      writeFileSync(join(this.dir, String(mid)), file.data);
      this.log(id, actor, 'media', `Attached ${mediaKind(mime)}: ${filename}`, sessionName);
      this.touch(id);
      return mid;
    });
    this.changed(id);
    return { media_id: mediaId, task: this.view(id) };
  }

  mediaFile(mediaId: number) {
    const x = this.db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId) as Row | undefined;
    if (!x) throw new KanbanError('not_found', `Media ${mediaId} not found`);
    return { path: join(this.dir, String(x.id)), mime: x.mime as string, filename: x.filename as string, size: x.size as number };
  }

  deleteMedia(mediaId: number) {
    const x = this.db.prepare('SELECT * FROM media WHERE id = ?').get(mediaId) as Row | undefined;
    if (!x) throw new KanbanError('not_found', `Media ${mediaId} not found`);
    this.db.prepare('DELETE FROM media WHERE id = ?').run(mediaId);
    rmSync(join(this.dir, String(mediaId)), { force: true });
    this.log(x.task_id, 'you', 'media', `Removed ${x.filename}`);
    this.changed(x.task_id);
  }

  // ---------- waiting ----------

  /**
   * Resolve when the task stops waiting for approval, or after `timeoutMs`.
   * Resolves at once if it is not waiting. `timed_out` tells the caller to call again.
   */
  waitForApproval(id: number, timeoutMs: number): Promise<{ timed_out: boolean; task: ReturnType<Kanban['view']> }> {
    const isWaiting = () => {
      const r = this.row(id);
      return r.gate === 'awaiting_approval' && m.isGated(r.stage);
    };
    if (!isWaiting()) return Promise.resolve({ timed_out: false, task: this.view(id) });
    this.listeners.started(id);
    return new Promise((resolve) => {
      const done = (timedOut: boolean) => {
        clearTimeout(timer);
        this.events.off('change', onChange);
        this.listeners.ended(id);
        resolve({ timed_out: timedOut, task: this.view(id) });
      };
      const onChange = (e: { taskId: number }) => {
        if ((e.taskId === id || e.taskId === 0) && !this.rowGone(id) && !isWaiting()) done(false);
      };
      const timer = setTimeout(() => done(true), timeoutMs);
      this.events.on('change', onChange);
    });
  }

  private rowGone(id: number): boolean {
    return !this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(id);
  }
}
