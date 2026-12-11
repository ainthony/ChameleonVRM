import { blendIndex } from './blend';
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
export type LayerMeta = {
  kind: LayerKind;
  name: string;
  visible: boolean;
  opacity: number;
  blend?: string;
  clip?: boolean;
  lock?: boolean;
  mask?: boolean;
  group?: number;
  docLayerId?: number;
};

/** A folder of layers. Opacity and blend apply to the folder as one picture; at 100% Normal it just groups. */
export interface LayerGroup {
  id: number;
  name: string;
  visible: boolean;
  opacity: number;
  blend?: string;
  collapsed?: boolean;
}

export interface Layer {
  id: number;
  name: string;
  kind: LayerKind;
  rt: THREE.WebGLRenderTarget;
  /** Layer mask: the layer only shows where the mask has alpha. Painting reveals, erasing hides. */
  mask?: THREE.WebGLRenderTarget;
  visible: boolean;
  opacity: number;
  /** How the layer mixes with what is below it (see blend.ts); 'normal' when unset. */
  blend?: string;
  /** Clipping layer: only shows where the layer below it (that is not itself clipped) has paint. */
  clip?: boolean;
  /** Alpha lock: strokes only recolour existing pixels, they never add or remove paint. */
  lockAlpha?: boolean;
  /** The folder this layer is in. */
  groupId?: number;
  /** For vector layers: the document layer this mirrors. */
  docLayerId?: number;
  /** Pixels of the layer before the first move, so moves shift the original and lose no edges. Cleared by painting. */
  moveBase?: Uint8Array | null;
}

type Entry = { layer: Layer; group?: undefined; members?: undefined } | { group: LayerGroup; members: Layer[]; layer?: undefined };

interface Snapshot {
  layerId: number;
  /** The snapshot is of the layer's mask, not its pixels. */
  mask?: boolean;
  rt: THREE.WebGLRenderTarget;
}

/** Undo steps kept per texture: as many as fit in this many bytes of snapshots (a 2048 px snapshot is 32 MB). */
const UNDO_BYTES = 480 * 1024 * 1024;
const UNDO_MIN = 5;
const UNDO_MAX = 60;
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
  private stroke: { layer: Layer; brush: Brush; tipTex: THREE.Texture; toMask: boolean } | null = null;
  /** Strokes, fills and moves go to the active layer's mask while this is on. */
  editingMask = false;
  /** Hide all paint to see the original texture (hold-to-compare). */
  compare = false;
  private redoStack: Snapshot[] = [];
  private maskRT: THREE.WebGLRenderTarget | null = null;
  private maskedRT: THREE.WebGLRenderTarget | null = null;
  /** Strokers for mirrored samples (symmetry), reused across strokers; `mirrorBegun` of them are in use. */
  private mirrors: Stroker[] = [];
  private mirrorBegun = 0;
  /** Strokers for the copy of a stroke on the far side of a UV seam, by seam edge. */
  private seamStrokers = new Map<number, Stroker>();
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
    layer.mask?.dispose();
    for (const key of ['undoStack', 'redoStack'] as const) {
      this[key] = this[key].filter((s) => {
        if (s.layerId !== id) return true;
        this.painter.release(s.rt);
        return false;
      });
    }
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
    const toMask = this.editingMask && !!layer.mask;
    this.pushUndo(layer, toMask);
    this.painter.clear(this.strokeRT);
    this.stroker.begin(seed);
    this.mirrorSeed = seed;
    this.mirrorBegun = 0;
    this.seamStrokers.clear();
    this.stroke = { layer, brush, tipTex, toMask };
  }

  /** The pointer left the surface: the next sample starts a new segment, no line is drawn across the gap. */
  breakStroke() {
    if (!this.stroke) return;
    this.stroker.end();
    for (const s of this.seamStrokers.values()) s.end();
    for (let i = 0; i < this.mirrorBegun; i++) this.mirrors[i].end();
  }

  /**
   * Feed a UV sample of the current stroke. `mirrored` are the same sample reflected by the symmetry
   * settings; each gets its own stroker so no line is drawn between a point and its mirror.
   */
  /** Half the widest stamp, in UV units: how far from a seam a stroke can still reach across it. */
  brushRadiusUv(): number {
    const b = this.stroke?.brush;
    return b ? (this.stroker.diameter(1, b) / 2 / Math.min(this.width, this.height)) * 1.05 : 0;
  }

  /** Island ids per texel (see uvIslandMap) so strokes can be kept inside the island they started in. */
  private islands: { data: Uint8Array; size: number; tex: THREE.DataTexture } | null = null;
  clipIslands = true;
  /** Stylus rotation for brushes that follow it (see Stroker.twist). */
  twist = 0;

  setIslandMap(data: Uint8Array | null, size: number) {
    this.islands?.tex.dispose();
    if (!data) {
      this.islands = null;
      return;
    }
    const tex = new THREE.DataTexture(data, size, size, THREE.RedFormat, THREE.UnsignedByteType);
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    this.islands = { data, size, tex };
  }

  private islandAt(u: number, v: number): number {
    const m = this.islands;
    if (!m || !this.clipIslands) return 0;
    const x = Math.min(m.size - 1, Math.max(0, Math.floor(u * m.size)));
    const y = Math.min(m.size - 1, Math.max(0, Math.floor(v * m.size)));
    return m.data[y * m.size + x];
  }

  /** Stamp what a stroker has queued, clipped to its island. */
  private stampOne(s: Stroker, tipTex: THREE.Texture): boolean {
    if (s.pending === 0) return false;
    const { data, count } = s.drain();
    const clip = this.islands && this.clipIslands ? { mask: this.islands.tex, island: s.island } : null;
    this.painter.stamp(this.strokeRT, tipTex, data, count, false, clip);
    this.dirty = true;
    return true;
  }

  /** Feed a sample to a stroker; stamps already queued for another island are drawn first. */
  private feed(s: Stroker, u: number, v: number, pressure: number, brush: Brush) {
    const id = this.islandAt(u, v);
    if (id !== s.island) {
      if (this.stroke) this.stampOne(s, this.stroke.tipTex);
      s.island = id;
    }
    s.twist = this.twist;
    s.sample(u, v, pressure, brush);
  }

  sample(u: number, v: number, pressure: number, mirrored: readonly (readonly [number, number])[] = [], seamCopies: readonly { key: number; u: number; v: number }[] = []) {
    if (!this.stroke) return;
    const brush = this.stroke.brush;
    this.feed(this.stroker, u, v, pressure, brush);
    // the same stamp seen from the other side of any seam it reaches; a seam it no longer reaches ends that copy
    const now = new Set<number>();
    for (const c of seamCopies) {
      now.add(c.key);
      let s = this.seamStrokers.get(c.key);
      if (!s) {
        s = new Stroker(this.width, this.height);
        s.begin(this.mirrorSeed);
        this.seamStrokers.set(c.key, s);
      }
      this.feed(s, c.u, c.v, pressure, brush);
    }
    for (const [k, s] of this.seamStrokers) if (!now.has(k)) s.end();
    for (let i = 0; i < mirrored.length; i++) {
      if (!this.mirrors[i]) this.mirrors[i] = new Stroker(this.width, this.height);
      if (i >= this.mirrorBegun) {
        this.mirrors[i].begin(this.mirrorSeed);
        this.mirrorBegun = i + 1;
      }
      this.feed(this.mirrors[i], mirrored[i][0], mirrored[i][1], pressure, brush);
    }
  }

  /** Stamps queued since the last call go to the stroke buffer now. Returns true if anything was drawn. */
  flushStroke(): boolean {
    if (!this.stroke) return false;
    let drew = false;
    const strokers = [this.stroker, ...this.mirrors.slice(0, this.mirrorBegun), ...this.seamStrokers.values()];
    for (const s of strokers) {
      if (this.stampOne(s, this.stroke.tipTex)) drew = true;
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
    for (const sk of this.seamStrokers.values()) sk.end();
    this.flushStroke();
    const { layer, brush, toMask } = this.stroke;
    if (toMask) this.painter.strokeOver(layer.mask!, this.strokeRT.texture, brush.color, brush.opacity, brush.erase, false);
    else this.painter.strokeOver(layer.rt, this.strokeRT.texture, brush.color, brush.opacity, brush.erase, !!layer.lockAlpha);
    layer.moveBase = null; // painted: the next move starts from the new pixels
    this.stroke = null;
    this.painter.clear(this.strokeRT);
    this.dirty = true;
  }

  private pushUndo(layer: Layer, mask = false) {
    const src = mask && layer.mask ? layer.mask : layer.rt;
    const rt = this.painter.acquire(this.width, this.height);
    this.painter.copy(src.texture, rt);
    this.undoStack.push({ layerId: layer.id, rt, mask });
    for (const r of this.redoStack) this.painter.release(r.rt); // a new edit ends the redo line
    this.redoStack = [];
    const limit = Math.max(UNDO_MIN, Math.min(UNDO_MAX, Math.floor(UNDO_BYTES / (this.width * this.height * 8))));
    while (this.undoStack.length > limit) {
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

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get redoDepth(): number {
    return this.redoStack.length;
  }

  get undoDepth(): number {
    return this.undoStack.length;
  }

  /** Swap a snapshot with what the layer (or its mask) holds now; returns the snapshot of the current state. */
  private swapSnapshot(snap: Snapshot): Snapshot | null {
    const layer = this.layerById(snap.layerId);
    const dst = layer && (snap.mask ? layer.mask : layer.rt);
    if (!layer || !dst) {
      this.painter.release(snap.rt);
      return null;
    }
    const now = this.painter.acquire(this.width, this.height);
    this.painter.copy(dst.texture, now);
    this.painter.copy(snap.rt.texture, dst);
    this.painter.release(snap.rt);
    this.dirty = true;
    return { layerId: snap.layerId, mask: snap.mask, rt: now };
  }

  /** Undo the last raster stroke. Vector edits have their own history (see the studio). */
  undo(): boolean {
    if (this.stroke) this.endStroke();
    const snap = this.undoStack.pop();
    if (!snap) return false;
    const redo = this.swapSnapshot(snap);
    if (redo) this.redoStack.push(redo);
    return true;
  }

  redo(): boolean {
    if (this.stroke) this.endStroke();
    const snap = this.redoStack.pop();
    if (!snap) return false;
    const undo = this.swapSnapshot(snap);
    if (undo) this.undoStack.push(undo);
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
    this.stackLayers(this.display, true);
    this.dirty = false;
  }

  private flatRT: THREE.WebGLRenderTarget | null = null;
  private blendRT: THREE.WebGLRenderTarget | null = null;
  private liveRT: THREE.WebGLRenderTarget | null = null;
  groups: LayerGroup[] = [];
  private nextGroupId = 1;
  private clipRT: THREE.WebGLRenderTarget | null = null;
  private groupRT: THREE.WebGLRenderTarget | null = null;

  /** The app's own copy of the texture, so blend modes can see what is under the paint (host mode). */
  backdrop: (() => CanvasImageSource | null) | null = null;
  private backTex: THREE.Texture | null = null;
  private backImage: unknown = null;

  private backdropTexture(): THREE.Texture | null {
    if (!this.clearBase) return this.baseTex;
    const img = this.backdrop?.() ?? null;
    if (!img) return null;
    if (img !== this.backImage) {
      this.backTex?.dispose();
      const tex = new THREE.Texture(img as unknown as HTMLImageElement);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      this.backTex = tex;
      this.backImage = img;
    }
    return this.backTex;
  }

  /**
   * Lay the visible layers over `dst`, bottom to top. A layer with a blend mode is mixed with everything below it
   * (the texture under the paint included) and laid over as that result, so the overlay a host draws on top of its
   * texture looks the same as the blend. `live` also draws the stroke being made on its layer.
   */
  private stackLayers(dst: THREE.WebGLRenderTarget, live: boolean) {
    if (this.compare) return; // the original texture alone
    const p = this.painter;
    const blended = (m?: string) => !!m && m !== 'normal';
    const needFlat =
      this.layers.some((l) => l.visible && l.opacity > 0 && blended(l.blend)) ||
      this.groups.some((g) => g.visible && g.opacity > 0 && blended(g.blend));
    let flat: THREE.WebGLRenderTarget | null = null;
    if (needFlat) {
      flat = this.flatRT ??= p.createTarget(this.width, this.height, false);
      const back = this.backdropTexture();
      if (back) p.drawBase(flat, back, this.tint);
      else p.clear(flat);
    }
    this.stackItems(this.entries(this.layers), dst, flat, live);
  }

  /** Bottom-to-top draw order: a folder takes the place of its lowest layer and brings the others along. */
  private entries(layers: Layer[], flatList = false): Entry[] {
    const out: Entry[] = [];
    if (flatList) return layers.map((layer) => ({ layer })); // the inside of a folder
    const seen = new Set<number>();
    for (const l of layers) {
      const g = l.groupId === undefined ? undefined : this.groups.find((x) => x.id === l.groupId);
      if (!g) out.push({ layer: l });
      else if (!seen.has(g.id)) {
        seen.add(g.id);
        out.push({ group: g, members: layers.filter((m) => m.groupId === g.id) });
      }
    }
    return out;
  }

  private stackItems(items: Entry[], dst: THREE.WebGLRenderTarget, flat: THREE.WebGLRenderTarget | null, live: boolean) {
    const p = this.painter;
    const blended = (m?: string) => !!m && m !== 'normal';
    const lay = (tex: THREE.Texture, opacity: number) => {
      p.over(dst, tex, opacity);
      if (flat && flat !== dst) p.over(flat, tex, opacity);
    };
    let shape: THREE.Texture | null = null; // what a clipping layer is cut to: the last layer that is not clipped
    let shapeHidden = false;
    for (const e of items) {
      if (e.group) {
        const g = e.group;
        shape = null;
        shapeHidden = false;
        if (!g.visible || g.opacity <= 0) continue;
        const members = this.entries(e.members, true);
        if (g.opacity >= 1 && !blended(g.blend)) {
          this.stackItems(members, dst, flat, live); // a plain folder: its layers join the stack as they are
          continue;
        }
        // the folder is drawn on its own, then laid over as one picture
        const gr = (this.groupRT ??= p.createTarget(this.width, this.height, false));
        p.clear(gr);
        this.stackItems(members, gr, gr, live);
        if (flat && blended(g.blend)) {
          this.blendRT ??= p.createTarget(this.width, this.height, false);
          p.blend(this.blendRT, gr.texture, flat.texture, g.opacity, blendIndex(g.blend));
          lay(this.blendRT.texture, 1);
        } else lay(gr.texture, g.opacity);
        continue;
      }
      const layer = e.layer;
      const clipped = !!layer.clip && !shapeHidden && shape !== null;
      const visible = layer.visible && layer.opacity > 0;
      if (layer.clip && shapeHidden) continue; // the layer it is clipped to is hidden
      if (!visible) {
        if (!layer.clip) {
          shape = null;
          shapeHidden = true;
        }
        continue;
      }
      const isLive = live && !!this.stroke && layer === this.stroke.layer;
      const liveMask = isLive && this.stroke!.toMask; // the stroke is going into the layer's mask, not its pixels
      const isBlended = !!flat && blended(layer.blend);
      const locked = !!layer.lockAlpha && layer.kind === 'paint';
      let src = layer.rt.texture;
      const bakeLive = isLive && !liveMask && (isBlended || locked || clipped);
      if (bakeLive) {
        // the stroke is part of the layer while it is blended, locked or clipped, so it already looks like the result
        this.liveRT ??= p.createTarget(this.width, this.height, false);
        p.copy(layer.rt.texture, this.liveRT);
        const { brush } = this.stroke!;
        p.strokeOver(this.liveRT, this.strokeRT.texture, brush.color, brush.opacity, brush.erase, locked);
        src = this.liveRT.texture;
      }
      if (layer.mask) {
        let maskTex = layer.mask.texture;
        if (liveMask) {
          this.maskRT ??= p.createTarget(this.width, this.height, false);
          const { brush } = this.stroke!;
          p.copy(layer.mask.texture, this.maskRT);
          p.strokeOver(this.maskRT, this.strokeRT.texture, brush.color, brush.opacity, brush.erase, false);
          maskTex = this.maskRT.texture;
        }
        this.maskedRT ??= p.createTarget(this.width, this.height, false);
        p.clipTo(this.maskedRT, src, maskTex);
        src = this.maskedRT.texture;
      }
      if (!layer.clip) {
        shape = src;
        shapeHidden = false;
      } else if (clipped) {
        this.clipRT ??= p.createTarget(this.width, this.height, false);
        p.clipTo(this.clipRT, src, shape!);
        src = this.clipRT.texture;
      }
      if (isBlended) {
        this.blendRT ??= p.createTarget(this.width, this.height, false);
        p.blend(this.blendRT, src, flat!.texture, layer.opacity, blendIndex(layer.blend));
        lay(this.blendRT.texture, 1);
        continue;
      }
      lay(src, layer.opacity);
      if (isLive && !bakeLive && !liveMask) {
        const { brush } = this.stroke!;
        p.strokeOver(dst, this.strokeRT.texture, brush.color, brush.opacity, brush.erase);
        if (flat && flat !== dst) p.strokeOver(flat, this.strokeRT.texture, brush.color, brush.opacity, brush.erase);
      }
    }
  }

  // ---- layer masks ------------------------------------------------------------

  /** Give a paint layer a mask (all revealed) and start editing it. */
  addMask(layerId: number): boolean {
    const l = this.layerById(layerId);
    if (!l || l.kind !== 'paint' || l.mask) return false;
    l.mask = this.painter.createTarget(this.width, this.height, false);
    this.painter.clearTo(l.mask, 1, 1, 1, 1);
    this.activeLayerId = l.id;
    this.editingMask = true;
    this.dirty = true;
    return true;
  }

  removeMask(layerId: number) {
    const l = this.layerById(layerId);
    if (!l?.mask) return;
    l.mask.dispose();
    l.mask = undefined;
    for (const key of ['undoStack', 'redoStack'] as const) {
      this[key] = this[key].filter((s) => {
        if (!(s.layerId === layerId && s.mask)) return true;
        this.painter.release(s.rt);
        return false;
      });
    }
    if (this.activeLayerId === layerId) this.editingMask = false;
    this.dirty = true;
  }

  /** Whether strokes now go to this layer's mask. */
  isEditingMask(layerId: number): boolean {
    return this.editingMask && this.activeLayerId === layerId && !!this.layerById(layerId)?.mask;
  }

  /** The layer's mask as 8-bit alpha rows (v = 0 first), or null. Used to save it. */
  readMask(layer: Layer): Uint8Array | null {
    return layer.mask ? this.painter.readSRGB(layer.mask.texture, this.width, this.height) : null;
  }

  // ---- fill and eyedropper -----------------------------------------------------

  /** Everything visible (the original texture and every layer) as 8-bit sRGB rows. */
  private readVisible(): Uint8Array {
    const p = this.painter;
    const flat = (this.flatRT ??= p.createTarget(this.width, this.height, false));
    const back = this.backdropTexture();
    if (back) p.drawBase(flat, back, this.tint);
    else p.clear(flat);
    if (!this.compare) this.stackItems(this.entries(this.layers), flat, flat, false);
    return p.readSRGB(flat.texture, this.width, this.height);
  }

  /** The colour on screen at a UV point, as 0..255 sRGB (alpha 0 where there is nothing at all). */
  sampleVisible(u: number, v: number): { r: number; g: number; b: number; a: number } {
    const px = this.readVisible();
    const x = Math.min(this.width - 1, Math.max(0, Math.floor(u * this.width)));
    const y = Math.min(this.height - 1, Math.max(0, Math.floor(v * this.height)));
    const i = (y * this.width + x) * 4;
    return { r: px[i], g: px[i + 1], b: px[i + 2], a: px[i + 3] };
  }

  /**
   * Paint bucket: fill the pixels of the active layer (or of what is visible) that are close in colour to the one
   * clicked, joined to it unless `contiguous` is off, and inside the clicked UV island when islands are kept.
   */
  fill(u: number, v: number, brush: Brush, o: { tolerance: number; contiguous: boolean; allLayers: boolean; grow: number }): boolean {
    if (this.stroke) return false;
    const W = this.width;
    const H = this.height;
    const layer = this.paintLayer();
    const toMask = this.editingMask && !!layer.mask;
    const px = o.allLayers && !toMask ? this.readVisible() : this.painter.readSRGB((toMask ? layer.mask! : layer.rt).texture, W, H);
    const x0 = Math.min(W - 1, Math.max(0, Math.floor(u * W)));
    const y0 = Math.min(H - 1, Math.max(0, Math.floor(v * H)));
    const isl = this.islands && this.clipIslands ? this.islands : null;
    const seedIsland = isl ? this.islandAt(u, v) : 0;
    if (isl && !seedIsland) return false;
    const allowed = (x: number, y: number) => !isl || isl.data[Math.floor((y * isl.size) / H) * isl.size + Math.floor((x * isl.size) / W)] === seedIsland;
    const s = (y0 * W + x0) * 4;
    const [sr, sg, sb, sa] = [px[s], px[s + 1], px[s + 2], px[s + 3]];
    const tol = Math.max(0, Math.min(1, o.tolerance)) * 255;
    const near = (i: number) => {
      const a = px[i + 3];
      if (sa < 8 && a < 8) return true;
      return Math.max(Math.abs(px[i] - sr), Math.abs(px[i + 1] - sg), Math.abs(px[i + 2] - sb), Math.abs(a - sa)) <= tol;
    };
    let mask = new Uint8Array(W * H);
    let count = 0;
    if (o.contiguous) {
      const stack: number[] = [x0, y0];
      while (stack.length) {
        const y = stack.pop()!;
        let x = stack.pop()!;
        while (x > 0 && !mask[y * W + x - 1] && near(((y * W) + x - 1) * 4) && allowed(x - 1, y)) x--;
        let up = false;
        let down = false;
        for (; x < W && !mask[y * W + x] && near((y * W + x) * 4) && allowed(x, y); x++) {
          mask[y * W + x] = 255;
          count++;
          if (y > 0) {
            const ok = !mask[(y - 1) * W + x] && near(((y - 1) * W + x) * 4) && allowed(x, y - 1);
            if (ok && !up) stack.push(x, y - 1);
            up = ok;
          }
          if (y < H - 1) {
            const ok = !mask[(y + 1) * W + x] && near(((y + 1) * W + x) * 4) && allowed(x, y + 1);
            if (ok && !down) stack.push(x, y + 1);
            down = ok;
          }
        }
      }
    } else {
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (near((y * W + x) * 4) && allowed(x, y)) {
            mask[y * W + x] = 255;
            count++;
          }
        }
      }
    }
    if (!count) return false;
    for (let g = 0; g < Math.min(8, Math.max(0, Math.round(o.grow))); g++) {
      // grow by one pixel so the soft edge of what was painted before does not leave a halo
      const next = mask.slice();
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (mask[y * W + x]) continue;
          if ((x > 0 && mask[y * W + x - 1]) || (x < W - 1 && mask[y * W + x + 1]) || (y > 0 && mask[(y - 1) * W + x]) || (y < H - 1 && mask[(y + 1) * W + x])) {
            if (allowed(x, y)) next[y * W + x] = 255;
          }
        }
      }
      mask = next;
    }
    const tex = new THREE.DataTexture(mask, W, H, THREE.RedFormat, THREE.UnsignedByteType);
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    this.pushUndo(layer, toMask);
    this.painter.strokeOver(toMask ? layer.mask! : layer.rt, tex, brush.color, brush.opacity, brush.erase, !toMask && !!layer.lockAlpha);
    tex.dispose();
    layer.moveBase = null;
    this.dirty = true;
    return true;
  }

  // ---- folders and ordering ---------------------------------------------------

  /** A new folder holding the given layer (or empty), placed where that layer is. */
  addGroup(layerId?: number, name?: string): LayerGroup {
    const g: LayerGroup = { id: this.nextGroupId++, name: name ?? `Group ${this.nextGroupId - 1}`, visible: true, opacity: 1 };
    this.groups.push(g);
    if (layerId !== undefined) this.setLayerGroup(layerId, g.id);
    this.dirty = true;
    return g;
  }

  /** Dissolve a folder: its layers stay, where they are. */
  removeGroup(id: number) {
    this.groups = this.groups.filter((g) => g.id !== id);
    for (const l of this.layers) if (l.groupId === id) l.groupId = undefined;
    this.dirty = true;
  }

  /** Put a layer in a folder (or take it out with null). It joins the folder at the folder's top. */
  setLayerGroup(layerId: number, groupId: number | null) {
    const l = this.layerById(layerId);
    if (!l) return;
    l.groupId = groupId ?? undefined;
    if (groupId !== null) {
      const from = this.layers.indexOf(l);
      this.layers.splice(from, 1);
      let top = -1;
      this.layers.forEach((m, i) => { if (m.groupId === groupId) top = i; });
      this.layers.splice(top < 0 ? Math.min(from, this.layers.length) : top + 1, 0, l);
    }
    this.normalizeGroups();
    this.dirty = true;
  }

  /** Keep every folder's layers next to each other, at the slot of the folder's lowest layer. */
  normalizeGroups() {
    for (const g of this.groups) {
      const idx: number[] = [];
      this.layers.forEach((l, i) => { if (l.groupId === g.id) idx.push(i); });
      if (idx.length < 2 || idx[idx.length - 1] - idx[0] === idx.length - 1) continue;
      const members = idx.map((i) => this.layers[i]);
      for (let k = idx.length - 1; k >= 0; k--) this.layers.splice(idx[k], 1);
      this.layers.splice(idx[0], 0, ...members);
    }
  }

  /** Move a layer one step up or down its folder, or past a whole folder when it is not in one. */
  moveLayer(id: number, dir: 'up' | 'down') {
    const i = this.layers.findIndex((l) => l.id === id);
    if (i < 0) return;
    const l = this.layers[i];
    const step = dir === 'up' ? 1 : -1;
    let j = i + step;
    if (j < 0 || j >= this.layers.length) return;
    const other = this.layers[j];
    if (l.groupId !== undefined) {
      if (other.groupId !== l.groupId) return; // the edge of its folder
    } else if (other.groupId !== undefined) {
      while (this.layers[j + step]?.groupId === other.groupId) j += step; // jump over the folder
    }
    this.layers.splice(i, 1);
    this.layers.splice(j, 0, l);
    this.dirty = true;
  }

  /** Move a whole folder one step up or down the stack. */
  moveGroup(id: number, dir: 'up' | 'down') {
    const idx: number[] = [];
    this.layers.forEach((l, i) => { if (l.groupId === id) idx.push(i); });
    if (!idx.length) return;
    const step = dir === 'up' ? 1 : -1;
    const edge = dir === 'up' ? idx[idx.length - 1] : idx[0];
    let j = edge + step;
    if (j < 0 || j >= this.layers.length) return;
    const other = this.layers[j];
    let span = 1;
    if (other.groupId !== undefined) {
      while (this.layers[j + step]?.groupId === other.groupId) { j += step; span++; }
    }
    const block = this.layers.splice(idx[0], idx.length);
    const at = dir === 'up' ? idx[0] + span : idx[0] - span;
    this.layers.splice(at, 0, ...block);
    this.dirty = true;
  }

  /**
   * Replace all layers with saved ones, in order. `images[i]` is the pixels of paint layer i (sRGB), or null for
   * vector layers, which are redrawn from their documents.
   */
  restoreLayers(meta: LayerMeta[], images: (ImageBitmap | null)[], groups: LayerGroup[] = [], masks: (ImageBitmap | null)[] = []) {
    this.editingMask = false;
    for (const l of this.layers.splice(0)) { l.rt.dispose(); l.mask?.dispose(); }
    for (const r of this.redoStack) this.painter.release(r.rt);
    this.redoStack = [];
    this.groups = groups.map((g) => ({ ...g }));
    this.nextGroupId = Math.max(0, ...this.groups.map((g) => g.id)) + 1;
    for (const s of this.undoStack) this.painter.release(s.rt);
    this.undoStack = [];
    meta.forEach((m, i) => {
      const layer = this.addLayer(m.kind, m.name, m.docLayerId);
      layer.visible = m.visible;
      layer.opacity = m.opacity;
      layer.blend = m.blend ?? 'normal';
      layer.clip = !!m.clip;
      layer.lockAlpha = !!m.lock;
      layer.groupId = m.group !== undefined && this.groups.some((g) => g.id === m.group) ? m.group : undefined;
      const mimg = masks[i];
      if (m.mask && mimg) {
        const mt = new THREE.Texture(mimg);
        mt.flipY = false;
        mt.colorSpace = THREE.NoColorSpace; // the mask is data: its alpha is what counts
        mt.needsUpdate = true;
        layer.mask = this.painter.createTarget(this.width, this.height, false);
        this.painter.copyImage(mt, layer.mask);
        mt.dispose();
      }
      const img = images[i];
      if (!img) return;
      const tex = new THREE.Texture(img);
      tex.flipY = false; // row 0 is v = 0 (image top), like the paint layers
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      this.painter.copyImage(tex, layer.rt);
      tex.dispose();
    });
    if (!this.layers.length) this.addLayer('paint', 'Paint 1');
    this.normalizeGroups();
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
    this.painter.copyImage(tex, layer.rt);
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
    this.painter.copyImage(tex, layer.rt);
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
    this.stackLayers(this.paintOnly, false);
    return this.painter.readSRGB(this.paintOnly.texture, this.width, this.height);
  }

  /** The composite read back at a smaller size (for previews). */
  readbackAt(width: number, height: number): Uint8Array {
    return this.painter.readSRGB(this.display.texture, width, height);
  }

  dispose() {
    if (this.stroke) this.endStroke();
    for (const l of this.layers) { l.rt.dispose(); l.mask?.dispose(); }
    for (const s of [...this.undoStack, ...this.redoStack]) this.painter.release(s.rt);
    this.undoStack = [];
    this.redoStack = [];
    this.maskRT?.dispose();
    this.maskedRT?.dispose();
    this.layers.length = 0;
    this.display.dispose();
    this.paintOnly?.dispose();
    this.flatRT?.dispose();
    this.clipRT?.dispose();
    this.groupRT?.dispose();
    this.blendRT?.dispose();
    this.liveRT?.dispose();
    this.backTex?.dispose();
    if (this.baseOwned) this.baseTex.dispose();
    if (this.detached) return;
    this.material.map = this.originalMap;
    const colored = this.material as unknown as { color?: THREE.Color };
    if (this.originalColor && colored.color) colored.color.copy(this.originalColor);
    this.material.needsUpdate = true;
  }
}
