/**
 * Tracks which tasks have an agent inside wait_for_approval. An agent counts as listening
 * between two polls too, so the flag does not flicker each time a wait times out and restarts.
 */
export class ListenerRegistry {
  /** How long after a wait ends an agent still counts as listening: the gap between two polls. */
  graceMs: number;
  private waits = new Map<number, { active: number; endedAt: number }>();
  private onChange: (id: number) => void;

  constructor(graceMs: number, onChange: (id: number) => void) {
    this.graceMs = graceMs;
    this.onChange = onChange;
  }

  isListening(id: number): boolean {
    const w = this.waits.get(id);
    return !!w && (w.active > 0 || Date.now() - w.endedAt < this.graceMs);
  }

  started(id: number): void {
    const w = this.waits.get(id) ?? { active: 0, endedAt: 0 };
    w.active++;
    this.waits.set(id, w);
    this.onChange(id);
  }

  ended(id: number): void {
    const w = this.waits.get(id);
    if (!w) return;
    w.active = Math.max(0, w.active - 1);
    w.endedAt = Date.now();
    // Tell the board once the grace has passed, in case no new wait started.
    setTimeout(() => !this.isListening(id) && this.onChange(id), this.graceMs + 100).unref();
  }
}
