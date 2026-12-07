import * as THREE from 'three';
import earcut from 'earcut';
import type { GpuPainter } from './gl';
import type { Brush } from './brush';
import { Stroker } from './stroker';
import { flattenPath, type Vec2 } from '../vector/geom';
import type { PathObject, SceneObject, StrokeStyle, VectorDoc, VectorLayer } from '../vector/document';
import { linearFromHex } from './brush';

export type LayerKind = 'paint' | 'vector';

/** What a saved layer records besides its pixels. */
export type LayerMeta = { kind: LayerKind; name: string; visible: boolean; opacity: number; docLayerId?: number };

export interface Layer {
  id: number;
  name: string;
  kind: LayerKind;
  rt: THREE.WebGLRenderTarget;
  visible: boolean;
  opacity: number;
  /** For vector layers: the document layer this mirrors. */
  docLayerId?: number;
  /** Pixels of the layer before the first move, so moves shift the original and lose no edges. Cleared by painting. */
  moveBase?: Uint8Array | null;
}

interface Snapshot {
  layerId: number;
  rt: THREE.WebGLRenderTarget;
}

const UNDO_LIMIT = 5;
const VECTOR_SAMPLES = 4;

/** Brush for a stroke style at a given width in texels. Supplied by the studio (it owns the tips). */
export type BrushFor = (style: StrokeStyle, widthTexels: number) => Brush | null;
export type TipTexFor = (brush: Brush) => THREE.Texture;

/**
 * Paint state for one material: layers, a display target that is the base texture with
 * the layers composited over it, and the in-progress raster stroke. Vector layers mirror
 * a VectorDoc and are rendered from it. The material's map is the display target.
 */
export interface TargetOptions {
  /**
   * Leave the material alone (no map swap): the target is only a texture the host app reads. With no `base`,
   * `baseFill` is what the layers are composited over: transparent (an overlay), black or white (a mask).
   */
  detached?: boolean;
  base?: THREE.Texture | null;
  baseFill?: 'clear' | 'black' | 'white';
}

export class PaintTarget {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly display: THREE.WebGLRenderTarget;
  readonly layers: Layer[] = [];
  activeLayerId = -1;
  dirty = true;
  private readonly painter: GpuPainter;
  private readonly stroker: Stroker;
  private readonly rasterStroker: Stroker;
  private readonly baseTex: THREE.Texture;
  private readonly baseOwned: boolean;
  private readonly tint: THREE.Vector3;
  private readonly material: THREE.Material & { map: THREE.Texture | null };
  private readonly originalMap: THREE.Texture | null;
  private readonly originalColor: THREE.Color | null;
  private readonly detached: boolean;
  private readonly clearBase: boolean;
  private stroke: { layer: Layer; brush: Brush; tipTex: THREE.Texture } | null = null;
  /** Strokers for mirrored samples (symmetry), reused across strokers; `mirrorBegun` of them are in use. */
  private mirrors: Stroker[] = [];
  private mirrorBegun = 0;
  private mirrorSeed = 1;
  private undoStack: Snapshot[] = [];
  private nextLayerId = 1;

  constructor(painter: GpuPainter, material: THREE.Material, width: number, height: number, opts: TargetOptions = {}) {
    this.detached = !!opts.detached;
    this.clearBase = this.detached && !opts.base && (opts.baseFill ?? 'clear') === 'clear';
    this.painter = painter;
    this.material = material as THREE.Material & { map: THREE.Texture | null };
    this.id = material.uuid;
    this.width = width;
    this.height = height;
    this.display = painter.createTarget(width, height, true);
    this.stroker = new Stroker(width, height);
    this.rasterStroker = new Stroker(width, height);

    // Base: the material's own map (sRGB, sampled as linear), or white. Its colour multiplier
    // moves into the tint so the composite matches what the material showed.
    const m = material as THREE.Material & { map?: THREE.Texture | null; color?: THREE.Color };
    this.originalMap = m.map ?? null;
    this.originalColor = m.color ? m.color.clone() : null;
    this.tint = m.color ? new THREE.Vector3(m.color.r, m.color.g, m.color.b) : new THREE.Vector3(1, 1, 1);
    const picked = this.detached ? (opts.base ?? null) : (m.map ?? null);
    if (this.detached) this.tint.set(1, 1, 1);
    if (picked) {
      this.baseTex = picked;
      this.baseOwned = false;
    } else {
      const v = this.detached && opts.baseFill === 'black' ? 0 : 255;
      this.baseTex = new THREE.DataTexture(new Uint8Array([v, v, v, 255]), 1, 1);
      this.baseTex.needsUpdate = true;
      this.baseOwned = true;
    }
    if (!this.detached) {
      if (m.color) m.color.set(1, 1, 1);
      this.material.map = this.display.texture;
      this.material.needsUpdate = true;
    }
    this.addLayer('paint', 'Paint 1');
  }

  /** The stroke buffer is shared between targets (one stroke at a time), see GpuPainter.scratch. */
  private get strokeRT(): THREE.WebGLRenderTarget {
    return this.painter.scratch(this.width, this.height);
  }

  layerById(id: number): Layer | undefined {
    return this.layers.find((l) => l.id === id);
  }

  get activeLayer(): Layer | undefined {
    return this.layerById(this.activeLayerId);
  }

  addLayer(kind: LayerKind, name?: string, docLayerId?: number): Layer {
    const id = this.nextLayerId++;
    const rt = this.painter.createTarget(this.width, this.height, false, kind === 'vector' ? VECTOR_SAMPLES : 0);
    this.painter.clear(rt);
    const layer: Layer = {
      id,
      name: name ?? `${kind === 'paint' ? 'Paint' : 'Vector'} ${id}`,
      kind,
      rt,
      visible: true,
      opacity: 1,
      docLayerId,
    };
    if (kind === 'paint') {
      // above the active layer, like a paint program's stack
      const at = this.layers.findIndex((l) => l.id === this.activeLayerId);
      this.layers.splice(at < 0 ? this.layers.length : at + 1, 0, layer);
      this.activeLayerId = id;
    } else {
      this.layers.push(layer);
    }
    this.dirty = true;
    return layer;
  }

  removeLayer(id: number) {
    const i = this.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const [layer] = this.layers.splice(i, 1);
    layer.rt.dispose();
    this.undoStack = this.undoStack.filter((s) => {
      if (s.layerId !== id) return true;
      this.painter.release(s.rt);
      return false;
    });
    if (this.activeLayerId === id) this.activeLayerId = this.layers.find((l) => l.kind === 'paint')?.id ?? -1;
    this.dirty = true;
  }

  /** Paint strokes go to the active layer if it is a paint layer, else to the first paint layer (or a new one). */
  private paintLayer(): Layer {
    const active = this.activeLayer;
    if (active?.kind === 'paint') return active;
    const first = this.layers.find((l) => l.kind === 'paint');
    if (first) {
      this.activeLayerId = first.id;
      return first;
    }
    return this.addLayer('paint');
  }

  beginStroke(brush: Brush, seed: number, tipTex: THREE.Texture) {
    if (this.stroke) this.endStroke();
    const layer = this.paintLayer();
    this.pushUndo(layer);
    this.painter.clear(this.strokeRT);
    this.stroker.begin(seed);
    this.mirrorSeed = seed;
    this.mirrorBegun = 0;
    this.stroke = { layer, brush, tipTex };
  }

  /** The pointer left the surface: the next sample starts a new segment, no line is drawn across the gap. */
  breakStroke() {
    if (!this.stroke) return;
    this.stroker.end();
    for (let i = 0; i < this.mirrorBegun; i++) this.mirrors[i].end();
  }

  /**
   * Feed a UV sample of the current stroke. `mirrored` are the same sample reflected by the symmetry
   * settings; each gets its own stroker so no line is drawn between a point and its mirror.
   */
  sample(u: number, v: number, pressure: number, mirrored: readonly (readonly [number, number])[] = []) {
    if (!this.stroke) return;
    const brush = this.stroke.brush;
    this.stroker.sample(u, v, pressure, brush);
    for (let i = 0; i < mirrored.length; i++) {
      if (!this.mirrors[i]) this.mirrors[i] = new Stroker(this.width, this.height);
      if (i >= this.mirrorBegun) {
        this.mirrors[i].begin(this.mirrorSeed);
        this.mirrorBegun = i + 1;
      }
      this.mirrors[i].sample(mirrored[i][0], mirrored[i][1], pressure, brush);
    }
  }

  /** Stamps queued since the last call go to the stroke buffer now. Returns true if anything was drawn. */
  flushStroke(): boolean {
    if (!this.stroke) return false;
    let drew = false;
    const strokers = [this.stroker, ...this.mirrors.slice(0, this.mirrorBegun)];
    for (const s of strokers) {
      if (s.pending === 0) continue;
      const { data, count } = s.drain();
      this.painter.stamp(this.strokeRT, this.stroke.tipTex, data, count);
      drew = true;
    }
    if (drew) this.dirty = true;
    return drew;
  }

  get strokeActive(): boolean {
    return this.stroke !== null;
  }

  /** End the stroke: draw what is left, then bake the stroke into its layer. */
  endStroke() {
    if (!this.stroke) return;
    this.stroker.end();
    for (let i = 0; i < this.mirrorBegun; i++) this.mirrors[i].end();
    this.flushStroke();
    const { layer, brush } = this.stroke;
    this.painter.strokeOver(layer.rt, this.strokeRT.texture, brush.color, brush.opacity, brush.erase);
    layer.moveBase = null; // painted: the next move starts from the new pixels
    this.stroke = null;
    this.painter.clear(this.strokeRT);
    this.dirty = true;
  }

  private pushUndo(layer: Layer) {
    const rt = this.painter.acquire(this.width, this.height);
    this.painter.copy(layer.rt.texture, rt);
    this.undoStack.push({ layerId: layer.id, rt });
    while (this.undoStack.length > UNDO_LIMIT) {
      const old = this.undoStack.shift();
      if (old) this.painter.release(old.rt);
    }
  }

  /** The original texture's image (before any paint), or null when it is not drawable. */
  get baseImage(): CanvasImageSource | null {
    const img = this.baseTex.image as unknown;
    return img && typeof (img as CanvasImageSource & { width?: number }).width === 'number' && !('data' in (img as object)) ? (img as CanvasImageSource) : null;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** Undo the last raster stroke. Vector edits have their own history (see the studio). */
  undo(): boolean {
    if (this.stroke) this.endStroke();
    const snap = this.undoStack.pop();
    if (!snap) return false;
    const layer = this.layerById(snap.layerId);
    if (layer) {
      this.painter.copy(snap.rt.texture, layer.rt);
      this.dirty = true;
    }
    this.painter.release(snap.rt);
    return true;
  }

  /**
   * Re-render the vector layers from a document. Layers are matched by document id,
   * created or removed as needed, and ordered like the document. Skipped while a raster
   * stroke is in progress, because that stroke uses the shared buffer.
   */
  renderVector(doc: VectorDoc, brushFor: BrushFor, tipTexFor: TipTexFor): boolean {
    if (this.stroke) return false;
    for (const dl of doc.layers) {
      let layer = this.layers.find((l) => l.kind === 'vector' && l.docLayerId === dl.id);
      if (!layer) layer = this.addLayer('vector', dl.name, dl.id);
      layer.name = dl.name;
      layer.visible = dl.visible;
      layer.opacity = dl.opacity;
      this.renderVectorLayer(layer, dl, brushFor, tipTexFor);
    }
    for (const l of [...this.layers]) {
      if (l.kind === 'vector' && !doc.layers.some((d) => d.id === l.docLayerId)) this.removeLayer(l.id);
    }
    // keep vector layers in document order, in the slots they already occupy
    const slots: number[] = [];
    const vectors: Layer[] = [];
    this.layers.forEach((l, i) => {
      if (l.kind === 'vector') {
        slots.push(i);
        vectors.push(l);
      }
    });
    vectors.sort((a, b) => doc.layers.findIndex((d) => d.id === a.docLayerId) - doc.layers.findIndex((d) => d.id === b.docLayerId));
    slots.forEach((slot, k) => (this.layers[slot] = vectors[k]));
    this.dirty = true;
    return true;
  }

  private renderVectorLayer(layer: Layer, dl: VectorLayer, brushFor: BrushFor, tipTexFor: TipTexFor) {
    this.painter.clear(layer.rt);
    const visit = (objs: SceneObject[]) => {
      for (const o of objs) {
        if (!o.visible) continue;
        if (o.type === 'group') visit(o.children);
        else this.renderPath(layer, o, brushFor, tipTexFor);
      }
    };
    visit(dl.objects);
    layer.rt.texture.needsUpdate = true;
  }

  /**
   * Draw a path with its wrap copies. The texture is a tile on the model, so a path that
   * crosses u = 0/1 or v = 0/1 continues on the other edge: it is drawn again shifted by
   * one tile in that direction. Copies that do not reach the texture are skipped.
   */
  private renderPath(layer: Layer, path: PathObject, brushFor: BrushFor, tipTexFor: TipTexFor) {
    if (path.anchors.length < 2) return;
    const pts = flattenPath(path.anchors, path.closed, 0.002);
    if (pts.length < 2) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
    for (const dy of [-1, 0, 1]) {
      if (y1 + dy <= 0 || y0 + dy >= 1) continue;
      for (const dx of [-1, 0, 1]) {
        if (x1 + dx <= 0 || x0 + dx >= 1) continue;
        this.renderPathAt(layer, path, dx, dy, brushFor, tipTexFor);
      }
    }
  }

  private renderPathAt(layer: Layer, original: PathObject, dx: number, dy: number, brushFor: BrushFor, tipTexFor: TipTexFor) {
    const shift = (v: Vec2) => ({ x: v.x + dx, y: v.y + dy });
    const path: PathObject = dx === 0 && dy === 0
      ? original
      : {
          ...original,
          anchors: original.anchors.map((a) => ({ p: shift(a.p), in: a.in && shift(a.in), out: a.out && shift(a.out) })),
        };
    const W = this.width;
    const H = this.height;
    const pts: Vec2[] = flattenPath(path.anchors, path.closed, 0.002);

    // Fill: triangulate the outline. Open paths fill as if closed, as in Illustrator.
    if (path.fill && pts.length >= 3 && path.fill.opacity > 0) {
      const flat = new Array<number>(pts.length * 2);
      pts.forEach((p, i) => {
        flat[2 * i] = p.x * W;
        flat[2 * i + 1] = p.y * H;
      });
      const idx = earcut(flat);
      const tri = new Float32Array(idx.length * 2);
      for (let k = 0; k < idx.length; k++) {
        tri[2 * k] = flat[2 * idx[k]];
        tri[2 * k + 1] = flat[2 * idx[k] + 1];
      }
      const c = linearFromHex(path.fill.color);
      this.painter.fillTriangles(layer.rt, tri, c, path.fill.opacity);
    }

    // Stroke: the Krita brush (or the round brush) stamped along the outline.
    if (path.stroke && path.stroke.opacity > 0 && path.stroke.width > 0) {
      const brush = brushFor(path.stroke, path.stroke.width * W);
      if (!brush) return;
      const tipTex = tipTexFor(brush);
      const line = path.closed ? [...pts, pts[0]] : pts;
      this.painter.clear(this.strokeRT);
      this.rasterStroker.begin(path.id);
      // Image tips (Krita bristles, textures) need sparser dabs so their holes survive MAX combining;
      // the round tip keeps its spacing.
      const spaced = brush.tipKey.startsWith('img:') ? { ...brush, spacing: Math.max(brush.spacing, 0.25) } : brush;
      for (const p of line) this.rasterStroker.sample(p.x, p.y, 1, spaced);
      this.rasterStroker.end();
      const { data, count } = this.rasterStroker.drain();
      this.painter.stamp(this.strokeRT, tipTex, data, count, false);
      this.painter.strokeOver(layer.rt, this.strokeRT.texture, brush.color, brush.opacity, false);
      this.painter.clear(this.strokeRT);
    }
  }

  /** Recompose the display: base, then each visible layer, then the live raster stroke on its layer. */
  compose() {
    if (this.clearBase) this.painter.clear(this.display);
    else this.painter.drawBase(this.display, this.baseTex, this.tint);
    for (const layer of this.layers) {
      if (layer.visible && layer.opacity > 0) this.painter.over(this.display, layer.rt.texture, layer.opacity);
      if (this.stroke && layer === this.stroke.layer && layer.visible) {
        const { brush } = this.stroke;
        this.painter.strokeOver(this.display, this.strokeRT.texture, brush.color, brush.opacity, brush.erase);
      }
    }
    this.dirty = false;
  }

  /**
   * Replace all layers with saved ones, in order. `images[i]` is the pixels of paint layer i (sRGB), or null for
   * vector layers, which are redrawn from their documents.
   */
  restoreLayers(meta: LayerMeta[], images: (ImageBitmap | null)[]) {
    for (const l of this.layers.splice(0)) l.rt.dispose();
    for (const s of this.undoStack) this.painter.release(s.rt);
    this.undoStack = [];
    meta.forEach((m, i) => {
      const layer = this.addLayer(m.kind, m.name, m.docLayerId);
      layer.visible = m.visible;
      layer.opacity = m.opacity;
      const img = images[i];
      if (!img) return;
      const tex = new THREE.Texture(img);
      tex.flipY = false; // row 0 is v = 0 (image top), like the paint layers
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      this.painter.copy(tex, layer.rt);
      tex.dispose();
    });
    if (!this.layers.length) this.addLayer('paint', 'Paint 1');
    this.dirty = true;
  }

  /** A new paint layer holding an image, fitted and centred on the texture (paste or upload). */
  addImageLayer(src: CanvasImageSource & { width: number; height: number }, name: string): Layer {
    const layer = this.addLayer('paint', name);
    const c = document.createElement('canvas');
    c.width = this.width;
    c.height = this.height;
    const g = c.getContext('2d')!;
    const k = Math.min(this.width / src.width, this.height / src.height);
    const w = src.width * k, h = src.height * k;
    g.drawImage(src, (this.width - w) / 2, (this.height - h) / 2, w, h);
    const tex = new THREE.Texture(c);
    tex.flipY = false; // canvas row 0 is v = 0 (image top); the default would flip the image upside down
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this.painter.copy(tex, layer.rt);
    tex.dispose();
    this.dirty = true;
    return layer;
  }

  /** Move the active paint layer by whole texels from its pixels before the first move (pixels pushed
   *  off the texture are lost, but moving back restores them). */
  moveActive(dx: number, dy: number): boolean {
    const layer = this.activeLayer;
    if (!layer || layer.kind !== 'paint') return false;
    if (!layer.moveBase) layer.moveBase = this.painter.readSRGB(layer.rt.texture, this.width, this.height).slice();
    const c = document.createElement('canvas');
    c.width = this.width;
    c.height = this.height;
    const g = c.getContext('2d')!;
    g.putImageData(new ImageData(new Uint8ClampedArray(layer.moveBase.buffer as ArrayBuffer), this.width, this.height), Math.round(dx), Math.round(dy));
    const tex = new THREE.Texture(c);
    tex.flipY = false; // canvas row 0 is v = 0 (image top); the default would flip the image upside down
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    this.painter.clear(layer.rt);
    this.painter.copy(tex, layer.rt);
    tex.dispose();
    this.dirty = true;
    return true;
  }

  readback(): Uint8Array {
    return this.painter.readSRGB(this.display.texture, this.width, this.height);
  }

  private paintOnly: THREE.WebGLRenderTarget | null = null;

  /**
   * Only what was painted (all visible layers over transparent, no base texture), as 8-bit sRGB straight-alpha
   * RGBA in image order. This is the overlay a host application lays over its own copy of the texture.
   */
  readbackPaint(): Uint8Array {
    this.paintOnly ??= this.painter.createTarget(this.width, this.height, false);
    this.painter.clear(this.paintOnly);
    for (const layer of this.layers) {
      if (layer.visible && layer.opacity > 0) this.painter.over(this.paintOnly, layer.rt.texture, layer.opacity);
    }
    return this.painter.readSRGB(this.paintOnly.texture, this.width, this.height);
  }

  /** The composite read back at a smaller size (for previews). */
  readbackAt(width: number, height: number): Uint8Array {
    return this.painter.readSRGB(this.display.texture, width, height);
  }

  dispose() {
    if (this.stroke) this.endStroke();
    for (const l of this.layers) l.rt.dispose();
    for (const s of this.undoStack) this.painter.release(s.rt);
    this.undoStack = [];
    this.layers.length = 0;
    this.display.dispose();
    this.paintOnly?.dispose();
    if (this.baseOwned) this.baseTex.dispose();
    if (this.detached) return;
    this.material.map = this.originalMap;
    const colored = this.material as unknown as { color?: THREE.Color };
    if (this.originalColor && colored.color) colored.color.copy(this.originalColor);
    this.material.needsUpdate = true;
  }
}
