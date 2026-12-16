import type { DatabaseSync } from 'node:sqlite';
import type { UsageReader } from './usage.ts';

export interface ModelUsage {
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total: number;
}

export interface TaskUsage {
  total: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  by_model: ModelUsage[];
}

type Counts = Pick<ModelUsage, 'input' | 'output' | 'cache_read' | 'cache_write'>;

/**
 * Estimated tokens spent on a task, by model: the whole transcript of every session linked to the task.
 * It is an estimate: a session that also worked on other tasks, or before this one, counts in full on each task it is linked to.
 */
export class UsageReport {
  private db: DatabaseSync;
  private reader: UsageReader;

  constructor(db: DatabaseSync, reader: UsageReader) {
    this.db = db;
    this.reader = reader;
  }

  /** Null when no linked session has a readable transcript. */
  of(taskId: number): TaskUsage | null {
    const rows = new Map<string, Counts & { model: string }>();
    const sessions = this.db.prepare('SELECT resume_session_id FROM task_sessions WHERE task_id = ?').all(taskId) as Array<{ resume_session_id: string }>;
    for (const s of sessions) {
      for (const line of this.reader.read(s.resume_session_id)) {
        const row = rows.get(line.model) ?? { model: line.model, input: 0, output: 0, cache_read: 0, cache_write: 0 };
        row.input += line.input;
        row.output += line.output;
        row.cache_read += line.cache_read;
        row.cache_write += line.cache_write;
        rows.set(line.model, row);
      }
    }
    if (!rows.size) return null;
    const by_model = [...rows.values()]
      .map((r) => ({ ...r, total: r.input + r.output + r.cache_read + r.cache_write }))
      .sort((a, b) => b.total - a.total);
    const sum = (k: keyof Counts | 'total') => by_model.reduce((n, r) => n + r[k], 0);
    return { total: sum('total'), input: sum('input'), output: sum('output'), cache_read: sum('cache_read'), cache_write: sum('cache_write'), by_model };
  }
}
