import { get, set } from 'idb-keyval';

const LIBRARY_KEY = 'chameleon-krita-brush-library-v1';
const STARTER_INSTALL_KEY = 'chameleon-krita-starter-pack-deevad-25-01-v3';
const STARTER_BUNDLE_PATH = 'resources/brushes/deevad-bundle_25.01.bundle';
const STARTER_SOURCE_ZIP = 'https://www.peppercarrot.com/extras/resources/deevad-bundle_25.01.zip';
const STARTER_SOURCE_SHA256 = '4c628a9418fcde63abacafdcb143881f2cbbf907275cb4f72335545841cf8173';
const MAX_PRESET_BYTES = 64 * 1024 * 1024;
const decoder = new TextDecoder();

const clamp = (value, min, max, fallback) => Number.isFinite(Number(value))
  ? Math.min(max, Math.max(min, Number(value))) : fallback;

function bytesToBase64(bytes) {
  let binary = '';
  const stride = 0x8000;
  for (let i = 0; i < bytes.length; i += stride) {
    binary += String.fromCharCode(...bytes.subarray(i, i + stride));
  }
  return btoa(binary);
}

function bytesToDataUrl(bytes, mime = 'application/octet-stream') {
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

async function inflateZlib(bytes, format = 'deflate') {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot decompress Krita preset metadata. Please use a current version of Chrome or Edge.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_PRESET_BYTES) {
        await reader.cancel();
        throw new Error('The decompressed Krita resource exceeds the 64 MB safety limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

function readZeroTerminated(bytes, offset) {
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) end++;
  return { value: decoder.decode(bytes.subarray(offset, end)), next: end + 1 };
}

/** Read Krita's PNG text annotations (normally the zTXt `preset` chunk). */
export async function extractKritaPresetXml(buffer) {
  const bytes = new Uint8Array(buffer);
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 8 || signature.some((v, i) => bytes[i] !== v)) {
    throw new Error('This .kpp file is not a valid PNG-based Krita preset.');
  }
  const view = new DataView(buffer);
  let offset = 8;
  const annotations = [];
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = decoder.decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (length > MAX_PRESET_BYTES || dataEnd + 4 > bytes.length) throw new Error('The Krita preset contains an invalid or oversized PNG chunk.');
    const chunk = bytes.subarray(dataStart, dataEnd);
    if (type === 'zTXt') {
      const key = readZeroTerminated(chunk, 0);
      if (key.next < chunk.length) {
        if (chunk[key.next] !== 0) throw new Error('Unsupported Krita preset zTXt compression method.');
        const text = await inflateZlib(chunk.subarray(key.next + 1));
        annotations.push([key.value, decoder.decode(text)]);
      }
    } else if (type === 'iTXt') {
      const key = readZeroTerminated(chunk, 0);
      let cursor = key.next;
      const compressed = chunk[cursor++] === 1;
      const method = chunk[cursor++];
      const language = readZeroTerminated(chunk, cursor); cursor = language.next;
      const translated = readZeroTerminated(chunk, cursor); cursor = translated.next;
      let text = chunk.subarray(cursor);
      if (compressed) {
        if (method !== 0) throw new Error('Unsupported Krita preset text compression method.');
        text = await inflateZlib(text);
      }
      annotations.push([key.value, decoder.decode(text)]);
    } else if (type === 'tEXt') {
      const key = readZeroTerminated(chunk, 0);
      annotations.push([key.value, decoder.decode(chunk.subarray(key.next))]);
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  const preset = annotations.find(([key, value]) => key.toLowerCase() === 'preset' && /<Preset\b/i.test(value));
  if (!preset) throw new Error('No Krita brush preset annotation was found in this .kpp file.');
  // Some genuine Krita KPP presets store binary MD5 bytes inside a CDATA
  // parameter (Texture/Pattern/PatternMD5). Those bytes can contain XML 1.0
  // forbidden control characters and cause DOMParser to reject the entire
  // preset. The raw .kpp remains preserved in originalFile; strip only the
  // forbidden XML code points from the metadata copy used by our renderer.
  return preset[1].replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

function parseTypedValue(param) {
  const value = param.textContent ?? '';
  const type = (param.getAttribute('type') || 'string').toLowerCase();
  if (type === 'bool' || type === 'boolean') return value.trim().toLowerCase() === 'true' || value.trim() === '1';
  if (['int', 'integer', 'double', 'float', 'uint', 'long'].includes(type)) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : value;
  }
  return value.trim();
}

function firstNumber(params, names, fallback) {
  for (const name of names) {
    const value = params.get(name);
    if (value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value))) return Number(value);
  }
  return fallback;
}

function boolParam(params, name, fallback = false) {
  const value = params.get(name);
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes'].includes(normalized)) return true;
  if (['false', '0', 'no'].includes(normalized)) return false;
  return fallback;
}

function sensorIds(value) {
  const text = String(value || '');
  const ids = [...text.matchAll(/(?:id|ChildSensor\s+id)\s*=\s*["']([^"']+)["']/gi)].map((match) => match[1].toLowerCase());
  return [...new Set(ids)];
}

function sensorHas(params, name, sensorId) {
  return sensorIds(params.get(name)).includes(sensorId);
}

function parseSensorCurve(params, name, sensorId = 'pressure') {
  const raw = String(params.get(name) || '');
  if (!raw || typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(raw, 'application/xml');
  if (doc.querySelector('parsererror')) return null;
  let sensor = null;
  const root = doc.documentElement;
  if ((root?.getAttribute('id') || '').toLowerCase() === sensorId) sensor = root;
  else sensor = [...doc.querySelectorAll('[id]')].find((node) => (node.getAttribute('id') || '').toLowerCase() === sensorId) || null;
  const curve = sensor?.querySelector(':scope > curve') || null;
  if (!curve) return null; // Krita omits the default linear curve.
  const points = curve.textContent.split(';').map((pair) => pair.trim()).filter(Boolean).map((pair) => pair.split(',').map(Number))
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y))
    .map(([x, y]) => [clamp(x, 0, 1, 0), clamp(y, 0, 1, 0)]).sort((a, b) => a[0] - b[0]);
  return points.length >= 2 ? points : null;
}

function dataUrlFromBase64(value, mime = 'image/png') {
  const clean = String(value || '').replace(/\s+/g, '').replace(/^data:[^,]+,/, '');
  if (!/^[a-z0-9+/]+=*$/i.test(clean) || clean.length < 16) return null;
  return `data:${mime};base64,${clean}`;
}

function collectEmbeddedImages(xmlDoc) {
  const found = [];
  for (const node of xmlDoc.querySelectorAll('resource, embedded-resource, embeddedResource')) {
    const filename = node.getAttribute('filename') || node.getAttribute('fileName') || node.getAttribute('name') || '';
    const type = node.getAttribute('type') || node.getAttribute('resource_type') || '';
    const dataNode = node.querySelector('data, content, bytes');
    const text = (dataNode?.textContent || node.textContent || '').trim();
    // Krita may embed native GBR/GIH binary brush-tip resources as base64
    // alongside raster images. Do not mislabel those binary resources as PNG;
    // the bundle dependency resolver decodes GBR/GIH with their real formats.
    if (!/\.(?:png|jpe?g)$/i.test(filename)) continue;
    const mime = /jpe?g/i.test(filename) ? 'image/jpeg' : 'image/png';
    const dataUrl = dataUrlFromBase64(text, mime);
    if (dataUrl) found.push({ filename, type, dataUrl });
  }
  return found;
}

function parseBrushDefinition(raw) {
  if (!raw || typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(raw, 'application/xml');
  if (doc.querySelector('parsererror')) return null;
  const root = doc.querySelector('Brush');
  if (!root) return null;
  const generator = root.querySelector('MaskGenerator');
  const numberAttr = (node, key, fallback) => {
    const value = Number(node?.getAttribute(key));
    return Number.isFinite(value) ? value : fallback;
  };
  return {
    type: root.getAttribute('type') || 'auto_brush',
    filename: root.getAttribute('filename') || root.getAttribute('fileName') || root.querySelector('filename')?.textContent?.trim() || '',
    spacing: numberAttr(root, 'spacing', 0.18),
    angle: numberAttr(root, 'angle', 0),
    useAutoSpacing: root.getAttribute('useAutoSpacing') === '1',
    autoSpacingCoeff: numberAttr(root, 'autoSpacingCoeff', 0.8),
    scale: numberAttr(root, 'scale', 1),
    colorAsMask: root.getAttribute('ColorAsMask') == null ? true : root.getAttribute('ColorAsMask') !== '0',
    text: root.getAttribute('text') || '',
    font: root.getAttribute('font') || '',
    generator: generator ? {
      type: generator.getAttribute('type') || 'circle',
      diameter: numberAttr(generator, 'diameter', 40),
      ratio: numberAttr(generator, 'ratio', 1),
      spikes: numberAttr(generator, 'spikes', 2),
      hfade: numberAttr(generator, 'hfade', 0),
      vfade: numberAttr(generator, 'vfade', 0),
      antialiasEdges: generator.getAttribute('antialiasEdges') !== '0',
    } : null,
  };
}

function runtimeFromKritaPreset(root, params, embeddedImages, externalResources = new Map()) {
  const engineId = root.getAttribute('paintopid') || params.get('paintop') || root.getAttribute('paintop') || 'unknown';
  const rawBrushDefinition = String(params.get('brush_definition') || '');
  const definition = parseBrushDefinition(rawBrushDefinition);
  const requiredName = definition?.filename || String(params.get('requiredBrushFile') || '').trim()
    || String(params.get('requiredBrushFilesList') || '').split(/[;,\s]+/).find(Boolean) || '';
  const referencedTip = requiredName
    ? embeddedImages.find((item) => item.filename.toLowerCase() === requiredName.toLowerCase() || item.filename.split(/[\\/]/).pop().toLowerCase() === requiredName.split(/[\\/]/).pop().toLowerCase())
    : null;
  const embeddedTip = embeddedImages.find((item) => /brush|tip/i.test(`${item.type} ${item.filename}`));
  const externalTipValue = requiredName
    ? externalResources.get(requiredName.toLowerCase()) || externalResources.get(requiredName.split(/[\\/]/).pop().toLowerCase())
    : null;
  const externalTip = typeof externalTipValue === 'string' ? { tipDataUrl: externalTipValue } : externalTipValue;
  const tipDataUrl = referencedTip?.dataUrl || embeddedTip?.dataUrl || externalTip?.tipDataUrl || null;
  const tipFrames = externalTip?.tipFrames || null;
  const generator = definition?.generator;
  const brushType = definition?.type || 'auto_brush';
  const isPixelEngine = ['paintbrush', 'pixel', 'pixelbrush'].includes(String(engineId).toLowerCase());
  const supportsAuto = brushType === 'auto_brush' && !!generator;
  const predefinedTypes = ['predefined', 'image', 'png_brush', 'gbr_brush', 'gih_brush', 'abr_brush'];
  const supportsPredefined = predefinedTypes.includes(brushType) && !!tipDataUrl;
  const engineSupported = isPixelEngine && (supportsAuto || supportsPredefined);
  const diameter = firstNumber(params, ['SizeValue', 'Size', 'Size/Value', 'brush_size'], generator?.diameter ?? 24);
  const opacity = firstNumber(params, ['OpacityValue', 'Opacity/Value'], 1);
  const flow = firstNumber(params, ['FlowValue', 'Flow/Value'], 1);
  const spacing = clamp(definition?.useAutoSpacing ? definition.autoSpacingCoeff : (definition?.spacing ?? firstNumber(params, ['Spacing', 'Brush/Spacing'], 0.18)), 0.03, 2, 0.18);
  const fade = generator ? (generator.hfade + generator.vfade) / 2 : 0;
  const explicitHardness = firstNumber(params, ['Brush/Hardness', 'Hardness', 'hardness'], NaN);
  const hardness = Number.isFinite(explicitHardness) ? clamp(explicitHardness, 0, 1, 0.8) : clamp(1 - fade, 0, 1, 0.8);
  const sizeSensorEnabled = boolParam(params, 'SizeUseCurve', false);
  const opacitySensorEnabled = boolParam(params, 'OpacityUseCurve', false);
  const flowSensorEnabled = boolParam(params, 'FlowUseCurve', false);
  const rotationSensorEnabled = boolParam(params, 'RotationUseCurve', false);
  const pressureSize = sizeSensorEnabled && (boolParam(params, 'PressureSize', false) || sensorHas(params, 'SizeSensor', 'pressure'));
  const pressureOpacity = opacitySensorEnabled && sensorHas(params, 'OpacitySensor', 'pressure');
  const pressureFlow = flowSensorEnabled && sensorHas(params, 'FlowSensor', 'pressure');
  const rotationMode = rotationSensorEnabled
    ? sensorHas(params, 'RotationSensor', 'drawingangle') ? 'drawingangle'
      : sensorHas(params, 'RotationSensor', 'tilt') ? 'tilt'
        : sensorHas(params, 'RotationSensor', 'pressure') ? 'pressure'
          : sensorHas(params, 'RotationSensor', 'rotation') ? 'twist' : 'fixed'
    : 'fixed';
  const preserveColor = !!tipDataUrl && (externalTip?.preserveColor || definition?.colorAsMask === false) && /gbr|gih|predefined|image/i.test(brushType);
  const compatibilityWarnings = [];
  if (boolParam(params, 'Texture/Pattern/Enabled', false)) compatibilityWarnings.push('Krita texture-pattern modulation is not reproduced yet.');
  if (boolParam(params, 'MaskingBrush/Enabled', false)) compatibilityWarnings.push('Krita dual/masking-brush behavior is not reproduced yet.');
  if (boolParam(params, 'PaintOpSettings/isAirbrushing', false)) compatibilityWarnings.push('Krita time-based airbrush buildup is approximated with dab flow.');
  if (firstNumber(params, ['ScatterValue'], 0) > 0) compatibilityWarnings.push('Scatter dynamics are not reproduced yet.');
  if (rotationMode === 'pressure') compatibilityWarnings.push('Pressure-driven rotation is not reproduced yet.');
  if (boolParam(params, 'SpacingUseCurve', false) && sensorHas(params, 'SpacingSensor', 'pressure')) compatibilityWarnings.push('Pressure-driven spacing is not reproduced yet.');
  return {
    engineId,
    renderer: 'krita-pixel-compatible',
    supported: engineSupported,
    compatibility: compatibilityWarnings.length ? 'partial' : 'pixel-brush-compatible',
    compatibilityWarnings,
    requiredTipFilename: requiredName,
    unsupportedReason: !isPixelEngine
      ? `Krita engine \"${engineId}\" is imported, but its renderer is not implemented yet.`
      : predefinedTypes.includes(brushType) && !tipDataUrl
        ? `This preset needs the external brush tip \"${requiredName || brushType}\". Import the matching brush resource or the complete Krita bundle.`
        : !engineSupported ? `Brush tip type \"${brushType}\" is not supported by the current renderer.` : '',
    tipType: supportsPredefined ? 'image' : generator?.type || 'circle',
    tipDataUrl,
    tipFrames,
    pipeMode: externalTip?.pipeMode || 'constant',
    firstFrameOnly: !!externalTip?.firstFrameOnly,
    preserveColor,
    colorAsMask: definition?.colorAsMask !== false,
    size: clamp(diameter * (definition?.scale ?? 1), 1, 512, 24),
    hardness,
    flow: clamp(flow, 0.01, 1, 1),
    opacity: clamp(opacity, 0.01, 1, 1),
    spacing,
    aspectRatio: clamp(generator?.ratio ?? 1, 0.1, 4, 1),
    spikes: clamp(generator?.spikes ?? 2, 2, 32, 2),
    angle: definition?.angle || 0,
    pressureSize,
    pressureOpacity,
    pressureFlow,
    rotationMode,
    pressureSizeCurve: pressureSize ? parseSensorCurve(params, 'SizeSensor') : null,
    pressureOpacityCurve: pressureOpacity ? parseSensorCurve(params, 'OpacitySensor') : null,
    pressureFlowCurve: pressureFlow ? parseSensorCurve(params, 'FlowSensor') : null,
  };
}

function parseMyPaintPreset(text) {
  const data = JSON.parse(text);
  const settings = data?.settings || data;
  const value = (key, fallback) => {
    const item = settings[key];
    if (Array.isArray(item)) return Number(item[0]) || fallback;
    if (item && typeof item === 'object' && 'base_value' in item) return Number(item.base_value) || fallback;
    return Number(item) || fallback;
  };
  const runtime = {
    engineId: 'mypaint', renderer: 'mypaint-basic-compatible', supported: true,
    tipType: 'circle', size: clamp(Math.pow(2, value('radius_logarithmic', 4)), 1, 512, 16),
    hardness: clamp(value('hardness', 0.8), 0, 1, 0.8),
    flow: clamp(value('opaque', 1), 0.01, 1, 1), opacity: 1,
    spacing: clamp(1 / Math.max(1, value('dabs_per_basic_radius', 2)), 0.03, 2, 0.2),
    aspectRatio: 1, angle: 0, pressureSize: true, pressureOpacity: true,
    tipDataUrl: null, unsupportedReason: '',
  };
  return { name: data?.parent_brush_name || data?.name || 'MyPaint brush', runtime, previewDataUrl: null };
}

function makeId() {
  return globalThis.crypto?.randomUUID?.() || `krita-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function fileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

function pngFromGbrBytes(bytes, filename = 'brush.gbr') {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20) throw new Error(`${filename} is too small to be a GIMP brush.`);
  const headerSize = view.getUint32(0, false);
  const version = view.getUint32(4, false);
  const width = view.getUint32(8, false);
  const height = view.getUint32(12, false);
  const channels = view.getUint32(16, false);
  const magic = version >= 2 && bytes.length >= 24 ? decoder.decode(bytes.subarray(20, 24)) : '';
  const validHeader = version === 1 ? headerSize >= 20 : version === 2 && headerSize >= 28 && magic === 'GIMP';
  if (!validHeader || !width || !height || width * height > 4_000_000 || ![1, 2, 4].includes(channels) || headerSize >= bytes.length) {
    throw new Error(`${filename} is not a supported GIMP brush tip (supported: GBR v1/v2, 1/2/4 channels).`);
  }
  const expected = width * height * channels;
  if (bytes.length - headerSize < expected) throw new Error(`${filename} has incomplete brush-tip pixels.`);
  const pixels = bytes.subarray(headerSize, headerSize + expected);
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d'); const image = ctx.createImageData(width, height);
  for (let i = 0, j = 0; i < pixels.length; i += channels, j += 4) {
    if (channels === 1) {
      image.data[j] = image.data[j + 1] = image.data[j + 2] = pixels[i];
      image.data[j + 3] = 255;
    } else if (channels === 2) {
      image.data[j] = image.data[j + 1] = image.data[j + 2] = pixels[i];
      image.data[j + 3] = pixels[i + 1];
    } else {
      image.data[j] = pixels[i]; image.data[j + 1] = pixels[i + 1]; image.data[j + 2] = pixels[i + 2]; image.data[j + 3] = pixels[i + 3];
    }
  }
  ctx.putImageData(image, 0, 0);
  return { dataUrl: canvas.toDataURL('image/png'), width, height, channels, version, consumed: headerSize + expected };
}

async function parseGbrBrush(file) {
  const parsed = pngFromGbrBytes(new Uint8Array(await file.arrayBuffer()), file.name);
  return parsed;
}

async function parseGihBrush(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const firstBreak = bytes.indexOf(10);
  const secondBreak = firstBreak >= 0 ? bytes.indexOf(10, firstBreak + 1) : -1;
  if (firstBreak < 0 || secondBreak < 0) throw new Error(`${file.name} does not contain a valid GIH header.`);
  const name = decoder.decode(bytes.subarray(0, firstBreak)).replace(/\r$/, '').trim() || file.name;
  const settings = decoder.decode(bytes.subarray(firstBreak + 1, secondBreak)).replace(/\r$/, '').trim();
  const cellCount = clamp(Number(settings.match(/(?:^|\s)ncells:(\d+)/i)?.[1] || 1), 1, 128, 1);
  const spacing = clamp(Number(settings.match(/(?:^|\s)step:(\d+)/i)?.[1] || 20) / 100, 0.03, 2, 0.2);
  const pipeMode = settings.match(/(?:^|\s)selection:(incremental|random|pressure|angle|constant)/i)?.[1]?.toLowerCase() || 'constant';
  let offset = secondBreak + 1;
  const frames = [];
  let preserveColor = false;
  for (let i = 0; i < cellCount && offset < bytes.length; i++) {
    const frame = pngFromGbrBytes(bytes.subarray(offset), `${file.name} cell ${i + 1}`);
    frames.push(frame.dataUrl);
    if (i === 0) preserveColor = frame.channels === 4;
    offset += frame.consumed;
  }
  if (!frames.length) throw new Error(`${file.name} contains no readable brush-tip cells.`);
  if (frames.length < cellCount) throw new Error(`${file.name} is incomplete: expected ${cellCount} brush-tip cells but found ${frames.length}.`);
  return { name, settings, frames, tipDataUrl: frames[0], width: 0, height: 0, spacing, pipeMode, preserveColor, firstFrameOnly: frames.length === 1 && cellCount > 1 };
}

async function readBundleEntries(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = Math.max(0, bytes.length - 65557); i <= bytes.length - 22; i++) {
    if (view.getUint32(i, true) === 0x06054b50) eocd = i;
  }
  if (eocd < 0) throw new Error('The Krita bundle is not a valid ZIP resource bundle.');
  const count = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  const entries = new Map();
  let totalUncompressed = 0;
  if (count > 2000) throw new Error('This Krita bundle contains too many resources to import safely.');
  let cursor = directoryOffset;
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) break;
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (flags & 1) continue;
    if (uncompressedSize > MAX_PRESET_BYTES || localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) continue;
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    if (dataStart + compressedSize > bytes.length) continue;
    let content;
    if (method === 0) content = compressed.slice();
    else if (method === 8) content = await inflateZlib(compressed, 'deflate-raw');
    else continue;
    totalUncompressed += content.byteLength;
    if (totalUncompressed > 128 * 1024 * 1024) throw new Error('This Krita bundle expands beyond the 128 MB safety limit.');
    entries.set(name, content);
  }
  return entries;
}

async function readKritaBundlePayload(file, depth = 0) {
  if (depth > 2) throw new Error('The selected ZIP contains too many nested archives.');
  const entries = await readBundleEntries(file);
  const hasPresets = [...entries.keys()].some((name) => /^paintoppresets\/.+\.kpp$/i.test(name));
  if (hasPresets) return { entries, file };
  const nestedBundle = [...entries.entries()].find(([name]) => /\.bundle$/i.test(name));
  if (nestedBundle) {
    const nestedName = nestedBundle[0].split('/').pop() || 'brush-pack.bundle';
    return readKritaBundlePayload(new File([nestedBundle[1]], nestedName, { type: 'application/zip' }), depth + 1);
  }
  throw new Error('No native Krita paintoppresets/*.kpp files or nested .bundle were found. Choose the original Deevad ZIP or a Krita .bundle file.');
}

async function parseKritaBundle(file) {
  const { entries } = await readKritaBundlePayload(file);
  const resourceFiles = [...entries.entries()].filter(([name]) => /^brushes\//i.test(name) && /\.(png|gbr|gih)$/i.test(name));
  const externalResources = new Map();
  const looseTips = [];
  for (const [path, bytes] of resourceFiles) {
    const name = path.split('/').pop();
    const resourceFile = new File([bytes], name, { type: name.toLowerCase().endsWith('.png') ? 'image/png' : 'application/octet-stream' });
    try {
      const parsed = await parseKritaBrushFile(resourceFile);
      externalResources.set(name.toLowerCase(), {
        tipDataUrl: parsed.runtime.tipDataUrl,
        tipFrames: parsed.runtime.tipFrames,
        pipeMode: parsed.runtime.pipeMode,
        firstFrameOnly: parsed.runtime.firstFrameOnly,
        preserveColor: parsed.runtime.preserveColor,
      });
      if (parsed.runtime.tipDataUrl) looseTips.push(parsed);
    } catch (error) {
      console.warn('[krita brushes] Skipping bundle brush resource:', path, error);
    }
  }
  const presetFiles = [...entries.entries()].filter(([name]) => /^paintoppresets\//i.test(name) && name.toLowerCase().endsWith('.kpp'));
  const result = [];
  const skippedPresets = [];
  for (const [path, bytes] of presetFiles) {
    const presetFile = new File([bytes], path.split('/').pop(), { type: 'image/png' });
    try {
      result.push(await parseKritaBrushFile(presetFile, { externalResources }));
    } catch (error) {
      skippedPresets.push({ path, reason: error?.message || String(error) });
      console.warn('[krita brushes] Skipping unreadable preset:', path, error);
    }
  }
  if (!result.length) throw new Error('No readable .kpp brush presets were found in this Krita bundle.');
  if (skippedPresets.length) console.info(`[krita brushes] imported ${result.length}/${presetFiles.length} native presets; skipped ${skippedPresets.length}.`);
  // Keep imported loose brush tips available too, even when a pack ships them as
  // resources that are not referenced by one of the included presets.
  const referenced = new Set(result.map((entry) => entry.runtime.tipDataUrl).filter(Boolean));
  result.push(...looseTips.filter((tip) => tip.runtime.tipDataUrl && !referenced.has(tip.runtime.tipDataUrl)));
  return result;
}

export async function parseKritaBrushFile(file, { externalResources = new Map() } = {}) {
  if (!(file instanceof Blob)) throw new Error('Choose a brush file to import.');
  if (file.size > MAX_PRESET_BYTES) throw new Error('Brush files larger than 64 MB are not supported.');
  const extension = String(file.name || '').split('.').pop().toLowerCase();
  if (extension === 'kpp') {
    const xml = await extractKritaPresetXml(await file.arrayBuffer());
    if (xml.length > 8 * 1024 * 1024) throw new Error('The preset metadata is too large to import safely.');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('The Krita preset XML is invalid.');
    // Krita resources from different releases have appeared with either
    // <Preset> or <preset>; XML tag names are case-sensitive.
    const root = doc.querySelector('Preset, preset');
    if (!root) throw new Error('The Krita preset metadata does not contain a Preset element.');
    const params = new Map([...root.querySelectorAll('param')].map((param) => [param.getAttribute('name'), parseTypedValue(param)]));
    const embeddedImages = collectEmbeddedImages(doc);
    const runtime = runtimeFromKritaPreset(root, params, embeddedImages, externalResources);
    const previewDataUrl = await fileDataUrl(file);
    return {
      id: makeId(), name: root.getAttribute('name') || file.name.replace(/\.kpp$/i, ''), format: 'Krita .kpp',
      engineId: runtime.engineId, runtime, previewDataUrl, originalFile: file,
      rawPresetXml: xml,
    };
  }
  if (extension === 'myb') {
    const parsed = parseMyPaintPreset(await file.text());
    return { id: makeId(), name: parsed.name || file.name.replace(/\.myb$/i, ''), format: 'MyPaint .myb', engineId: 'mypaint', runtime: parsed.runtime, previewDataUrl: null, originalFile: file };
  }
  if (extension === 'gbr') {
    const tip = await parseGbrBrush(file);
    return { id: makeId(), name: file.name.replace(/\.gbr$/i, '') || 'GIMP brush tip', format: 'GBR brush tip', engineId: 'external-tip', runtime: { engineId: 'external-tip', renderer: 'krita-pixel-compatible', supported: true, tipType: 'image', tipDataUrl: tip.dataUrl, size: Math.min(128, tip.width), hardness: 1, flow: 1, opacity: 1, spacing: 0.15, aspectRatio: tip.width / Math.max(1, tip.height), angle: 0, pressureSize: false, pressureOpacity: false, pressureFlow: false, rotationMode: 'fixed', preserveColor: tip.channels === 4, colorAsMask: tip.channels !== 4 }, previewDataUrl: tip.dataUrl, originalFile: file };
  }
  if (extension === 'gih') {
    const tip = await parseGihBrush(file);
    return { id: makeId(), name: tip.name || file.name.replace(/\.gih$/i, ''), format: 'GIH image hose', engineId: 'external-tip', runtime: { engineId: 'external-tip', renderer: 'krita-pixel-compatible', supported: true, tipType: 'image', tipDataUrl: tip.tipDataUrl, tipFrames: tip.frames, pipeMode: tip.pipeMode, size: 32, hardness: 1, flow: 1, opacity: 1, spacing: tip.spacing, aspectRatio: 1, angle: 0, pressureSize: false, pressureOpacity: false, pressureFlow: false, rotationMode: tip.pipeMode === 'angle' ? 'drawingangle' : 'fixed', preserveColor: tip.preserveColor, colorAsMask: !tip.preserveColor, firstFrameOnly: tip.firstFrameOnly }, previewDataUrl: tip.tipDataUrl, originalFile: file };
  }
  if (extension === 'png' || file.type === 'image/png') {
    const dataUrl = await fileDataUrl(file);
    const image = new Image(); image.src = dataUrl; await image.decode();
    return {
      id: makeId(), name: file.name.replace(/\.png$/i, '') || 'PNG brush tip', format: 'PNG brush tip', engineId: 'external-tip',
      runtime: { engineId: 'external-tip', renderer: 'krita-pixel-compatible', supported: true, tipType: 'image', tipDataUrl: dataUrl, size: 32, hardness: 1, flow: 1, opacity: 1, spacing: 0.15, aspectRatio: image.naturalWidth / Math.max(1, image.naturalHeight), angle: 0, pressureSize: true, pressureOpacity: false, colorAsMask: false },
      previewDataUrl: dataUrl, originalFile: file,
    };
  }
  throw new Error('Supported imports: Krita .kpp presets and .bundle packs, GIMP .gbr/.gih brush tips, PNG brush tips, and MyPaint .myb presets.');
}

export async function loadKritaBrushLibrary() {
  try {
    const entries = await get(LIBRARY_KEY);
    return Array.isArray(entries) ? entries : [];
  } catch (error) {
    console.warn('[krita brushes] Could not read brush library:', error);
    return [];
  }
}

export async function saveKritaBrushLibrary(entries) {
  await set(LIBRARY_KEY, entries);
}


// A curated starter set from David Revoy's CC0 Krita brush bundle (2025-01).
// The source .bundle remains the source of truth; this list only chooses which
// native .kpp presets are installed into ChameleonVRM's local brush library.
const STARTER_PRESET_PATTERNS = [
  /airbrush/i,
  /basic.*size.*fill|size.*fill.*area/i,
  /basic.*oval|oval.*basic/i,
  /basic.*size.*pressure|size.*pressure/i,
  /thin.*basic.*detail/i,
  /pencil.*h.*sketch|h.*sketch.*pencil/i,
  /mechanical.*pencil/i,
  /thin.*brush.*textured/i,
  /thin.*brush.*regular/i,
  /hard.*edge.*textured/i,
  /thin.*brush.*pointy|pointy.*brush/i,
  /bristle.*flat.*glazing/i,
  /bristle.*tilt.*model/i,
  /rough.*rake.*textured/i,
  /textured.*crease/i,
  /thick.*dry.*canvas/i,
  /chaotic.*irregular.*texture|textured.*chaotic/i,
  /canvas.*rub.*texture/i,
  /dry.*scratch.*texture/i,
  /splatters.*light/i,
  /big.*sponge/i,
  /random.*noise/i,
];

function starterPresetText(entry) {
  return `${entry.name || ''} ${entry.originalFile?.name || ''}`.toLowerCase();
}

function starterPresetRank(entry) {
  const text = starterPresetText(entry);
  let score = entry.runtime?.supported === true ? 100 : 0;
  if (/basic|airbrush|ink|thin|pencil|detail|line|soft|oval/i.test(text)) score += 30;
  if (/texture|sponge|scratch|splat|rake|bristle|dry/i.test(text)) score += 10;
  if (/smudge|clone|filter|deform|experiment|spray/i.test(text)) score -= 20;
  return score;
}

function chooseStarterPresets(entries) {
  const presets = entries.filter((entry) => entry.format === 'Krita .kpp');
  const selected = [];
  const used = new Set();
  for (const pattern of STARTER_PRESET_PATTERNS) {
    const match = presets.find((entry) => !used.has(entry) && pattern.test(starterPresetText(entry)));
    if (match) { selected.push(match); used.add(match); }
  }
  // Bundle revisions may rename a preset. Fill from the remaining native .kpp
  // files, preferring presets this browser renderer can use immediately.
  if (selected.length < 20) {
    const fallback = presets.filter((entry) => !used.has(entry)).sort((a, b) => starterPresetRank(b) - starterPresetRank(a));
    for (const entry of fallback) {
      selected.push(entry); used.add(entry);
      if (selected.length >= 22) break;
    }
  }
  return selected.slice(0, 22);
}

/**
 * Install a curated starter selection on first use. The full native bundle is
 * downloaded and checksum/license-verified during `npm run prepare-assets`,
 * then served locally at the Vite base path. User-imported brushes are kept.
 */
async function checkStarterBundleLicense(file) {
  const entries = await readKritaBundlePayload(file);
  const metaEntry = [...entries.entries.entries()].find(([name]) => /(^|\/)meta\.xml$/i.test(name));
  if (!metaEntry) throw new Error('The selected Krita bundle has no meta.xml license metadata.');
  const meta = decoder.decode(metaEntry[1]);
  if (!/CC[- ]?0/i.test(meta) || !/David\s+Revoy|Deevad/i.test(meta)) {
    throw new Error('This is not the verified CC0 David Revoy starter bundle. Choose the official Deevad 2025-01 ZIP.');
  }
  return entries;
}

async function buildStarterInstall(file, currentLibrary) {
  const extension = String(file?.name || '').split('.').pop().toLowerCase();
  if (!['zip', 'bundle'].includes(extension)) throw new Error('Choose the official starter ZIP or its extracted .bundle file.');
  if (file.size > 32 * 1024 * 1024) throw new Error('The starter archive exceeds the 32 MB safety limit.');
  // The author publishes a checksum for the downloadable ZIP. Verify it when
  // the outer ZIP is supplied; .bundle files are checked via embedded metadata.
  if (extension === 'zip') {
    if (!globalThis.crypto?.subtle) throw new Error('This browser cannot verify the starter ZIP checksum. Open ChameleonVRM on localhost or HTTPS.');
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const hex = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
    if (hex !== STARTER_SOURCE_SHA256) throw new Error('Starter ZIP checksum did not match David Revoy’s published SHA-256. The archive was not installed.');
  }
  await checkStarterBundleLicense(file);
  const parsed = await parseKritaBundle(file);
  const selected = chooseStarterPresets(parsed);
  if (selected.length < 20) throw new Error(`Only ${selected.length} native Krita presets could be read; at least 20 are required. No starter brushes were installed.`);
  const preserved = currentLibrary.filter((entry) => entry.sourcePack !== 'deevad-25.01');
  const installed = selected.map((entry, index) => ({
    ...entry,
    sourcePack: 'deevad-25.01',
    sourceAuthor: 'David Revoy (Deevad)',
    sourceLicense: 'CC0-1.0',
    sourceUrl: 'https://www.davidrevoy.com/article1060/krita-brushes-2025-01-bundle',
    starterIndex: index + 1,
    starterSet: 'ChameleonVRM Starter Brushes',
  }));
  const next = [...preserved, ...installed];
  await saveKritaBrushLibrary(next);
  await set(STARTER_INSTALL_KEY, { version: 'deevad-25.01-curated-22-v3', installedAt: Date.now(), count: installed.length, checksum: extension === 'zip' ? STARTER_SOURCE_SHA256 : 'bundle-metadata-verified' });
  return { library: next, installedCount: installed.length, alreadyInstalled: false, selected };
}

export async function installStarterKritaBrushesFromFile(file) {
  const library = await loadKritaBrushLibrary();
  return buildStarterInstall(file, library);
}

export async function ensureStarterKritaBrushes() {
  const library = await loadKritaBrushLibrary();
  const existingStarter = library.filter((entry) => entry.sourcePack === 'deevad-25.01');
  const marker = await get(STARTER_INSTALL_KEY);
  // A stale v1 marker or a partial earlier install must never suppress repair.
  if (marker?.version === 'deevad-25.01-curated-22-v2' && existingStarter.length >= 20) {
    return { library, installedCount: 0, alreadyInstalled: true };
  }
  if (existingStarter.length >= 20 && existingStarter.every((entry) => entry.runtime?.supported === true)) {
    await set(STARTER_INSTALL_KEY, { version: 'deevad-25.01-curated-22-v3', installedAt: Date.now(), count: existingStarter.length, repairedMarker: true });
    return { library, installedCount: 0, alreadyInstalled: true };
  }

  const bundleUrl = new URL(STARTER_BUNDLE_PATH, document.baseURI);
  const response = await fetch(bundleUrl, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Starter pack file is missing (HTTP ${response.status}). Download the official ZIP and use “Install Starter Brushes” below, or run npm run prepare-brushes.`);
  const blob = await response.blob();
  if (!blob.size) throw new Error('Starter pack file is empty. Download the official ZIP and use “Install Starter Brushes”.');
  const result = await buildStarterInstall(new File([blob], 'deevad-bundle_25.01.bundle', { type: 'application/zip' }), library);
  return result;
}

export async function addKritaBrushFiles(files) {
  const library = await loadKritaBrushLibrary();
  const added = [];
  for (const file of files) {
    const extension = String(file.name || '').split('.').pop().toLowerCase();
    const entries = ['bundle', 'zip'].includes(extension) ? await parseKritaBundle(file) : [await parseKritaBrushFile(file)];
    // Keep Krita's original files as the source of truth in IndexedDB. The parsed
    // runtime profiles are browser rendering adapters, not replacement presets.
    library.push(...entries);
    added.push(...entries);
  }
  await saveKritaBrushLibrary(library);
  return { library, added };
}

export async function removeKritaBrush(id) {
  const library = (await loadKritaBrushLibrary()).filter((entry) => entry.id !== id);
  await saveKritaBrushLibrary(library);
  return library;
}

export const BUILTIN_BRUSHES = [
  { id: 'builtin-hard-round', name: 'Hard Round', format: 'Built-in', runtime: { engineId: 'builtin-pixel', renderer: 'krita-pixel-compatible', supported: true, tipType: 'circle', size: 18, hardness: 1, flow: 1, opacity: 1, spacing: 0.12, aspectRatio: 1, angle: 0, pressureSize: true, pressureOpacity: false } },
  { id: 'builtin-soft-round', name: 'Soft Round', format: 'Built-in', runtime: { engineId: 'builtin-pixel', renderer: 'krita-pixel-compatible', supported: true, tipType: 'circle', size: 32, hardness: 0.18, flow: 0.75, opacity: 1, spacing: 0.1, aspectRatio: 1, angle: 0, pressureSize: true, pressureOpacity: false } },
  { id: 'builtin-airbrush', name: 'Airbrush', format: 'Built-in', runtime: { engineId: 'builtin-pixel', renderer: 'krita-pixel-compatible', supported: true, tipType: 'circle', size: 64, hardness: 0, flow: 0.2, opacity: 1, spacing: 0.08, aspectRatio: 1, angle: 0, pressureSize: true, pressureOpacity: true } },
];
