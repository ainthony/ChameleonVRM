/**
 * Geometry for the vector editor. Everything is in UV space (0..1, v = 0 at the top
 * of the image, as in glTF). Pure functions, no DOM, so the unit tests run in Node.
 */

export interface Vec2 {
  x: number;
  y: number;
}

/** A path anchor. `in` / `out` are absolute handle positions; null means a corner (no handle). */
export interface Anchor {
  p: Vec2;
  in: Vec2 | null;
  out: Vec2 | null;
}

export const v2 = (x: number, y: number): Vec2 => ({ x, y });
export const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
export const scale = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
export const dist = (a: Vec2, b: Vec2): number => Math.hypot(a.x - b.x, a.y - b.y);
export const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** The four control points of the cubic from anchor a to anchor b. */
export function segmentControls(a: Anchor, b: Anchor): [Vec2, Vec2, Vec2, Vec2] {
  return [a.p, a.out ?? a.p, b.in ?? b.p, b.p];
}

/** Number of segments in a path: n-1 for open paths, n for closed ones (n >= 2). */
export function segmentCount(anchors: Anchor[], closed: boolean): number {
  if (anchors.length < 2) return 0;
  return closed ? anchors.length : anchors.length - 1;
}

export function cubicAt(p: [Vec2, Vec2, Vec2, Vec2], t: number): Vec2 {
  const [p0, p1, p2, p3] = p;
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** Points along one segment, excluding its start, ending at its end. */
export function flattenSegment(p: [Vec2, Vec2, Vec2, Vec2], out: Vec2[], tolerance: number): void {
  const ctrl = Math.hypot(p[1].x - p[0].x, p[1].y - p[0].y) + Math.hypot(p[2].x - p[1].x, p[2].y - p[1].y) + Math.hypot(p[3].x - p[2].x, p[3].y - p[2].y);
  const steps = Math.min(400, Math.max(2, Math.ceil(ctrl / tolerance)));
  for (let i = 1; i <= steps; i++) out.push(cubicAt(p, i / steps));
}

/**
 * Flatten a whole path to a polyline. Closed paths do not repeat the first point.
 * `tolerance` is the approximate maximum step length in UV.
 */
export function flattenPath(anchors: Anchor[], closed: boolean, tolerance = 0.002): Vec2[] {
  if (anchors.length === 0) return [];
  if (anchors.length === 1) return [anchors[0].p];
  const out: Vec2[] = [anchors[0].p];
  const n = segmentCount(anchors, closed);
  for (let i = 0; i < n; i++) {
    const a = anchors[i];
    const b = anchors[(i + 1) % anchors.length];
    flattenSegment(segmentControls(a, b), out, tolerance);
  }
  if (closed && out.length > 1) out.pop(); // the last point is the first anchor again
  return out;
}

export function distanceToPolyline(pts: Vec2[], p: Vec2, closed: boolean): number {
  let best = Infinity;
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    best = Math.min(best, distToSegment(p, a, b));
  }
  if (pts.length === 1) best = dist(p, pts[0]);
  return best;
}

export function distToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

/** Even-odd point in polygon test. */
export function pointInPolygon(pts: Vec2[], p: Vec2): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function boundsOf(pts: Vec2[]): Box | null {
  if (pts.length === 0) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, y0, x1, y1 };
}

export function boxesIntersect(a: Box, b: Box): boolean {
  return a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
}

/**
 * Nearest point on a path's curve to p. Returns the segment index, the parameter t
 * within that segment, and the distance.
 */
export function nearestOnPath(anchors: Anchor[], closed: boolean, p: Vec2): { seg: number; t: number; d: number } | null {
  const n = segmentCount(anchors, closed);
  let best: { seg: number; t: number; d: number } | null = null;
  for (let s = 0; s < n; s++) {
    const ctrl = segmentControls(anchors[s], anchors[(s + 1) % anchors.length]);
    const steps = 64;
    let prev = ctrl[0];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const cur = cubicAt(ctrl, t);
      const d = distToSegment(p, prev, cur);
      if (!best || d < best.d) best = { seg: s, t: (i - 0.5) / steps, d };
      prev = cur;
    }
  }
  return best;
}

/**
 * Split a segment at parameter t (de Casteljau). The new anchor sits on the curve and the
 * neighbouring handles are trimmed, so the shape does not change. A straight segment
 * (no handles on either end) stays straight.
 */
export function splitSegment(anchors: Anchor[], seg: number, t: number): Anchor[] {
  const a = anchors[seg];
  const bi = (seg + 1) % anchors.length;
  const b = anchors[bi];
  const [p0, p1, p2, p3] = segmentControls(a, b);
  const l = lerp(p0, p1, t);
  const m = lerp(p1, p2, t);
  const r = lerp(p2, p3, t);
  const lm = lerp(l, m, t);
  const mr = lerp(m, r, t);
  const split = lerp(lm, mr, t);
  const next: Anchor[] = anchors.map((x) => ({ p: { ...x.p }, in: x.in && { ...x.in }, out: x.out && { ...x.out } }));
  const straight = !a.out && !b.in;
  if (straight) {
    next.splice(seg + 1, 0, { p: split, in: null, out: null });
  } else {
    next[seg].out = { ...l };
    next[bi].in = { ...r };
    next.splice(seg + 1, 0, { p: split, in: { ...lm }, out: { ...mr } });
  }
  return next;
}
