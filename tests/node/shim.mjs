import 'fake-indexeddb/auto';
// Minimal browser shims so the project's own modules run under Node.
import { createCanvas, ImageData as NImageData } from '@napi-rs/canvas';
import fs from 'node:fs';
import path from 'node:path';
globalThis.ImageData = NImageData;
const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), get length() { return mem.size; }, key: (i) => [...mem.keys()][i] };
Object.defineProperty(globalThis.localStorage, 'x', { value: 1 });
function mkCanvas() {
  const c = createCanvas(1, 1);
  c.toBlob = (cb, type = 'image/png') => cb(new Blob([c.toBuffer('image/png')], { type }));
  c.style = {};
  return c;
}
globalThis.document = { createElement: (t) => (t === 'canvas' ? mkCanvas() : { style: {}, addEventListener() {}, setAttribute() {} }), createElementNS: (_n, t) => (t === 'canvas' ? mkCanvas() : { style: {} }) };
globalThis.HTMLVideoElement = class {};
globalThis.HTMLCanvasElement = class {};
globalThis.HTMLImageElement = class {};
globalThis.self = globalThis;
globalThis.ProgressEvent ??= class ProgressEvent extends Event { constructor(t, o = {}) { super(t); Object.assign(this, o); } };
globalThis.createImageBitmap = async () => { const c = createCanvas(64, 64); const x = c.getContext('2d'); x.fillStyle = '#c86432'; x.fillRect(0, 0, 64, 64); x.fillStyle = '#3264c8'; x.fillRect(0, 0, 32, 32); c.close = () => {}; return c; };
export { mkCanvas };
export const vrmUrl = (name) => URL.createObjectURL(new Blob([fs.readFileSync(path.resolve(process.env.MODEL_DIR || '.', name))]));
// One VRM 0.x and one VRM 1.0 file, looked up in $MODEL_DIR (default: the current directory).
export const MODELS = { v0: process.env.VRM0 || 'Nero_Draco.vrm', v1: process.env.VRM1 || 'kangle__1_.vrm' };
// Image: decode() resolves once the blob behind `src` is read; behaves like a drawable with width/height.
import { Image as NImage } from '@napi-rs/canvas';
globalThis.Image = class extends NImage {
  set src(v) { if (typeof v === 'string' && v.startsWith('blob:')) this._p = fetch(v).then((r) => r.arrayBuffer()).then((b) => { super.src = Buffer.from(b); }); else super.src = v; }
  get src() { return super.src; }
  async decode() { await this._p; }
};
