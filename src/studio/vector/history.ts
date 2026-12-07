/**
 * Undo / redo over immutable snapshots. Each commit stores the state it replaced.
 */
export class History<T> {
  private past: T[] = [];
  private future: T[] = [];
  constructor(
    private current: T,
    readonly limit = 200
  ) {}

  get state(): T {
    return this.current;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Replace the current state, remembering the old one. No-op if nothing changed. */
  commit(next: T): void {
    if (next === this.current) return;
    this.past.push(this.current);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this.current = next;
  }

  /** Replace the current state without an undo step (for live previews during a drag). */
  replaceLive(next: T): void {
    this.current = next;
  }

  undo(): boolean {
    const prev = this.past.pop();
    if (prev === undefined) return false;
    this.future.push(this.current);
    this.current = prev;
    return true;
  }

  redo(): boolean {
    const next = this.future.pop();
    if (next === undefined) return false;
    this.past.push(this.current);
    this.current = next;
    return true;
  }
}
