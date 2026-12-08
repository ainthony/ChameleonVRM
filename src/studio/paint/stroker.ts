import type { Brush } from './brush';

/** Deterministic PRNG so the same stroke always produces the same stamps (tests rely on this). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FLOATS_PER_STAMP = 6;

/**
 * Turns pointer samples (UV + pressure) into evenly spaced stamps.
 * Works in texel space. Stamps are queued and drained once per frame, so
 * input handling never waits on the GPU.
 */
export class Stroker {
  private out = new Float32Array(FLOATS_PER_STAMP * 512);
  private count = 0;
  private last: { x: number; y: number; p: number } | null = null;
  private carry = 0;
  private rand = mulberry32(1);
  readonly width: number;
  readonly height: number;
  /** Samples further apart than this (in UV) are a jump, such as crossing a UV seam, and are not interpolated. */
  jumpUv = 0.1;
  /** UV island the queued stamps belong to (see PaintTarget); 0 when unknown. */
  island = 0;
  /** Stylus barrel rotation in degrees (PointerEvent.twist), set by the caller before sample(). */
  twist = 0;
  private heading: number | null = null;
  private firstStamp = -1;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  begin(seed = 1) {
    this.rand = mulberry32(seed);
    this.last = null;
    this.carry = 0;
    this.count = 0;
    this.heading = null;
    this.firstStamp = -1;
  }

  /** Add a sample. Returns nothing; stamps are queued in this.out. */
  sample(u: number, v: number, pressure: number, brush: Brush) {
    const x = u * this.width;
    const y = v * this.height;
    const p = Math.min(1, Math.max(0, pressure));
    if (this.last && Math.hypot(u - this.last.x / this.width, v - this.last.y / this.height) > this.jumpUv) {
      this.last = null; // a seam or a fast jump: start a new segment here
      this.carry = 0;
    }
    if (!this.last) {
      if (this.firstStamp < 0 && this.heading === null) this.firstStamp = this.count;
      this.emit(x, y, p, brush);
      this.carry = this.step(p, brush);
      this.last = { x, y, p };
      return;
    }
    const a = this.last;
    const dx = x - a.x;
    const dy = y - a.y;
    const len = Math.hypot(dx, dy);
    if (len > 0) {
      if (brush.rotate === 'direction' && len > 0.5) this.turn(Math.atan2(dy, dx));
      let d = this.carry;
      while (d <= len) {
        const t = d / len;
        const pp = a.p + (p - a.p) * t;
        this.emit(a.x + dx * t, a.y + dy * t, pp, brush);
        d += this.step(pp, brush);
      }
      this.carry = d - len;
    }
    this.last = { x, y, p };
  }

  /** Follow the stroke direction, smoothed so a wobbly hand does not spin the tip. */
  private turn(h: number) {
    if (this.heading === null) {
      this.heading = h;
      if (this.firstStamp >= 0 && this.firstStamp < this.count) this.out[this.firstStamp * FLOATS_PER_STAMP + 3] += h; // the stamp laid before the direction was known
    } else {
      let d = h - this.heading;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      this.heading += d * 0.4;
    }
  }

  end() {
    this.last = null;
    this.carry = 0;
  }

  /** Diameter in texels for a pressure value. */
  diameter(p: number, brush: Brush): number {
    if (!brush.sizeFromPressure) return brush.size;
    return brush.size * (brush.minSizeFactor + (1 - brush.minSizeFactor) * p);
  }

  private step(p: number, brush: Brush): number {
    return Math.max(0.75, this.diameter(p, brush) * brush.spacing);
  }

  private emit(x: number, y: number, p: number, brush: Brush) {
    if (brush.density < 1 && this.rand() > brush.density) return;
    if (this.count * FLOATS_PER_STAMP + FLOATS_PER_STAMP > this.out.length) {
      const bigger = new Float32Array(this.out.length * 2);
      bigger.set(this.out);
      this.out = bigger;
    }
    const jitter = (this.rand() * 2 - 1) * brush.randomness;
    let angle = (brush.angle + jitter * 180) * (Math.PI / 180);
    if (brush.rotate === 'direction' && this.heading !== null) angle += this.heading;
    else if (brush.rotate === 'stylus') angle += this.twist * (Math.PI / 180);
    const i = this.count * FLOATS_PER_STAMP;
    this.out[i] = x;
    this.out[i + 1] = y;
    this.out[i + 2] = this.diameter(p, brush);
    this.out[i + 3] = angle;
    this.out[i + 4] = brush.flow;
    this.out[i + 5] = brush.ratio;
    this.count++;
  }

  /** Hand the queued stamps to the caller and clear the queue. */
  drain(): { data: Float32Array; count: number } {
    const data = this.out;
    const count = this.count;
    this.count = 0;
    this.firstStamp = -1;
    return { data, count };
  }

  get pending(): number {
    return this.count;
  }
}
