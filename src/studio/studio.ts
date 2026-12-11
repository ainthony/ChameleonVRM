import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh';
import { KritaBundle } from './krita/bundle';
import type { BrushPreset } from './krita/kpp';
import type { Tip } from './krita/tips';
import { GpuPainter } from './paint/gl';
import { brushFromPreset, proceduralTip, type Brush } from './paint/brush';
import { PaintTarget, type Layer, type LayerGroup, type LayerMeta } from './paint/target';
import { uvIslandMap, uvSeamPairs, uvSeams, uvWire } from './paint/seams';
import { UvSurface, type SurfacePart } from './surface';
import type { Vec2 } from './vector/geom';
import type { Anchor } from './vector/geom';
import { History } from './vector/history';
import * as D from './vector/document';
import type { StrokeStyle, VectorDoc } from './vector/document';

/**
 * Hosted in another app (ChameleonVRM): the app's own scene is painted, so nothing global may be changed, and the
 * surface under the pointer is found on the GPU (it follows a moving, tracked avatar; a BVH could not).
 */
const HOSTED = !!(globalThis as { __paintHost?: unknown }).__paintHost;

// BVH-accelerated picking for the 3D view.
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
if (!HOSTED) THREE.Mesh.prototype.raycast = acceleratedRaycast;
// Skinned meshes (most of an avatar) are not accelerated by three-mesh-bvh. They are picked
// through a proxy over a copy of their posed geometry, built once per model load (see preparePick).
if (!HOSTED) THREE.SkinnedMesh.prototype.raycast = function (this: THREE.SkinnedMesh, raycaster: THREE.Raycaster, hits: THREE.Intersection[]) {
  const proxy = this.userData.pickProxy as THREE.Mesh | undefined;
  if (!proxy) return;
  proxy.matrixWorld.copy(this.matrixWorld);
  proxy.material = this.material;
  acceleratedRaycast.call(proxy, raycaster, hits);
};

/** Pose a skinned mesh once and build a BVH over the posed triangles. The model is not animated, so the pose holds. */
function preparePick(mesh: THREE.SkinnedMesh) {
  const src = mesh.geometry;
  const n = src.attributes.position.count;
  mesh.skeleton.update();
  const pos = new Float32Array(n * 3);
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    // applyBoneTransform reads the bind position from `v` and writes the posed one back into it
    v.fromBufferAttribute(src.attributes.position, i);
    mesh.applyBoneTransform(i, v);
    pos[i * 3] = v.x;
    pos[i * 3 + 1] = v.y;
    pos[i * 3 + 2] = v.z;
  }
  const posed = new THREE.BufferGeometry();
  posed.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (src.attributes.uv) posed.setAttribute('uv', src.attributes.uv);
  // the BVH reorders the index in place, so it gets its own copy and the rendered mesh is untouched
  if (src.index) posed.setIndex(src.index.clone());
  posed.computeBoundsTree();
  mesh.userData.pickProxy = new THREE.Mesh(posed);
}

export type PaintMode = 'brush' | 'erase';

/** One paintable texture of the host app: several materials can share it. */
export interface HostGroup {
  id: string;
  key: string;
  name: string;
  materials: THREE.Material[];
}
/** Everything the Studio needs from the app it is embedded in. The app owns the renderer, scene and camera. */
export interface HostConfig {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.Camera;
  /** The painted model (the avatar's scene). */
  root(): THREE.Object3D;
  groups(): HostGroup[];
  /** The group's own texture as an image (drawn under the paint on the UV panel), or null. */
  baseImage(groupId: string): CanvasImageSource | null;
}

/** Mirror axes in UV space. */
export type Symmetry = { x: boolean; xAt: number; y: boolean; yAt: number };

export interface BrushSettings {
  size: number; // texels at the target's resolution
  color: string; // sRGB hex
  flow: number; // 0..1
  opacity: number; // 0..1
  stabilizer: number; // 0..0.95
  rotate?: 'fixed' | 'direction' | 'stylus'; // what turns the brush tip
  angle?: number; // degrees, added to the tip's angle
}

/** A point on a painted surface: its UV and the material it belongs to. */
export interface SurfaceHit {
  u: number;
  v: number;
  materialId: string;
}

/** A material that has UVs. `key` is its name, stable across model reloads; `id` is per load. */
export interface PaintableMaterial {
  id: string;
  key: string;
  name: string;
  material: THREE.Material;
}

/** One undoable action, most recent last. */
export interface Edit {
  kind: 'raster' | 'vector';
  materialId: string;
}

interface StrokeState {
  pointerId: number;
  materialId: string;
  target: PaintTarget;
  smooth: { u: number; v: number } | null;
}

const DEMO_TIP_KEY = 'proc:circle:0.90';
const DEMO_HARDNESS = 0.9;

/**
 * The studio owns the 3D view, the paint targets (one per material), the vector documents
 * (one per material, keyed by material name so they survive a model reload), the Krita tips,
 * and one undo stack for both raster and vector edits.
 *
 * Input from either panel arrives as a UV point on a material: the 3D view picks one, the UV
 * panel already has one. The stroke and vector code below works on UV points only.
 */
/** A small marker sprite drawn the way the UV panel draws anchors (square) and handles (round). */
function markerTexture(kind: 'square' | 'circle', fill: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 16;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000';
  if (kind === 'square') {
    g.fillRect(0, 0, 16, 16);
    g.fillStyle = fill;
    g.fillRect(2, 2, 12, 12);
  } else {
    g.beginPath();
    g.arc(8, 8, 8, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = fill;
    g.beginPath();
    g.arc(8, 8, 6, 0, Math.PI * 2);
    g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  return t;
}

/** Marker points over the model: anchors and handles, sized in pixels. */
function makeMarkers(kind: 'square' | 'circle', fill: string, size: number): THREE.Points {
  const m = new THREE.Points(
    new THREE.BufferGeometry(),
    new THREE.PointsMaterial({ map: markerTexture(kind, fill), size, sizeAttenuation: false, depthTest: true, transparent: true, alphaTest: 0.5 }),
  );
  m.renderOrder = 999;
  m.frustumCulled = false;
  m.visible = false;
  return m;
}

/** Materials of the overlay lines. Their resolution follows the view size (see Studio.resize). */
const lineMaterials = new Set<LineMaterial>();

/**
 * Line segments over the model, a few pixels wide like the UV panel's strokes (WebGL lines are 1 px).
 * Colours come per vertex, so each path keeps its own stroke colour.
 */
function makeLines(widthPx: number, order = 998): LineSegments2 {
  const mat = new LineMaterial({ linewidth: widthPx, vertexColors: true, depthTest: true, depthWrite: false, transparent: true });
  lineMaterials.add(mat);
  const m = new LineSegments2(new LineSegmentsGeometry(), mat);
  m.renderOrder = order;
  m.frustumCulled = false;
  m.visible = false;
  return m;
}

/** Replace a line object's segments: positions and colours, 3 floats per vertex, 2 vertices per segment. */
function setSegments(obj: LineSegments2, positions: number[], colors: number[]) {
  const g = new LineSegmentsGeometry();
  g.setPositions(positions);
  g.setColors(colors);
  obj.geometry.dispose();
  obj.geometry = g;
}

/** Sample the cubic curves between anchors, as UV polylines (one per segment). */
function curvePolylines(anchors: readonly Anchor[], closed: boolean): { u: number; v: number }[][] {
  const out: { u: number; v: number }[][] = [];
  const n = anchors.length;
  if (n < 2) return out;
  const count = closed ? n : n - 1;
  for (let i = 0; i < count; i++) {
    const a = anchors[i];
    const b = anchors[(i + 1) % n];
    const p0 = a.p;
    const p1 = a.out ?? a.p;
    const p2 = b.in ?? b.p;
    const p3 = b.p;
    const pts: { u: number; v: number }[] = [];
    for (let k = 0; k <= 8; k++) {
      const t = k / 8;
      const m = 1 - t;
      pts.push({
        u: m * m * m * p0.x + 3 * m * m * t * p1.x + 3 * m * t * t * p2.x + t * t * t * p3.x,
        v: m * m * m * p0.y + 3 * m * m * t * p1.y + 3 * m * t * t * p2.y + t * t * t * p3.y,
      });
    }
    out.push(pts);
  }
  return out;
}

/** Put UV polylines on the surface as line segments. Points that are off the model break the line. */
/** Polylines in UV, each with its colour, become line segments on the surface. */
function setLines(obj: LineSegments2, surf: UvSurface, polylines: { pts: { u: number; v: number }[]; color: string }[], casing?: LineSegments2) {
  const out: number[] = [];
  const col: number[] = [];
  for (const { pts, color } of polylines) {
    const c = new THREE.Color(color);
    const P: (THREE.Vector3 | null)[] = pts.map((q) => surf.near(q.u, q.v));
    // a step that is far longer than its neighbours crosses from one UV island to another: it is not drawn
    const steps: number[] = [];
    for (let i = 1; i < P.length; i++) if (P[i] && P[i - 1]) steps.push(P[i]!.distanceTo(P[i - 1]!));
    const median = steps.length ? [...steps].sort((x, y) => x - y)[steps.length >> 1] : 0;
    const limit = Math.max(median * 6, surf.span * 0.01);
    for (let i = 1; i < P.length; i++) {
      const p = P[i], prev = P[i - 1];
      if (p && prev && p.distanceTo(prev) <= limit) out.push(prev.x, prev.y, prev.z, p.x, p.y, p.z), col.push(c.r, c.g, c.b, c.r, c.g, c.b);
    }
  }
  setSegments(obj, out, col);
  // a white edge under the line, so it reads on any colour of skin or cloth
  if (casing) setSegments(casing, out, col.map(() => 1));
}

const ISLAND_SIZE = 1024;

/** What a saved texture's paint holds: its layers (metadata + one PNG each), and the folders. */
export type PaintEntry = { layers: LayerMeta[]; images: (Blob | null)[]; groups?: LayerGroup[]; masks?: (Blob | null)[] };

export class Studio {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  readonly painter: GpuPainter;
  model: THREE.Object3D = new THREE.Group();
  /** Set when embedded in an app. */
  readonly host: HostConfig | null;
  /** While false the Studio ignores the pointer (the app's own camera controls have the canvas). */
  active = true;
  /** Host mode: material uuid -> group id, and the group's mask id while a mask is being drawn. */
  private matToId = new Map<string, string>();
  private maskOf = new Map<string, string>();
  private maskSpecs = new Map<string, { material: THREE.Material; base: THREE.Texture | null; fill: 'black' | 'white' | 'clear' }>();
  /** Called when a paint target is created (the app binds its texture to the model). */
  onTarget: ((id: string, target: PaintTarget) => void) | null = null;
  /** Paint targets by material id (uuid of the current load). */
  readonly targets = new Map<string, PaintTarget>();
  /** Vector documents with undo, by material key. */
  readonly vectors = new Map<string, History<VectorDoc>>();
  /** UV seam segments per material id, and the full UV wireframe per material id. */
  readonly seams = new Map<string, Float32Array>();
  /** Matching seam edges per material (see uvSeamPairs), with a coarse grid to find the ones near a point. */
  /** Which UV island covers each texel, per material (see uvIslandMap), so strokes can stay inside their island. */
  private islandMaps = new Map<string, { data: Uint8Array; base: number }>();
  private clipIslands = true;
  private seamPairs = new Map<string, { rec: Float32Array; grid: Map<number, number[]> }>();
  readonly wires = new Map<string, Float32Array>();
  /** Material id -> key, for the current load. */
  readonly keyOf = new Map<string, string>();
  /** Keys of materials hidden from the 3D model (Chameleon's texture hide). Survives reloads. */
  readonly hidden = new Set<string>();

  bundle: KritaBundle | null = null;
  preset: BrushPreset | null = null;
  mode: PaintMode = 'brush';
  settings: BrushSettings = { size: 60, color: '#2b2118', flow: 1, opacity: 1, stabilizer: 0 };
  // ---- vector anchors on the 3D model ----------------------------------
  private surfaces = new Map<string, UvSurface>();
  // the overlay matches the UV panel: white square anchors, yellow when selected, blue round handles,
  // each path in its own stroke colour, and the pen draft in gold
  private anchorHandles = makeMarkers('square', '#ffffff', 12);
  private selectedHandles = makeMarkers('square', '#ffd166', 12);
  private handleDots = makeMarkers('circle', '#4cc9f0', 7);
  private pathLines = makeLines(2.5);
  private pathCasing = makeLines(6.5, 997);
  private draftCasing = makeLines(6.5, 997);
  private handleLines = makeLines(1.5);
  private draftLines = makeLines(2.5);
  /** Every visible anchor and handle with its UV and 3D point, for snapping clicks. */
  private handleSamples: { u: number; v: number; p: THREE.Vector3 }[] = [];

  /** The UV-to-surface map of a material, built on first use and kept until the model changes. */
  private surfaceFor(materialId: string): UvSurface | null {
    const known = this.surfaces.get(materialId);
    if (known) return known;
    const parts: SurfacePart[] = [];
    this.model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry.attributes.uv) return;
      const geo = mesh.geometry;
      // skinned meshes are drawn posed, so their positions come from the posed copy used for picking
      const posed = (mesh as THREE.SkinnedMesh).isSkinnedMesh ? (mesh.userData.pickProxy as THREE.Mesh | undefined)?.geometry : undefined;
      const position = (this.host ? geo : posed ?? geo).attributes.position as THREE.BufferAttribute;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const groups = geo.groups.length ? geo.groups : [{ start: 0, count: geo.index ? geo.index.count : position.count, materialIndex: 0 }];
      for (const g of groups) {
        if (this.idOf(mats[g.materialIndex ?? 0]) !== materialId) continue;
        parts.push({ position, uv: geo.attributes.uv as THREE.BufferAttribute, index: geo.index, start: g.start, count: g.count, matrix: mesh.matrixWorld, mesh: this.host ? mesh : undefined });
      }
    });
    if (!parts.length) return null;
    const surf = new UvSurface(parts);
    this.surfaces.set(materialId, surf);
    return surf;
  }

  /** Draw a material's vector paths on the model: their curves, anchors and handles, and the pen draft. */
  showHandles(materialId: string | null, selected: readonly unknown[], on: boolean, draft: readonly Anchor[] = [], hover: Vec2 | null = null) {
    this.handleArgs = on && materialId ? { materialId, selected, draft, hover } : null;
    this.buildHandles(materialId, selected, on, draft, hover);
  }

  /** The last overlay request: while the avatar moves it is rebuilt every frame from the new pose. */
  private handleArgs: { materialId: string; selected: readonly unknown[]; draft: readonly Anchor[]; hover: Vec2 | null } | null = null;

  private buildHandles(materialId: string | null, selected: readonly unknown[], on: boolean, draft: readonly Anchor[], hover: Vec2 | null) {
    const surf = on && materialId ? this.surfaceFor(materialId) : null;
    const all = [this.anchorHandles, this.selectedHandles, this.handleDots, this.pathCasing, this.draftCasing, this.pathLines, this.handleLines, this.draftLines];
    for (const o of all) o.visible = !!surf;
    this.handleSamples = [];
    if (surf && materialId) {
      const anchors = { all: [] as number[], sel: [] as number[] };
      const handles: number[] = [];
      const handleSegs: number[] = [];
      const lines: { pts: { u: number; v: number }[]; color: string }[] = [];
      const add = (arr: number[], u: number, v: number) => {
        const p = surf.near(u, v);
        if (!p) return null;
        arr.push(p.x, p.y, p.z);
        this.handleSamples.push({ u, v, p });
        return p;
      };
      for (const { obj } of D.allObjects(this.vectorDoc(materialId))) {
        if (obj.type !== 'path') continue;
        const isSel = selected.includes(obj.id);
        const color = obj.stroke?.color ?? '#ffffff';
        // a path with a Krita brush is drawn by that brush: its outline line would sit on top of it, so it is hidden
        // (the fill and the anchors and handles stay)
        if (!obj.stroke?.brush) for (const pts of curvePolylines(obj.anchors, obj.closed)) lines.push({ pts, color });
        // anchors and handles only on the selected paths
        if (!isSel) continue;
        for (const a of obj.anchors) {
          const ap = add(anchors.sel, a.p.x, a.p.y);
          for (const h of [a.in, a.out]) {
            if (!h) continue;
            const hp = add(handles, h.x, h.y);
            if (ap && hp) handleSegs.push(ap.x, ap.y, ap.z, hp.x, hp.y, hp.z);
          }
        }
      }
      // the pen draft, as on the UV panel: anchors are white squares, handles blue dots, the curve gold.
      // The rubber band runs from the last anchor to the pointer.
      for (const a of draft) {
        const ap = add(anchors.all, a.p.x, a.p.y);
        for (const h of [a.in, a.out]) {
          if (!h) continue;
          const hp = add(handles, h.x, h.y);
          if (ap && hp) handleSegs.push(ap.x, ap.y, ap.z, hp.x, hp.y, hp.z);
        }
      }
      const draftLines = curvePolylines(draft, false).map((pts) => ({ pts, color: '#ffd166' }));
      if (hover && draft.length) draftLines.push({ pts: [{ u: draft[draft.length - 1].p.x, v: draft[draft.length - 1].p.y }, { u: hover.x, v: hover.y }], color: '#ffd166' });
      setLines(this.pathLines, surf, lines, this.pathCasing);
      setLines(this.draftLines, surf, draftLines, this.draftCasing);
      const blue = new THREE.Color('#4cc9f0');
      const blueVerts: number[] = [];
      for (let i = 0; i < handleSegs.length; i += 3) blueVerts.push(blue.r, blue.g, blue.b);
      setSegments(this.handleLines, handleSegs, blueVerts);
      this.anchorHandles.geometry.setAttribute('position', new THREE.Float32BufferAttribute(anchors.all, 3));
      this.selectedHandles.geometry.setAttribute('position', new THREE.Float32BufferAttribute(anchors.sel, 3));
      this.handleDots.geometry.setAttribute('position', new THREE.Float32BufferAttribute(handles, 3));
      if (!this.anchorHandles.parent) this.scene.add(...all);
    }
    this.requestRender();
  }

  /** The UV of the visible anchor or handle nearest a client point (within 12 px), so a 3D click can grab it exactly. */
  snapToHandle(clientX: number, clientY: number): { u: number; v: number } | null {
    if (!this.anchorHandles.visible || !this.handleSamples.length) return null;
    this.camera.updateMatrixWorld();
    const r = this.canvas.getBoundingClientRect();
    const v = new THREE.Vector3();
    let best: { u: number; v: number; d: number } | null = null;
    for (const s of this.handleSamples) {
      v.copy(s.p).project(this.camera);
      const d = Math.hypot(r.left + ((v.x + 1) / 2) * r.width - clientX, r.top + ((1 - v.y) / 2) * r.height - clientY);
      if (d <= 12 && (!best || d < best.d)) best = { u: s.u, v: s.v, d };
    }
    return best ? { u: best.u, v: best.v } : null;
  }

  /** Draw the next frame even if nothing else changed. */
  requestRender() {
    this.dirty = true;
  }

  /** Called every few frames while a stroke or vector drag changes a texture, with the material id. */
  onLivePreview: ((materialId: string) => void) | null = null;
  private liveVectorId: string | null = null;
  private previewTick = 0;
  private previewCanvas = document.createElement('canvas');
  private paintLayerCanvas = document.createElement('canvas');

  /** A small copy of a material's painted texture, read back from the GPU. */
  livePreview(materialId: string, size: number): HTMLCanvasElement | null {
    const t = this.targets.get(materialId);
    if (!t) return null;
    const w = size;
    const h = Math.max(1, Math.round((size * t.height) / t.width));
    if (this.previewCanvas.width !== w || this.previewCanvas.height !== h) {
      this.previewCanvas.width = w;
      this.previewCanvas.height = h;
    }
    const px = t.readbackAt(w, h);
    const ctx = this.previewCanvas.getContext('2d')!;
    const base = this.host && !materialId.startsWith('mask:') ? this.host.baseImage(materialId) : null;
    if (this.host) {
      // overlay only: the texture goes underneath, the paint over it
      this.paintLayerCanvas.width = w;
      this.paintLayerCanvas.height = h;
      this.paintLayerCanvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), w, h), 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (base) ctx.drawImage(base, 0, 0, w, h);
      ctx.drawImage(this.paintLayerCanvas, 0, 0);
    } else ctx.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), w, h), 0, 0);
    return this.previewCanvas;
  }

  /** Called when the texture is idle again after a stroke or a vector edit. */
  onTextureIdle: (() => void) | null = null;
  private backdropWanted = false;
  private markBackdrop() {
    this.backdropWanted = true;
  }

  /** Mirror axes in UV space (0..1). A stroke is also drawn reflected across each enabled axis, on the same texture. */
  private sym: Symmetry = { x: false, xAt: 0.5, y: false, yAt: 0.5 };

  get symmetry(): Readonly<Symmetry> {
    return this.sym;
  }

  setSymmetry(patch: Partial<Symmetry>) {
    const clamp = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);
    this.sym = { ...this.sym, ...patch, xAt: clamp(patch.xAt ?? this.sym.xAt), yAt: clamp(patch.yAt ?? this.sym.yAt) };
    this.changed();
  }

  /** The reflections of a UV point across the enabled symmetry axes (not including the point itself). */
  private mirrorPoints(u: number, v: number): [number, number][] {
    const { x, xAt, y, yAt } = this.sym;
    if (!x && !y) return [];
    const out: [number, number][] = [];
    const add = (a: number, b: number) => {
      if (Math.abs(a - u) < 1e-6 && Math.abs(b - v) < 1e-6) return; // on the axis: no separate mirror
      if (out.some(([p, q]) => Math.abs(p - a) < 1e-6 && Math.abs(q - b) < 1e-6)) return;
      out.push([a, b]);
    };
    const mu = 2 * xAt - u;
    const mv = 2 * yAt - v;
    if (x) add(mu, v);
    if (y) add(u, mv);
    if (x && y) add(mu, mv);
    return out;
  }

  /** Resolution for targets created from now on. */
  resolution = 2048;
  readonly timing = { frameMs: 0, updateMs: 0, frames: 0 };
  /** Set by the app: called for every pointer event on the 3D canvas, with the surface point under it. */
  onSurface: (kind: 'down' | 'move' | 'up' | 'hover' | 'break', hit: SurfaceHit | null, e: PointerEvent) => void = () => {};
  /** Where the held pointer last was on the surface, and how many UV units one pixel of it has covered lately. */
  private trail: { x: number; y: number; u: number; v: number; id: string; rate: number } | null = null;
  /** Whether pointer movement without a button should report hover (the pen's rubber band). */
  wantHover = false;
  /** Vector drags follow the target texture through other meshes in front of it. */
  occludedDrag = false;
  onChange: () => void = () => {};
  onStatus: (msg: string) => void = () => {};

  private readonly canvas: HTMLCanvasElement;
  private readonly raycaster = new THREE.Raycaster();
  private readonly tips = new Map<string, Tip>();
  private currentTip: Tip | null = null;
  private currentTipKey = DEMO_TIP_KEY;
  private stroke: StrokeState | null = null;
  private strokeSeed = 1;
  private disposed = false;
  private rafId = 0;
  private listeners: Array<() => void> = [];
  private vectorPending = new Set<string>();
  private edits: Edit[] = [];
  /** Undone edits waiting to be redone; a new edit forgets them. */
  private redone: Edit[] = [];

  private pushEdit(e: Edit) {
    this.edits.push(e);
    this.redone.length = 0;
  }

  private home: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;

  constructor(canvas: HTMLCanvasElement, host?: HostConfig) {
    this.canvas = canvas;
    this.host = host ?? null;
    this.tips.set(DEMO_TIP_KEY, proceduralTip(DEMO_HARDNESS, 'circle'));
    this.currentTip = this.tips.get(DEMO_TIP_KEY)!;
    if (host) {
      this.renderer = host.renderer;
      this.scene = host.scene;
      this.camera = host.camera as THREE.PerspectiveCamera;
      this.painter = new GpuPainter(this.renderer);
      this.model = host.root();
      // the app moves its own camera; this stands in for orbit controls where the Studio reads them
      this.controls = { enabled: true, update: () => false, target: new THREE.Vector3(), dispose() {} } as unknown as OrbitControls;
      this.bind();
      return;
    }
    this.scene = new THREE.Scene();
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x1b1d22, 1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.painter = new GpuPainter(this.renderer);

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 100);
    this.camera.position.set(0, 0.4, 3.4);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    // one wheel notch zooms a useful amount, and the view can go from far away to close up
    this.controls.zoomSpeed = 1.6;
    this.controls.minDistance = 0.05;
    this.controls.maxDistance = 25;
    // left button paints or edits; right-drag orbits, middle-drag pans, the wheel zooms
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE } as unknown as OrbitControls['mouseButtons'];
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(2, 3, 4);
    this.scene.add(key);
    this.scene.add(this.model);

    this.resize();
    this.bind();
    this.loop();
  }

  // ---- setup ----------------------------------------------------------

  resize() {
    if (this.host) { this.dirty = true; return; } // the app sizes its own canvas
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    for (const m of lineMaterials) m.resolution.set(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  private bind() {
    const c = this.canvas;
    const on = <K extends keyof HTMLElementEventMap>(t: EventTarget, type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      t.addEventListener(type, fn as EventListener);
      this.listeners.push(() => t.removeEventListener(type, fn as EventListener));
    };
    // pointerdown runs in the capture phase, before the orbit controls read `enabled`, so a gesture
    // that starts on an editable texture can stop the camera from orbiting
    c.addEventListener('pointerdown', this.onPointerDown, { capture: true });
    this.listeners.push(() => c.removeEventListener('pointerdown', this.onPointerDown, { capture: true }));
    on(c, 'pointermove', (e) => this.pointerMove(e));
    on(c, 'pointerup', (e) => this.pointerEnd(e));
    on(c, 'pointercancel', (e) => this.pointerEnd(e));
    // a gesture released outside the canvas never reaches it: the orbit control must come back anyway,
    // or the wheel (which the control ignores while disabled) stops working
    on(window, 'pointerup', () => { this.controls.enabled = true; });
    // a wheel step moves the camera with damping, over several frames: keep drawing until it settles
    const wheel = () => { this.settle = 40; this.dirty = true; };
    c.addEventListener('wheel', wheel, { passive: true });
    this.listeners.push(() => c.removeEventListener('wheel', wheel));
    on(window, 'pointercancel', () => { this.controls.enabled = true; });
    on(window, 'resize', () => this.resize());
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    for (const off of this.listeners) off();
    this.controls.dispose();
    for (const t of this.targets.values()) t.dispose();
    this.targets.clear();
    this.clearModel();
    this.painter.dispose();
    this.pickRT?.dispose();
    this.pickMat?.dispose();
    if (!this.host) this.renderer.dispose();
  }

  resetCamera() {
    if (!this.home) return;
    this.camera.position.copy(this.home.pos);
    this.controls.target.copy(this.home.target);
    this.controls.update();
  }

  // ---- models ---------------------------------------------------------

  private clearModel() {
    if (this.host) return;
    for (const child of [...this.model.children]) {
      child.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.geometry.disposeBoundsTree?.();
          mesh.geometry.dispose();
        }
      });
      this.model.remove(child);
    }
  }

  /** True when a paint stroke exists that a model load would discard. Vector documents are kept. */
  hasRasterWork(): boolean {
    for (const t of this.targets.values()) if (t.canUndo) return true;
    return false;
  }

  /**
   * Replace the model. Raster paint targets are rebuilt (the caller asks first when there is paint),
   * vector documents are kept by material name, and hidden materials stay hidden.
   */
  setModel(root: THREE.Object3D): number {
    for (const t of this.targets.values()) t.dispose();
    this.targets.clear();
    this.clearModel();
    this.model.add(root);
    this.model.updateMatrixWorld(true);
    this.surfaces.clear();
    let paintable = 0;
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      if (mesh.geometry.attributes.uv) paintable++;
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) preparePick(mesh as THREE.SkinnedMesh);
      else mesh.geometry.computeBoundsTree?.();
    });
    this.materialList();
    this.applyHidden();
    // a paint target (GPU buffers, one per material) is created only when a material is first painted or
    // has vector drawings; creating them all at load costs gigabytes on a multi-material model
    this.computeSeams(root);
    this.edits = this.edits.filter((e) => e.kind === 'vector');
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3()).length() || 1;
    const center = box.getCenter(new THREE.Vector3());
    this.controls.target.copy(center);
    this.camera.position.copy(center).add(new THREE.Vector3(0, size * 0.1, size * 0.9));
    this.controls.update();
    this.home = { pos: this.camera.position.clone(), target: this.controls.target.clone() };
    this.onStatus(paintable ? `Model loaded: ${paintable} paintable mesh(es).` : 'Model loaded, but no mesh has UV coordinates to paint on.');
    this.changed();
    return paintable;
  }

  /** A UV sphere with a checker texture, so editing can be seen without a model. */
  loadDemoModel(): number {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 512;
    const g = canvas.getContext('2d')!;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        g.fillStyle = (x + y) % 2 ? '#c9c2b5' : '#8a8f99';
        g.fillRect(x * 64, y * 64, 64, 64);
      }
    }
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.flipY = false;
    const material = new THREE.MeshStandardMaterial({ map, roughness: 0.7, metalness: 0, name: 'Sphere' });
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 128, 96), material);
    sphere.name = 'demo-sphere';
    const root = new THREE.Group();
    root.add(sphere);
    return this.setModel(root);
  }

  async loadGlb(buffer: ArrayBuffer): Promise<number> {
    const gltf = await new GLTFLoader().parseAsync(buffer, '');
    return this.setModel(gltf.scene);
  }

  /** Where the model's UVs are cut and how they lie, per material id. Drawn on the UV panel as a guide. */
  private computeSeams(root: THREE.Object3D) {
    this.seams.clear();
    this.wires.clear();
    this.seamPairs.clear();
    this.islandMaps.clear();
    const pairParts = new Map<string, number[]>();
    const seamParts = new Map<string, number[]>();
    const wireParts = new Map<string, number[]>();
    const flat = (attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, size: number) => {
      const out = new Float32Array(attr.count * size);
      for (let i = 0; i < attr.count; i++) {
        out[i * size] = attr.getX(i);
        if (size > 1) out[i * size + 1] = attr.getY(i);
        if (size > 2) out[i * size + 2] = attr.getZ(i);
      }
      return out;
    };
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry.attributes.uv) return;
      const geo = mesh.geometry;
      const uv = flat(geo.attributes.uv, 2);
      const seg = uvSeams(flat(geo.attributes.position, 3), uv, geo.index ? geo.index.array : null);
      const wire = uvWire(uv, geo.index ? geo.index.array : null);
      const pairs = uvSeamPairs(flat(geo.attributes.position, 3), uv, geo.index ? geo.index.array : null);
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m) continue;
        const id = this.idOf(m);
        seamParts.set(id, [...(seamParts.get(id) ?? []), ...seg]);
        wireParts.set(id, [...(wireParts.get(id) ?? []), ...wire]);
        const pp = pairParts.get(id) ?? [];
        for (let i = 0; i < pairs.length; i++) pp.push(pairs[i]);
        pairParts.set(id, pp);
        const im = this.islandMaps.get(id) ?? { data: new Uint8Array(ISLAND_SIZE * ISLAND_SIZE), base: 0 };
        im.base = uvIslandMap(uv, geo.index ? geo.index.array : null, ISLAND_SIZE, im.data, im.base);
        this.islandMaps.set(id, im);
      }
    });
    for (const [id, t] of this.targets) {
      const im = this.islandMaps.get(id);
      t.setIslandMap(im ? im.data : null, ISLAND_SIZE);
    }
    for (const [id, list] of seamParts) this.seams.set(id, new Float32Array(list));
    for (const [id, list] of wireParts) this.wires.set(id, new Float32Array(list));
    const G = 64;
    for (const [id, list] of pairParts) {
      const rec = new Float32Array(list);
      const grid = new Map<number, number[]>();
      for (let r = 0; r < rec.length / 12; r++) {
        const o = r * 12;
        const x0 = Math.max(0, Math.floor(Math.min(rec[o], rec[o + 2]) * G));
        const x1 = Math.min(G - 1, Math.floor(Math.max(rec[o], rec[o + 2]) * G));
        const y0 = Math.max(0, Math.floor(Math.min(rec[o + 1], rec[o + 3]) * G));
        const y1 = Math.min(G - 1, Math.floor(Math.max(rec[o + 1], rec[o + 3]) * G));
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) (grid.get(y * G + x) ?? grid.set(y * G + x, []).get(y * G + x)!).push(r);
      }
      this.seamPairs.set(id, { rec, grid });
    }
  }

  /**
   * Where a brush stamp at (u, v) lands on the other side of any UV seam within `radius` (UV units): the same
   * spot of the model, seen from the neighbouring island. Painting these too makes a stroke carry across a seam
   * instead of stopping at the edge of the island. `key` identifies the seam edge, so each keeps its own stroke.
   */
  seamCopies(materialId: string, u: number, v: number, radius: number): { key: number; u: number; v: number }[] {
    const sp = this.seamPairs.get(materialId);
    if (!sp) return [];
    const G = 64;
    const out: { key: number; u: number; v: number }[] = [];
    const seen = new Set<number>();
    const cx0 = Math.max(0, Math.floor((u - radius) * G)), cx1 = Math.min(G - 1, Math.floor((u + radius) * G));
    const cy0 = Math.max(0, Math.floor((v - radius) * G)), cy1 = Math.min(G - 1, Math.floor((v + radius) * G));
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        for (const r of sp.grid.get(cy * G + cx) ?? []) {
          if (seen.has(r)) continue;
          seen.add(r);
          const o = r * 12;
          const r12 = sp.rec;
          const ax = r12[o + 2] - r12[o], ay = r12[o + 3] - r12[o + 1];
          const al = Math.hypot(ax, ay);
          if (al < 1e-9) continue;
          let t = ((u - r12[o]) * ax + (v - r12[o + 1]) * ay) / (al * al);
          if (t < 0 || t > 1) continue;
          // inward normal of the edge on this side: towards the triangle's third corner
          let nx = -ay / al, ny = ax / al;
          if ((r12[o + 4] - r12[o]) * nx + (r12[o + 5] - r12[o + 1]) * ny < 0) { nx = -nx; ny = -ny; }
          const d = (u - r12[o]) * nx + (v - r12[o + 1]) * ny; // how far inside this island the stamp is
          if (Math.abs(d) > radius) continue;
          const bx = r12[o + 8] - r12[o + 6], by = r12[o + 9] - r12[o + 7];
          const bl = Math.hypot(bx, by);
          let mx = -by / bl, my = bx / bl;
          if ((r12[o + 10] - r12[o + 6]) * mx + (r12[o + 11] - r12[o + 7]) * my < 0) { mx = -mx; my = -my; }
          const k = d * (bl / al); // the same distance on the model, in the other island's UV scale
          t = Math.min(1, Math.max(0, t));
          out.push({ key: r, u: r12[o + 6] + bx * t - mx * k, v: r12[o + 7] + by * t - my * k });
        }
      }
    }
    return out;
  }

  /** Seam segments for a material (empty if it has none). */
  seamsFor(materialId: string): Float32Array {
    return this.seams.get(materialId) ?? new Float32Array(0);
  }

  /** UV wireframe for a material. */
  wireFor(materialId: string): Float32Array {
    return this.wires.get(materialId) ?? new Float32Array(0);
  }

  /**
   * Paintable materials of the current model, with stable keys (the material name, numbered when
   * names repeat). Also refreshes `keyOf`.
   */
  materialList(): PaintableMaterial[] {
    if (this.host) {
      this.matToId.clear();
      return this.host.groups().map((g) => {
        for (const m of g.materials) this.matToId.set(m.uuid, g.id);
        this.keyOf.set(g.id, g.key);
        return { id: g.id, key: g.key, name: g.name, material: g.materials[0] };
      });
    }
    const out: PaintableMaterial[] = [];
    const seen = new Set<string>();
    const used = new Map<string, number>();
    this.model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry.attributes.uv) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (!m || seen.has(m.uuid)) continue;
        seen.add(m.uuid);
        const base = m.name || 'Material';
        const n = used.get(base) ?? 0;
        used.set(base, n + 1);
        const key = n ? `${base} (${n + 1})` : base;
        this.keyOf.set(m.uuid, key);
        out.push({ id: m.uuid, key, name: key, material: m });
      }
    });
    return out;
  }

  /** Alias kept for callers that only need the list. */
  paintableMaterials(): PaintableMaterial[] {
    return this.materialList();
  }

  /** The id a material is painted under: its texture group when hosted, else its own uuid. */
  private idOf(m: THREE.Material | undefined | null): string {
    if (!m) return '';
    return this.host ? this.matToId.get(m.uuid) ?? m.uuid : m.uuid;
  }

  /** Paint a mask for a texture group: its own target, shown in place of the group while it is drawn. Returns the id to paint under. */
  beginMask(groupId: string, key: string, base: THREE.Texture | null, fill: 'black' | 'white' = 'black'): string {
    const entry = this.materialList().find((m) => m.id === groupId);
    const id = `mask:${groupId}:${key}`;
    if (!entry) return groupId;
    this.keyOf.set(id, `mask:${this.keyOf.get(groupId) ?? groupId}:${key}`);
    if (!this.maskSpecs.has(id)) this.maskSpecs.set(id, { material: entry.material, base, fill });
    this.maskOf.set(groupId, id);
    this.changed();
    return id;
  }

  /** Back to painting the texture itself. */
  endMask(groupId: string) {
    this.maskOf.delete(groupId);
    this.changed();
  }

  maskId(groupId: string): string | null {
    return this.maskOf.get(groupId) ?? null;
  }

  /** Drop a mask target (after the app has taken its pixels). */
  discardMask(id: string) {
    this.targets.get(id)?.dispose();
    this.targets.delete(id);
    this.maskSpecs.delete(id);
    for (const [g, m] of this.maskOf) if (m === id) this.maskOf.delete(g);
  }

  /** The paint target of a texture group or mask id, only if it exists. */
  targetOf(id: string): PaintTarget | null {
    return this.targets.get(id) ?? null;
  }

  /** The paint target for a material, created on first use. */
  ensureTarget(materialId: string): PaintTarget | null {
    let t = this.targets.get(materialId);
    if (t) return t;
    const mask = this.maskSpecs.get(materialId);
    if (mask) {
      t = new PaintTarget(this.painter, mask.material, this.resolution, this.resolution, { detached: true, base: mask.base, baseFill: mask.fill });
    } else {
      const entry = this.materialList().find((m) => m.id === materialId);
      if (!entry) return null;
      t = new PaintTarget(this.painter, entry.material, this.resolution, this.resolution, this.host ? { detached: true, baseFill: 'clear' } : {});
    }
    if (this.host && !materialId.startsWith('mask:')) t.backdrop = () => this.host!.baseImage(materialId);
    const im = this.islandMaps.get(materialId);
    if (im) t.setIslandMap(im.data, ISLAND_SIZE);
    t.clipIslands = this.clipIslands;
    this.targets.set(materialId, t);
    this.onTarget?.(materialId, t);
    return t;
  }

  /** Keep each stroke inside the UV island it is painted on, so paint cannot spill into the gaps or a neighbour. */
  setClipIslands(on: boolean) {
    this.clipIslands = on;
    for (const t of this.targets.values()) t.clipIslands = on;
  }

  get clipsIslands(): boolean {
    return this.clipIslands;
  }

  /** The material's display name for the UI. */
  nameOf(materialId: string): string {
    return this.keyOf.get(materialId) ?? materialId;
  }

  // ---- hide / show (Chameleon's texture hide) --------------------------

  isHidden(materialId: string): boolean {
    return this.hidden.has(this.nameOf(materialId));
  }

  setHidden(materialId: string, hidden: boolean) {
    const key = this.nameOf(materialId);
    if (hidden) this.hidden.add(key);
    else this.hidden.delete(key);
    this.applyHidden();
    this.changed();
  }

  showAll() {
    this.hidden.clear();
    this.applyHidden();
    this.changed();
  }

  private applyHidden() {
    if (this.host) return; // the app hides and shows its own textures
    for (const m of this.materialList()) m.material.visible = !this.hidden.has(m.key);
  }

  /** The original (unpainted) texture of a material as an image, in image order. */
  async baseBitmap(materialId: string): Promise<ImageBitmap | null> {
    const t = this.ensureTarget(materialId);
    const img = this.host && !materialId.startsWith('mask:') ? this.host.baseImage(materialId) : t?.baseImage;
    if (!t || !img) return null;
    try {
      const canvas = new OffscreenCanvas(t.width, t.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, t.width, t.height);
      return await createImageBitmap(canvas);
    } catch {
      return null; // a source the 2D canvas cannot draw
    }
  }

  // ---- brushes --------------------------------------------------------

  async loadBundle(bytes: Uint8Array): Promise<KritaBundle> {
    return this.useBundle(KritaBundle.fromZip(bytes));
  }

  /** Make a bundle the current brush set. Its tips are decoded on first use. */
  useBundle(bundle: KritaBundle): KritaBundle {
    this.bundle = bundle;
    for (const k of [...this.tips.keys()]) if (k.startsWith('img:')) this.tips.delete(k);
    // vectors restored before the bundle arrived were drawn with the fallback tip: draw them again
    for (const id of this.vectors.keys()) this.scheduleVectorRenderKey(id);
    this.changed();
    return bundle;
  }

  /** Select a brush preset. Its tip is decoded now, so strokes never wait on decoding. */
  async setPreset(preset: BrushPreset | null): Promise<void> {
    this.preset = preset;
    if (!preset || preset.tip.kind === 'procedural') {
      const hard = preset?.tip.kind === 'procedural' ? preset.tip.hardness : DEMO_HARDNESS;
      const shape = preset?.tip.kind === 'procedural' ? preset.tip.shape : 'circle';
      const key = `proc:${shape}:${hard.toFixed(2)}`;
      if (!this.tips.has(key)) this.tips.set(key, proceduralTip(hard, shape));
      this.currentTip = this.tips.get(key)!;
      this.currentTipKey = key;
    } else {
      const tip = await this.loadPresetTip(preset);
      if (this.preset !== preset) return; // a later choice superseded this one
      this.currentTip = tip.tip;
      this.currentTipKey = tip.key;
    }
    this.changed();
  }

  private async loadPresetTip(preset: BrushPreset): Promise<{ tip: Tip; key: string }> {
    if (!this.bundle) throw new Error('Load a brush bundle first');
    const key = `img:${preset.tip.kind === 'image' ? preset.tip.filename : ''}:${preset.tip.kind === 'image' && preset.tip.colorAsMask ? 'mask' : 'alpha'}`;
    let tip = this.tips.get(key);
    if (!tip) {
      tip = await this.bundle.tipFor(preset);
      this.tips.set(key, tip);
    }
    return { tip, key };
  }

  /** Brush for the current raster settings. */
  currentBrush(erase = this.mode === 'erase'): Brush {
    const tip = this.currentTip ?? this.tips.get(DEMO_TIP_KEY)!;
    return brushFromPreset(this.preset, tip, this.currentTipKey, {
      size: this.settings.size,
      flowScale: this.settings.flow,
      opacityScale: this.settings.opacity,
      color: this.settings.color,
      rotate: this.settings.rotate,
      angleOffset: this.settings.angle,
      erase,
    });
  }

  /**
   * Brush for a vector stroke. The stroke's width is the exact brush diameter in texels:
   * the preset's own image scale is divided out so the width the user set is what they get.
   */
  brushForStroke: (style: StrokeStyle, widthTexels: number) => Brush | null = (style, widthTexels) => {
    const preset = style.brush ? this.bundle?.presets.find((p) => p.id === style.brush) ?? null : null;
    let tip: Tip = this.tips.get(DEMO_TIP_KEY)!;
    let key = DEMO_TIP_KEY;
    if (preset && preset.tip.kind === 'image') {
      const k = `img:${preset.tip.filename}:${preset.tip.colorAsMask ? 'mask' : 'alpha'}`;
      const cached = this.tips.get(k);
      if (cached) {
        tip = cached;
        key = k;
      } else {
        this.requestTip(preset); // draws with the round brush until the tip has decoded
      }
    }
    const scale = preset?.sizeScale ?? 1;
    const b = brushFromPreset(preset, tip, key, {
      size: widthTexels / scale,
      flowScale: style.flow ?? 1,
      opacityScale: style.opacity,
      color: style.color,
      erase: false,
    });
    b.opacity = Math.min(1, style.opacity * (preset?.opacity ?? 1));
    return b;
  };

  private requestTip(preset: BrushPreset) {
    if (!this.bundle) return;
    this.loadPresetTip(preset).then(() => {
      for (const id of this.vectors.keys()) this.scheduleVectorRenderKey(id);
      this.changed();
    });
  }

  // ---- raster painting from either panel --------------------------------

  /** Begin a raster stroke at a UV point of a material. */
  /** Stylus barrel rotation (PointerEvent.twist) of the latest pointer event, for brushes that rotate with the stylus. */
  twist = 0;

  paintDown(materialId: string, u: number, v: number, pressure: number, pointerId: number): boolean {
    const target = this.ensureTarget(materialId);
    if (!target) return false;
    if (this.stroke) this.paintUp(this.stroke.pointerId);
    const brush = this.currentBrush();
    const tipTex = this.painter.tipTexture(brush.tipKey, brush.tip.width, brush.tip.height, brush.tip.mask);
    target.beginStroke(brush, this.strokeSeed++, tipTex);
    this.stroke = { pointerId, materialId, target, smooth: this.settings.stabilizer > 0 ? { u, v } : null };
    target.twist = this.twist;
    target.sample(u, v, pressure, this.mirrorPoints(u, v), this.seamCopies(materialId, u, v, target.brushRadiusUv()));
    this.changed();
    return true;
  }

  /** Continue the stroke with a UV point. A point on another material ends the stroke's segment. */
  paintMove(materialId: string, u: number, v: number, pressure: number, pointerId: number) {
    const st = this.stroke;
    if (!st || st.pointerId !== pointerId) return;
    if (materialId !== st.materialId) {
      st.target.breakStroke();
      st.smooth = null;
      return;
    }
    let uu = u;
    let vv = v;
    const a = this.settings.stabilizer;
    if (a > 0 && !st.smooth) st.smooth = { u, v };
    if (a > 0 && st.smooth) {
      st.smooth.u += (u - st.smooth.u) * (1 - a);
      st.smooth.v += (v - st.smooth.v) * (1 - a);
      uu = st.smooth.u;
      vv = st.smooth.v;
    }
    st.target.twist = this.twist;
    st.target.sample(uu, vv, pressure, this.mirrorPoints(uu, vv), this.seamCopies(materialId, uu, vv, st.target.brushRadiusUv()));
  }

  /**
   * Does the surface between two screen points cross a UV seam (the texture jumps to another island or edge)?
   * The pixels along the line are sampled; a step in UV far larger than the typical one is a seam. Pixels of
   * other materials (hair in front of a shirt) are ignored.
   */
  seamBetween(x0: number, y0: number, x1: number, y1: number, materialId: string): boolean {
    if (!this.host) return false;
    const n = Math.min(80, Math.max(8, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 3)));
    const pts: { u: number; v: number }[] = [];
    for (const h of this.pickLine(x0, y0, x1, y1, n)) if (h && h.materialId === materialId) pts.push({ u: h.u, v: h.v });
    if (pts.length < 2) return false;
    const steps = pts.slice(1).map((p, i) => Math.hypot(p.u - pts[i].u, p.v - pts[i].v));
    const median = [...steps].sort((a, b) => a - b)[steps.length >> 1];
    return steps.some((d) => d > Math.max(median * 8, 0.03));
  }

  /** Cut the stroke here: the next point starts a new segment instead of continuing from the last one. */
  paintGap(pointerId: number) {
    const st = this.stroke;
    if (!st || st.pointerId !== pointerId) return;
    st.target.breakStroke();
    st.smooth = null;
  }

  /** End the stroke that pointer started. */
  paintUp(pointerId: number) {
    const st = this.stroke;
    if (!st || st.pointerId !== pointerId) return;
    st.target.endStroke();
    this.stroke = null;
    this.markBackdrop();
    this.pushEdit({ kind: 'raster', materialId: st.materialId });
    this.changed();
  }

  /** Whether a raster stroke is in progress for this pointer. */
  isPainting(pointerId: number): boolean {
    return this.stroke?.pointerId === pointerId;
  }

  setMode(mode: PaintMode) {
    this.mode = mode;
    this.changed();
  }

  // ---- saving and restoring the session ---------------------------------

  /** Vector documents by material name, for saving. */
  exportVectors(): Record<string, VectorDoc> {
    return Object.fromEntries([...this.vectors].map(([key, h]) => [key, h.state]));
  }

  restoreVectors(data: Record<string, VectorDoc>) {
    for (const [key, doc] of Object.entries(data)) {
      this.vectors.set(key, new History<VectorDoc>(doc));
      this.scheduleVectorRenderKey(key);
    }
    this.changed();
  }

  /** Names of the hidden materials. */
  exportHidden(): string[] {
    return [...this.hidden];
  }

  restoreHidden(keys: string[]) {
    this.hidden.clear();
    for (const k of keys) this.hidden.add(k);
    this.applyHidden();
    this.changed();
  }

  /** The paint layers of every material that has a target, as PNG (sRGB) with their settings. */
  async exportPaint(): Promise<Record<string, PaintEntry>> {
    const out: Record<string, PaintEntry> = {};
    for (const [id, t] of this.targets) {
      const meta: LayerMeta[] = [];
      const images: (Blob | null)[] = [];
      const masks: (Blob | null)[] = [];
      for (const l of t.layers) {
        const mpx = t.readMask(l);
        if (mpx) {
          const mc = new OffscreenCanvas(t.width, t.height);
          mc.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(mpx.buffer as ArrayBuffer), t.width, t.height), 0, 0);
          masks.push(await mc.convertToBlob({ type: 'image/png' }));
        } else masks.push(null);
        meta.push({ kind: l.kind, name: l.name, visible: l.visible, opacity: l.opacity, blend: l.blend ?? 'normal', clip: l.clip || undefined, lock: l.lockAlpha || undefined, mask: mpx ? true : undefined, group: l.groupId, docLayerId: l.docLayerId });
        if (l.kind !== 'paint') {
          images.push(null);
          continue;
        }
        const px = this.painter.readSRGB(l.rt.texture, t.width, t.height);
        const canvas = new OffscreenCanvas(t.width, t.height);
        canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), t.width, t.height), 0, 0);
        images.push(await canvas.convertToBlob({ type: 'image/png' }));
      }
      out[this.nameOf(id)] = { layers: meta, images, masks, groups: t.groups.map((g) => ({ ...g })) };
    }
    return out;
  }

  /** Put saved paint layers back on the materials of the loaded model (matched by name). */
  async restorePaint(data: Record<string, PaintEntry>) {
    const ids = new Map(this.materialList().map((m) => [m.key, m.id]));
    for (const [key, entry] of Object.entries(data)) {
      const id = ids.get(key);
      const t = id ? this.ensureTarget(id) : null;
      if (!t) continue;
      const images = await Promise.all(entry.images.map((b) => (b ? createImageBitmap(b, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }) : Promise.resolve(null))));
      const masks = await Promise.all((entry.masks ?? []).map((b) => (b ? createImageBitmap(b, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }) : Promise.resolve(null))));
      t.restoreLayers(entry.layers, images, entry.groups ?? [], masks);
    }
    this.changed();
  }

  /** Material the panels are showing; set by the UI when the selection changes. */
  private focusId: string | null = null;

  focusMaterial(materialId: string | null) {
    this.focusId = materialId;
  }

  /** The target of the focused material, created on first use. */
  activeTarget(): PaintTarget | null {
    return this.focusId ? this.ensureTarget(this.focusId) : null;
  }

  /** Raster layer operations, used by the layer panel. */
  /** Move the texture's active paint layer by a share of the texture (-1..1 each way). */
  moveActiveLayer(materialId: string, fx: number, fy: number): boolean {
    const t = this.ensureTarget(materialId);
    if (!t) return false;
    const ok = t.moveActive(fx * t.width, fy * t.height);
    if (ok) { this.changed(); this.onTextureIdle?.(); }
    return ok;
  }

  /** Put an image on a texture as a new paint layer. */
  pasteImage(materialId: string, src: CanvasImageSource & { width: number; height: number }, name = 'Image'): Layer | null {
    const t = this.ensureTarget(materialId);
    if (!t) return null;
    const layer = t.addImageLayer(src, name);
    this.changed();
    this.onTextureIdle?.(); // the UV panel's backdrop shows the new layer
    return layer;
  }

  addPaintLayer(materialId?: string): Layer | null {
    const t = (materialId ? this.ensureTarget(materialId) : this.activeTarget()) ?? null;
    if (!t) return null;
    const l = t.addLayer('paint');
    this.changed();
    return l;
  }

  // ---- vector documents -----------------------------------------------

  /** The document for a material, with its undo history. Created empty on first use. */
  vectorHistory(materialId: string): History<VectorDoc> {
    const key = this.nameOf(materialId);
    let h = this.vectors.get(key);
    if (!h) {
      h = new History<VectorDoc>(D.emptyDoc());
      this.vectors.set(key, h);
    }
    return h;
  }

  vectorDoc(materialId: string): VectorDoc {
    return this.vectorHistory(materialId).state;
  }

  /** Commit an edit as one undo step. */
  commitVector(materialId: string, doc: VectorDoc) {
    this.vectorHistory(materialId).commit(doc);
    this.pushEdit({ kind: 'vector', materialId });
    this.scheduleVectorRender(materialId);
    this.markBackdrop();
      this.changed();
  }

  /** Update the document without an undo step (live preview while dragging). */
  liveVector(materialId: string, doc: VectorDoc) {
    this.liveVectorId = materialId;
    this.vectorHistory(materialId).replaceLive(doc);
    this.scheduleVectorRender(materialId);
    this.changed();
  }

  /** Replace the live state with a base state and commit the final one, so one undo returns to the base. */
  finishVectorDrag(materialId: string, base: VectorDoc, final: VectorDoc) {
    this.liveVectorId = null;
    const h = this.vectorHistory(materialId);
    h.replaceLive(base);
    h.commit(final);
    this.pushEdit({ kind: 'vector', materialId });
    this.scheduleVectorRender(materialId);
    this.markBackdrop();
      this.changed();
  }

  private undoVector(materialId: string): boolean {
    const ok = this.vectorHistory(materialId).undo();
    if (ok) this.scheduleVectorRender(materialId);
    return ok;
  }

  /** Redo the last undone vector edit of a material. */
  redoVector(materialId: string): boolean {
    const ok = this.vectorHistory(materialId).redo();
    if (ok) {
      this.edits.push({ kind: 'vector', materialId });
      this.scheduleVectorRender(materialId);
      this.markBackdrop();
      this.changed();
    }
    return ok;
  }

  /** Whether an undo is available. */
  canUndo(): boolean {
    return this.edits.length > 0;
  }

  /** Undo the most recent edit of either kind, raster or vector, across all materials. */
  undo(): boolean {
    while (this.edits.length) {
      const e = this.edits.pop()!;
      const ok = e.kind === 'raster' ? (this.targets.get(e.materialId)?.undo() ?? false) : this.undoVector(e.materialId);
      if (ok) {
        this.redone.push(e);
        this.markBackdrop();
        this.changed();
        return true;
      }
    }
    return false;
  }

  /** Whether a redo is available. */
  canRedo(): boolean {
    return this.redone.length > 0;
  }

  /** Redo the most recently undone edit of either kind. */
  redo(): boolean {
    while (this.redone.length) {
      const e = this.redone.pop()!;
      if (e.kind === 'vector') {
        if (this.redoVector(e.materialId)) return true;
        continue;
      }
      if (this.targets.get(e.materialId)?.redo()) {
        this.edits.push(e);
        this.markBackdrop();
        this.changed();
        return true;
      }
    }
    return false;
  }

  /** How many raster steps the texture can still undo and redo. */
  historyDepth(materialId: string): { undo: number; redo: number } {
    const t = this.targets.get(materialId);
    return { undo: t?.undoDepth ?? 0, redo: t?.redoDepth ?? 0 };
  }

  /** Options for the paint bucket, kept here so the panel and the tool agree. */
  fillOptions = { tolerance: 0.15, contiguous: true, allLayers: false, grow: 1 };

  /** Paint bucket at a UV point with the current brush colour. */
  fillAt(materialId: string, u: number, v: number): boolean {
    const t = this.ensureTarget(materialId);
    if (!t) return false;
    const ok = t.fill(u, v, this.currentBrush(false), this.fillOptions);
    if (ok) {
      this.markBackdrop();
      this.pushEdit({ kind: 'raster', materialId });
      this.changed();
    }
    return ok;
  }

  /** The colour showing at a UV point, as #rrggbb, or null where nothing is there. */
  pickAt(materialId: string, u: number, v: number): string | null {
    const t = this.ensureTarget(materialId);
    if (!t) return null;
    const c = t.sampleVisible(u, v);
    if (c.a < 8) return null;
    const h = (n: number) => n.toString(16).padStart(2, '0');
    return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
  }

  /** Hold-to-compare: show the original texture without any paint. */
  setCompare(on: boolean) {
    for (const t of this.targets.values()) {
      if (t.compare === on) continue;
      t.compare = on;
      t.dirty = true;
    }
    this.markBackdrop();
    this.changed();
  }

  addMask(materialId: string, layerId: number): boolean {
    const ok = this.targets.get(materialId)?.addMask(layerId) ?? false;
    if (ok) this.changed();
    return ok;
  }

  removeMask(materialId: string, layerId: number) {
    this.targets.get(materialId)?.removeMask(layerId);
    this.markBackdrop();
    this.changed();
  }

  /** Switch between painting the layer and painting its mask. */
  editMask(materialId: string, layerId: number, on: boolean) {
    const t = this.targets.get(materialId);
    if (!t) return;
    t.editingMask = on && !!t.layers.find((l) => l.id === layerId)?.mask;
    t.activeLayerId = layerId;
    this.changed();
  }

  /** Render the document into the material's vector layers. Retried in update() if a raster stroke is active. */
  scheduleVectorRender(materialId: string) {
    this.vectorPending.add(materialId);
  }

  private scheduleVectorRenderKey(key: string) {
    const id = [...this.keyOf.entries()].find(([, k]) => k === key)?.[0];
    if (id) this.vectorPending.add(id);
  }

  private renderVectorNow(materialId: string): boolean {
    const target = this.targets.get(materialId) ?? this.ensureTarget(materialId);
    if (!target) return true;
    const doc = this.vectorDoc(materialId);
    return target.renderVector(doc, this.brushForStroke, (b) => this.painter.tipTexture(b.tipKey, b.tip.width, b.tip.height, b.tip.mask));
  }

  /** Decode every stroke tip the document uses before the next render. */
  async prepareVectorTips(materialId: string): Promise<void> {
    if (!this.bundle) return;
    const doc = this.vectorDoc(materialId);
    const ids = new Set<string>();
    for (const { obj } of D.allObjects(doc)) if (obj.type === 'path' && obj.stroke?.brush) ids.add(obj.stroke.brush);
    for (const id of ids) {
      const preset = this.bundle.presets.find((p) => p.id === id);
      if (preset && preset.tip.kind === 'image') await this.loadPresetTip(preset);
    }
    this.scheduleVectorRender(materialId);
  }

  // ---- frame loop -----------------------------------------------------

  /** Something visible changed: draw the next frame and tell the UI. */
  private changed() {
    this.dirty = true;
    this.onChange();
  }

  /** Set when the next frame must be drawn even if the camera and paint did not change. */
  private dirty = true;

  private loop = () => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.loop);
    const t0 = performance.now();
    const moved = this.controls.update();
    if (this.settle > 0) {
      this.settle--;
      this.dirty = true;
    }
    const worked = this.update();
    if (worked && (this.stroke || this.liveVectorId) && ++this.previewTick % 3 === 0) {
      const id = this.stroke ? this.stroke.materialId : this.liveVectorId;
      if (id) this.onLivePreview?.(id);
    }
    if (this.backdropWanted && !this.stroke) {
      this.backdropWanted = false;
      this.onTextureIdle?.();
    }
    const t1 = performance.now();
    // an idle frame (nothing moved, painted or changed) costs no GPU work
    if (moved || worked || this.dirty) {
      this.dirty = false;
      this.renderer.setRenderTarget(null);
      this.renderer.clear(true, true, true);
      this.renderer.render(this.scene, this.camera);
    }
    const t2 = performance.now();
    this.timing.updateMs = t1 - t0;
    this.timing.frameMs = t2 - t0;
    this.timing.frames++;
  };

  /** Hosted: the app calls this every frame (before it renders). Composes what changed; the app draws the scene. */
  frame(): boolean {
    this.frameNo++;
    if (!this.active) return false;
    const t0 = performance.now();
    if (this.host && this.handleArgs) {
      // the avatar is posed anew every frame, so the paths drawn on it follow it
      const h = this.handleArgs;
      const surf = this.surfaceFor(h.materialId);
      if (surf) {
        surf.update();
        this.buildHandles(h.materialId, h.selected, true, h.draft, h.hover);
      }
    }
    const worked = this.update();
    if (worked && (this.stroke || this.liveVectorId) && ++this.previewTick % 3 === 0) {
      const id = this.stroke ? this.stroke.materialId : this.liveVectorId;
      if (id) this.onLivePreview?.(id);
    }
    if (this.backdropWanted && !this.stroke) {
      this.backdropWanted = false;
      this.onTextureIdle?.();
    }
    this.timing.updateMs = performance.now() - t0;
    this.timing.frameMs = this.timing.updateMs;
    this.timing.frames++;
    return worked;
  }

  /** Hosted: the app's textures changed (a prop was added or removed); painted textures are kept. */
  refreshGroups() {
    if (!this.host) return;
    this.model = this.host.root();
    this.surfaces.clear();
    this.materialList();
    this.computeSeams(this.model);
    for (const id of [...this.targets.keys()]) if (!id.startsWith('mask:') && !this.keyOf.has(id)) { this.targets.get(id)?.dispose(); this.targets.delete(id); }
    this.changed();
  }

  /** Hosted: a new avatar (or the same one reloaded) is on screen. Targets are rebuilt, vector documents kept. */
  attachHost(): number {
    if (!this.host) return 0;
    for (const t of this.targets.values()) t.dispose();
    this.targets.clear();
    this.maskSpecs.clear();
    this.maskOf.clear();
    this.vectors.clear(); // paths belong to the avatar they were drawn on; its own come back from its saved session
    this.handleArgs = null;
    this.model = this.host.root();
    this.surfaces.clear();
    this.materialList();
    this.computeSeams(this.model);
    this.edits = this.edits.filter((e) => e.kind === 'vector');
    this.changed();
    return this.host.groups().length;
  }

  /** Flush queued stamps, re-render changed vector documents, recompose what changed. Returns whether anything changed. */
  update(): boolean {
    let worked = false;
    for (const t of this.targets.values()) {
      t.flushStroke();
      if (t.dirty) worked = true;
    }
    for (const id of [...this.vectorPending]) {
      if (this.renderVectorNow(id)) this.vectorPending.delete(id);
      worked = true;
    }
    for (const t of this.targets.values()) if (t.dirty) t.compose();
    return worked;
  }

  flush() {
    this.update();
  }

  // ---- 3D pointer input -----------------------------------------------

  // ---- GPU picking (hosted): draw every mesh's UV and texture id, read the pixel under the pointer ----
  private pickRT: THREE.WebGLRenderTarget | null = null;
  private pickMat: THREE.ShaderMaterial | null = null;
  private pickStamp = -1;
  private frameNo = 0;
  private pickIds: string[] = [''];
  private pickIndex = new Map<string, number>();
  private readonly pickBuf = new Float32Array(4);

  private drawPickBuffer() {
    const r = this.renderer;
    const size = r.getDrawingBufferSize(new THREE.Vector2());
    const w = Math.max(2, Math.round(size.x * 0.5));
    const h = Math.max(2, Math.round(size.y * 0.5));
    if (!this.pickRT || this.pickRT.width !== w || this.pickRT.height !== h) {
      this.pickRT?.dispose();
      this.pickRT = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.FloatType,
        format: THREE.RGBAFormat,
        colorSpace: THREE.NoColorSpace,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
        generateMipmaps: false,
      });
    }
    this.pickMat ??= new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: { uId: { value: 0 } },
      vertexShader: `
        varying vec2 vPickUv;
        #include <common>
        #include <skinning_pars_vertex>
        #include <morphtarget_pars_vertex>
        void main() {
          vPickUv = uv;
          #include <morphinstance_vertex>
          #include <skinbase_vertex>
          #include <begin_vertex>
          #include <morphtarget_vertex>
          #include <skinning_vertex>
          #include <project_vertex>
        }`,
      fragmentShader: `
        varying vec2 vPickUv;
        uniform float uId;
        void main() { gl_FragColor = vec4(vPickUv, uId, 1.0); }`,
    });
    // texture ids: 1.. in group order (0 = a mesh that is not painted: it still hides what is behind it)
    this.pickIds = [''];
    this.pickIndex.clear();
    for (const g of this.materialList()) {
      this.pickIds.push(g.id);
      for (const m of this.host!.groups().find((x) => x.id === g.id)?.materials ?? []) this.pickIndex.set(m.uuid, this.pickIds.length - 1);
    }
    const mat = this.pickMat;
    const hooked: { mesh: THREE.Mesh; old: THREE.Object3D['onBeforeRender'] }[] = [];
    const hook = function (this: THREE.Mesh, _r: unknown, _s: unknown, _c: unknown, _g: unknown, _m: unknown, group: { materialIndex?: number } | null) {
      const mats = Array.isArray(this.material) ? this.material : [this.material];
      const own = mats[group?.materialIndex ?? 0];
      mat.uniforms.uId.value = (own && (own.userData as { __pickId?: number }).__pickId) || 0;
      mat.uniformsNeedUpdate = true;
    } as THREE.Object3D['onBeforeRender'];
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) (m.userData as { __pickId?: number }).__pickId = this.pickIndex.get(m.uuid) ?? 0;
      hooked.push({ mesh, old: mesh.onBeforeRender });
      mesh.onBeforeRender = hook;
    });
    // the path overlay (lines, anchors, handles) is not surface: left in, it blanks the pick under it
    const overlays = [this.anchorHandles, this.selectedHandles, this.handleDots, this.pathCasing, this.draftCasing, this.pathLines, this.handleLines, this.draftLines];
    const wasVisible = overlays.map((o) => o.visible);
    for (const o of overlays) o.visible = false;
    const prev = { target: r.getRenderTarget(), bg: this.scene.background, over: this.scene.overrideMaterial, clear: r.getClearColor(new THREE.Color()), alpha: r.getClearAlpha(), fog: this.scene.fog };
    this.scene.background = null;
    this.scene.fog = null;
    this.scene.overrideMaterial = mat;
    r.setRenderTarget(this.pickRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, true);
    r.render(this.scene, this.camera);
    r.setRenderTarget(prev.target);
    r.setClearColor(prev.clear, prev.alpha);
    this.scene.background = prev.bg;
    this.scene.fog = prev.fog;
    this.scene.overrideMaterial = prev.over;
    for (const { mesh, old } of hooked) mesh.onBeforeRender = old;
    overlays.forEach((o, i) => { o.visible = wasVisible[i]; });
    this.pickStamp = this.frameNo;
  }

  private gpuPick(clientX: number, clientY: number): SurfaceHit | null {
    if (this.pickStamp !== this.frameNo || !this.pickRT) this.drawPickBuffer();
    const rt = this.pickRT!;
    const rect = this.canvas.getBoundingClientRect();
    const fx = (clientX - rect.left) / rect.width;
    const fy = (clientY - rect.top) / rect.height;
    if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) return null;
    const x = Math.min(rt.width - 1, Math.floor(fx * rt.width));
    const y = Math.min(rt.height - 1, Math.floor((1 - fy) * rt.height));
    this.renderer.readRenderTargetPixels(rt, x, y, 1, 1, this.pickBuf);
    const id = Math.round(this.pickBuf[2]);
    if (!id || this.pickBuf[3] === 0) return null;
    const gid = this.pickIds[id];
    if (!gid) return null;
    return { u: this.pickBuf[0], v: this.pickBuf[1], materialId: this.maskOf.get(gid) ?? gid };
  }

  private lineBuf = new Float32Array(0);

  /**
   * The surface points along a straight pointer move, from one read of the pick buffer. Reading a pixel back from
   * the GPU stalls the pipeline, so reading each sample on its own made long or repeated checks (at a UV seam or an
   * island edge) lag; one read of the rectangle that holds the whole line does not.
   */
  pickLine(x0: number, y0: number, x1: number, y1: number, n: number): (SurfaceHit | null)[] {
    if (!this.host) return Array.from({ length: n + 1 }, (_, i) => this.pick(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n));
    if (this.pickStamp !== this.frameNo || !this.pickRT) this.drawPickBuffer();
    const rt = this.pickRT!;
    const rect = this.canvas.getBoundingClientRect();
    const px: number[] = [];
    const py: number[] = [];
    for (let i = 0; i <= n; i++) {
      const fx = (x0 + ((x1 - x0) * i) / n - rect.left) / rect.width;
      const fy = (y0 + ((y1 - y0) * i) / n - rect.top) / rect.height;
      if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) { px.push(-1); py.push(-1); continue; }
      px.push(Math.min(rt.width - 1, Math.floor(fx * rt.width)));
      py.push(Math.min(rt.height - 1, Math.floor((1 - fy) * rt.height)));
    }
    const xs = px.filter((v) => v >= 0);
    const ys = py.filter((v) => v >= 0);
    if (!xs.length) return px.map(() => null);
    const bx = Math.min(...xs), by = Math.min(...ys);
    const bw = Math.max(...xs) - bx + 1, bh = Math.max(...ys) - by + 1;
    if (bw * bh > 600_000) return px.map((_, i) => (px[i] < 0 ? null : this.pick(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n)));
    if (this.lineBuf.length < bw * bh * 4) this.lineBuf = new Float32Array(bw * bh * 4);
    this.renderer.readRenderTargetPixels(rt, bx, by, bw, bh, this.lineBuf);
    return px.map((x, i) => {
      if (x < 0) return null;
      const o = ((py[i] - by) * bw + (x - bx)) * 4;
      const id = Math.round(this.lineBuf[o + 2]);
      if (!id || this.lineBuf[o + 3] === 0) return null;
      const gid = this.pickIds[id];
      if (!gid) return null;
      return { u: this.lineBuf[o], v: this.lineBuf[o + 1], materialId: this.maskOf.get(gid) ?? gid };
    });
  }

  /** The surface point under a client position, or null off the model and on hidden materials. */
  pick(clientX: number, clientY: number): SurfaceHit | null {
    if (this.host) return this.gpuPick(clientX, clientY);
    const r = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    for (const h of this.raycaster.intersectObject(this.model, true)) {
      const mesh = h.object as THREE.Mesh;
      if (!h.uv || !h.face || !mesh.geometry.attributes.uv) continue;
      const material = Array.isArray(mesh.material) ? mesh.material[h.face.materialIndex ?? 0] : mesh.material;
      if (!material || !material.visible) continue;
      return { u: h.uv.x, v: h.uv.y, materialId: material.uuid };
    }
    return null;
  }

  /** The texture a gesture started on, while it is editing. */
  private editingId: string | null = null;

  /** The first point of one texture under the pointer, even when another mesh is in front of it. */
  pickMaterial(clientX: number, clientY: number, materialId: string): SurfaceHit | null {
    if (this.host) {
      const hit = this.gpuPick(clientX, clientY);
      return hit && hit.materialId === materialId ? hit : null;
    }
    const r = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    for (const h of this.raycaster.intersectObject(this.model, true)) {
      const mesh = h.object as THREE.Mesh;
      if (!h.uv || !h.face || !mesh.geometry.attributes.uv) continue;
      const material = Array.isArray(mesh.material) ? mesh.material[h.face.materialIndex ?? 0] : mesh.material;
      if (material && material.uuid === materialId && material.visible) return { u: h.uv.x, v: h.uv.y, materialId };
    }
    return null;
  }

  /** Whether a surface hit may be painted or edited now. Set by the app: the selected texture only. */
  acceptHit: (hit: SurfaceHit, starting: boolean) => boolean = () => true;
  /** True while the held button's gesture is editing the model (otherwise it orbits the camera). */
  private editing = false;

  /** Frames still to draw after the last wheel step (damped zoom keeps moving the camera). */
  private settle = 0;

  private readonly onPointerDown = (e: PointerEvent) => {
    if (!this.active) return;
    this.dirty = true;
    if (!(e.pointerType === 'mouse' || e.pointerType === 'pen') || e.button !== 0) return;
    // left-drag edits the selected texture; anywhere else it orbits. Alt forces an orbit.
    const hit = e.altKey ? null : this.pick(e.clientX, e.clientY);
    const editable = !!hit && this.acceptHit(hit, true);
    this.editing = editable;
    this.editingId = editable && hit ? hit.materialId : null;
    this.controls.enabled = !editable;
    if (!editable) return;
    // hosted: the app's own camera drag must not also turn the avatar
    if (this.host) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
    this.capture(e.pointerId);
    this.trail = hit ? { x: e.clientX, y: e.clientY, u: hit.u, v: hit.v, id: hit.materialId, rate: 0 } : null;
    this.onSurface('down', hit, e);
  };

  private pointerMove(e: PointerEvent) {
    if (!this.active) return;
    if (!(e.pointerType === 'mouse' || e.pointerType === 'pen')) return;
    if (!(e.buttons & 1)) {
      // hovering only matters to the pen tool; otherwise the pointer skips the raycast
      if (this.wantHover) {
        const hit = this.pick(e.clientX, e.clientY);
        this.onSurface('hover', hit && this.acceptHit(hit, false) ? hit : null, e);
      }
      return;
    }
    // only an editing gesture paints or drags, so orbiting skips the raycast
    if (!this.editing) return;
    const coalesced = (e.getCoalescedEvents?.() as PointerEvent[] | undefined) ?? [];
    const events = coalesced.length ? coalesced : [e];
    for (const ev of events) {
      let hit = this.pick(ev.clientX, ev.clientY);
      if (this.occludedDrag && this.editingId && (!hit || hit.materialId !== this.editingId)) {
        hit = this.pickMaterial(ev.clientX, ev.clientY, this.editingId) ?? hit;
      }
      const ok = hit && this.acceptHit(hit, false) ? hit : null;
      if (this.host) this.walkTo(ev, ok);
      else this.onSurface('move', ok, ev);
    }
  }

  /**
   * Move the surface pointer to a new point, looking at the pixels in between. Where the pixels under the path
   * jump across the texture (the pointer went over a UV seam or onto another island) the stroke is cut there, so
   * the brush does not smear a line between two unrelated places; where they are continuous, the in-between
   * points are painted too, so curves on a bent surface stay smooth.
   */
  private walkTo(ev: PointerEvent, hit: SurfaceHit | null) {
    const t = this.trail;
    if (!hit) {
      if (t) this.onSurface('break', null, ev);
      this.trail = null;
      this.onSurface('move', null, ev);
      return;
    }
    if (!t || t.id !== hit.materialId) {
      if (t) this.onSurface('break', null, ev);
      this.trail = { x: ev.clientX, y: ev.clientY, u: hit.u, v: hit.v, id: hit.materialId, rate: 0 };
      this.onSurface('move', hit, ev);
      return;
    }
    const dist = Math.hypot(ev.clientX - t.x, ev.clientY - t.y);
    const n = Math.min(10, Math.max(1, Math.ceil(dist / 3)));
    let prev = t;
    const line = n > 1 ? this.pickLine(t.x, t.y, ev.clientX, ev.clientY, n) : [];
    for (let i = 1; i <= n; i++) {
      const cx = t.x + ((ev.clientX - t.x) * i) / n;
      const cy = t.y + ((ev.clientY - t.y) * i) / n;
      const h = i === n ? hit : line[i];
      if (!h || h.materialId !== hit.materialId) continue; // a pixel on something else in between: skip it
      const px = Math.hypot(cx - prev.x, cy - prev.y);
      const duv = Math.hypot(h.u - prev.u, h.v - prev.v);
      const expected = Math.max(0.006, prev.rate * px * 5);
      if (px > 0 && duv > expected && duv > 0.012) {
        this.onSurface('break', null, ev); // a jump across the texture: start a new segment here
        prev = { x: cx, y: cy, u: h.u, v: h.v, id: h.materialId, rate: prev.rate };
      } else {
        const rate = px > 0 ? duv / px : prev.rate;
        prev = { x: cx, y: cy, u: h.u, v: h.v, id: h.materialId, rate: prev.rate ? prev.rate * 0.7 + rate * 0.3 : rate };
      }
      this.onSurface('move', h, ev);
    }
    this.trail = prev;
  }

  private pointerEnd(e: PointerEvent) {
    if (!this.active) return;
    this.controls.enabled = true;
    this.editingId = null;
    this.trail = null;
    if (this.editing) this.onSurface('up', null, e);
    this.editing = false;
  }

  private capture(pointerId: number) {
    try {
      this.canvas.setPointerCapture(pointerId);
    } catch {
      /* synthetic pointers have no capture */
    }
  }

  // ---- export ---------------------------------------------------------

  /** The target's composited texture as an ImageBitmap in image order (for the UV panel backdrop). */
  async snapshotImage(materialId: string): Promise<ImageBitmap | null> {
    const t = this.targets.get(materialId);
    if (!t) return null;
    this.flush();
    const px = t.readback();
    const canvas = new OffscreenCanvas(t.width, t.height);
    const ctx = canvas.getContext('2d')!;
    const base = this.host && !materialId.startsWith('mask:') ? this.host.baseImage(materialId) : null;
    if (this.host) {
      const layer = new OffscreenCanvas(t.width, t.height);
      layer.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), t.width, t.height), 0, 0);
      if (base) ctx.drawImage(base, 0, 0, t.width, t.height);
      ctx.drawImage(layer, 0, 0);
    } else ctx.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), t.width, t.height), 0, 0);
    return createImageBitmap(canvas);
  }

  /** The target's composited texture as an sRGB PNG, in glTF orientation (v = 0 at the top). */
  async exportPng(materialId?: string): Promise<Blob> {
    const t = (materialId ? this.targets.get(materialId) : this.activeTarget()) ?? null;
    if (!t) throw new Error('Nothing painted yet');
    this.flush();
    const px = t.readback();
    const canvas = new OffscreenCanvas(t.width, t.height);
    const ctx = canvas.getContext('2d')!;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), t.width, t.height), 0, 0);
    return canvas.convertToBlob({ type: 'image/png' });
  }
}
