import { presetXmlOf } from './tips';

/** Where a preset gets its brush tip from. */
export type TipRef =
  | { kind: 'procedural'; shape: 'circle' | 'rect'; hardness: number }
  | { kind: 'image'; filename: string; colorAsMask: boolean; embedded?: Uint8Array };

/** The parts of a Krita paint-op preset this engine understands. */
export interface BrushPreset {
  id: string;
  name: string;
  /** Krita paintopid, e.g. "paintbrush", "colorsmudge". Only "paintbrush" is fully supported. */
  engine: string;
  /** Spacing between stamps as a fraction of the diameter. */
  spacing: number;
  /** Rotation in degrees. */
  angle: number;
  /** Random angle jitter, 0..1. */
  randomness: number;
  /** Probability that a stamp is placed, 0..1 (Krita "density"). */
  density: number;
  /** Height / width of the tip, 0..1 (ellipse ratio). */
  ratio: number;
  /** Maximum alpha a whole stroke can reach, 0..1. */
  opacity: number;
  /** Alpha added by each stamp, 0..1. */
  flow: number;
  /** Scale of an image tip (the brush's own "scale"). Procedural tips use 1: the slider is their diameter. */
  sizeScale: number;
  sizeFromPressure: boolean;
  tip: TipRef;
  /** Features present in the preset that this engine does not reproduce. */
  notes: string[];
}

const num = (s: string | null | undefined, fallback: number) => {
  const v = s == null ? NaN : Number(s);
  return Number.isFinite(v) ? v : fallback;
};

const cdataFor = (doc: Document, name: string): string | null => {
  for (const p of Array.from(doc.getElementsByTagName('param'))) {
    if (p.getAttribute('name') === name) return (p.textContent ?? '').trim();
  }
  return null;
};

/**
 * Some presets store binary values (e.g. a pattern's MD5) inside CDATA params. Control
 * characters are illegal in XML, so they are dropped first; brush settings are unaffected.
 */
function parseXml(text: string): Document {
  const clean = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
  const doc = new DOMParser().parseFromString(clean, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Preset XML is malformed');
  return doc;
}

/** Parse the preset XML inside a .kpp file. */
export function parseKpp(bytes: Uint8Array, fileName: string): BrushPreset {
  const xml = presetXmlOf(bytes);
  if (!xml) throw new Error(`${fileName}: no preset XML in the file`);
  const doc = parseXml(xml);
  const root = doc.documentElement;
  const notes: string[] = [];
  const engine = root.getAttribute('paintopid') ?? 'unknown';
  if (engine !== 'paintbrush') notes.push(`engine "${engine}" is not reproduced; the stamp tip is used instead`);

  // The brush tip definition is itself XML stored inside a param.
  const defText = cdataFor(doc, 'brush_definition');
  const defDoc = defText ? parseXml(defText.replace(/<!DOCTYPE[^>]*>/, '')) : null;
  const brushEl = defDoc?.getElementsByTagName('Brush')[0] ?? doc.getElementsByTagName('Brush')[0] ?? null;
  const maskEl = defDoc?.getElementsByTagName('MaskGenerator')[0] ?? doc.getElementsByTagName('MaskGenerator')[0] ?? null;
  const brushType = brushEl?.getAttribute('type') ?? 'auto_brush';

  let tip: TipRef;
  let sizeScale = 1;
  if (brushType === 'png_brush' || brushType === 'gbr_brush' || brushType === 'gih_brush') {
    const filename = brushEl?.getAttribute('filename') ?? '';
    const embeddedEl = [...(defDoc?.getElementsByTagName('resource') ?? []), ...doc.getElementsByTagName('resource')].find(
      (r) => r.getAttribute('filename') === filename
    );
    const embedded = embeddedEl?.textContent ? base64ToBytes(embeddedEl.textContent.trim()) : undefined;
    tip = { kind: 'image', filename, colorAsMask: brushEl?.getAttribute('ColorAsMask') !== '0', embedded };
    sizeScale = num(brushEl?.getAttribute('scale'), 1);
    if (!filename) notes.push('image brush without a filename');
  } else {
    const gen = maskEl?.getAttribute('id') ?? 'default';
    const shape = maskEl?.getAttribute('type') === 'rect' ? 'rect' : 'circle';
    // Krita's gaussian/soft masks fade towards the edge; "fade" is how much.
    const fade = num(maskEl?.getAttribute('hfade') ?? maskEl?.getAttribute('fade'), gen === 'default' ? 0 : 0.5);
    tip = { kind: 'procedural', shape, hardness: Math.min(1, Math.max(0, 1 - fade)) };
    // A procedural preset's saved diameter depends on the master size it was saved at, which
    // the file does not record reliably. The slider sets the diameter; this is only a reference.
    const savedDiameter = num(maskEl?.getAttribute('diameter'), 0);
    if (savedDiameter > 0) notes.push(`saved diameter ${savedDiameter.toFixed(1)}; the slider sets the size`);
  }

  const ratio = num(cdataFor(doc, 'RatioValue') ?? maskEl?.getAttribute('ratio'), 1);
  const sizeSensor = cdataFor(doc, 'SizeSensor') ?? '';
  const flow = num(cdataFor(doc, 'FlowValue'), 1);
  const opacity = num(cdataFor(doc, 'OpacityValue'), 1);
  if (cdataFor(doc, 'CompositeOp') && cdataFor(doc, 'CompositeOp') !== 'normal') {
    notes.push(`composite mode "${cdataFor(doc, 'CompositeOp')}" is not reproduced; normal is used`);
  }
  if (cdataFor(doc, 'EraserMode') === 'true') notes.push('eraser mode is applied through the tool, not the preset');
  if (sizeScale !== 1) notes.push(`image scale ×${sizeScale.toFixed(2)} applied`);

  return {
    id: fileName.replace(/\.kpp$/i, ''),
    name: root.getAttribute('name') ?? fileName,
    engine,
    spacing: Math.max(0.01, num(brushEl?.getAttribute('spacing'), 0.1)),
    angle: num(brushEl?.getAttribute('angle'), 0),
    randomness: Math.min(1, Math.max(0, num(brushEl?.getAttribute('randomness'), 0))),
    density: Math.min(1, Math.max(0, num(brushEl?.getAttribute('density'), 1))),
    ratio: Math.min(1, Math.max(0.05, ratio)),
    opacity: Math.min(1, Math.max(0, opacity)),
    flow: Math.min(1, Math.max(0, flow)),
    sizeScale: Math.min(8, Math.max(0.02, sizeScale)),
    sizeFromPressure: sizeSensor.includes('pressure'),
    tip,
    notes,
  };
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
