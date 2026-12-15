import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  problem TEXT NOT NULL DEFAULT '',
  solution TEXT NOT NULL DEFAULT '',
  testing TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'backlog',
  gate TEXT NOT NULL DEFAULT 'working',
  status TEXT NOT NULL DEFAULT 'todo',
  auto_run INTEGER NOT NULL DEFAULT 0,
  feedback TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  session_name TEXT,
  host_session_id TEXT,
  resume_session_id TEXT,
  position REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS tasks_stage ON tasks(stage);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS items_task ON items(task_id);

CREATE TABLE IF NOT EXISTS gates (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  by TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (task_id, stage)
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  session_name TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_task ON activity(task_id);

CREATE TABLE IF NOT EXISTS task_sessions (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  resume_session_id TEXT NOT NULL,
  session_name TEXT,
  since TEXT NOT NULL,
  PRIMARY KEY (task_id, resume_session_id)
);

CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS media_task ON media(task_id);

CREATE TABLE IF NOT EXISTS boards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  position REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  requester_name TEXT,
  requester_host_id TEXT,
  requester_resume_id TEXT,
  escalated_reason TEXT,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  outcome TEXT
);
CREATE INDEX IF NOT EXISTS approval_requests_task ON approval_requests(task_id);

CREATE TABLE IF NOT EXISTS reviewers (
  token_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host_session_id TEXT,
  resume_session_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  reviewer_name TEXT NOT NULL,
  reviewer_token_hash TEXT NOT NULL,
  verdict TEXT NOT NULL,
  effect TEXT NOT NULL,
  reasons TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_request ON reviews(request_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  ensureBoards(db);
  return db;
}

/** Every task belongs to a board. Makes sure the column exists and a first board holds any task without one. */
function ensureBoards(db: DatabaseSync) {
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'board_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN board_id INTEGER REFERENCES boards(id)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS tasks_board ON tasks(board_id)');
  // Tasks claimed before sessions were tracked per task: their current session counts from its first log line.
  db.exec(`INSERT OR IGNORE INTO task_sessions (task_id, resume_session_id, session_name, since)
           SELECT t.id, t.resume_session_id, t.session_name,
                  COALESCE((SELECT MIN(a.at) FROM activity a WHERE a.task_id = t.id AND a.kind = 'session'), t.created_at)
           FROM tasks t WHERE t.resume_session_id IS NOT NULL`);
  const boardCols = db.prepare('PRAGMA table_info(boards)').all() as Array<{ name: string }>;
  if (!boardCols.some((c) => c.name === 'review_mode')) {
    db.exec("ALTER TABLE boards ADD COLUMN review_mode TEXT NOT NULL DEFAULT 'always'");
  }
  if (!db.prepare('SELECT 1 FROM boards LIMIT 1').get()) {
    db.prepare('INSERT INTO boards (name, position, created_at) VALUES (?, 1, ?)').run('Default', new Date().toISOString());
  }
  const first = db.prepare('SELECT id FROM boards ORDER BY position, id LIMIT 1').get() as { id: number };
  db.prepare('UPDATE tasks SET board_id = ? WHERE board_id IS NULL').run(first.id);
}

/** Run `fn` in a transaction; roll back if it throws. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
