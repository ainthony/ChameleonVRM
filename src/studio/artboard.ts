import type { Studio } from './studio';
import type { BrushPreset } from './krita/kpp';
import * as D from './vector/document';
import { DEFAULT_FILL, DEFAULT_STROKE, type FillStyle, type SceneObject, type StrokeStyle, type VectorDoc, type VectorLayer } from './vector/document';
import {
  type Anchor, type Box, type Vec2, boundsOf, boxesIntersect, distanceToPolyline, flattenPath, nearestOnPath,
  pointInPolygon, segmentControls, segmentCount, v2,
} from './vector/geom';
import { fromSvg, toSvg } from './vector/svg';

/**
 * The artboard: a 2D editor for one material's UV space (v = 0 at the top, as in the
 * texture image). It edits the material's VectorDoc through the studio, which renders
 * the document into the texture with the same brushes the 3D view uses.
 */

export type Tool = 'select' | 'direct' | 'pen' | 'rect' | 'ellipse';

type Drag =
  | { kind: 'move'; base: VectorDoc; start: Vec2; ids: number[]; moved: boolean }
  | { kind: 'anchor'; base: VectorDoc; id: number; index: number; start: Vec2; orig: Anchor; moved: boolean }
  | { kind: 'handle'; base: VectorDoc; id: number; index: number; which: 'in' | 'out'; anchorP: Vec2; smooth: boolean; moved: boolean }
  | { kind: 'marquee'; start: Vec2; cur: Vec2; additive: boolean }
  | { kind: 'shape'; start: Vec2; cur: Vec2; tool: 'rect' | 'ellipse' }
  | { kind: 'pen' }
  | { kind: 'pan'; x: number; y: number; px: number; py: number }
  | { kind: 'axis'; axis: 'x' | 'y' };

const TOOL_KEYS: Record<string, Tool> = { v: 'select', a: 'direct', p: 'pen', m: 'rect', l: 'ellipse' };
export const TOOL_HINTS: Record<Tool, string> = {
  select: 'Click to select, drag to move. Drag on empty space to box-select. Arrows nudge, Ctrl+D duplicates, Ctrl+G groups.',
  direct: 'Drag an anchor or handle. Double-click a segment to add an anchor, or an anchor to turn it from sharp to curved (C does the same). Delete removes the selected anchor.',
  pen: 'Click for a corner, click and drag for a smooth point. Click the first anchor to close. Enter finishes open, Esc cancels.',
  rect: 'Drag to draw a rectangle. Hold Shift for a square.',
  ellipse: 'Drag to draw an ellipse. Hold Shift for a circle.',
};

export class Artboard {
  readonly ctx: CanvasRenderingContext2D;
  tool: Tool = 'select';
  materialId: string | null = null;
  /** Layer that new objects go to. */
  layerId = 0;
  selection: number[] = [];
  anchorSel: { id: number; index: number } | null = null;
  /** What is drawn under the artboard: nothing, the original texture, or the painted texture. */
  /** UV wireframe (grey) and seams (red), like the UV guide. */
  showGuide = false;
  /** Raster brush mode: pointer input goes to onRaster instead of the vector tools. */
  rasterMode = false;
  onRaster: (kind: 'down' | 'move' | 'up', uv: Vec2, e: PointerEvent) => void = () => {};
  /** Style for new paths. Inspector edits to a selection do not change it. */
  style = { fill: { ...DEFAULT_FILL } as FillStyle | null, stroke: { ...DEFAULT_STROKE } as StrokeStyle | null };
  onChange: () => void = () => {};
  /** The symmetry axes were moved by dragging them on the panel. */
  onSymmetry: () => void = () => {};
  onStatus: (msg: string) => void = () => {};
  active = true;

  private readonly canvas: HTMLCanvasElement;
  private readonly studio: Studio;
  private readonly presets: () => BrushPreset[];
  private dpr = 1;
  private cw = 1;
  private ch = 1;
  private panX = 0;
  private panY = 0;
  /** Scroll-wheel zoom on the UV panel; 1 fits the artboard. */
  private zoom = 1;
  private drag: Drag | null = null;
  private pen: { anchors: Anchor[]; hover: Vec2 | null } | null = null;
  private spaceDown = false;
  private backdrop: ImageBitmap | HTMLCanvasElement | null = null;
  private lastDown = { t: 0, x: 0, y: 0 };
  private inspectorBase: VectorDoc | null = null;
  private listeners: Array<() => void> = [];
  private hoverUv: Vec2 | null = null;

  constructor(canvas: HTMLCanvasElement, studio: Studio, presets: () => BrushPreset[]) {
    this.canvas = canvas;
    this.studio = studio;
    this.presets = presets;
    this.ctx = canvas.getContext('2d')!;
    this.resize();
    const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      t.addEventListener(type, fn as EventListener);
      this.listeners.push(() => t.removeEventListener(type, fn as EventListener));
    };
    on(canvas, 'pointerdown', (e) => this.pointerDown(e));
    on(canvas, 'pointermove', (e) => this.pointerMove(e));
    on(canvas, 'pointerup', (e) => this.pointerUp(e));
    on(canvas, 'pointercancel', (e) => this.pointerUp(e));
    on(canvas, 'contextmenu', (e) => e.preventDefault());
    const wheel = (e: WheelEvent) => this.wheel(e);
    canvas.addEventListener('wheel', wheel, { passive: false });
    this.listeners.push(() => canvas.removeEventListener('wheel', wheel));
    on(window, 'keydown', (e) => this.keyDown(e));
    on(window, 'keyup', (e) => {
      if (e.code === 'Space') this.spaceDown = false;
    });
    on(window, 'resize', () => {
      this.resize();
      this.draw();
    });
  }

  dispose() {
    for (const off of this.listeners) off();
  }

  resize() {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.cw = this.canvas.clientWidth || 1;
    this.ch = this.canvas.clientHeight || 1;
    this.canvas.width = Math.round(this.cw * this.dpr);
    this.canvas.height = Math.round(this.ch * this.dpr);
  }

  // ---- state access ---------------------------------------------------

  /** Make a material the artboard's subject, creating its document on first use. */
  setMaterial(id: string | null) {
    this.materialId = id;
    this.selection = [];
    this.anchorSel = null;
    this.pen = null;
    this.backdrop = null;
    void this.refreshBackdrop();
    this.draw();
    this.onChange();
  }

  get doc(): VectorDoc {
    return this.materialId ? this.studio.vectorDoc(this.materialId) : D.emptyDoc();
  }

  private commit(doc: VectorDoc) {
    if (!this.materialId) return;
    this.studio.commitVector(this.materialId, doc);
    this.afterChange();
  }

  private live(doc: VectorDoc) {
    if (!this.materialId) return;
    this.studio.liveVector(this.materialId, doc);
    this.afterChange();
  }

  private afterChange() {
    this.selection = this.selection.filter((id) => D.findObject(this.doc, id) !== null);
    this.draw();
    this.onChange();
  }

  private activeLayer(doc: VectorDoc): VectorLayer {
    let layer = D.findLayer(doc, this.layerId) ?? doc.layers[doc.layers.length - 1];
    if (!layer) {
      const added = D.addLayer(doc, 'Layer 1');
      this.commit(added.doc);
      layer = D.findLayer(added.doc, added.id)!;
    }
    this.layerId = layer.id;
    return layer;
  }

  setTool(tool: Tool) {
    this.tool = tool;
    this.pen = null;
    this.anchorSel = null;
    this.draw();
    this.onChange();
    this.onStatus(TOOL_HINTS[tool]);
  }

  // ---- view transform -------------------------------------------------

  /** Pixels per UV unit (CSS pixels). */
  private scale(): number {
    return Math.min(this.cw, this.ch) * 0.9 * this.zoom;
  }

  /** Scroll to zoom, keeping the UV point under the pointer where it is. */
  private wheel(e: WheelEvent) {
    e.preventDefault();
    const r = this.canvas.getBoundingClientRect();
    const cx = e.clientX - r.left;
    const cy = e.clientY - r.top;
    const under = this.toUv(e.clientX, e.clientY);
    this.zoom = Math.min(40, Math.max(0.5, this.zoom * Math.exp(-e.deltaY * 0.0015)));
    const s = this.scale();
    this.panX = cx - under.x * s - (this.cw / 2 - s / 2);
    this.panY = cy - under.y * s - (this.ch / 2 - s / 2);
    this.draw();
  }

  /** Screen position (CSS pixels) of UV (0,0), the top-left of the artboard. */
  private origin(): Vec2 {
    const s = this.scale();
    return v2(this.cw / 2 - s / 2 + this.panX, this.ch / 2 - s / 2 + this.panY);
  }

  private toScreen(p: Vec2): Vec2 {
    const o = this.origin();
    const s = this.scale();
    return v2(o.x + p.x * s, o.y + p.y * s);
  }

  /** Canvas-relative pixel position of a UV point (the inverse of toUv); used by tests and the hint line. */
  screenOf(u: number, v: number): Vec2 {
    const o = this.origin();
    const s = this.scale();
    return v2(o.x + u * s, o.y + v * s);
  }

  private toUv(clientX: number, clientY: number): Vec2 {
    const r = this.canvas.getBoundingClientRect();
    const o = this.origin();
    const s = this.scale();
    return v2((clientX - r.left - o.x) / s, (clientY - r.top - o.y) / s);
  }

  /** Tolerance for clicks: 7 CSS pixels, in UV units. */
  private tol(): number {
    return 7 / this.scale();
  }

  // ---- hit testing ----------------------------------------------------

  private flat(o: { anchors: Anchor[]; closed: boolean }): Vec2[] {
    return flattenPath(o.anchors, o.closed);
  }

  private hitObject(o: SceneObject, p: Vec2, tol: number): boolean {
    if (!o.visible) return false;
    if (o.type === 'group') return o.children.some((c) => this.hitObject(c, p, tol));
    const pts = this.flat(o);
    if (o.fill && o.closed && pointInPolygon(pts, p)) return true;
    if (o.stroke && o.stroke.width > 0) {
      return distanceToPolyline(pts, p, o.closed) <= Math.max(tol, o.stroke.width / 2);
    }
    return false;
  }

  /** The top-most top-level object under a point. */
  private hitTop(doc: VectorDoc, p: Vec2): { layer: VectorLayer; obj: SceneObject } | null {
    const tol = this.tol();
    for (const layer of [...doc.layers].reverse()) {
      if (!layer.visible || layer.locked) continue;
      for (const obj of [...layer.objects].reverse()) {
        if (!obj.locked && this.hitObject(obj, p, tol)) return { layer, obj };
      }
    }
    return null;
  }

  private boundsOf(o: SceneObject): Box | null {
    if (o.type === 'path') return boundsOf(this.flat(o));
    let b: Box | null = null;
    for (const c of o.children) {
      const cb = this.boundsOf(c);
      if (!cb) continue;
      b = b
        ? { x0: Math.min(b.x0, cb.x0), y0: Math.min(b.y0, cb.y0), x1: Math.max(b.x1, cb.x1), y1: Math.max(b.y1, cb.y1) }
        : cb;
    }
    return b;
  }

  private selectedPaths(doc: VectorDoc): D.PathObject[] {
    return D.pathsUnder(doc, this.selection);
  }

  // ---- drawing --------------------------------------------------------

  private buildPath(anchors: Anchor[], closed: boolean): Path2D {
    const path = new Path2D();
    if (anchors.length === 0) return path;
    path.moveTo(anchors[0].p.x, anchors[0].p.y);
    const n = segmentCount(anchors, closed);
    for (let i = 0; i < n; i++) {
      const [, c1, c2, p1] = segmentControls(anchors[i], anchors[(i + 1) % anchors.length]);
      path.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p1.x, p1.y);
    }
    if (closed) path.closePath();
    return path;
  }

  private addSubpath(path: Path2D, anchors: Anchor[], closed: boolean) {
    if (anchors.length === 0) return;
    path.moveTo(anchors[0].p.x, anchors[0].p.y);
    const n = segmentCount(anchors, closed);
    for (let i = 0; i < n; i++) {
      const [, c1, c2, p1] = segmentControls(anchors[i], anchors[(i + 1) % anchors.length]);
      path.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p1.x, p1.y);
    }
    if (closed) path.closePath();
  }

  private drawObject(o: SceneObject, alpha: number) {
    const ctx = this.ctx;
    if (!o.visible) return;
    if (o.type === 'group') {
      for (const c of o.children) this.drawObject(c, alpha);
      return;
    }
    // a shape with extra subpaths (an imported SVG path with holes) is one even-odd region
    const p = this.buildPath(o.anchors, o.closed);
    const extra = 'subpaths' in o ? o.subpaths ?? [] : [];
    for (const sp of extra) this.addSubpath(p, sp.anchors, sp.closed);
    if (o.fill && o.closed) {
      ctx.globalAlpha = alpha * o.fill.opacity;
      ctx.fillStyle = o.fill.color;
      ctx.fill(p, extra.length ? 'evenodd' : 'nonzero');
    }
    if (o.stroke && o.stroke.width > 0) {
      ctx.globalAlpha = alpha * o.stroke.opacity;
      ctx.strokeStyle = o.stroke.color;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (o.stroke.brush) {
        // a Krita brush paints the stroke: the texture comes from the backdrop, so a flat stroke would hide it.
        // Only a 1 px outline is drawn, so the path stays visible for editing.
        ctx.globalAlpha = alpha * 0.6;
        ctx.lineWidth = 1 / this.scale();
      } else {
        ctx.lineWidth = o.stroke.width;
      }
      ctx.stroke(p);
    }
    ctx.globalAlpha = 1;
  }

  private guideCache: { key: string; canvas: HTMLCanvasElement } | null = null;

  /** The UV wireframe and seams for a view, drawn to an offscreen canvas at device pixels. */
  private renderGuide(materialId: string, s: number, o: { x: number; y: number }, d: number): HTMLCanvasElement {
    const c = document.createElement('canvas');
    c.width = this.canvas.width;
    c.height = this.canvas.height;
    const g = c.getContext('2d')!;
    const wire = this.studio.wireFor(materialId);
    const seg = this.studio.seamsFor(materialId);
    g.setTransform(d * s, 0, 0, d * s, d * o.x, d * o.y);
    g.lineWidth = 1 / s;
    g.strokeStyle = 'rgba(0,0,0,0.45)';
    g.beginPath();
    for (let i = 0; i < wire.length; i += 4) {
      g.moveTo(wire[i], wire[i + 1]);
      g.lineTo(wire[i + 2], wire[i + 3]);
    }
    g.stroke();
    g.strokeStyle = '#e63946';
    g.lineWidth = 2 / s;
    g.setLineDash([6 / s, 4 / s]);
    g.beginPath();
    for (let i = 0; i < seg.length; i += 4) {
      g.moveTo(seg[i], seg[i + 1]);
      g.lineTo(seg[i + 2], seg[i + 3]);
    }
    g.stroke();
    return c;
  }

  draw() {
    const ctx = this.ctx;
    const d = this.dpr;
    const s = this.scale();
    const o = this.origin();
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.fillStyle = '#14161a';
    ctx.fillRect(0, 0, this.cw, this.ch);

    // the artboard square
    ctx.fillStyle = '#f4f1ea';
    ctx.fillRect(o.x, o.y, s, s);
    if (this.backdrop) ctx.drawImage(this.backdrop, o.x, o.y, s, s);
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1;
    ctx.strokeRect(o.x - 0.5, o.y - 0.5, s + 1, s + 1);

    const doc = this.doc;
    // objects, in UV units
    ctx.setTransform(d * s, 0, 0, d * s, d * o.x, d * o.y);
    for (const layer of doc.layers) {
      if (!layer.visible) continue;
      for (const obj of layer.objects) this.drawObject(obj, layer.opacity);
    }

    // UV guide, in UV units: wireframe, then seams on top
    if (this.showGuide && this.materialId) {
      // the guide has tens of thousands of segments: rasterise it once per view, then blit it
      const key = [this.materialId, this.canvas.width, this.canvas.height, d, s, o.x, o.y].join('|');
      if (!this.guideCache || this.guideCache.key !== key) {
        this.guideCache = { key, canvas: this.renderGuide(this.materialId, s, o, d) };
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(this.guideCache.canvas, 0, 0);
    }

    // symmetry axes, in UV units: the mirror lines a stroke is reflected across. X (cyan) is a vertical line at u,
    // Y (amber) a horizontal one at v; each has a labelled grip and can be dragged
    const sym = this.studio.symmetry;
    if (sym.x || sym.y) {
      ctx.setTransform(d, 0, 0, d, 0, 0);
      const axes: { on: boolean; color: string; label: string; x0: number; y0: number; x1: number; y1: number; gx: number; gy: number }[] = [
        { on: sym.x, color: '#22d3ee', label: 'X', x0: o.x + sym.xAt * s, y0: o.y, x1: o.x + sym.xAt * s, y1: o.y + s, gx: o.x + sym.xAt * s, gy: o.y },
        { on: sym.y, color: '#f59e0b', label: 'Y', x0: o.x, y0: o.y + sym.yAt * s, x1: o.x + s, y1: o.y + sym.yAt * s, gx: o.x, gy: o.y + sym.yAt * s },
      ];
      for (const ax of axes) {
        if (!ax.on) continue;
        ctx.lineWidth = 4;
        ctx.strokeStyle = 'rgba(0,0,0,.55)'; // dark casing so the line shows on light and dark textures
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(ax.x0, ax.y0); ctx.lineTo(ax.x1, ax.y1); ctx.stroke();
        ctx.lineWidth = 2;
        ctx.strokeStyle = ax.color;
        ctx.setLineDash([10, 6]);
        ctx.beginPath(); ctx.moveTo(ax.x0, ax.y0); ctx.lineTo(ax.x1, ax.y1); ctx.stroke();
        ctx.setLineDash([]);
        // the grip: a labelled chip on the edge of the texture
        ctx.fillStyle = ax.color;
        ctx.beginPath(); ctx.arc(ax.gx, ax.gy, 11, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#10141a';
        ctx.font = '700 12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(ax.label, ax.gx, ax.gy + 0.5);
      }
    }

    // overlays, in CSS pixels
    ctx.setTransform(d, 0, 0, d, 0, 0);
    const sel = this.selection.map((id) => D.findObject(doc, id)?.obj).filter((x): x is SceneObject => !!x);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = '#4cc9f0';
    ctx.lineWidth = 1;
    for (const obj of sel) {
      const b = this.boundsOf(obj);
      if (!b) continue;
      const a = this.toScreen(v2(b.x0, b.y0));
      const z = this.toScreen(v2(b.x1, b.y1));
      ctx.strokeRect(a.x - 3, a.y - 3, z.x - a.x + 6, z.y - a.y + 6);
    }
    ctx.setLineDash([]);

    if (this.tool === 'direct') {
      for (const path of this.selectedPaths(doc)) this.drawAnchors(path.anchors, path.closed, this.anchorSel?.id === path.id ? this.anchorSel.index : -1);
    }

    if (this.pen) {
      const pts = this.pen.anchors;
      ctx.strokeStyle = '#ffd166';
      ctx.lineWidth = 1.5;
      ctx.setTransform(d * s, 0, 0, d * s, d * o.x, d * o.y);
      ctx.lineWidth = 1.5 / s;
      ctx.stroke(this.buildPath(pts, false));
      if (this.pen.hover && pts.length) {
        const last = pts[pts.length - 1];
        ctx.beginPath();
        ctx.moveTo(last.p.x, last.p.y);
        ctx.lineTo(this.pen.hover.x, this.pen.hover.y);
        ctx.setLineDash([3 / s, 3 / s]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.setTransform(d, 0, 0, d, 0, 0);
      this.drawAnchors(pts, false, -1);
      if (pts.length > 2) {
        const first = this.toScreen(pts[0].p);
        ctx.strokeStyle = '#ffd166';
        ctx.beginPath();
        ctx.arc(first.x, first.y, 6, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    const drag = this.drag;
    if (drag && drag.kind === 'marquee') {
      const a = this.toScreen(drag.start);
      const z = this.toScreen(drag.cur);
      ctx.strokeStyle = '#4cc9f0';
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(Math.min(a.x, z.x), Math.min(a.y, z.y), Math.abs(z.x - a.x), Math.abs(z.y - a.y));
      ctx.setLineDash([]);
    }
    if (drag && drag.kind === 'shape') {
      const [p0, p1] = this.shapeCorners(drag.start, drag.cur, false);
      const a = this.toScreen(p0);
      const z = this.toScreen(p1);
      ctx.strokeStyle = '#ffd166';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      if (drag.tool === 'rect') ctx.rect(a.x, a.y, z.x - a.x, z.y - a.y);
      else ctx.ellipse((a.x + z.x) / 2, (a.y + z.y) / 2, Math.abs(z.x - a.x) / 2, Math.abs(z.y - a.y) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  private drawAnchors(anchors: Anchor[], closed: boolean, selected: number) {
    const ctx = this.ctx;
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      const p = this.toScreen(a.p);
      for (const h of [a.in, a.out]) {
        if (!h) continue;
        const hs = this.toScreen(h);
        ctx.strokeStyle = '#4cc9f0';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(hs.x, hs.y);
        ctx.stroke();
        ctx.fillStyle = '#4cc9f0';
        ctx.beginPath();
        ctx.arc(hs.x, hs.y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = i === selected ? '#ffd166' : '#ffffff';
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 1;
      ctx.fillRect(p.x - 4, p.y - 4, 8, 8);
      ctx.strokeRect(p.x - 4.5, p.y - 4.5, 9, 9);
    }
    void closed;
  }

  // ---- pointer --------------------------------------------------------

  private shapeCorners(a: Vec2, b: Vec2, square: boolean): [Vec2, Vec2] {
    let bx = b.x;
    let by = b.y;
    if (square) {
      const d = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      bx = a.x + Math.sign(b.x - a.x || 1) * d;
      by = a.y + Math.sign(b.y - a.y || 1) * d;
    }
    return [v2(Math.min(a.x, bx), Math.min(a.y, by)), v2(Math.max(a.x, bx), Math.max(a.y, by))];
  }

  private pointerDown(e: PointerEvent) {
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointers have no capture */
    }
    this.downUv(this.toUv(e.clientX, e.clientY), e);
  }

  /** The enabled symmetry axis under a UV point (within a few pixels), so it can be grabbed and moved. */
  private axisAt(uv: Vec2): 'x' | 'y' | null {
    const sym = this.studio.symmetry;
    if (!sym.x && !sym.y) return null;
    const a = this.toScreen(v2(0, 0));
    const b = this.toScreen(v2(1, 1));
    const px = Math.max(1, Math.abs(b.x - a.x));
    const py = Math.max(1, Math.abs(b.y - a.y));
    const dx = sym.x ? Math.abs(uv.x - sym.xAt) * px : Infinity;
    const dy = sym.y ? Math.abs(uv.y - sym.yAt) * py : Infinity;
    if (Math.min(dx, dy) > 9) return null;
    return dx <= dy ? 'x' : 'y';
  }

  /** Whether a drag or a pen path is in progress, so input from the other panel is not taken mid-edit. */
  hasDrag(): boolean {
    return this.drag !== null;
  }

  /** A pointer went down at a UV point: on this panel, or on the 3D surface. */
  downUv(uv: Vec2, e: PointerEvent) {
    if (!this.materialId) return;
    // middle or right button drags pan the UV view, as the 3D view orbits with the right button
    if (e.button === 1 || e.button === 2 || (e.button === 0 && this.spaceDown)) {
      this.drag = { kind: 'pan', x: this.panX, y: this.panY, px: e.clientX, py: e.clientY };
      return;
    }
    if (e.button !== 0) return;
    const axis = this.axisAt(uv);
    if (axis) {
      this.drag = { kind: 'axis', axis };
      return;
    }
    if (this.rasterMode) {
      this.onRaster('down', uv, e);
      return;
    }
    const now = performance.now();
    const dbl = now - this.lastDown.t < 350 && Math.hypot(e.clientX - this.lastDown.x, e.clientY - this.lastDown.y) < 6;
    this.lastDown = { t: now, x: e.clientX, y: e.clientY };
    const doc = this.doc;
    switch (this.tool) {
      case 'select':
        return this.selectDown(doc, uv, e.shiftKey);
      case 'direct':
        return this.directDown(doc, uv, dbl, e.shiftKey);
      case 'pen':
        return this.penDown(doc, uv, dbl);
      case 'rect':
      case 'ellipse':
        this.drag = { kind: 'shape', start: uv, cur: uv, tool: this.tool };
        this.draw();
        return;
    }
  }

  private selectDown(doc: VectorDoc, uv: Vec2, additive: boolean) {
    const hit = this.hitTop(doc, uv);
    if (hit) {
      this.layerId = hit.layer.id;
      if (additive) {
        this.selection = this.selection.includes(hit.obj.id)
          ? this.selection.filter((id) => id !== hit.obj.id)
          : [...this.selection, hit.obj.id];
      } else if (!this.selection.includes(hit.obj.id)) {
        this.selection = [hit.obj.id];
      }
      this.anchorSel = null;
      if (this.selection.includes(hit.obj.id)) {
        this.drag = { kind: 'move', base: doc, start: uv, ids: [...this.selection], moved: false };
      }
    } else {
      this.drag = { kind: 'marquee', start: uv, cur: uv, additive };
      if (!additive) this.selection = [];
    }
    this.afterChange();
  }

  /** Anchors of the pen path being drawn (empty when none). For drawing the draft on the 3D model. */
  penAnchors(): Anchor[] {
    return this.pen?.anchors ?? [];
  }

  /** Where the pen's rubber band ends (the last pointer position over the artboard or the model). */
  penHover(): Vec2 | null {
    return this.pen?.hover ?? null;
  }

  /**
   * Add a new path and, with symmetry on, its mirror copies across the enabled axes, in one edit.
   * The mirror copies are the same curve reflected, so their handles reflect too.
   */
  private addMirrored(doc: VectorDoc, layerId: number, anchors: Anchor[], closed: boolean, opts: D.NewPathOptions): { doc: VectorDoc; ids: number[] } {
    const sym = this.studio.symmetry;
    const flips = [{ fx: false, fy: false }];
    if (sym.x) flips.push({ fx: true, fy: false });
    if (sym.y) flips.push({ fx: false, fy: true });
    if (sym.x && sym.y) flips.push({ fx: true, fy: true });
    let d = doc;
    const ids: number[] = [];
    for (const { fx, fy } of flips) {
      const map = (p: Vec2) => v2(fx ? 2 * sym.xAt - p.x : p.x, fy ? 2 * sym.yAt - p.y : p.y);
      const pts = fx || fy ? anchors.map((a) => ({ p: map(a.p), in: a.in ? map(a.in) : a.in, out: a.out ? map(a.out) : a.out })) : anchors;
      const r = D.addPath(d, layerId, pts, closed, opts);
      d = r.doc;
      ids.push(r.id);
    }
    return { doc: d, ids };
  }

  /** Grab an existing anchor or handle under a UV point, whatever the tool, and drag it (3D pen clicks use this). */
  grabAnchor(uv: Vec2): boolean {
    if (!this.materialId) return false;
    const tol = this.tol();
    for (const { obj } of D.allObjects(this.doc)) {
      if (obj.type !== 'path') continue;
      const near = obj.anchors.some((a) => Math.hypot(uv.x - a.p.x, uv.y - a.p.y) <= tol || [a.in, a.out].some((h) => h && Math.hypot(uv.x - h.x, uv.y - h.y) <= tol));
      if (!near) continue;
      this.selection = [obj.id];
      this.anchorSel = null;
      this.directDown(this.doc, uv, false, false);
      return true;
    }
    return false;
  }

  /** Sharp <-> curved: a sharp point gets handles along its neighbours, a curved one loses them. */
  toggleSmooth(id: number, index: number) {
    const found = D.allObjects(this.doc).find((f) => f.obj.id === id)?.obj;
    if (!found || found.type !== 'path') return;
    const a = found.anchors[index];
    if (!a) return;
    const smooth = !(a.in || a.out);
    this.anchorSel = { id, index };
    this.commit(D.setAnchorSmooth(this.doc, id, index, smooth));
    this.onStatus(smooth ? 'Point is now a curve. Drag its handles to shape it.' : 'Point is now sharp.');
  }

  private directDown(doc: VectorDoc, uv: Vec2, dbl: boolean, additive: boolean) {
    const tol = this.tol();
    for (const path of this.selectedPaths(doc)) {
      for (let i = 0; i < path.anchors.length; i++) {
        const a = path.anchors[i];
        if (Math.hypot(uv.x - a.p.x, uv.y - a.p.y) <= tol) {
          // a double click on an anchor turns a sharp point into a curve, and a curve back into a sharp point
          if (dbl) {
            this.drag = null;
            this.toggleSmooth(path.id, i);
            return;
          }
          this.anchorSel = { id: path.id, index: i };
          this.drag = { kind: 'anchor', base: doc, id: path.id, index: i, start: uv, orig: structuredClone(a), moved: false };
          this.afterChange();
          return;
        }
        for (const which of ['in', 'out'] as const) {
          const h = a[which];
          if (h && Math.hypot(uv.x - h.x, uv.y - h.y) <= tol) {
            const smooth = !!a.in && !!a.out;
            this.drag = { kind: 'handle', base: doc, id: path.id, index: i, which, anchorP: a.p, smooth, moved: false };
            return;
          }
        }
      }
    }
    // the segment of a selected path
    for (const path of this.selectedPaths(doc)) {
      const near = nearestOnPath(path.anchors, path.closed, uv);
      if (near && near.d <= tol) {
        if (dbl) {
          this.commit(D.insertAnchor(doc, path.id, near.seg, near.t));
          this.onStatus('Anchor added.');
          return;
        }
        this.selection = [path.id];
        this.anchorSel = null;
        this.afterChange();
        return;
      }
    }
    const hit = this.hitTop(doc, uv);
    if (hit && hit.obj.type === 'path') {
      this.selection = additive ? [...new Set([...this.selection, hit.obj.id])] : [hit.obj.id];
      this.layerId = hit.layer.id;
    } else if (!additive) {
      this.selection = [];
    }
    this.anchorSel = null;
    this.afterChange();
  }

  private penDown(doc: VectorDoc, uv: Vec2, dbl: boolean) {
    const tol = this.tol();
    if (!this.pen) this.pen = { anchors: [], hover: null };
    const pen = this.pen;
    // close on the first anchor
    if (pen.anchors.length >= 2 && Math.hypot(uv.x - pen.anchors[0].p.x, uv.y - pen.anchors[0].p.y) <= tol * 1.5) {
      this.finishPen(doc, true);
      return;
    }
    // a double-click finishes an open path; its second click duplicates the first point
    if (dbl && pen.anchors.length) {
      const last = pen.anchors[pen.anchors.length - 1];
      if (Math.hypot(uv.x - last.p.x, uv.y - last.p.y) <= tol * 0.5 && pen.anchors.length > 1) pen.anchors.pop();
      this.finishPen(doc, false);
      return;
    }
    pen.anchors.push({ p: uv, in: null, out: null });
    this.drag = { kind: 'pen' };
    this.draw();
    this.onChange();
  }

  /** Finish the open path being drawn with the pen (keeps it when it has two or more points). */
  endPen() {
    if (this.pen) this.finishPen(this.doc, false);
  }

  private finishPen(doc: VectorDoc, closed: boolean) {
    const pen = this.pen;
    this.pen = null;
    this.drag = null;
    if (!pen || pen.anchors.length < 2) {
      this.onStatus('A path needs at least two anchors.');
      this.draw();
      return;
    }
    const layer = this.activeLayer(doc);
    const fill = closed ? this.style.fill : null;
    const added = this.addMirrored(this.doc, layer.id, pen.anchors, closed, { fill, stroke: this.style.stroke });
    this.commit(added.doc);
    this.selection = added.ids;
    this.onStatus(closed ? 'Closed path.' : 'Open path.');
  }

  private pointerMove(e: PointerEvent) {
    this.moveUv(this.toUv(e.clientX, e.clientY), e);
  }

  /** A pointer moved to a UV point: on this panel, or over the 3D surface. */
  moveUv(uv: Vec2, e: PointerEvent) {
    this.hoverUv = uv;
    const drag = this.drag;
    if (drag && drag.kind === 'axis') {
      const at = Math.min(1, Math.max(0, drag.axis === 'x' ? uv.x : uv.y));
      this.studio.setSymmetry(drag.axis === 'x' ? { xAt: at } : { yAt: at });
      this.onSymmetry();
      this.draw();
      return;
    }
    if (this.rasterMode && !(drag && drag.kind === 'pan')) {
      this.onRaster('move', uv, e);
      return;
    }
    if (!drag) {
      if (this.tool === 'pen' && this.pen) {
        this.pen.hover = uv;
        this.draw();
      }
      return;
    }
    switch (drag.kind) {
      case 'pan': {
        this.panX = drag.x + (e.clientX - drag.px);
        this.panY = drag.y + (e.clientY - drag.py);
        this.draw();
        return;
      }
      case 'move': {
        const dx = uv.x - drag.start.x;
        const dy = uv.y - drag.start.y;
        drag.moved = drag.moved || dx !== 0 || dy !== 0;
        this.live(D.moveObjects(drag.base, drag.ids, dx, dy));
        return;
      }
      case 'anchor': {
        const dx = uv.x - drag.start.x;
        const dy = uv.y - drag.start.y;
        const o = drag.orig;
        let d = D.moveAnchor(drag.base, drag.id, drag.index, v2(o.p.x + dx, o.p.y + dy));
        if (o.in) d = D.moveHandle(d, drag.id, drag.index, 'in', v2(o.in.x + dx, o.in.y + dy));
        if (o.out) d = D.moveHandle(d, drag.id, drag.index, 'out', v2(o.out.x + dx, o.out.y + dy));
        drag.moved = true;
        this.live(d);
        return;
      }
      case 'handle': {
        let d = D.moveHandle(drag.base, drag.id, drag.index, drag.which, uv);
        if (drag.smooth) {
          const other = drag.which === 'in' ? 'out' : 'in';
          const mirror = v2(2 * drag.anchorP.x - uv.x, 2 * drag.anchorP.y - uv.y);
          d = D.moveHandle(d, drag.id, drag.index, other, mirror);
        }
        drag.moved = true;
        this.live(d);
        return;
      }
      case 'marquee':
        drag.cur = uv;
        this.draw();
        return;
      case 'shape':
        drag.cur = uv;
        this.draw();
        return;
      case 'pen': {
        if (!this.pen) return;
        const a = this.pen.anchors[this.pen.anchors.length - 1];
        if (Math.hypot(uv.x - a.p.x, uv.y - a.p.y) > this.tol() * 0.5) {
          // a smooth point: the handle follows the drag, the other side mirrors it
          a.out = uv;
          a.in = v2(2 * a.p.x - uv.x, 2 * a.p.y - uv.y);
        }
        this.draw();
        // the 3D overlay reads the draft too, so it follows the handle as well
        this.onChange();
        return;
      }
    }
  }

  private pointerUp(e: PointerEvent) {
    this.upUv(this.toUv(e.clientX, e.clientY), e);
  }

  /** A pointer went up at a UV point. */
  upUv(uv: Vec2, e: PointerEvent) {
    if (this.rasterMode && !this.drag) {
      this.onRaster('up', uv, e);
      return;
    }
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (drag.kind === 'pen') {
      this.draw();
      return;
    }
    if (drag.kind === 'pan' || drag.kind === 'axis') {
      this.draw();
      return;
    }
    if (drag.kind === 'move' || drag.kind === 'anchor' || drag.kind === 'handle') {
      if (drag.moved && this.materialId) {
        this.studio.finishVectorDrag(this.materialId, drag.base, this.doc);
        this.afterChange();
      } else if (this.materialId) {
        this.studio.liveVector(this.materialId, drag.base);
        this.afterChange();
      }
      return;
    }
    if (drag.kind === 'marquee') {
      const doc = this.doc;
      const a = drag.start;
      const b = drag.cur;
      const box: Box = { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
      const ids: number[] = [];
      for (const layer of doc.layers) {
        if (!layer.visible || layer.locked) continue;
        for (const obj of layer.objects) {
          const ob = this.boundsOf(obj);
          if (ob && !obj.locked && boxesIntersect(ob, box)) ids.push(obj.id);
        }
      }
      this.selection = drag.additive ? [...new Set([...this.selection, ...ids])] : ids;
      this.anchorSel = null;
      this.afterChange();
      return;
    }
    if (drag.kind === 'shape') {
      const dist = Math.hypot(drag.cur.x - drag.start.x, drag.cur.y - drag.start.y);
      if (dist * this.scale() < 2) {
        this.draw();
        return;
      }
      const [p0, p1] = this.shapeCorners(drag.start, drag.cur, e.shiftKey);
      const anchors = drag.tool === 'rect' ? D.rectAnchors(p0.x, p0.y, p1.x, p1.y) : D.ellipseAnchors(p0.x, p0.y, p1.x, p1.y);
      const doc = this.doc;
      const layer = this.activeLayer(doc);
      const added = this.addMirrored(this.doc, layer.id, anchors, true, { name: drag.tool === 'rect' ? 'Rectangle' : 'Ellipse', fill: this.style.fill, stroke: this.style.stroke });
      this.commit(added.doc);
      this.selection = added.ids;
    }
  }

  // ---- keyboard -------------------------------------------------------

  private keyDown(e: KeyboardEvent) {
    if (!this.active) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (e.code === 'Space') {
      e.preventDefault();
      this.spaceDown = true;
      return;
    }
    if (mod && key === 'a') {
      e.preventDefault();
      const layer = this.activeLayer(this.doc);
      this.selection = layer.objects.map((o) => o.id);
      this.afterChange();
      return;
    }
    if (mod && key === 'd') {
      e.preventDefault();
      if (!this.selection.length) return;
      const r = D.duplicateObjects(this.doc, this.selection);
      this.commit(r.doc);
      this.selection = r.ids;
      return;
    }
    if (mod && key === 'g') {
      e.preventDefault();
      if (e.shiftKey) {
        if (this.selection.length !== 1) return;
        const r = D.ungroup(this.doc, this.selection[0]);
        this.commit(r.doc);
        this.selection = r.ids;
      } else {
        const r = D.groupObjects(this.doc, this.selection);
        if (r.id === null) return;
        this.commit(r.doc);
        this.selection = [r.id];
      }
      return;
    }
    if (mod) return;

    if (e.key === 'Escape') {
      if (this.pen) {
        this.pen = null;
        this.drag = null;
        this.onStatus('Path cancelled.');
      } else if (this.drag) {
        this.drag = null;
      } else if (this.anchorSel) {
        this.anchorSel = null;
      } else {
        this.selection = [];
      }
      this.draw();
      this.onChange();
      return;
    }
    if (e.key === 'Enter' && this.pen) {
      e.preventDefault();
      this.finishPen(this.doc, false);
      return;
    }
    if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && !e.altKey && this.tool === 'direct' && this.anchorSel) {
      e.preventDefault();
      this.toggleSmooth(this.anchorSel.id, this.anchorSel.index);
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (this.tool === 'direct' && this.anchorSel) {
        const { id, index } = this.anchorSel;
        this.anchorSel = null;
        this.commit(D.deleteAnchors(this.doc, id, [index]));
      } else if (this.selection.length) {
        this.commit(D.deleteObjects(this.doc, this.selection));
        this.selection = [];
      }
      return;
    }
    if (e.key.startsWith('Arrow')) {
      e.preventDefault();
      if (!this.selection.length) return;
      const step = e.shiftKey ? 0.02 : 0.002;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      this.commit(D.moveObjects(this.doc, this.selection, dx, dy));
      return;
    }
    if (e.key === '[' || e.key === ']') {
      if (!this.selection.length) return;
      const where = e.key === '[' ? 'backward' : 'forward';
      let d = this.doc;
      for (const id of this.selection) d = D.reorder(d, id, where);
      this.commit(d);
      return;
    }
    if (TOOL_KEYS[key] && !e.altKey) {
      this.setTool(TOOL_KEYS[key]);
    }
  }

  // ---- actions for the panels -----------------------------------------

  /** Apply a style change to the selected paths. Live while a control is dragged, one undo step when it ends. */
  styleSelection(patch: { fill?: FillStyle | null; stroke?: StrokeStyle | null }, final: boolean) {
    if (!this.materialId || !this.selectedPaths(this.doc).length) return;
    if (!this.inspectorBase) this.inspectorBase = this.doc;
    const next = D.updatePaths(this.inspectorBase, this.selection, patch);
    if (final) {
      this.studio.finishVectorDrag(this.materialId, this.inspectorBase, next);
      this.inspectorBase = null;
      this.afterChange();
    } else {
      this.live(next);
    }
  }

  /** The style of the first selected path, for the inspector. */
  firstSelectedStyle(): { fill: FillStyle | null; stroke: StrokeStyle | null } | null {
    const p = this.selectedPaths(this.doc)[0];
    return p ? { fill: p.fill, stroke: p.stroke } : null;
  }

  /** What is drawn under the artboard. */
  /** Snapshot the painted texture under the UV panel. */
  async refreshBackdrop() {
    if (!this.materialId) {
      this.backdrop = null;
      this.draw();
      return;
    }
    const id = this.materialId;
    const bitmap = await this.studio.snapshotImage(id);
    if (this.materialId !== id) return; // the material changed while reading
    this.backdrop = bitmap;
    this.draw();
  }

  /** Show a live preview of the painted texture (a canvas the caller keeps updated) under the UV panel. */
  livePreview(canvas: HTMLCanvasElement) {
    this.backdrop = canvas;
    this.draw();
  }

  /** Zoom to a level (1 = fit). */
  /** Brush presets for stroke styles. */
  brushOptions(): BrushPreset[] {
    return this.presets();
  }

  setStrokeBrush(brush: string | null) {
    if (!this.materialId) return;
    if (!this.selectedPaths(this.doc).length) {
      this.style = { ...this.style, stroke: this.style.stroke && { ...this.style.stroke, brush } };
      return;
    }
    const first = this.selectedPaths(this.doc)[0];
    const base = first.stroke ?? { ...DEFAULT_STROKE };
    this.styleSelection({ stroke: { ...base, brush } }, true);
    if (brush) void this.studio.prepareVectorTips(this.materialId);
  }

  /** Layer operations. */
  addLayer() {
    if (!this.materialId) return;
    const added = D.addLayer(this.doc, `Layer ${this.doc.layers.length + 1}`);
    this.layerId = added.id;
    this.commit(added.doc);
  }

  removeLayer(id: number) {
    if (!this.materialId) return;
    const doc = this.doc;
    if (doc.layers.length <= 1) {
      this.onStatus('The last layer cannot be removed.');
      return;
    }
    this.commit(D.removeLayer(doc, id));
    if (this.layerId === id) this.layerId = this.doc.layers[this.doc.layers.length - 1].id;
  }

  updateLayer(id: number, patch: Partial<Pick<VectorLayer, 'name' | 'visible' | 'locked' | 'opacity'>>) {
    if (!this.materialId) return;
    this.commit(D.updateLayer(this.doc, id, patch));
  }

  moveLayer(id: number, dir: 'up' | 'down') {
    if (!this.materialId) return;
    this.commit(D.moveLayer(this.doc, id, dir));
  }

  /** Commit a new document built from a file, as one undo step. */
  importSvg(text: string) {
    if (!this.materialId) return;
    // the imported shapes are added on new layers; what is already on the texture stays
    const incoming = fromSvg(text);
    const doc = structuredClone(this.doc) as VectorDoc;
    const renumber = (o: SceneObject) => {
      o.id = doc.nextId++;
      if (o.type === 'group') o.children.forEach(renumber);
    };
    for (const layer of incoming.layers) {
      layer.objects.forEach(renumber);
      doc.layers.push({ ...layer, id: doc.nextId++, name: `Imported ${doc.layers.length + 1}`, objects: layer.objects });
    }
    this.selection = [];
    this.commit(doc);
    this.onStatus('SVG added as new vector layers. Undo removes them.');
  }

  exportSvg(): string {
    return toSvg(this.doc, 1024);
  }

  /** The hover position, for the status line. */
  hover(): Vec2 | null {
    return this.hoverUv;
  }
}
