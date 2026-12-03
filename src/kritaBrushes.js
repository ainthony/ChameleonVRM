/**
 * Brush preset interoperability.
 *
 * Krita's complete collection of paint operations is a Qt/C++ plug-in system;
 * its .kpp presets describe a selected engine rather than a portable brush
 * kernel. We therefore accept MyPaint .myb presets and MyPaint-engine .kpp
 * presets, translating the shared MyPaint controls into the GPU brush model.
 * Other .kpp paintops are identified and rejected with an actionable message.
 */
export const BUILTIN_BRUSHES = [
  { id: 'round-basic', name: 'Round · Basic', size: 18, opacity: 1, hardness: 0.9, spacing: 0.14, color: '#ff4d9d' },
  { id: 'round-soft', name: 'Round · Soft', size: 28, opacity: 0.35, hardness: 0.12, spacing: 0.12, color: '#ff4d9d' },
  { id: 'ink', name: 'Ink · Firm', size: 8, opacity: 1, hardness: 0.98, spacing: 0.08, color: '#20202a' },
  { id: 'pencil', name: 'Pencil · Grain', size: 5, opacity: 0.82, hardness: 0.72, spacing: 0.2, color: '#29252a' },
  { id: 'marker', name: 'Marker · Broad', size: 36, opacity: 0.45, hardness: 0.65, spacing: 0.1, color: '#ff4d9d' },
  { id: 'airbrush', name: 'Airbrush · Soft', size: 64, opacity: 0.1, hardness: 0.02, spacing: 0.06, color: '#ff4d9d' },
];

const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
function settingValue(root, ...keys) {
  for (const key of keys) {
    const value = root?.settings?.[key] ?? root?.[key];
    if (typeof value === 'number' || typeof value === 'string') return Number(value);
    if (Array.isArray(value)) return number(value[0], NaN);
    if (value && typeof value === 'object') return number(value.base_value ?? value.base ?? value.value, NaN);
  }
  return NaN;
}
function fromMyPaintSettings(root, name) {
  const radiusLog = settingValue(root, 'radius_logarithmic', 'radius');
  const radius = Number.isFinite(radiusLog) ? Math.pow(2, radiusLog) : 9;
  const opacity = settingValue(root, 'opaque', 'opacity');
  const hardness = settingValue(root, 'hardness');
  const spacing = settingValue(root, ' dabs_per_radius', 'dabs_per_radius', 'spacing');
  const base = BUILTIN_BRUSHES[0];
  return {
    ...base,
    id: `import-${crypto.randomUUID?.() || Date.now()}`,
    name: name || 'Imported MyPaint brush',
    size: Math.max(1, Math.min(256, radius)),
    opacity: Math.max(0, Math.min(1, Number.isFinite(opacity) ? opacity : base.opacity)),
    hardness: Math.max(0, Math.min(1, Number.isFinite(hardness) ? hardness : base.hardness)),
    spacing: Math.max(0.025, Math.min(1.5, Number.isFinite(spacing) ? 0.5 / Math.max(0.1, spacing) : base.spacing)),
    rawSettings: root?.settings ?? root,
    sourceEngine: 'MyPaint',
    sourceFormat: 'myb',
  };
}

function settingNumber(setting, fallback) {
  if (typeof setting === 'number') return setting;
  if (typeof setting === 'string') return Number.isFinite(Number(setting)) ? Number(setting) : fallback;
  if (Array.isArray(setting)) return Number.isFinite(Number(setting[0])) ? Number(setting[0]) : fallback;
  const value = setting?.base_value ?? setting?.base ?? setting?.value;
  return Number.isFinite(Number(value)) ? Number(value) : fallback;
}

function curvePoints(curve) {
  const points = curve?.points ?? curve?.curve ?? curve;
  if (!Array.isArray(points)) return [];
  return points.map((point) => Array.isArray(point)
    ? { x: Number(point[0]), y: Number(point[1]) }
    : { x: Number(point?.x), y: Number(point?.y) })
    .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
    .sort((a, b) => a.x - b.x);
}

function evaluateCurve(curve, input) {
  const points = curvePoints(curve);
  if (!points.length) return 0;
  if (points.length === 1) return points[0].y;
  const x = Math.max(points[0].x, Math.min(points.at(-1).x, input));
  let index = points.findIndex((point, i) => i < points.length - 1 && x <= points[i + 1].x);
  if (index < 0) index = points.length - 2;
  const a = points[index], b = points[index + 1];
  const t = (x - a.x) / Math.max(1e-9, b.x - a.x);
  const type = String(curve?.type || curve?.interpolation || 'linear').toLowerCase();
  if (type.includes('catmull') || type.includes('cubic')) {
    const p0 = points[Math.max(0, index - 1)], p3 = points[Math.min(points.length - 1, index + 2)];
    const t2 = t * t, t3 = t2 * t;
    return 0.5 * ((2*a.y) + (-p0.y+b.y)*t + (2*p0.y-5*a.y+4*b.y-p3.y)*t2 + (-p0.y+3*a.y-3*b.y+p3.y)*t3);
  }
  return a.y + (b.y - a.y) * t;
}

/** Evaluate the common libmypaint/MyPaint brush controls for one GPU dab.
 * This covers pressure/speed/tilt curves for radius, opacity, hardness and spacing;
 * the GPU renderer still owns stamp rasterization and custom tip sampling.
 */
export function evaluateBrushPreset(preset, inputs = {}) {
  const raw = preset?.rawSettings;
  if (!raw || typeof raw !== 'object') {
    return { size: Number(preset?.size || 18), opacity: Number(preset?.opacity ?? 1), hardness: Number(preset?.hardness ?? 0.8), spacing: Number(preset?.spacing ?? 0.14) };
  }
  const readSetting = (name, fallback) => {
    const setting = raw[name] ?? raw[name.toLowerCase()];
    if (!setting || typeof setting !== 'object') return settingNumber(setting, fallback);
    let result = settingNumber(setting, fallback);
    for (const [input, curve] of Object.entries(setting.inputs || {})) {
      const value = Number(inputs[input] ?? inputs[input.toLowerCase()] ?? 0);
      if (Number.isFinite(value)) result += evaluateCurve(curve, value);
    }
    return result;
  };
  const radiusLog = readSetting('radius_logarithmic', Math.log2(Number(preset.size || 18)));
  const opaque = readSetting('opaque', Number(preset.opacity ?? 1));
  const hardness = readSetting('hardness', Number(preset.hardness ?? 0.8));
  const dabsPerRadius = Math.max(0.1, readSetting('dabs_per_radius', 0.5 / Number(preset.spacing || 0.14)));
  return {
    size: Math.max(0.5, Math.min(512, 2 ** radiusLog)),
    opacity: Math.max(0, Math.min(1, opaque)),
    hardness: Math.max(0, Math.min(1, hardness)),
    spacing: Math.max(0.025, Math.min(1.5, 0.5 / dabsPerRadius)),
  };
}

async function decompressZlib(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser does not support compressed Krita preset metadata. Try importing a .myb MyPaint brush preset instead.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return await new Response(stream).text();
}

async function extractKppXml(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const signature = [137,80,78,71,13,10,26,10];
  if (!signature.every((v, i) => bytes[i] === v)) throw new Error('This .kpp file is not a valid PNG-based Krita preset.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;
    if (type === 'zTXt') {
      const chunk = bytes.subarray(dataStart, dataEnd);
      const zero = chunk.indexOf(0);
      if (zero > 0 && chunk[zero + 1] === 0) {
        try {
          const text = await decompressZlib(chunk.subarray(zero + 2));
          if (/<\/?(?:Preset|preset)\b/i.test(text)) return text;
        } catch { /* keep searching for the preset annotation */ }
      }
    }
    if (type === 'iTXt') {
      const chunk = bytes.subarray(dataStart, dataEnd);
      const zero = chunk.indexOf(0);
      if (zero > 0) {
        const keyword = new TextDecoder().decode(chunk.subarray(0, zero));
        if (keyword.toLowerCase().includes('preset')) {
          const rest = chunk.subarray(zero + 1);
          try {
            const text = await decompressZlib(rest.subarray(2));
            if (/<\/?(?:Preset|preset)\b/i.test(text)) return text;
          } catch { /* uncompressed iTXt may be handled below */ }
        }
      }
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  throw new Error('Could not find Krita brush preset metadata in this .kpp file.');
}

function paramText(element) {
  const direct = element.getAttribute('value') ?? element.textContent;
  if (String(direct ?? '').trim()) return String(direct).trim();
  // Krita often writes a self-closing <param/> followed by a sibling CDATA node.
  let sibling = element.nextSibling;
  while (sibling && sibling.nodeType === 3 && !sibling.textContent.trim()) sibling = sibling.nextSibling;
  return String(sibling?.textContent ?? '').trim();
}

function embeddedPngTip(xml) {
  // KPP resources may be embedded as base64 blobs in the preset XML. Only accept
  // a real PNG signature; don't mistake the 200px preset preview for a brush tip.
  const candidates = xml.match(/[A-Za-z0-9+/\r\n]{180,}={0,2}/g) || [];
  for (const raw of candidates) {
    const base64 = raw.replace(/\s/g, '');
    try {
      const binary = atob(base64);
      if (binary.length < 24) continue;
      const signature = [137, 80, 78, 71, 13, 10, 26, 10];
      if (signature.every((value, index) => binary.charCodeAt(index) === value)) {
        return `data:image/png;base64,${base64}`;
      }
    } catch { /* ignore non-base64 XML text */ }
  }
  return null;
}

async function detectTipMode(dataUrl) {
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(128, image.naturalWidth || 128);
  canvas.height = Math.min(128, image.naturalHeight || 128);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let hasTransparency = false;
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) { hasTransparency = true; break; }
  return hasTransparency ? 0 : 1; // alpha silhouette, or black-on-white grayscale tip
}

function parseKppXml(xml, fileName) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('The Krita preset contains invalid XML metadata.');
  const preset = doc.querySelector('Preset, preset');
  const paintop = (preset?.getAttribute('paintopid') || preset?.getAttribute('paintop') || preset?.querySelector('[name="paintop"]')?.getAttribute('value') || '').toLowerCase();
  const parameters = new Map();
  for (const el of doc.querySelectorAll('param[name], property[name]')) parameters.set(el.getAttribute('name').toLowerCase(), paramText(el));
  const get = (...keys) => {
    for (const key of keys) {
      const value = parameters.get(key.toLowerCase());
      if (value !== undefined && value !== '') return value;
    }
    return undefined;
  };
  const numberParam = (fallback, ...keys) => {
    const value = Number(get(...keys));
    return Number.isFinite(value) ? value : fallback;
  };
  const brushDefinition = get('brush_definition');
  let brushNode = null;
  if (brushDefinition?.includes('<Brush')) {
    try { brushNode = new DOMParser().parseFromString(brushDefinition, 'application/xml').querySelector('Brush, brush'); }
    catch { /* use general preset values */ }
  }
  const mask = brushNode?.querySelector('MaskGenerator, maskGenerator');
  const size = numberParam(number(mask?.getAttribute('diameter')) || 18, 'size', 'brush/size');
  const opacity = Math.max(0, Math.min(1, numberParam(1, 'opacity', 'opacityvalue')));
  const flow = Math.max(0, Math.min(1, numberParam(1, 'flow', 'flowvalue')));
  const hfade = Number(mask?.getAttribute('hfade'));
  const vfade = Number(mask?.getAttribute('vfade'));
  const hardness = Number.isFinite(hfade) && Number.isFinite(vfade)
    ? Math.max(0, Math.min(1, (hfade + vfade) * 0.5))
    : Math.max(0, Math.min(1, numberParam(0.8, 'hardness')));
  const brushSpacing = Number(brushNode?.getAttribute('spacing'));
  const spacing = Math.max(0.025, Math.min(2, Number.isFinite(brushSpacing) ? brushSpacing : numberParam(0.15, 'spacing')));
  const tipDataUrl = embeddedPngTip(xml);

  if (paintop.includes('mypaint')) {
    const settings = Object.fromEntries(parameters.entries());
    const mapped = fromMyPaintSettings({ settings }, fileName.replace(/\.kpp$/i, ''));
    return { ...mapped, id: `krita-${crypto.randomUUID?.() || Date.now()}`, sourceEngine: 'Krita MyPaint · GPU mapped', sourceFormat: 'kpp', tipDataUrl, tipMode: 0 };
  }
  if (['paintbrush', 'airbrush'].includes(paintop)) {
    const base = paintop === 'airbrush' ? BUILTIN_BRUSHES.find((brush) => brush.id === 'airbrush') : BUILTIN_BRUSHES[0];
    return {
      ...base,
      id: `krita-${crypto.randomUUID?.() || Date.now()}`,
      name: preset?.getAttribute('name') || fileName.replace(/\.kpp$/i, ''),
      size: Math.max(1, Math.min(256, size)),
      opacity: opacity * flow,
      hardness,
      spacing,
      sourceEngine: `Krita ${paintop} · GPU mapped`,
      sourceFormat: 'kpp',
      tipDataUrl,
      tipMode: 0,
      approximation: 'Brush-tip, size, opacity/flow, hardness and spacing are mapped. Krita-only sensors, blending modes, smudge and paintop-specific behaviour are not executed.'
    };
  }
  throw new Error(`This Krita preset uses the “${paintop || 'unknown'}” paint engine. The browser GPU engine currently maps Krita MyPaint, Paintbrush and Airbrush presets; specialized engines such as Color Smudge, Clone, Filter and Spray need their native engine implementation.`);
}

async function fileAsDataUrl(file) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read brush-tip image.'));
    reader.readAsDataURL(file);
  });
}

export async function loadBrushPreset(file) {
  const name = file.name || 'Imported brush';
  if (/\.(png|jpe?g|webp)$/i.test(name) || file.type.startsWith('image/')) {
    const tipDataUrl = await fileAsDataUrl(file);
    return { ...BUILTIN_BRUSHES[0], id: `image-tip-${crypto.randomUUID?.() || Date.now()}`, name: name.replace(/\.[^.]+$/, ''), sourceEngine: 'Custom image tip', sourceFormat: 'image', tipDataUrl, tipMode: await detectTipMode(tipDataUrl) };
  }
  if (/\.myb$/i.test(name)) {
    let parsed;
    try { parsed = JSON.parse(await file.text()); }
    catch { throw new Error('Could not parse this .myb brush. Please use a JSON MyPaint brush preset.'); }
    return fromMyPaintSettings(parsed, name.replace(/\.myb$/i, ''));
  }
  if (/\.kpp$/i.test(name)) {
    const preset = parseKppXml(await extractKppXml(file), name);
    if (preset.tipDataUrl) preset.tipMode = await detectTipMode(preset.tipDataUrl);
    return preset;
  }
  throw new Error('Choose a Krita .kpp preset, MyPaint .myb preset, or PNG/JPEG/WebP brush-tip image.');
}
