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
