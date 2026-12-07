import * as THREE from 'three';

/** One run of triangles of a mesh that uses a given material. */
export type SurfacePart = {
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  uv: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  index: THREE.BufferAttribute | null;
  start: number;
  count: number;
  matrix: THREE.Matrix4;
  /** When given, `update()` re-reads the posed (skinned, morphed) positions from it. */
  mesh?: THREE.Mesh;
};

const BINS = 48;

/**
 * Maps UV points of one material back to 3D surface points, so vector anchors can be drawn on the model.
 * Triangles are binned in UV space, so a lookup only tests the few triangles near the point.
 */
export class UvSurface {
  private readonly uv: Float32Array; // 6 per triangle: u0 v0 u1 v1 u2 v2
  private readonly pos: Float32Array; // 9 per triangle: world x y z for each corner
  private readonly bins: Int32Array[];
  private readonly nrm: Float32Array; // 3 per triangle: unit face normal
  readonly span: number; // size of the surface
  private readonly lift: number; // how far overlay points stand off the surface, so they draw over it

  // for re-posing: each corner's slot in `world`, and which vertices of which mesh fill the slots
  private readonly corner: Int32Array;
  private world = new Float32Array(0);
  private readonly slots: { mesh: THREE.Mesh | null; base: number; verts: number[] }[] = [];

  constructor(parts: SurfacePart[]) {
    let tris = 0;
    for (const p of parts) tris += Math.floor(p.count / 3);
    this.uv = new Float32Array(tris * 6);
    this.pos = new Float32Array(tris * 9);
    this.corner = new Int32Array(tris * 3);
    const v = new THREE.Vector3();
    let t = 0;
    let slotTotal = 0;
    for (const p of parts) {
      const slotOf = new Map<number, number>();
      const info = { mesh: p.mesh ?? null, base: slotTotal, verts: [] as number[] };
      for (let k = 0; k < p.count; k += 3) {
        for (let c = 0; c < 3; c++) {
          const i = p.index ? p.index.getX(p.start + k + c) : p.start + k + c;
          let slot = slotOf.get(i);
          if (slot === undefined) {
            slot = slotTotal++;
            slotOf.set(i, slot);
            info.verts.push(i);
          }
          this.corner[t * 3 + c] = slot;
          this.uv[t * 6 + c * 2] = p.uv.getX(i);
          this.uv[t * 6 + c * 2 + 1] = p.uv.getY(i);
          v.set(p.position.getX(i), p.position.getY(i), p.position.getZ(i)).applyMatrix4(p.matrix);
          this.pos[t * 9 + c * 3] = v.x;
          this.pos[t * 9 + c * 3 + 1] = v.y;
          this.pos[t * 9 + c * 3 + 2] = v.z;
        }
        t++;
      }
      this.slots.push(info);
    }
    this.world = new Float32Array(slotTotal * 3);
    const lists: number[][] = Array.from({ length: BINS * BINS }, () => []);
    for (let tri = 0; tri < tris; tri++) {
      let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
      for (let c = 0; c < 3; c++) {
        const u = this.uv[tri * 6 + c * 2], w = this.uv[tri * 6 + c * 2 + 1];
        u0 = Math.min(u0, u); u1 = Math.max(u1, u);
        v0 = Math.min(v0, w); v1 = Math.max(v1, w);
      }
      const x0 = Math.max(0, Math.min(BINS - 1, Math.floor(u0 * BINS)));
      const x1 = Math.max(0, Math.min(BINS - 1, Math.floor(u1 * BINS)));
      const y0 = Math.max(0, Math.min(BINS - 1, Math.floor(v0 * BINS)));
      const y1 = Math.max(0, Math.min(BINS - 1, Math.floor(v1 * BINS)));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) lists[y * BINS + x].push(tri);
    }
    this.bins = lists.map((l) => Int32Array.from(l));
    this.nrm = new Float32Array(tris * 3);
    const lo = new THREE.Vector3(Infinity, Infinity, Infinity), hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    this.computeNormals(lo, hi);
    for (let tri = 0; tri < tris; tri++) for (let c = 0; c < 3; c++) {
      const o = this.corner[tri * 3 + c] * 3;
      this.world[o] = this.pos[tri * 9 + c * 3];
      this.world[o + 1] = this.pos[tri * 9 + c * 3 + 1];
      this.world[o + 2] = this.pos[tri * 9 + c * 3 + 2];
    }
    this.span = tris ? lo.distanceTo(hi) : 1;
    this.lift = this.span * 0.002;
  }

  private computeNormals(lo?: THREE.Vector3, hi?: THREE.Vector3) {
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    const tris = this.nrm.length / 3;
    for (let tri = 0; tri < tris; tri++) {
      const p = tri * 9;
      a.set(this.pos[p], this.pos[p + 1], this.pos[p + 2]);
      b.set(this.pos[p + 3], this.pos[p + 4], this.pos[p + 5]);
      c.set(this.pos[p + 6], this.pos[p + 7], this.pos[p + 8]);
      const n = b.clone().sub(a).cross(c.clone().sub(a));
      if (n.lengthSq() > 0) n.normalize();
      this.nrm[tri * 3] = n.x;
      this.nrm[tri * 3 + 1] = n.y;
      this.nrm[tri * 3 + 2] = n.z;
      lo?.min(a).min(b).min(c);
      hi?.max(a).max(b).max(c);
    }
  }

  /** Re-read the posed positions (skinning and morphs) of the meshes the surface was built from. */
  update() {
    const v = new THREE.Vector3();
    for (const s of this.slots) {
      const m = s.mesh as (THREE.SkinnedMesh & THREE.Mesh) | null;
      if (!m) continue;
      m.updateWorldMatrix(true, false);
      m.skeleton?.update();
      for (let k = 0; k < s.verts.length; k++) {
        m.getVertexPosition(s.verts[k], v);
        v.applyMatrix4(m.matrixWorld);
        const o = (s.base + k) * 3;
        this.world[o] = v.x;
        this.world[o + 1] = v.y;
        this.world[o + 2] = v.z;
      }
    }
    const tris = this.nrm.length / 3;
    for (let tri = 0; tri < tris; tri++) {
      for (let c = 0; c < 3; c++) {
        const o = this.corner[tri * 3 + c] * 3;
        this.pos[tri * 9 + c * 3] = this.world[o];
        this.pos[tri * 9 + c * 3 + 1] = this.world[o + 1];
        this.pos[tri * 9 + c * 3 + 2] = this.world[o + 2];
      }
    }
    this.computeNormals();
  }

  /** The point at barycentric weights of a triangle, lifted a little along its normal. */
  private at(tri: number, w0: number, w1: number, w2: number): THREE.Vector3 {
    const p = tri * 9;
    const k = tri * 3;
    return new THREE.Vector3(
      w0 * this.pos[p] + w1 * this.pos[p + 3] + w2 * this.pos[p + 6] + this.nrm[k] * this.lift,
      w0 * this.pos[p + 1] + w1 * this.pos[p + 4] + w2 * this.pos[p + 7] + this.nrm[k + 1] * this.lift,
      w0 * this.pos[p + 2] + w1 * this.pos[p + 5] + w2 * this.pos[p + 8] + this.nrm[k + 2] * this.lift,
    );
  }

  /**
   * Like lookup, but a point outside every UV island is placed by the nearest triangle, extended
   * flat. A curve stretched past an island's edge keeps drawing on the model instead of vanishing.
   */
  near(u: number, v: number): THREE.Vector3 | null {
    const inside = this.lookup(u, v);
    if (inside) return inside;
    const cx = Math.max(0, Math.min(BINS - 1, Math.floor(u * BINS)));
    const cy = Math.max(0, Math.min(BINS - 1, Math.floor(v * BINS)));
    let best = -1;
    let bestD = Infinity;
    let bw: [number, number, number] = [1, 0, 0];
    const w: [number, number, number] = [0, 0, 0];
    const scan = (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= BINS || y >= BINS) return;
      for (const tri of this.bins[y * BINS + x]) {
        const o = tri * 6;
        const d = closestOnTriangle(u, v, this.uv[o], this.uv[o + 1], this.uv[o + 2], this.uv[o + 3], this.uv[o + 4], this.uv[o + 5], w);
        if (d < bestD) {
          bestD = d;
          best = tri;
          bw = [w[0], w[1], w[2]];
        }
      }
    };
    for (let r = 0; r <= BINS; r++) {
      // only the ring of bins at distance r (the square's border), not the whole square again
      if (r === 0) scan(cx, cy);
      else {
        for (let x = cx - r; x <= cx + r; x++) { scan(x, cy - r); scan(x, cy + r); }
        for (let y = cy - r + 1; y <= cy + r - 1; y++) { scan(cx - r, y); scan(cx + r, y); }
      }
      // every triangle in a ring further out is at least (r / BINS) away
      if (best >= 0 && Math.sqrt(bestD) <= r / BINS) break;
    }
    if (best < 0) return null;
    // the nearest point of the nearest island's edge: a curve past an island's border stays on that island
    // (never on another island or the far side of the model) and runs along its edge
    return this.at(best, bw[0], bw[1], bw[2]);
  }

  /** The 3D point on the surface at a UV coordinate, or null if no triangle covers it. */
  lookup(u: number, v: number): THREE.Vector3 | null {
    const x = Math.max(0, Math.min(BINS - 1, Math.floor(u * BINS)));
    const y = Math.max(0, Math.min(BINS - 1, Math.floor(v * BINS)));
    const eps = 1e-6;
    for (const tri of this.bins[y * BINS + x]) {
      const o = tri * 6;
      const [ax, ay, bx, by, cx, cy] = [this.uv[o], this.uv[o + 1], this.uv[o + 2], this.uv[o + 3], this.uv[o + 4], this.uv[o + 5]];
      const det = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(det) < 1e-12) continue;
      const w0 = ((by - cy) * (u - cx) + (cx - bx) * (v - cy)) / det;
      const w1 = ((cy - ay) * (u - cx) + (ax - cx) * (v - cy)) / det;
      const w2 = 1 - w0 - w1;
      if (w0 < -eps || w1 < -eps || w2 < -eps) continue;
      return this.at(tri, w0, w1, w2);
    }
    return null;
  }
}

/**
 * Squared distance from (px, py) to a triangle in the plane, and the barycentric weights of the nearest point
 * (written to `out`). Zero when the point is inside.
 */
function closestOnTriangle(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number, out: [number, number, number]): number {
  const abx = bx - ax, aby = by - ay, acx = cx - ax, acy = cy - ay;
  const apx = px - ax, apy = py - ay;
  const d1 = abx * apx + aby * apy, d2 = acx * apx + acy * apy;
  const set = (w0: number, w1: number, w2: number) => {
    out[0] = w0; out[1] = w1; out[2] = w2;
    const qx = w0 * ax + w1 * bx + w2 * cx, qy = w0 * ay + w1 * by + w2 * cy;
    return (px - qx) * (px - qx) + (py - qy) * (py - qy);
  };
  if (d1 <= 0 && d2 <= 0) return set(1, 0, 0);
  const bpx = px - bx, bpy = py - by;
  const d3 = abx * bpx + aby * bpy, d4 = acx * bpx + acy * bpy;
  if (d3 >= 0 && d4 <= d3) return set(0, 1, 0);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3 || 1); return set(1 - t, t, 0); }
  const cpx = px - cx, cpy = py - cy;
  const d5 = abx * cpx + aby * cpy, d6 = acx * cpx + acy * cpy;
  if (d6 >= 0 && d5 <= d6) return set(0, 0, 1);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6 || 1); return set(1 - t, 0, t); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const t = (d4 - d3) / ((d4 - d3) + (d5 - d6) || 1); return set(0, 1 - t, t); }
  const den = va + vb + vc;
  if (Math.abs(den) < 1e-18) return set(1, 0, 0);
  const vv = vb / den, ww = vc / den;
  return set(1 - vv - ww, vv, ww);
}
