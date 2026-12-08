/**
 * UV seams of a triangle mesh: mesh edges whose two faces give the shared vertices
 * different UV coordinates. These are where the texture is cut on the model, so
 * artwork placed across one will not line up on the surface.
 *
 * Returns segments in UV space as [u0, v0, u1, v1, ...].
 */
export function uvSeams(
  position: ArrayLike<number>,
  uv: ArrayLike<number>,
  index: ArrayLike<number> | null
): Float32Array {
  const vertexCount = position.length / 3;
  const triCount = index ? index.length / 3 : vertexCount / 3;
  const idx = (k: number) => (index ? index[k] : k);
  const posKey = (v: number) => `${position[3 * v].toFixed(5)},${position[3 * v + 1].toFixed(5)},${position[3 * v + 2].toFixed(5)}`;
  const keys = new Array<string>(vertexCount);
  for (let v = 0; v < vertexCount; v++) keys[v] = posKey(v);

  // each undirected position-edge, with the UV of its two ends on each face that uses it
  type Use = { ka: string; ua: [number, number]; ub: [number, number] };
  const edges = new Map<string, Use[]>();
  const add = (a: number, b: number) => {
    const ka = keys[a];
    const kb = keys[b];
    const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    const use: Use = { ka, ua: [uv[2 * a], uv[2 * a + 1]], ub: [uv[2 * b], uv[2 * b + 1]] };
    const list = edges.get(ek);
    if (list) list.push(use);
    else edges.set(ek, [use]);
  };
  for (let t = 0; t < triCount; t++) {
    const a = idx(3 * t);
    const b = idx(3 * t + 1);
    const c = idx(3 * t + 2);
    add(a, b);
    add(b, c);
    add(c, a);
  }

  const out: number[] = [];
  const near = (p: [number, number], q: [number, number]) => Math.abs(p[0] - q[0]) < 1e-4 && Math.abs(p[1] - q[1]) < 1e-4;
  for (const list of edges.values()) {
    if (list.length < 2) continue; // boundary edge, not a seam
    const [e0, e1] = list;
    // compare the two faces' UVs at the same two positions
    const same = e0.ka === e1.ka ? near(e0.ua, e1.ua) && near(e0.ub, e1.ub) : near(e0.ua, e1.ub) && near(e0.ub, e1.ua);
    if (!same) out.push(e0.ua[0], e0.ua[1], e0.ub[0], e0.ub[1]);
  }
  return new Float32Array(out);
}

/**
 * Every UV edge of the mesh's triangles, each drawn once: the texture's wireframe, as in
 * Chameleon's UV guide. Segments are [u0, v0, u1, v1, ...].
 */
export function uvWire(uv: ArrayLike<number>, index: ArrayLike<number> | null): Float32Array {
  const vertexCount = uv.length / 2;
  const triCount = index ? index.length / 3 : vertexCount / 3;
  const idx = (k: number) => (index ? index[k] : k);
  const key = (v: number) => `${Math.round(uv[2 * v] * 1e5)},${Math.round(uv[2 * v + 1] * 1e5)}`;
  const seen = new Set<string>();
  const out: number[] = [];
  const edge = (a: number, b: number) => {
    const ka = key(a);
    const kb = key(b);
    const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    if (seen.has(ek)) return;
    seen.add(ek);
    out.push(uv[2 * a], uv[2 * a + 1], uv[2 * b], uv[2 * b + 1]);
  };
  for (let t = 0; t < triCount; t++) {
    const a = idx(3 * t);
    const b = idx(3 * t + 1);
    const c = idx(3 * t + 2);
    edge(a, b);
    edge(b, c);
    edge(c, a);
  }
  return new Float32Array(out);
}

/**
 * Each UV seam as a pair of matching edges, one on each side of the cut, so a brush stamp near one edge can be
 * repeated on the other: 12 numbers per record, [a0u, a0v, a1u, a1v, acu, acv, b0u, b0v, b1u, b1v, bcu, bcv].
 * a0 and b0 are the same point on the model (and a1, b1); ac and bc are the third corner of each side's triangle,
 * which says which way is "inside" the island. Every seam is listed once in each direction.
 */
export function uvSeamPairs(position: ArrayLike<number>, uv: ArrayLike<number>, index: ArrayLike<number> | null): Float32Array {
  const vertexCount = position.length / 3;
  const triCount = index ? index.length / 3 : vertexCount / 3;
  const idx = (k: number) => (index ? index[k] : k);
  const keys = new Array<string>(vertexCount);
  for (let v = 0; v < vertexCount; v++) keys[v] = `${position[3 * v].toFixed(5)},${position[3 * v + 1].toFixed(5)},${position[3 * v + 2].toFixed(5)}`;
  type Use = { ka: string; ua: [number, number]; ub: [number, number]; uc: [number, number] };
  const edges = new Map<string, Use[]>();
  const add = (a: number, b: number, c: number) => {
    const ka = keys[a];
    const kb = keys[b];
    const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    const use: Use = { ka, ua: [uv[2 * a], uv[2 * a + 1]], ub: [uv[2 * b], uv[2 * b + 1]], uc: [uv[2 * c], uv[2 * c + 1]] };
    const list = edges.get(ek);
    if (list) list.push(use);
    else edges.set(ek, [use]);
  };
  for (let t = 0; t < triCount; t++) {
    const a = idx(3 * t);
    const b = idx(3 * t + 1);
    const c = idx(3 * t + 2);
    add(a, b, c);
    add(b, c, a);
    add(c, a, b);
  }
  const near = (p: [number, number], q: [number, number]) => Math.abs(p[0] - q[0]) < 1e-4 && Math.abs(p[1] - q[1]) < 1e-4;
  const out: number[] = [];
  for (const list of edges.values()) {
    if (list.length !== 2) continue;
    const [e0, e1] = list;
    const flip = e0.ka !== e1.ka; // the second face lists the edge's ends the other way round
    const b0 = flip ? e1.ub : e1.ua;
    const b1 = flip ? e1.ua : e1.ub;
    if (near(e0.ua, b0) && near(e0.ub, b1)) continue; // same UVs on both sides: not a seam
    out.push(...e0.ua, ...e0.ub, ...e0.uc, ...b0, ...b1, ...e1.uc);
    out.push(...b0, ...b1, ...e1.uc, ...e0.ua, ...e0.ub, ...e0.uc);
  }
  return new Float32Array(out);
}

/**
 * A size x size map of which UV island covers each texel (0 = none), in image order (row = v * size).
 * Triangles that share a vertex (or a UV point) are one island; ids run 1..255 and repeat after that, which only
 * matters for two touching islands that land on the same id. The islands are grown by a few texels so a stroke's
 * antialiased edge and mip filtering keep the paint right up to the border. `into` lets several meshes that share
 * a material add to one map; `idBase` keeps their ids apart. Returns the next free id base.
 */
export function uvIslandMap(
  uv: ArrayLike<number>,
  index: ArrayLike<number> | null,
  size: number,
  into: Uint8Array,
  idBase = 0,
): number {
  const vertexCount = uv.length / 2;
  const triCount = index ? index.length / 3 : Math.floor(vertexCount / 3);
  const idx = (k: number) => (index ? index[k] : k);
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;
  const find = (a: number) => {
    while (parent[a] !== a) {
      parent[a] = parent[parent[a]];
      a = parent[a];
    }
    return a;
  };
  const join = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  const byUv = new Map<string, number>();
  for (let v = 0; v < vertexCount; v++) {
    const k = `${Math.round(uv[2 * v] * 20000)},${Math.round(uv[2 * v + 1] * 20000)}`;
    const o = byUv.get(k);
    if (o === undefined) byUv.set(k, v);
    else join(o, v);
  }
  for (let t = 0; t < triCount; t++) {
    join(idx(3 * t), idx(3 * t + 1));
    join(idx(3 * t), idx(3 * t + 2));
  }
  const labels = new Map<number, number>();
  const idOf = (root: number) => {
    let l = labels.get(root);
    if (l === undefined) {
      l = labels.size;
      labels.set(root, l);
    }
    return ((idBase + l) % 255) + 1;
  };
  const own = new Uint8Array(size * size);
  for (let t = 0; t < triCount; t++) {
    const a = idx(3 * t);
    const b = idx(3 * t + 1);
    const c = idx(3 * t + 2);
    const id = idOf(find(a));
    const ax = uv[2 * a] * size, ay = uv[2 * a + 1] * size;
    const bx = uv[2 * b] * size, by = uv[2 * b + 1] * size;
    const cx = uv[2 * c] * size, cy = uv[2 * c + 1] * size;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-9) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 0.5));
    const x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx) + 0.5));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 0.5));
    const y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy) + 0.5));
    const eps = -0.02; // a little generous: thin triangles still mark the texels they touch
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5;
        const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
        const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 >= eps && w1 >= eps && w2 >= eps) own[y * size + x] = id;
      }
    }
  }
  // grow into the empty margin (8 neighbours, 4 rounds)
  let cur = own;
  for (let round = 0; round < 4; round++) {
    const next = cur.slice();
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (cur[y * size + x]) continue;
        let found = 0;
        for (let dy = -1; dy <= 1 && !found; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
            const n = cur[ny * size + nx];
            if (n) {
              found = n;
              break;
            }
          }
        }
        if (found) next[y * size + x] = found;
      }
    }
    cur = next;
  }
  for (let i = 0; i < cur.length; i++) if (cur[i] && !into[i]) into[i] = cur[i];
  return idBase + labels.size;
}
