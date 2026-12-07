import type * as THREE from 'three';
import type { Brush } from './brush';

/** An anchor on the surface, stored in UV (for painting) and in 3D (for the overlay). */
export interface Anchor {
  u: number;
  v: number;
  p3: THREE.Vector3;
}

/**
 * A vector path. Its shape lives in UV space, so it sticks to the surface as the
 * camera moves. It is rasterised by stroking it with a Krita brush.
 */
export interface VectorPath {
  id: number;
  targetId: string;
  anchors: Anchor[];
  closed: boolean;
  brush: Brush;
}

/**
 * Sample a Catmull-Rom spline through the anchors (in UV). Output points are
 * spaced about half a texel apart so the stroker sees a dense curve.
 */
export function sampleSpline(anchors: { u: number; v: number }[], closed: boolean, width: number, height: number): [number, number][] {
  const n = anchors.length;
  if (n === 0) return [];
  if (n === 1) return [[anchors[0].u, anchors[0].v]];
  const out: [number, number][] = [];
  const segments = closed ? n : n - 1;
  const at = (i: number) => {
    if (closed) return anchors[((i % n) + n) % n];
    return anchors[Math.min(n - 1, Math.max(0, i))];
  };
  for (let s = 0; s < segments; s++) {
    const p0 = at(s - 1);
    const p1 = at(s);
    const p2 = at(s + 1);
    const p3 = at(s + 2);
    const lenTexel = Math.hypot((p2.u - p1.u) * width, (p2.v - p1.v) * height);
    const steps = Math.min(4096, Math.max(2, Math.ceil(lenTexel / 0.5)));
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const f = (a: number, b: number, c: number, d: number) =>
        0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
      out.push([f(p0.u, p1.u, p2.u, p3.u), f(p0.v, p1.v, p2.v, p3.v)]);
    }
  }
  if (!closed) out.push([anchors[n - 1].u, anchors[n - 1].v]);
  return out;
}
