/**
 * Undo / redo by snapshots. Each edit that gets saved (a texture change, a prop change, a lighting change) takes a
 * cheap snapshot (settings plus references to the picked files); undo and redo put a snapshot back.
 *
 * capture() -> snapshot      apply(snapshot) -> puts it back (may be async)
 */
const ids = new WeakMap();
let nextFileId = 0;
const fileId = (f) => ids.get(f) ?? (ids.set(f, ++nextFileId), nextFileId);
const sign = (snap) => JSON.stringify(snap, (_k, v) => (v instanceof Blob ? `file#${fileId(v)}` : v));

export class History {
  constructor({ capture, apply, limit = 100, onChange = () => {} }) {
    this.capture = capture;
    this.applySnapshot = apply;
    this.limit = limit;
    this.onChange = onChange;
    this.stack = [];
    this.index = -1;
    this.held = true; // nothing is recorded until reset() (a model is loading)
    this.applying = false;
    this.timer = 0;
  }

  /** Stop recording (a model is loading or a preset is being applied). */
  hold() {
    this.held = true;
    clearTimeout(this.timer);
    this.timer = 0;
  }

  /** The current state becomes the starting point; the stacks are emptied. */
  reset() {
    clearTimeout(this.timer);
    this.timer = 0;
    this.held = false;
    this.stack = [this.capture()];
    this.index = 0;
    this.onChange(this);
  }

  /** Something changed. Several changes within a moment (a preset, a reset) become one step. */
  record() {
    if (this.held || this.applying) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.commit(), 120);
  }

  commit() {
    clearTimeout(this.timer);
    this.timer = 0;
    if (this.held || this.applying || this.index < 0) return;
    const snap = this.capture();
    if (sign(snap) === sign(this.stack[this.index])) return;
    this.stack.length = this.index + 1; // a new edit drops the redo branch
    this.stack.push(snap);
    if (this.stack.length > this.limit) this.stack.shift();
    this.index = this.stack.length - 1;
    this.onChange(this);
  }

  /** Run `fn` (async work made of many edits) and record it as a single step. */
  async batch(fn) {
    const was = this.held;
    this.held = true;
    try {
      await fn();
    } finally {
      this.held = was;
      if (!was) this.commit();
    }
  }

  get canUndo() {
    return this.index > 0 || !!this.timer; // an edit still waiting to be recorded can be undone too
  }
  get canRedo() {
    return this.index >= 0 && this.index < this.stack.length - 1;
  }

  undo() {
    return this.step(-1);
  }
  redo() {
    return this.step(1);
  }

  /** Move `delta` steps from where the history is *after* any edit still waiting to be recorded has become a step. */
  async step(delta) {
    if (this.busy || this.held) return false;
    if (this.timer) this.commit();
    return this.go(this.index + delta);
  }

  async go(i) {
    if (this.busy || this.held) return false;
    if (i < 0 || i >= this.stack.length || i === this.index) return false;
    this.busy = true;
    this.applying = true;
    try {
      await this.applySnapshot(this.stack[i]);
      this.index = i;
    } finally {
      this.applying = false;
      this.busy = false;
    }
    this.onChange(this);
    return true;
  }
}
