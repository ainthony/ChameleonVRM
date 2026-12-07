import { type Anchor, type Vec2, type Box, add, flattenPath, boundsOf, splitSegment, v2, sub } from './geom';

/**
 * The vector document: layers of paths and groups, in UV space. Every edit is a pure
 * function that returns a new document, so undo is just keeping the previous value.
 *
 * Stacking: layers[0] is the bottom layer; within a list, later objects are on top.
 */

export interface FillStyle {
  color: string; // sRGB hex
  opacity: number; // 0..1
}

export interface StrokeStyle {
  color: string;
  /** Width in UV units (a fraction of the texture width), so it is resolution-independent. */
  width: number;
  opacity: number;
  /** Krita preset id from the loaded bundle, or null for the round brush. */
  brush: string | null;
  /** Flow, 0..1, scales the preset's flow. Default 1. */
  flow?: number;
  /** Stabilizer, 0..0.95. Stored with the path; the vector stroke does not smooth yet. */
  stabilizer?: number;
}

export interface PathObject {
  type: 'path';
  id: number;
  name: string;
  anchors: Anchor[];
  closed: boolean;
  /** Further closed subpaths of the same shape (an imported SVG path with holes). They are filled
   *  together with `anchors` using the even-odd rule, so inner outlines cut holes. */
  subpaths?: { anchors: Anchor[]; closed: boolean }[];
  fill: FillStyle | null;
  stroke: StrokeStyle | null;
  visible: boolean;
  locked: boolean;
}

export interface GroupObject {
  type: 'group';
  id: number;
  name: string;
  children: SceneObject[];
  visible: boolean;
  locked: boolean;
}

export type SceneObject = PathObject | GroupObject;

export interface VectorLayer {
  id: number;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number;
  objects: SceneObject[];
}

export interface VectorDoc {
  version: 1;
  nextId: number;
  layers: VectorLayer[];
}

export const DEFAULT_FILL: FillStyle = { color: '#e9c46a', opacity: 1 };
export const DEFAULT_STROKE: StrokeStyle = { color: '#264653', width: 0.012, opacity: 1, brush: null };

export function emptyDoc(): VectorDoc {
  return { version: 1, nextId: 2, layers: [{ id: 1, name: 'Layer 1', visible: true, locked: false, opacity: 1, objects: [] }] };
}

const clone = <T>(x: T): T => structuredClone(x);

/** Run an edit on a copy and return the copy. */
function edit(doc: VectorDoc, fn: (d: VectorDoc) => void): VectorDoc {
  const d = clone(doc);
  fn(d);
  return d;
}

// ---- lookup -------------------------------------------------------------

export interface Found {
  obj: SceneObject;
  list: SceneObject[];
  index: number;
  layer: VectorLayer;
}

export function findLayer(doc: VectorDoc, layerId: number): VectorLayer | undefined {
  return doc.layers.find((l) => l.id === layerId);
}

export function findObject(doc: VectorDoc, id: number): Found | null {
  const walk = (list: SceneObject[], layer: VectorLayer): Found | null => {
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (o.id === id) return { obj: o, list, index: i, layer };
      if (o.type === 'group') {
        const f = walk(o.children, layer);
        if (f) return f;
      }
    }
    return null;
  };
  for (const layer of doc.layers) {
    const f = walk(layer.objects, layer);
    if (f) return f;
  }
  return null;
}

/** All path objects under the given ids (groups are expanded). */
export function pathsUnder(doc: VectorDoc, ids: number[]): PathObject[] {
  const out: PathObject[] = [];
  const visit = (o: SceneObject) => {
    if (o.type === 'path') out.push(o);
    else o.children.forEach(visit);
  };
  for (const id of ids) {
    const f = findObject(doc, id);
    if (f) visit(f.obj);
  }
  return out;
}

/** Every object in stacking order, bottom to top, with its layer. */
export function allObjects(doc: VectorDoc): { obj: SceneObject; layer: VectorLayer }[] {
  const out: { obj: SceneObject; layer: VectorLayer }[] = [];
  const walk = (list: SceneObject[], layer: VectorLayer) => {
    for (const o of list) {
      out.push({ obj: o, layer });
      if (o.type === 'group') walk(o.children, layer);
    }
  };
  for (const l of doc.layers) walk(l.objects, l);
  return out;
}

// ---- layers -------------------------------------------------------------

export function addLayer(doc: VectorDoc, name?: string): { doc: VectorDoc; id: number } {
  let id = 0;
  const d = edit(doc, (x) => {
    id = x.nextId++;
    x.layers.push({ id, name: name ?? `Layer ${id}`, visible: true, locked: false, opacity: 1, objects: [] });
  });
  return { doc: d, id };
}

export function updateLayer(doc: VectorDoc, layerId: number, patch: Partial<Pick<VectorLayer, 'name' | 'visible' | 'locked' | 'opacity'>>): VectorDoc {
  return edit(doc, (d) => {
    const l = findLayer(d, layerId);
    if (l) Object.assign(l, patch);
  });
}

export function removeLayer(doc: VectorDoc, layerId: number): VectorDoc {
  return edit(doc, (d) => {
    d.layers = d.layers.filter((l) => l.id !== layerId);
    if (d.layers.length === 0) d.layers.push({ id: d.nextId++, name: 'Layer 1', visible: true, locked: false, opacity: 1, objects: [] });
  });
}

export function moveLayer(doc: VectorDoc, layerId: number, dir: 'up' | 'down'): VectorDoc {
  return edit(doc, (d) => {
    const i = d.layers.findIndex((l) => l.id === layerId);
    const j = dir === 'up' ? i + 1 : i - 1;
    if (i < 0 || j < 0 || j >= d.layers.length) return;
    [d.layers[i], d.layers[j]] = [d.layers[j], d.layers[i]];
  });
}

// ---- creating objects ---------------------------------------------------

export interface NewPathOptions {
  name?: string;
  fill?: FillStyle | null;
  stroke?: StrokeStyle | null;
}

/** Add a path to a layer's top. Returns the new id. */
export function addPath(doc: VectorDoc, layerId: number, anchors: Anchor[], closed: boolean, opts: NewPathOptions = {}): { doc: VectorDoc; id: number } {
  let id = 0;
  const d = edit(doc, (x) => {
    const layer = findLayer(x, layerId);
    if (!layer) return;
    id = x.nextId++;
    const obj: PathObject = {
      type: 'path',
      id,
      name: opts.name ?? `Path ${id}`,
      anchors: anchors.map((a) => ({ p: { ...a.p }, in: a.in && { ...a.in }, out: a.out && { ...a.out } })),
      closed,
      fill: opts.fill === undefined ? null : opts.fill,
      stroke: opts.stroke === undefined ? { ...DEFAULT_STROKE } : opts.stroke,
      visible: true,
      locked: false,
    };
    layer.objects.push(obj);
  });
  return { doc: d, id };
}

const KAPPA = 0.5522847498;

/** Rectangle from two corners (UV). */
export function rectAnchors(x0: number, y0: number, x1: number, y1: number): Anchor[] {
  return [
    { p: v2(x0, y0), in: null, out: null },
    { p: v2(x1, y0), in: null, out: null },
    { p: v2(x1, y1), in: null, out: null },
    { p: v2(x0, y1), in: null, out: null },
  ];
}

/** Ellipse inscribed in the box, as four cubic segments. */
export function ellipseAnchors(x0: number, y0: number, x1: number, y1: number): Anchor[] {
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const rx = (x1 - x0) / 2;
  const ry = (y1 - y0) / 2;
  const kx = rx * KAPPA;
  const ky = ry * KAPPA;
  return [
    { p: v2(cx, y0), in: v2(cx - kx, y0), out: v2(cx + kx, y0) },
    { p: v2(x1, cy), in: v2(x1, cy - ky), out: v2(x1, cy + ky) },
    { p: v2(cx, y1), in: v2(cx + kx, y1), out: v2(cx - kx, y1) },
    { p: v2(x0, cy), in: v2(x0, cy + ky), out: v2(x0, cy - ky) },
  ];
}

// ---- editing objects ----------------------------------------------------

export function deleteObjects(doc: VectorDoc, ids: number[]): VectorDoc {
  const drop = new Set(ids);
  const strip = (list: SceneObject[]): SceneObject[] =>
    list
      .filter((o) => !drop.has(o.id))
      .map((o) => (o.type === 'group' ? { ...o, children: strip(o.children) } : o));
  return edit(doc, (d) => {
    for (const l of d.layers) l.objects = strip(l.objects);
  });
}

/** Move whole objects (groups included) by a UV delta. */
export function moveObjects(doc: VectorDoc, ids: number[], dx: number, dy: number): VectorDoc {
  const targets = new Set(pathsUnder(doc, ids).map((p) => p.id));
  return edit(doc, (d) => {
    for (const l of d.layers) {
      for (const { obj } of walkObjects(l.objects)) {
        if (obj.type !== 'path' || !targets.has(obj.id) || obj.locked) continue;
        for (const a of obj.anchors) {
          a.p = add(a.p, v2(dx, dy));
          if (a.in) a.in = add(a.in, v2(dx, dy));
          if (a.out) a.out = add(a.out, v2(dx, dy));
        }
      }
    }
  });
}

function walkObjects(list: SceneObject[]): { obj: SceneObject }[] {
  const out: { obj: SceneObject }[] = [];
  for (const o of list) {
    out.push({ obj: o });
    if (o.type === 'group') out.push(...walkObjects(o.children));
  }
  return out;
}

export function updateObject(doc: VectorDoc, id: number, patch: Partial<Pick<PathObject, 'name' | 'fill' | 'stroke' | 'visible' | 'locked' | 'closed'>>): VectorDoc {
  return edit(doc, (d) => {
    const f = findObject(d, id);
    if (f) Object.assign(f.obj, patch);
  });
}

/** Apply a style patch to every path under the ids (for multi-selection). */
export function updatePaths(doc: VectorDoc, ids: number[], patch: Partial<Pick<PathObject, 'fill' | 'stroke'>>): VectorDoc {
  const targets = new Set(pathsUnder(doc, ids).map((p) => p.id));
  return edit(doc, (d) => {
    for (const l of d.layers) for (const { obj } of walkObjects(l.objects)) {
      if (obj.type === 'path' && targets.has(obj.id)) Object.assign(obj, patch);
    }
  });
}

/** Move one anchor; its handles travel with it. */
export function moveAnchor(doc: VectorDoc, id: number, index: number, p: Vec2): VectorDoc {
  return edit(doc, (d) => {
    const f = findObject(d, id);
    if (!f || f.obj.type !== 'path') return;
    const a = f.obj.anchors[index];
    if (!a) return;
    const delta = sub(p, a.p);
    a.p = { ...p };
    if (a.in) a.in = add(a.in, delta);
    if (a.out) a.out = add(a.out, delta);
  });
}

/** Move one handle on its own (it breaks the symmetry with the other handle). */
export function moveHandle(doc: VectorDoc, id: number, index: number, which: 'in' | 'out', p: Vec2): VectorDoc {
  return edit(doc, (d) => {
    const f = findObject(d, id);
    if (!f || f.obj.type !== 'path') return;
    const a = f.obj.anchors[index];
    if (a) a[which] = { ...p };
  });
}

/**
 * Corner anchors have no handles. Making an anchor smooth gives it handles along the
 * direction of its neighbours, a third of the way to each.
 */
export function setAnchorSmooth(doc: VectorDoc, id: number, index: number, smooth: boolean): VectorDoc {
  return edit(doc, (d) => {
    const f = findObject(d, id);
    if (!f || f.obj.type !== 'path') return;
    const path = f.obj;
    const a = path.anchors[index];
    if (!a) return;
    if (!smooth) {
      a.in = null;
      a.out = null;
      return;
    }
    const n = path.anchors.length;
    const prev = path.anchors[index - 1] ?? (path.closed ? path.anchors[n - 1] : null);
    const next = path.anchors[index + 1] ?? (path.closed ? path.anchors[0] : null);
    const pp = prev?.p ?? a.p;
    const np = next?.p ?? a.p;
    const dir = sub(np, pp);
    const len = Math.hypot(dir.x, dir.y) || 1;
    const u = { x: dir.x / len, y: dir.y / len };
    const lenIn = prev ? Math.hypot(a.p.x - pp.x, a.p.y - pp.y) / 3 : 0;
    const lenOut = next ? Math.hypot(np.x - a.p.x, np.y - a.p.y) / 3 : 0;
    a.in = { x: a.p.x - u.x * lenIn, y: a.p.y - u.y * lenIn };
    a.out = { x: a.p.x + u.x * lenOut, y: a.p.y + u.y * lenOut };
  });
}

/** Delete anchors. A path left with fewer than two anchors is removed. */
export function deleteAnchors(doc: VectorDoc, id: number, indices: number[]): VectorDoc {
  const drop = new Set(indices);
  const d1 = edit(doc, (d) => {
    const f = findObject(d, id);
    if (!f || f.obj.type !== 'path') return;
    f.obj.anchors = f.obj.anchors.filter((_, i) => !drop.has(i));
    if (f.obj.anchors.length < 2) f.list.splice(f.index, 1);
  });
  return d1;
}

/** Insert an anchor at the nearest point on a segment. */
export function insertAnchor(doc: VectorDoc, id: number, seg: number, t: number): VectorDoc {
  return edit(doc, (d) => {
    const f = findObject(d, id);
    if (!f || f.obj.type !== 'path') return;
    f.obj.anchors = splitSegment(f.obj.anchors, seg, t);
  });
}

export function reorder(doc: VectorDoc, id: number, where: 'front' | 'back' | 'forward' | 'backward'): VectorDoc {
  return edit(doc, (d) => {
    const f = findObject(d, id);
    if (!f) return;
    const { list, index } = f;
    list.splice(index, 1);
    let to = index;
    if (where === 'front') to = list.length;
    else if (where === 'back') to = 0;
    else if (where === 'forward') to = Math.min(list.length, index + 1);
    else to = Math.max(0, index - 1);
    list.splice(to, 0, f.obj);
  });
}

/** Duplicate objects in place with an offset. Returns the new ids in order. */
export function duplicateObjects(doc: VectorDoc, ids: number[], dx = 0.02, dy = 0.02): { doc: VectorDoc; ids: number[] } {
  const created: number[] = [];
  let d = edit(doc, (x) => {
    for (const id of ids) {
      const f = findObject(x, id);
      if (!f) continue;
      const copy = cloneWithNewIds(f.obj, () => x.nextId++);
      f.list.splice(f.index + 1, 0, copy);
      created.push(copy.id);
    }
  });
  d = moveObjects(d, created, dx, dy);
  return { doc: d, ids: created };
}

function cloneWithNewIds(o: SceneObject, next: () => number): SceneObject {
  const c = clone(o);
  const fix = (x: SceneObject) => {
    x.id = next();
    if (x.type === 'group') x.children.forEach(fix);
  };
  fix(c);
  return c;
}

/**
 * Group the given objects. They must share a list (layer or group); the first one
 * decides which list. The group takes the position of the first member.
 */
export function groupObjects(doc: VectorDoc, ids: number[]): { doc: VectorDoc; id: number | null } {
  const first = ids.map((id) => findObject(doc, id)).find((f): f is Found => !!f);
  if (!first) return { doc, id: null };
  const memberIds = new Set(ids.filter((id) => first.list.some((o) => o.id === id)));
  let id: number | null = null;
  const d = edit(doc, (x) => {
    const f = findObject(x, first.obj.id);
    if (!f) return;
    const list = f.list;
    const insertAt = list.findIndex((o) => memberIds.has(o.id));
    const children = list.filter((o) => memberIds.has(o.id));
    if (children.length === 0) return;
    const remaining = list.filter((o) => !memberIds.has(o.id));
    id = x.nextId++;
    const group: GroupObject = { type: 'group', id, name: `Group ${id}`, children, visible: true, locked: false };
    remaining.splice(insertAt, 0, group);
    list.splice(0, list.length, ...remaining);
  });
  return { doc: d, id };
}

export function ungroup(doc: VectorDoc, id: number): { doc: VectorDoc; ids: number[] } {
  const ids: number[] = [];
  const d = edit(doc, (x) => {
    const f = findObject(x, id);
    if (!f || f.obj.type !== 'group') return;
    const kids = f.obj.children;
    f.list.splice(f.index, 1, ...kids);
    ids.push(...kids.map((k) => k.id));
  });
  return { doc: d, ids };
}

// ---- bounds, hit testing, rendering helpers -----------------------------

export function pathBounds(p: PathObject): Box | null {
  return boundsOf(flattenPath(p.anchors, p.closed, 0.01));
}

export function objectBounds(o: SceneObject): Box | null {
  const boxes: Box[] = [];
  const visit = (x: SceneObject) => {
    if (x.type === 'path') {
      const b = pathBounds(x);
      if (b) boxes.push(b);
    } else x.children.forEach(visit);
  };
  visit(o);
  if (boxes.length === 0) return null;
  return boxes.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }));
}

// ---- serialisation ------------------------------------------------------

export function serialize(doc: VectorDoc): string {
  return JSON.stringify(doc);
}

export function deserialize(text: string): VectorDoc {
  const d = JSON.parse(text) as VectorDoc;
  if (d.version !== 1 || !Array.isArray(d.layers)) throw new Error('Not a vector document (version 1)');
  return d;
}

