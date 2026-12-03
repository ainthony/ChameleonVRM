// Structural clone. Primitives, including the huge data-URL strings of imported images and brush tips, are shared by
// reference, so copying a document costs time in proportion to its structure rather than its bytes.
const clone = (value) => {
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = clone(value[i]);
    return out;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key in value) if (value[key] !== undefined) out[key] = clone(value[key]);
    return out;
  }
  return value;
};

export function emptyPaintData() {
  return {
    version: 1,
    activeLayerId: 1,
    nextLayerId: 2,
    nextId: 1,
    canvasWidth: null,
    canvasHeight: null,
    symmetry: { x: null, y: null },
    brushResources: {},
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
    symmetry: {
      x: Number.isFinite(input.symmetry?.x) ? input.symmetry.x : (Number(input.canvasWidth) > 0 ? Number(input.canvasWidth) / 2 : null),
      y: Number.isFinite(input.symmetry?.y) ? input.symmetry.y : (Number(input.canvasHeight) > 0 ? Number(input.canvasHeight) / 2 : null),
    },
    brushResources: input.brushResources && typeof input.brushResources === 'object' ? input.brushResources : {},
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

function variants(ctx, width, height, mirrorX, mirrorY, draw, symmetry = null) {
  const axisX = Number.isFinite(symmetry?.x) ? symmetry.x : width / 2;
  const axisY = Number.isFinite(symmetry?.y) ? symmetry.y : height / 2;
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
    // Reflect around configurable UV-space axes rather than assuming canvas center.
    if (sx < 0) { ctx.translate(axisX * 2, 0); ctx.scale(-1, 1); }
    if (sy < 0) { ctx.translate(0, axisY * 2); ctx.scale(1, -1); }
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
// Set when a draw skipped an image that was still loading. Such a render is incomplete, so it is never cached.
let assetsPending = false;
function imageFor(src) {
  if (!src) return null;
  let image = imageCache.get(src);
  if (image) {
    if (!image.complete || !image.naturalWidth) assetsPending = true;
    return image;
  }
  assetsPending = true;
  image = new Image();
  image.onload = () => window.dispatchEvent(new Event('vector-paint-image-ready'));
  image.src = src;
  imageCache.set(src, image);
  return image;
}

function grayscaleCss(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(color || ''));
  if (!match) return '#ffffff';
  const value = match[1];
  const r = parseInt(value.slice(0, 2), 16), g = parseInt(value.slice(2, 4), 16), b = parseInt(value.slice(4, 6), 16);
  const gray = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b).toString(16).padStart(2, '0');
  return `#${gray}${gray}${gray}`;
}

function sampleBezierPath(points, closed = false, brush = {}) {
  if (!Array.isArray(points) || points.length < 2) return (points || []).map((p) => ({ ...p, pressure: Number(p.pressure) || 1 }));
  const output = [{ ...points[0], pressure: Number(points[0].pressure) || 1, ...(Number.isFinite(Number(points[0].size)) ? { size: Number(points[0].size) } : {}) }];
  const segmentCount = points.length - 1 + (closed ? 1 : 0);
  const size = Math.max(1, Number(brush.size) || 18);
  const targetStep = Math.max(1.5, Math.min(8, size * 0.12));
  for (let i = 0; i < segmentCount; i++) {
    const from = points[i];
    const to = points[(i + 1) % points.length];
    const a = from.out ?? { x: from.x, y: from.y };
    const b = to.in ?? { x: to.x, y: to.y };
    const controlLength = Math.hypot(a.x - from.x, a.y - from.y)
      + Math.hypot(b.x - a.x, b.y - a.y)
      + Math.hypot(to.x - b.x, to.y - b.y);
    const steps = Math.max(8, Math.min(512, Math.ceil(controlLength / targetStep)));
    const p0 = Number(from.pressure) || 1;
    const p1 = Number(to.pressure) || 1;
    for (let step = 1; step <= steps; step++) {
      const t = step / steps, u = 1 - t;
      output.push({
        x: u*u*u*from.x + 3*u*u*t*a.x + 3*u*t*t*b.x + t*t*t*to.x,
        y: u*u*u*from.y + 3*u*u*t*a.y + 3*u*t*t*b.y + t*t*t*to.y,
        pressure: p0 + (p1 - p0) * t,
        size: Number.isFinite(Number(from.size)) || Number.isFinite(Number(to.size))
          ? (Number(from.size ?? brush.size ?? 18) + (Number(to.size ?? brush.size ?? 18) - Number(from.size ?? brush.size ?? 18)) * (t * t * (3 - 2 * t)))
          : undefined,
        tiltX: (Number(from.tiltX) || 0) + ((Number(to.tiltX) || 0) - (Number(from.tiltX) || 0)) * t,
        tiltY: (Number(from.tiltY) || 0) + ((Number(to.tiltY) || 0) - (Number(from.tiltY) || 0)) * t,
        twist: (Number(from.twist) || 0) + ((Number(to.twist) || 0) - (Number(from.twist) || 0)) * t,
      });
    }
  }
  return output;
}

export function drawBrushPath(ctx, path, width, height, { mask = false, brushResources = {}, applyMirror = true, symmetry = null } = {}) {
  if (!path?.brush || path.stroke === 'transparent' || !Array.isArray(path.points) || path.points.length < 2) return;
  const resource = path.brush.tipResourceId ? brushResources[path.brush.tipResourceId] : null;
  const brush = resource?.tipDataUrl ? { ...path.brush, ...resource } : path.brush;
  const points = sampleBezierPath(path.points, !!path.closed, brush);
  const color = mask ? grayscaleCss(path.brushColor || '#ffffff') : (path.brushColor || '#ffffff');
  drawBrushStroke(ctx, {
    id: path.id,
    points,
    brush,
    color,
    opacity: Math.max(0, Math.min(1, Number(path.opacity ?? 1) * Number(path.brushOpacity ?? 1))),
    erase: false,
    mirrorX: applyMirror ? !!path.mirrorX : false,
    mirrorY: applyMirror ? !!path.mirrorY : false,
  }, width, height, mask, symmetry);
}

export function renderBrushPathRaster(path, width, height, { mask = false, brushResources = {}, symmetry = null } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  const points = path?.points || [];
  const cx = points.length ? (Math.min(...points.map((p) => p.x)) + Math.max(...points.map((p) => p.x))) / 2 : 0;
  const cy = points.length ? (Math.min(...points.map((p) => p.y)) + Math.max(...points.map((p) => p.y))) / 2 : 0;
  ctx.save();
  if (path?.rotation) { ctx.translate(cx, cy); ctx.rotate((path.rotation * Math.PI) / 180); ctx.translate(-cx, -cy); }
  drawBrushPath(ctx, path, width, height, { mask, brushResources, applyMirror: true, symmetry });
  ctx.restore();
  return canvas;
}

/**
 * Rasterize an editable variable-width Bézier path as one filled outline.
 * Anchor sizes are interpolated with smoothstep, so adjacent points do not
 * create abrupt diameter jumps. The document itself remains vector/editable.
 */
function drawVariableWidthPath(ctx, obj) {
  const points = obj.points || [];
  if (points.length < 2) return;
  const closed = !!obj.closed;
  const samples = [];
  const segments = points.length - 1 + (closed ? 1 : 0);
  for (let i = 0; i < segments; i++) {
    const from = points[i];
    const to = points[(i + 1) % points.length];
    const c1 = from.out ?? { x: from.x, y: from.y };
    const c2 = to.in ?? { x: to.x, y: to.y };
    const estimate = Math.hypot(c1.x - from.x, c1.y - from.y)
      + Math.hypot(c2.x - c1.x, c2.y - c1.y)
      + Math.hypot(to.x - c2.x, to.y - c2.y);
    const steps = Math.max(8, Math.min(256, Math.ceil(estimate / 4)));
    const sizeA = Math.max(0.25, Number(from.size ?? obj.strokeWidth ?? 2));
    const sizeB = Math.max(0.25, Number(to.size ?? obj.strokeWidth ?? 2));
    for (let step = 0; step < steps; step++) {
      const t = step / steps, u = 1 - t;
      const x = u*u*u*from.x + 3*u*u*t*c1.x + 3*u*t*t*c2.x + t*t*t*to.x;
      const y = u*u*u*from.y + 3*u*u*t*c1.y + 3*u*t*t*c2.y + t*t*t*to.y;
      const dx = 3*u*u*(c1.x-from.x) + 6*u*t*(c2.x-c1.x) + 3*t*t*(to.x-c2.x);
      const dy = 3*u*u*(c1.y-from.y) + 6*u*t*(c2.y-c1.y) + 3*t*t*(to.y-c2.y);
      const length = Math.hypot(dx, dy) || 1;
      const smooth = t*t*(3-2*t);
      samples.push({ x, y, nx: -dy/length, ny: dx/length, radius: (sizeA + (sizeB-sizeA)*smooth) * 0.5 });
    }
  }
  if (!closed) {
    const last = points[points.length - 1];
    const prev = samples[samples.length - 1] || { x: last.x-1, y: last.y, nx: 0, ny: 1 };
    samples.push({ x:last.x, y:last.y, nx:prev.nx, ny:prev.ny, radius:Math.max(0.25, Number(last.size ?? obj.strokeWidth ?? 2) * 0.5) });
  }
  if (samples.length < 2) return;
  const left = [], right = [];
  for (let i = 0; i < samples.length; i++) {
    const current = samples[i];
    const before = samples[Math.max(0, i-1)];
    const after = samples[Math.min(samples.length-1, i+1)];
    let dx = after.x-before.x, dy = after.y-before.y;
    let len = Math.hypot(dx,dy);
    if (!len) { dx = -current.ny; dy = current.nx; len = 1; }
    const nx = -dy/len, ny = dx/len;
    left.push({x:current.x+nx*current.radius,y:current.y+ny*current.radius});
    right.push({x:current.x-nx*current.radius,y:current.y-ny*current.radius});
  }
  ctx.fillStyle = ctx.strokeStyle;
  ctx.beginPath();
  ctx.moveTo(left[0].x,left[0].y);
  for (let i=1;i<left.length;i++) ctx.lineTo(left[i].x,left[i].y);
  if (closed) {
    for (let i=right.length-1;i>=0;i--) ctx.lineTo(right[i].x,right[i].y);
  } else {
    const last=samples[samples.length-1], first=samples[0];
    ctx.quadraticCurveTo(last.x+last.nx*last.radius,last.y+last.ny*last.radius,right[right.length-1].x,right[right.length-1].y);
    for (let i=right.length-2;i>=0;i--) ctx.lineTo(right[i].x,right[i].y);
    ctx.quadraticCurveTo(first.x-first.nx*first.radius,first.y-first.ny*first.radius,left[0].x,left[0].y);
  }
  ctx.closePath();
  ctx.fill();
}

function drawObject(ctx, obj, mask = false, brushResources = {}, width = ctx.canvas.width, height = ctx.canvas.height, symmetry = null) {
  ctx.save();
  const pts = obj.type === 'path' ? (obj.points || []) : [];
  const cx = obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'image' ? obj.x + obj.w / 2 : pts.length ? (Math.min(...pts.map((p) => p.x)) + Math.max(...pts.map((p) => p.x))) / 2 : obj.x;
  const cy = obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'image' ? obj.y + obj.h / 2 : pts.length ? (Math.min(...pts.map((p) => p.y)) + Math.max(...pts.map((p) => p.y))) / 2 : obj.y;
  if (obj.rotation) { ctx.translate(cx, cy); ctx.rotate((obj.rotation * Math.PI) / 180); ctx.translate(-cx, -cy); }
  ctx.globalAlpha = Math.max(0, Math.min(1, Number(obj.opacity ?? 1)));
  ctx.lineWidth = Math.max(0.1, Number(obj.strokeWidth ?? 2));
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = mask ? (obj.fill && obj.fill !== 'transparent' ? grayscaleCss(obj.fill) : 'transparent') : (obj.fill || 'transparent');
  ctx.strokeStyle = mask ? (obj.stroke && obj.stroke !== 'transparent' ? grayscaleCss(obj.stroke) : 'transparent') : (obj.stroke || '#ffffff');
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
  if (obj.type === 'path' && obj.brush && obj.stroke !== 'transparent') {
    // Krita brush dabs are regenerated from editable Bézier anchors.
    drawBrushPath(ctx, obj, width, height, { mask, brushResources, applyMirror: false, symmetry });
  } else if (obj.type === 'path' && obj.variableWidth && obj.stroke !== 'transparent') {
    drawVariableWidthPath(ctx, obj);
  } else if (obj.stroke && obj.stroke !== 'transparent') ctx.stroke();
  ctx.restore();
}

const brushStampCache = new Map();
function parseCssColor(color) {
  const probe = document.createElement('canvas').getContext('2d');
  probe.fillStyle = '#ffffff';
  probe.fillStyle = color || '#ffffff';
  probe.fillRect(0, 0, 1, 1);
  return [...probe.getImageData(0, 0, 1, 1).data];
}

function createBrushStamp(brush, color, mask = false) {
  const tip = brush?.tipDataUrl || '';
  const tipKey = tip ? `${tip.length}:${tip.slice(0, 28)}:${tip.slice(-28)}` : '';
  const key = JSON.stringify([tipKey, brush?.tipType || 'circle', brush?.hardness, brush?.aspectRatio, brush?.spikes, brush?.preserveColor, brush?.colorAsMask, mask, color]);
  if (brushStampCache.has(key)) return brushStampCache.get(key);
  const size = 128;
  let sourcePixels = null;
  let hasTransparency = false;
  if (brush?.tipDataUrl) {
    const image = imageFor(brush.tipDataUrl);
    if (!image?.complete || !image.naturalWidth) return null;
    const source = document.createElement('canvas');
    source.width = size; source.height = size;
    const sourceCtx = source.getContext('2d', { willReadFrequently: true });
    sourceCtx.drawImage(image, 0, 0, size, size);
    sourcePixels = sourceCtx.getImageData(0, 0, size, size).data;
    for (let i = 3; i < sourcePixels.length; i += 4) {
      if (sourcePixels[i] < 250) { hasTransparency = true; break; }
    }
    // Krita's ColorAsMask=0 permits a colored predefined tip. Keep its RGB
    // values in normal texture mode; mask mode always converts coverage to gray.
    if (brush.preserveColor && !mask) {
      brushStampCache.set(key, source);
      return source;
    }
  }
  const stamp = document.createElement('canvas');
  stamp.width = size; stamp.height = size;
  const stampCtx = stamp.getContext('2d');
  const frame = stampCtx.createImageData(size, size);
  const [r, g, b] = parseCssColor(color);
  const hardness = Math.max(0, Math.min(1, Number(brush?.hardness ?? 1)));
  const aspect = Math.max(0.1, Math.min(4, Number(brush?.aspectRatio ?? 1)));
  const tipType = String(brush?.tipType || 'circle').toLowerCase();
  const spikes = Math.max(2, Math.min(32, Number(brush?.spikes || 2)));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      let coverage = 0;
      if (sourcePixels) {
        const alpha = sourcePixels[i + 3] / 255;
        const luminance = (0.2126 * sourcePixels[i] + 0.7152 * sourcePixels[i + 1] + 0.0722 * sourcePixels[i + 2]) / 255;
        const luminanceMask = brush.colorAsMask === true || (!hasTransparency && !brush.preserveColor);
        coverage = alpha * (luminanceMask ? 1 - luminance : 1);
      } else {
        const nx = (x + 0.5 - size / 2) / (size / 2);
        const ny = (y + 0.5 - size / 2) / (size / 2);
        let shape;
        if (tipType === 'square' || tipType === 'rectangle') shape = Math.max(Math.abs(nx), Math.abs(ny / aspect));
        else if (tipType === 'diamond') shape = Math.abs(nx) + Math.abs(ny / aspect);
        else if (tipType === 'star' || tipType === 'polygon') {
          const angle = Math.atan2(ny / aspect, nx);
          const radial = Math.hypot(nx, ny / aspect);
          const edge = tipType === 'star' ? (0.58 + 0.42 * Math.abs(Math.cos((spikes / 2) * angle))) : (0.72 + 0.28 * Math.cos(spikes * angle));
          shape = radial / Math.max(0.15, edge);
        } else shape = Math.hypot(nx, ny / aspect);
        if (shape <= hardness) coverage = 1;
        else if (shape >= 1) coverage = 0;
        else {
          const t = (shape - hardness) / Math.max(0.001, 1 - hardness);
          coverage = 1 - (t * t * (3 - 2 * t));
        }
      }
      frame.data[i] = r; frame.data[i + 1] = g; frame.data[i + 2] = b;
      frame.data[i + 3] = Math.round(Math.max(0, Math.min(1, coverage)) * 255);
    }
  }
  stampCtx.putImageData(frame, 0, 0);
  brushStampCache.set(key, stamp);
  if (brushStampCache.size > 96) brushStampCache.delete(brushStampCache.keys().next().value);
  return stamp;
}

function evaluateSensorCurve(value, curve) {
  const input = Math.max(0, Math.min(1, Number(value ?? 1)));
  if (!Array.isArray(curve) || curve.length < 2) return input;
  if (input <= curve[0][0]) return curve[0][1];
  if (input >= curve[curve.length - 1][0]) return curve[curve.length - 1][1];
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1], b = curve[i];
    if (input <= b[0]) {
      const t = (input - a[0]) / Math.max(0.000001, b[0] - a[0]);
      return a[1] + (b[1] - a[1]) * t;
    }
  }
  return input;
}

function stableRandom(seed, index) {
  let value = 2166136261;
  const text = `${seed ?? ''}:${index}`;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  value += value << 13; value ^= value >>> 7; value += value << 3; value ^= value >>> 17; value += value << 5;
  return (value >>> 0) / 4294967295;
}

function drawBrushStroke(ctx, stroke, width, height, mask, symmetry = null) {
  const brush = stroke.brush || {};
  const color = mask ? (stroke.erase ? '#000000' : (stroke.color || '#ffffff')) : (stroke.erase ? '#ffffff' : (stroke.color || '#ffffff'));
  const baseSize = Math.max(1, Number(brush.size || stroke.width || 18));
  const spacing = Math.max(0.03, Math.min(2, Number(brush.spacing ?? 0.15)));
  const points = stroke.points || [];
  const dabs = points.length ? [{ ...points[0], directionAngle: 0 }] : [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const dx = b.x - a.x, dy = b.y - a.y;
    const distance = Math.hypot(dx, dy);
    const step = Math.max(1, baseSize * spacing);
    const count = Math.max(1, Math.ceil(distance / step));
    for (let j = 1; j <= count; j++) {
      const t = j / count;
      dabs.push({
        x: a.x + dx * t, y: a.y + dy * t,
        pressure: (Number(a.pressure) || 1) * (1 - t) + (Number(b.pressure) || 1) * t,
        tiltX: (Number(a.tiltX) || 0) * (1 - t) + (Number(b.tiltX) || 0) * t,
        tiltY: (Number(a.tiltY) || 0) * (1 - t) + (Number(b.tiltY) || 0) * t,
        twist: Number(b.twist) || 0,
        directionAngle: Math.atan2(dy, dx),
      });
    }
  }
  const frames = Array.isArray(brush.tipFrames) && brush.tipFrames.length ? brush.tipFrames : null;
  const pipeMode = String(brush.pipeMode || 'constant').toLowerCase();
  const stampByFrame = [];
  variants(ctx, width, height, !!stroke.mirrorX, !!stroke.mirrorY, () => {
    ctx.save();
    ctx.globalCompositeOperation = mask ? 'source-over' : (stroke.erase ? 'destination-out' : 'source-over');
    for (let dabIndex = 0; dabIndex < dabs.length; dabIndex++) {
      const point = dabs[dabIndex];
      const pressure = Math.max(0.05, Math.min(1, Number(point.pressure ?? 1)));
      const sizePressure = evaluateSensorCurve(pressure, brush.pressureSizeCurve);
      const opacityPressure = evaluateSensorCurve(pressure, brush.pressureOpacityCurve);
      const flowPressure = evaluateSensorCurve(pressure, brush.pressureFlowCurve);
      const sizeFactor = brush.pressureSize ? (0.18 + sizePressure * 0.82) : 1;
      const pointSize = Number.isFinite(Number(point.size)) ? Number(point.size) : baseSize;
      const diameter = Math.max(0.1, pointSize * sizeFactor);
      const alphaFactor = (Number(stroke.opacity ?? 1)) * (Number(brush.flow ?? 1))
        * (brush.pressureOpacity ? opacityPressure : 1) * (brush.pressureFlow ? flowPressure : 1);
      const aspect = Math.max(0.1, Math.min(4, Number(brush.aspectRatio ?? 1)));
      let frameIndex = 0;
      if (frames?.length > 1) {
        if (pipeMode === 'incremental') frameIndex = dabIndex % frames.length;
        else if (pipeMode === 'random') frameIndex = Math.floor(stableRandom(stroke.id, dabIndex) * frames.length);
        else if (pipeMode === 'pressure') frameIndex = Math.round(pressure * (frames.length - 1));
        else if (pipeMode === 'angle') frameIndex = Math.round(((point.directionAngle + Math.PI) / (Math.PI * 2)) * (frames.length - 1));
      }
      let stamp = stampByFrame[frameIndex];
      if (stamp === undefined) {
        stamp = createBrushStamp({ ...brush, tipDataUrl: frames?.[frameIndex] || brush.tipDataUrl }, color, mask);
        if (stamp) stampByFrame[frameIndex] = stamp; // a stamp that is still loading is looked up again next dab
      }
      if (!stamp) continue;
      let angle = (Number(brush.angle) || 0) * Math.PI / 180;
      if (brush.rotationMode === 'drawingangle') angle += point.directionAngle || 0;
      else if (brush.rotationMode === 'tilt') angle += Math.atan2(point.tiltY || 0, point.tiltX || 0) + Math.PI / 2;
      else if (brush.rotationMode === 'twist') angle += (Number(point.twist) || 0) * Math.PI / 180;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, alphaFactor));
      ctx.translate(point.x, point.y);
      if (angle) ctx.rotate(angle);
      ctx.drawImage(stamp, -diameter / 2, -(diameter * aspect) / 2, diameter, diameter * aspect);
      ctx.restore();
    }
    ctx.restore();
  }, symmetry);
}

function drawStroke(ctx, stroke, width, height, mask = false, brushResources = {}, symmetry = null) {
  if (!stroke.points?.length) return;
  if (stroke.brush) {
    const resource = stroke.brush.tipResourceId ? brushResources[stroke.brush.tipResourceId] : null;
    const brush = resource?.tipDataUrl ? { ...stroke.brush, ...resource } : stroke.brush;
    drawBrushStroke(ctx, { ...stroke, brush }, width, height, mask, symmetry); return;
  }
  variants(ctx, width, height, !!stroke.mirrorX, !!stroke.mirrorY, () => {
    ctx.save();
    // Legacy strokes remain supported for documents created before the brush engine.
    ctx.globalCompositeOperation = mask ? 'source-over' : (stroke.erase ? 'destination-out' : 'source-over');
    ctx.globalAlpha = Math.max(0, Math.min(1, Number(stroke.opacity ?? 1)));
    ctx.strokeStyle = mask ? (stroke.erase ? '#000000' : (stroke.color || '#ffffff')) : (stroke.color || '#ffffff');
    ctx.lineWidth = Math.max(0.5, Number(stroke.width || 8));
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
    for (let i = 1; i < stroke.points.length; i++) ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
    if (stroke.points.length === 1) ctx.lineTo(stroke.points[0].x + 0.01, stroke.points[0].y + 0.01);
    ctx.stroke();
    ctx.restore();
  }, symmetry);
}

export function renderPaintLayerRaster(layer, width, height, { mask = false, brushResources = {}, symmetry = null } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  for (const stroke of layer.strokes || []) drawStroke(ctx, stroke, width, height, mask, brushResources, symmetry);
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

function drawOperation(ctx, operation, mask, normalized, width, height, axes) {
  if (operation.kind === 'stroke') {
    drawStroke(ctx, operation.item, width, height, mask, normalized.brushResources, axes);
  } else {
    const obj = operation.item;
    variants(ctx, width, height, !!obj.mirrorX, !!obj.mirrorY, () => drawObject(ctx, obj, mask, normalized.brushResources, width, height, axes), axes);
  }
}

/** A short fingerprint of everything about one drawing operation that changes how it looks. */
function operationSignature(operation, layerId) {
  const item = operation.item;
  if (operation.kind === 'stroke') {
    const pts = item.points || [];
    let sx = 0, sy = 0, sp = 0;
    for (const point of pts) { sx += point.x; sy += point.y; sp += Number(point.pressure) || 0; }
    const brush = item.brush || {};
    return `s${layerId}:${item.id}:${pts.length}:${sx.toFixed(2)},${sy.toFixed(2)},${sp.toFixed(3)}:${item.erase ? 1 : 0}:${item.opacity ?? 1}:${item.color || ''}:${item.width ?? ''}:${item.mirrorX ? 1 : 0}${item.mirrorY ? 1 : 0}:${brush.size}|${brush.tipResourceId || ''}|${brush.spacing}|${brush.flow}|${brush.hardness}|${brush.angle}|${brush.tipType}|${brush.aspectRatio}|${brush.rotationMode}|${brush.pressureSize ? 1 : 0}${brush.pressureOpacity ? 1 : 0}${brush.pressureFlow ? 1 : 0}`;
  }
  return `o${layerId}:${JSON.stringify(item, (key, value) => (key === 'src' && typeof value === 'string' ? `${value.length}:${value.slice(-24)}` : value))}`;
}

// Composites of "everything but the newest operation", one per consumer. While a stroke is being drawn only that last
// operation changes, so a preview costs one image copy plus one stroke instead of redrawing the whole document.
const artworkCache = new Map();
const MAX_CACHED_ARTWORKS = 6;
const MAX_CACHED_PIXELS = 48_000_000; // about 190 MB of canvas
export function clearArtworkCache() { artworkCache.clear(); }

export function renderArtwork(data, width, height, { mask = false, symmetry = null, previewMaxSide = 0, cacheId = null } = {}) {
  // During direct 3D painting, generate a smaller live preview at a controlled
  // cadence. Final commits/exports omit previewMaxSide and remain full resolution.
  const scale = previewMaxSide > 0 ? Math.min(1, previewMaxSide / Math.max(width, height)) : 1;
  const cw = Math.max(1, Math.round(width * scale));
  const ch = Math.max(1, Math.round(height * scale));
  const normalized = normalizePaintData(data);
  const axes = {
    x: Number.isFinite(symmetry?.x) ? symmetry.x : (Number.isFinite(normalized.symmetry?.x) ? normalized.symmetry.x : width / 2),
    y: Number.isFinite(symmetry?.y) ? symmetry.y : (Number.isFinite(normalized.symmetry?.y) ? normalized.symmetry.y : height / 2),
  };
  // Keep mixed drawing operations ordered. In particular, mask erasers must
  // be able to hide earlier art while later white brush/vector/image work can
  // reveal that area again.
  const operations = [];
  for (const layer of normalized.layers) {
    if (!layer.visible) continue;
    for (const operation of orderedPaintOperations(layer)) operations.push({ ...operation, layerId: layer.id });
  }
  const newCanvas = () => {
    const c = document.createElement('canvas');
    c.width = cw; c.height = ch;
    return c;
  };
  const output = newCanvas();
  const ctx = output.getContext('2d');
  const drawInto = (target, list) => {
    const t = target.getContext('2d');
    t.save();
    if (scale !== 1) t.scale(scale, scale);
    for (const operation of list) drawOperation(t, operation, mask, normalized, width, height, axes);
    t.restore();
  };

  if (!cacheId || operations.length < 2) {
    drawInto(output, operations);
    return output;
  }

  const global = `${width}x${height}@${scale}|${mask ? 1 : 0}|${axes.x},${axes.y}|${Object.keys(normalized.brushResources).length}`;
  const sigs = operations.map((operation) => operationSignature(operation, operation.layerId));
  const bake = operations.length - 1; // the newest operation stays live
  let entry = artworkCache.get(cacheId);
  if (entry) artworkCache.delete(cacheId); // re-inserted below, which keeps the Map in least-recently-used order
  let prefix = 0;
  if (entry && entry.global === global) {
    const limit = Math.min(entry.sigs.length, bake);
    while (prefix < limit && entry.sigs[prefix] === sigs[prefix]) prefix++;
  }
  assetsPending = false;
  if (entry && entry.global === global && prefix === entry.sigs.length) {
    // Same history so far: just add what is new.
    if (bake > prefix) drawInto(entry.canvas, operations.slice(prefix, bake));
  } else {
    // History changed (undo, an edited earlier object, a layer toggled...): rebuild once.
    entry = { global, canvas: entry?.canvas?.width === cw && entry?.canvas?.height === ch ? entry.canvas : newCanvas(), sigs: [] };
    const base = entry.canvas.getContext('2d');
    base.clearRect(0, 0, cw, ch);
    drawInto(entry.canvas, operations.slice(0, bake));
  }
  entry.sigs = sigs.slice(0, bake);
  if (!assetsPending) {
    artworkCache.set(cacheId, entry);
    // Bound memory: a 4096px texture's cache alone is 64 MB, so cap the total pixel count as well as the entry count.
    let pixels = 0;
    for (const e of artworkCache.values()) pixels += e.canvas.width * e.canvas.height;
    while (artworkCache.size > 1 && (artworkCache.size > MAX_CACHED_ARTWORKS || pixels > MAX_CACHED_PIXELS)) {
      const oldest = artworkCache.keys().next().value;
      const e = artworkCache.get(oldest);
      pixels -= e.canvas.width * e.canvas.height;
      artworkCache.delete(oldest);
    }
  }
  ctx.drawImage(entry.canvas, 0, 0);
  drawInto(output, operations.slice(bake));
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
  const common = `opacity="${Number(obj.opacity ?? 1)}" fill="${esc(obj.fill || 'none')}" stroke="${esc(obj.brush ? 'none' : (obj.stroke || 'none'))}" stroke-width="${Number(obj.strokeWidth ?? 2)}" stroke-linecap="round" stroke-linejoin="round"`;
  if (obj.type === 'image') return `<image href="${esc(obj.src)}" x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" opacity="${Number(obj.opacity ?? 1)}" transform="rotate(${Number(obj.rotation || 0)} ${obj.x + obj.w / 2} ${obj.y + obj.h / 2})"/>`;
  if (obj.type === 'rect') return `<rect x="${obj.x}" y="${obj.y}" width="${obj.w}" height="${obj.h}" ${common} transform="rotate(${Number(obj.rotation || 0)} ${obj.x + obj.w / 2} ${obj.y + obj.h / 2})"/>`;
  if (obj.type === 'ellipse') return `<ellipse cx="${obj.x + obj.w / 2}" cy="${obj.y + obj.h / 2}" rx="${Math.abs(obj.w / 2)}" ry="${Math.abs(obj.h / 2)}" ${common} transform="rotate(${Number(obj.rotation || 0)} ${obj.x + obj.w / 2} ${obj.y + obj.h / 2})"/>`;
  if (obj.type === 'text') return `<text x="${obj.x}" y="${obj.y + (obj.fontSize || 48)}" font-family="${esc(obj.fontFamily || 'sans-serif')}" font-size="${obj.fontSize || 48}" opacity="${Number(obj.opacity ?? 1)}" fill="${esc(obj.fill || 'none')}" stroke="${esc(obj.stroke || 'none')}" transform="rotate(${Number(obj.rotation || 0)} ${obj.x} ${obj.y})">${esc(obj.text)}</text>`;
  return `<path d="${pathD(obj.points, !!obj.closed)}" ${common} transform="rotate(${Number(obj.rotation || 0)} ${cx} ${cy})"/>`; 
}

export function artworkSvg(data, width, height, { symmetry = null } = {}) {
  const normalized = normalizePaintData(data);
  const axes = { x: Number.isFinite(symmetry?.x) ? symmetry.x : (Number.isFinite(normalized.symmetry?.x) ? normalized.symmetry.x : width / 2), y: Number.isFinite(symmetry?.y) ? symmetry.y : (Number.isFinite(normalized.symmetry?.y) ? normalized.symmetry.y : height / 2) };
  const layers = normalized.layers.map((layer) => {
    if (!layer.visible) return '';
    const operations = orderedPaintOperations(layer).map((operation) => {
      if (operation.kind === 'stroke') {
        const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
        drawStroke(canvas.getContext('2d'), operation.item, width, height, false, normalized.brushResources, axes);
        return `<image href="${canvas.toDataURL('image/png')}" x="0" y="0" width="${width}" height="${height}"/>`;
      }
      const obj = operation.item;
      const transforms = [[false, false]];
      if (obj.mirrorX) transforms.push([true, false]);
      if (obj.mirrorY) transforms.push([false, true]);
      if (obj.mirrorX && obj.mirrorY) transforms.push([true, true]);
      return transforms.map(([mx, my]) => {
        const transform = mx || my ? ` transform="${mx && my ? `translate(${axes.x * 2} ${axes.y * 2}) scale(-1 -1)` : mx ? `translate(${axes.x * 2} 0) scale(-1 1)` : `translate(0 ${axes.y * 2}) scale(1 -1)` }"` : '';
        const vector = objectSvg(obj);
        if (obj.type !== 'path' || !obj.brush) return `<g${transform}>${vector}</g>`;
        const raster = renderBrushPathRaster({ ...obj, mirrorX: false, mirrorY: false }, width, height, { brushResources: normalized.brushResources, symmetry: axes });
        const image = `<image href="${raster.toDataURL('image/png')}" x="0" y="0" width="${width}" height="${height}"/>`;
        // Keep the path fill editable in SVG and place its brush rendering as a
        // raster image in the same operation slot for visual fidelity.
        return `<g${transform}>${vector}${image}</g>`;
      }).join('');
    }).join('');
    return `<g id="layer-${layer.id}" opacity="1">${operations}</g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${layers}</svg>`;
}
