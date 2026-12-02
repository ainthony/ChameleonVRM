import { bakeImage, canvasPng, sizeOf } from './recolor.js';

/** Helpers for painting a texture in another app (Graphite, Krita, ...): export the texture and a UV guide. */

export function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob instanceof Blob ? blob : new Blob([blob], { type: 'image/png' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/** Current base image of a texture group (the replacement when there is one) and its pixel size. */
export function baseOf(g, max = 4096) {
  const showPaint = g.paintVisible !== false;
  const img = g.replace
    ? (showPaint && g.replacePaintCanvas ? g.replacePaintCanvas : g.replace.texture.image)
    : (showPaint && g.basePaintCanvas ? g.basePaintCanvas : g.map?.image);
  const [w0, h0] = img ? sizeOf(img) : [1024, 1024];
  const k = Math.min(1, max / Math.max(w0, h0));
  return { img, w: Math.max(1, Math.round(w0 * k)), h: Math.max(1, Math.round(h0 * k)) };
}

/** The texture as it is (replacement or original, no recolour or effect layers), as a PNG canvas. */
export function textureCanvas(g) {
  const { img, w, h } = baseOf(g);
  if (img) {
    const c = bakeImage(img, null, 4096);
    if (g.paintVisible !== false && g.paintCanvas) c.getContext('2d').drawImage(g.paintCanvas, 0, 0, c.width, c.height);
    return c;
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d');
  x.fillStyle = '#fff';
  x.fillRect(0, 0, w, h);
  if (g.paintVisible !== false && g.paintCanvas) x.drawImage(g.paintCanvas, 0, 0, w, h);
  return c;
}

/** UV triangles (as arrays of 3 [u, v] pairs, v is already measured from the top, like the image) used by this texture's materials. */
function triangles(g) {
  const out = [];
  const mats = new Set(g.materials);
  for (const mesh of g.meshes ?? []) {
    const geo = mesh.geometry;
    const uv = geo?.attributes?.uv;
    if (!uv) continue;
    const idx = geo.index;
    const total = idx ? idx.count : (geo.attributes.position?.count ?? 0);
    const ranges = Array.isArray(mesh.material)
      ? geo.groups.filter((gr) => mats.has(mesh.material[gr.materialIndex])).map((gr) => [gr.start, Math.min(gr.count, total - gr.start)])
      : mats.has(mesh.material) ? [[0, total]] : [];
    for (const [start, count] of ranges) {
      for (let i = start; i + 2 < start + count; i += 3) {
        const t = [0, 1, 2].map((k) => {
          const vi = idx ? idx.getX(i + k) : i + k;
          return [uv.getX(vi), uv.getY(vi)];
        });
        out.push(t);
      }
    }
  }
  return out;
}

/** Unique edges of the triangles, so shared edges are drawn once. */
function edges(tris) {
  const seen = new Set();
  const out = [];
  const key = (p) => `${Math.round(p[0] * 1e5)},${Math.round(p[1] * 1e5)}`;
  for (const t of tris) {
    for (let i = 0; i < 3; i++) {
      const a = t[i];
      const b = t[(i + 1) % 3];
      const ka = key(a);
      const kb = key(b);
      const k = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push([a, b]);
    }
  }
  return out;
}

/** UV layout as a transparent PNG canvas: faint filled faces and a thin wireframe, at the texture's size. */
export function uvGuideCanvas(g) {
  const { w, h } = baseOf(g);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const x = c.getContext('2d');
  const tris = triangles(g);
  x.fillStyle = 'rgba(255,255,255,0.12)';
  for (const t of tris) {
    x.beginPath();
    t.forEach(([u, v], i) => (i ? x.lineTo(u * w, v * h) : x.moveTo(u * w, v * h)));
    x.fill();
  }
  x.lineWidth = Math.max(1, w / 1024);
  x.strokeStyle = 'rgba(0,0,0,0.85)';
  x.beginPath();
  for (const [a, b] of edges(tris)) {
    x.moveTo(a[0] * w, a[1] * h);
    x.lineTo(b[0] * w, b[1] * h);
  }
  x.stroke();
  return { canvas: c, count: tris.length };
}

export const exportTexturePng = async (g, base) => saveBlob(await canvasPng(textureCanvas(g)), `${base}-${g.label}.png`);
export const exportUvPng = async (g, base) => saveBlob(await canvasPng(uvGuideCanvas(g).canvas), `${base}-${g.label}-uvguide.png`);
