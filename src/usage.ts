import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Tokens one model call used. */
export interface UsageLine {
  at: number;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

interface Cached {
  path: string;
  offset: number;
  tail: string;
  seen: Set<string>;
  lines: UsageLine[];
}

/**
 * Reads token usage from Claude Code session transcripts (`<root>/<project>/<session id>.jsonl`).
 * Only the model name and the usage counters of assistant lines are read; nothing else is kept.
 * A transcript is read once and then only its new bytes, so repeated reads are cheap.
 */
export class UsageReader {
  private cache = new Map<string, Cached>();
  private paths = new Map<string, string>();

  root: string | null;

  constructor(root: string | null) {
    this.root = root;
  }

  private find(sessionId: string): string | null {
    const known = this.paths.get(sessionId);
    if (known && existsSync(known)) return known;
    if (!this.root || !existsSync(this.root)) return null;
    for (const dir of readdirSync(this.root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const p = join(this.root, dir.name, `${sessionId}.jsonl`);
      if (existsSync(p)) {
        this.paths.set(sessionId, p);
        return p;
      }
    }
    return null;
  }

  /** Every model call of the session, oldest first, each counted once. Empty when the transcript is not readable. */
  read(sessionId: string): UsageLine[] {
    if (!/^[A-Za-z0-9-]{8,64}$/.test(sessionId)) return [];
    const path = this.find(sessionId);
    if (!path) return [];
    let entry = this.cache.get(sessionId);
    if (!entry || entry.path !== path) {
      entry = { path, offset: 0, tail: '', seen: new Set(), lines: [] };
      this.cache.set(sessionId, entry);
    }
    const size = statSync(path).size;
    if (size < entry.offset) {
      entry.offset = 0;
      entry.tail = '';
      entry.seen.clear();
      entry.lines = [];
    }
    if (size === entry.offset) return entry.lines;
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size - entry.offset, 64 * 1024 * 1024));
      const n = readSync(fd, buf, 0, buf.length, entry.offset);
      entry.offset += n;
      const parts = (entry.tail + buf.subarray(0, n).toString('utf8')).split('\n');
      entry.tail = parts.pop() ?? '';
      for (const raw of parts) this.take(entry, raw);
    } finally {
      closeSync(fd);
    }
    return entry.lines;
  }

  private take(entry: Cached, raw: string) {
    if (!raw.includes('"usage"') || !raw.includes('"assistant"')) return;
    let d: any;
    try {
      d = JSON.parse(raw);
    } catch {
      return;
    }
    if (d?.type !== 'assistant') return;
    const m = d.message;
    const u = m?.usage;
    if (!u || typeof m.model !== 'string') return;
    // One model call is written once per content block, with the same counters. Count it once.
    const id = typeof m.id === 'string' ? m.id : d.uuid;
    if (id) {
      if (entry.seen.has(id)) return;
      entry.seen.add(id);
    }
    const at = Date.parse(d.timestamp);
    if (!Number.isFinite(at)) return;
    entry.lines.push({
      at,
      model: m.model,
      input: Number(u.input_tokens) || 0,
      output: Number(u.output_tokens) || 0,
      cache_read: Number(u.cache_read_input_tokens) || 0,
      cache_write: Number(u.cache_creation_input_tokens) || 0,
    });
  }
}
