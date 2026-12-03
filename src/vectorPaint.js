const clone = (value) => JSON.parse(JSON.stringify(value));

export function emptyPaintData() {
  return {
    version: 1,
    activeLayerId: 1,
    nextLayerId: 2,
    nextId: 1,
    canvasWidth: null,
    canvasHeight: null,
    layers: [{ id: 1, name: 'Paint Layer 1', visible: true, locked: false, objects: [], strokes: [] }],
  };
}

export function normalizePaintData(input) {
  const fallback = emptyPaintData();
  if (!input || !Array.isArray(input.layers)) return fallback;
  const layers = input.layers.slice(0, 40).map((layer, index) => ({
    id: Number.isInteger(layer.id) ? layer.id : index + 1,
    name: String(layer.name || `Paint Layer ${index + 1}`).slice(0, 60),
    visible: layer.visible !== false,
    locked: !!layer.locked,
    objects: Array.isArray(layer.objects) ? layer.objects : [],
    strokes: Array.isArray(layer.strokes) ? layer.strokes : [],
  }));
  if (!layers.length) layers.push(fallback.layers[0]);
  const ids = layers.map((l) => l.id);
  return {
    version: 1,
    activeLayerId: ids.includes(input.activeLayerId) ? input.activeLayerId : layers[layers.length - 1].id,
    nextLayerId: Math.max(Number.isInteger(input.nextLayerId) ? input.nextLayerId : 1, ...ids.map((x) => x + 1)),
    nextId: Number.isInteger(input.nextId) ? input.nextId : 1,
    canvasWidth: Number.isFinite(input.canvasWidth) ? input.canvasWidth : null,
    canvasHeight: Number.isFinite(input.canvasHeight) ? input.canvasHeight : null,
    layers,
  };
}

export const copyPaintData = (data) => clone(normalizePaintData(data));
export const hasPaint = (data) => !!data?.layers?.some((l) => l.objects?.length || l.strokes?.length);

/** Convert an imported mask source to grayscale without losing its coverage values.
 * RGB is interpreted as sRGB, converted to linear-light luminance, then encoded back
 * to sRGB. Source alpha is folded into the mask value so transparent pixels hide the effect.
 */
export function renderMaskBase(image, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width | 0);
  canvas.height = Math.max(1, height | 0);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (image) {
    try { ctx.drawImage(image, 0, 0, canvas.width, canvas.height); } catch { /* retain black fallback */ }
  }
  const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = frame.data;
  const toLinear = (v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const toSrgb = (v) => v <= 0.0031308 ? v * 12.92 : 1.055 * (v ** (1 / 2.4)) - 0.055;
  for (let i = 0; i < px.length; i += 4) {
    const r = toLinear(px[i] / 255);
    const g = toLinear(px[i + 1] / 255);
    const b = toLinear(px[i + 2] / 255);
    const alpha = px[i + 3] / 255;
    const luminance = Math.max(0, Math.min(1, (0.2126 * r + 0.7152 * g + 0.0722 * b) * alpha));
    const gray = Math.round(Math.max(0, Math.min(1, toSrgb(luminance))) * 255);
    px[i] = px[i + 1] = px[i + 2] = gray;
    px[i + 3] = 255;
  }
  ctx.putImageData(frame, 0, 0);
  return canvas;
}

export function imageSize(image, max = 4096) {
  const w0 = image?.videoWidth || image?.naturalWidth || image?.width || 1024;
  const h0 = image?.videoHeight || image?.naturalHeight || image?.height || 1024;
  const scale = Math.min(1, max / Math.max(w0, h0));
  return [Math.max(1, Math.round(w0 * scale)), Math.max(1, Math.round(h0 * scale))];
}

function variants(ctx, width, height, mirrorX, mirrorY, draw) {
  const transforms = [[1, 1]];
  if (mirrorX) transforms.push([-1, 1]);
  if (mirrorY) transforms.push([1, -1]);
  if (mirrorX && mirrorY) transforms.push([-1, -1]);
  const seen = new Set();
  for (const [sx, sy] of transforms) {
    const key = `${sx},${sy}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ctx.save();
    if (sx < 0) { ctx.translate(width, 0); ctx.scale(-1, 1); }
    if (sy < 0) { ctx.translate(0, height); ctx.scale(1, -1); }
    draw();
    ctx.restore();
  }
}

function pathOnCanvas(ctx, points, closed = false) {
  if (!points?.length) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    const a = prev.out ?? { x: prev.x, y: prev.y };
    const b = cur.in ?? { x: cur.x, y: cur.y };
    ctx.bezierCurveTo(a.x, a.y, b.x, b.y, cur.x, cur.y);
  }
  if (closed && points.length > 1) {
    const prev = points[points.length - 1];
    const cur = points[0];
    const a = prev.out ?? { x: prev.x, y: prev.y };
    const b = cur.in ?? { x: cur.x, y: cur.y };
    ctx.bezierCurveTo(a.x, a.y, b.x, b.y, cur.x, cur.y);
    ctx.closePath();
  }
}

const imageCache = new Map();
function imageFor(src) {
  if (!src) return null;
  let image = imageCache.get(src);
  if (image) return image;
  image = new Image();
  image.onload = () => window.dispatchEvent(new Event('vector-paint-image-ready'));
  image.src = src;
  imageCache.set(src, image);
  return image;
}

function drawVariablePath(ctx, points, closed = false) {
  if (!points?.length) return;
  const count = closed ? points.length : points.length - 1;
  if (count <= 0) return;
  for (let i = 0; i < count; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const c1 = a.out ?? { x: a.x, y: a.y };
    const c2 = b.in ?? { x: b.x, y: b.y };
    const steps = 18;
    let prev = { x: a.x, y: a.y, width: Number(a.width || 8) };
    for (let j = 1; j <= steps; j++) {
      const t = j / steps, mt = 1 - t;
      const x = mt*mt*mt*a.x + 3*mt*mt*t*c1.x + 3*mt*t*t*c2.x + t*t*t*b.x;
      const y = mt*mt*mt*a.y + 3*mt*mt*t*c1.y + 3*mt*t*t*c2.y + t*t*t*b.y;
      // Smooth cubic interpolation prevents abrupt diameter jumps between control points.
      const w0 = Number(a.width || 8), w1 = Number(b.width || 8);
      const smooth = t*t*(3-2*t);
      const next = { x, y, width: w0 + (w1-w0)*smooth };
      ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(next.x, next.y);
      ctx.lineWidth = Math.max(0.5, (prev.width + next.width) * 0.5);
      ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke();
      prev = next;
    }
  }
  if (!closed) {
    const first = points[0], last = points.at(-1);
    ctx.beginPath(); ctx.arc(first.x, first.y, Math.max(0.25, Number(first.width || 8) * 0.5), 0, Math.PI*2); ctx.fill();
    ctx.beginPath(); ctx.arc(last.x, last.y, Math.max(0.25, Number(last.width || 8) * 0.5), 0, Math.PI*2); ctx.fill();
  }
}

function drawObject(ctx, obj, mask = false) {
  ctx.save();
  const pts = obj.type === 'path' ? (obj.points || []) : [];
  const cx = obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'image' ? obj.x + obj.w / 2 : pts.length ? (Math.min(...pts.map((p) => p.x)) + Math.max(...pts.map((p) => p.x))) / 2 : obj.x;
  const cy = obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'image' ? obj.y + obj.h / 2 : pts.length ? (Math.min(...pts.map((p) => p.y)) + Math.max(...pts.map((p) => p.y))) / 2 : obj.y;
  if (obj.rotation) { ctx.translate(cx, cy); ctx.rotate((obj.rotation * Math.PI) / 180); ctx.translate(-cx, -cy); }
  ctx.globalAlpha = Math.max(0, Math.min(1, Number(obj.opacity ?? 1)));
  ctx.lineWidth = Math.max(0.1, Number(obj.strokeWidth ?? 2));
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = mask ? (obj.fill && obj.fill !== 'transparent' ? '#ffffff' : 'transparent') : (obj.fill || 'transparent');
  ctx.strokeStyle = mask ? (obj.stroke && obj.stroke !== 'transparent' ? '#ffffff' : 'transparent') : (obj.stroke || '#ffffff');
  if (obj.type === 'image') {
    const image = imageFor(obj.src);
    if (image?.complete && image.naturalWidth) {
      if (mask) {
        // In mask mode an imported image is used as an alpha stencil: opaque
        // pixels reveal the effect, while transparent pixels leave the mask alone.
        const silhouette = document.createElement('canvas');
        silhouette.width = Math.max(1, Math.ceil(image.naturalWidth));
        silhouette.height = Math.max(1, Math.ceil(image.naturalHeight));
        const silhouetteCtx = silhouette.getContext('2d');
        silhouetteCtx.drawImage(image, 0, 0);
        silhouetteCtx.globalCompositeOperation = 'source-in';
        silhouetteCtx.fillStyle = '#ffffff';
        silhouetteCtx.fillRect(0, 0, silhouette.width, silhouette.height);
        ctx.drawImage(silhouette, obj.x, obj.y, obj.w, obj.h);
      } else ctx.drawImage(image, obj.x, obj.y, obj.w, obj.h);
    }
    ctx.restore();
    return;
  } else if (obj.type === 'rect') {
    ctx.beginPath(); ctx.rect(obj.x, obj.y, obj.w, obj.h);
  } else if (obj.type === 'ellipse') {
    ctx.beginPath(); ctx.ellipse(obj.x + obj.w / 2, obj.y + obj.h / 2, Math.max(0.5, Math.abs(obj.w / 2)), Math.max(0.5, Math.abs(obj.h / 2)), 0, 0, Math.PI * 2);
  } else if (obj.type === 'text') {
    ctx.font = `${obj.fontSize || 48}px ${obj.fontFamily || 'sans-serif'}`;
    ctx.textBaseline = 'top';
    if (obj.fill && obj.fill !== 'transparent') ctx.fillText(obj.text || '', obj.x, obj.y);
    if (obj.stroke && obj.stroke !== 'transparent') ctx.strokeText(obj.text || '', obj.x, obj.y);
    ctx.restore();
    return;
  } else {
    pathOnCanvas(ctx, obj.points, !!obj.closed);
  }
  if (obj.fill && obj.fill !== 'transparent' && (obj.type !== 'path' || obj.closed)) ctx.fill();
  if (obj.stroke && obj.stroke !== 'transparent') {
    if (obj.variableWidth && obj.type === 'path') { ctx.strokeStyle = obj.stroke; ctx.fillStyle = obj.stroke; drawVariablePath(ctx, obj.points || [], !!obj.closed); }
    else ctx.stroke();
  }
  ctx.restore();
}

function drawStroke(ctx, stroke, width, height, mask = false) {
  if (!stroke.points?.length) return;
  variants(ctx, width, height, !!stroke.mirrorX, !!stroke.mirrorY, () => {
    ctx.save();
    // A mask eraser paints black instead of removing alpha, so it can hide
    // previously existing white mask coverage as well as newly drawn strokes.
    ctx.globalCompositeOperation = mask ? 'source-over' : (stroke.erase ? 'destination-out' : 'source-over');
    ctx.globalAlpha = Math.max(0, Math.min(1, Number(stroke.opacity ?? 1)));
    ctx.strokeStyle = mask ? (stroke.erase ? '#000000' : '#ffffff') : (stroke.color || '#ffffff');
    ctx.lineWidth = Math.max(0.5, Number(stroke.width || 8));
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (stroke.points.length > 1 && stroke.points.some((p) => Number.isFinite(p.pressure) || Number.isFinite(p.width))) {
      for (let i = 1; i < stroke.points.length; i++) {
        const a = stroke.points[i - 1], b = stroke.points[i];
        const wa = Number(a.width || stroke.width) * (Number(a.pressure) || 1);
        const wb = Number(b.width || stroke.width) * (Number(b.pressure) || 1);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
        ctx.lineWidth = Math.max(0.5, (wa + wb) * 0.5); ctx.stroke();
      }
    } else {
      ctx.beginPath(); ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
      for (let i = 1; i < stroke.points.length; i++) ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
      if (stroke.points.length === 1) ctx.lineTo(stroke.points[0].x + 0.01, stroke.points[0].y + 0.01);
      ctx.stroke();
    }
    ctx.restore();
  });
}

export function renderPaintLayerRaster(layer, width, height, { mask = false } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  for (const stroke of layer.strokes || []) drawStroke(ctx, stroke, width, height, mask);
  return canvas;
}

/** Return brush/eraser strokes and vector/image objects in their original creation order. */
export function orderedPaintOperations(layer) {
  const operations = [
    ...(layer?.strokes ?? []).map((item, index) => ({ kind: 'stroke', item, index })),
    ...(layer?.objects ?? []).map((item, index) => ({ kind: 'object', item, index })),
  ];
  return operations.sort((a, b) => {
    const aId = Number.isFinite(a.item?.id) ? a.item.id : Number.MAX_SAFE_INTEGER;
    const bId = Number.isFinite(b.item?.id) ? b.item.id : Number.MAX_SAFE_INTEGER;
    return aId - bId || a.index - b.index || (a.kind === 'stroke' ? -1 : 1);
  });
}

export function renderArtwork(data, width, height, { mask = false } = {}) {
  const output = document.createElement('canvas');
  output.width = width; output.height = height;
  const ctx = output.getContext('2d');
  for (const layer of normalizePaintData(data).layers) {
    if (!layer.visible) continue;
    // Keep mixed drawing operations ordered. In particular, mask erasers must
    // be able to hide earlier art while later white brush/vector/image work can
    // reveal that area again.
    for (const operation of orderedPaintOperations(layer)) {
      if (operation.kind === 'stroke') {
        drawStroke(ctx, operation.item, width, height, mask);
      } else {
        const obj = operation.item;
        variants(ctx, width, height, !!obj.mirrorX, !!obj.mirrorY, () => drawObject(ctx, obj, mask));
      }
    }
  }
  return output;
}

const esc = (s) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const pathD = (points, closed = false) => {
  if (!points?.length) return '';
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i];
    const a = p.out ?? p, b = q.in ?? q;
    d += ` C ${a.x} ${a.y}, ${b.x} ${b.y}, ${q.x} ${q.y}`;
  }
  if (closed && points.length > 1) {
    const p = points.at(-1), q = points[0], a = p.out ?? p, b = q.in ?? q;
    d += ` C ${a.x} ${a.y}, ${b.x} ${b.y}, ${q.x} ${q.y} Z`;
  }
  return d;
};

function objectSvg(obj) {
  const bounds = obj.type === 'path' ? (() => { const xs = (obj.points || []).map((p) => p.x), ys = (obj.points || []).map((p) => p.y); return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs)-Math.min(...xs), h: Math.max(...ys)-Math.min(...ys) }; })() : { x: obj.x, y: obj.y, w: obj.w || 0, h: obj.h || 0 };
  const cx = bounds.x + bounds.w / 2, cy = bounds.y + bounds.h / 2;
  const common = `opacity="${Number(obj.opacity ?? 1)}" fill="${esc(obj.fill || 'none')}" stroke="${esc(obj.stroke || 'none')}" stroke-width="${Number(obj.strokeWidth ?? 2)}" stroke-linecap="round" stroke-linejoin="round"`;
  if (obj.type === 'image') return `<image href="${esc(obj.src)}" x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" opacity="${Number(obj.opacity ?? 1)}" transform="rotate(${Number(obj.rotation || 0)} ${obj.x + obj.w / 2} ${obj.y + obj.h / 2})"/>`;
  if (obj.type === 'rect') return `<rect x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" ${common} transform="rotate(${Number(obj.rotation || 0)} ${obj.x + obj.w / 2} ${obj.y + obj.h / 2})"/>`;
  if (obj.type === 'ellipse') return `<ellipse cx="${obj.x + obj.w / 2}" cy="${obj.y + obj.h / 2}" rx="${Math.abs(obj.w / 2)}" ry="${Math.abs(obj.h / 2)}" ${common} transform="rotate(${Number(obj.rotation || 0)} ${obj.x + obj.w / 2} ${obj.y + obj.h / 2})"/>`;
  if (obj.type === 'text') return `<text x="${obj.x}" y="${obj.y + (obj.fontSize || 48)}" font-family="${esc(obj.fontFamily || 'sans-serif')}" font-size="${obj.fontSize || 48}" opacity="${Number(obj.opacity ?? 1)}" fill="${esc(obj.fill || 'none')}" stroke="${esc(obj.stroke || 'none')}" transform="rotate(${Number(obj.rotation || 0)} ${obj.x} ${obj.y})">${esc(obj.text)}</text>`;
  return `<path d="${pathD(obj.points, !!obj.closed)}" ${common} transform="rotate(${Number(obj.rotation || 0)} ${cx} ${cy})"/>`; 
}

export function artworkSvg(data, width, height) {
  const layers = normalizePaintData(data).layers.map((layer) => {
    if (!layer.visible) return '';
    // Preserve editable vector elements in SVG. Brush strokes are exported as
    // one transparent raster layer; the live canvas and PNG/VRM renderers use
    // the exact mixed creation order from orderedPaintOperations().
    const raster = renderPaintLayerRaster(layer, width, height);
    const hasRaster = layer.strokes?.length;
    const image = hasRaster ? `<image href="${raster.toDataURL('image/png')}" x="0" y="0" width="${width}" height="${height}"/>` : '';
    const vectors = (layer.objects || []).map((obj) => {
      const transforms = [[false, false]];
      if (obj.mirrorX) transforms.push([true, false]);
      if (obj.mirrorY) transforms.push([false, true]);
      if (obj.mirrorX && obj.mirrorY) transforms.push([true, true]);
      return transforms.map(([mx, my]) => `<g${mx || my ? ` transform="${mx && my ? `translate(${width} ${height}) scale(-1 -1)` : mx ? `translate(${width} 0) scale(-1 1)` : `translate(0 ${height}) scale(1 -1)`}"` : ''}>${objectSvg(obj)}</g>`).join('');
    }).join('');
    return `<g id="layer-${layer.id}" opacity="1">${image}${vectors}</g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${layers}</svg>`;
}
