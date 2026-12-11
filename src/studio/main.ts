import type { LayerGroup } from './paint/target';
import { BLEND_MODES } from './paint/blend';
import * as THREE from 'three';
import { Studio, type HostConfig, type Symmetry, type SurfaceHit } from './studio';
import { Artboard, TOOL_HINTS, type Tool } from './artboard';
import type { Layer, PaintTarget } from './paint/target';
import type { BrushPreset } from './krita/kpp';
import type { FillStyle, StrokeStyle, VectorDoc } from './vector/document';
import * as store from './store';
import { KritaBundle as Bundle } from './krita/bundle';
import builtinBrushes from './assets/brushes/Deevad_25.01.bundle?url';
import { v2 } from './vector/geom';

/** Every tool in the toolbar: vector tools edit paths, brush and erase paint pixels. */
type AppTool = Tool | 'brush' | 'erase' | 'move' | 'fill' | 'pick';
const RASTER_TOOLS: AppTool[] = ['brush', 'erase', 'fill', 'pick'];
const POINT_TOOLS: AppTool[] = ['fill', 'pick'];
const RASTER_HINTS: Record<'brush' | 'erase' | 'fill' | 'pick', string> = {
  fill: 'Click to fill the area of similar colour on the active layer (Tolerance and Grow are in the brush settings).',
  pick: 'Click to take the colour you see on the model or UV panel.',
  brush: 'Drag on the model or on the UV panel to paint. Alt + drag turns the avatar, scroll zooms.',
  erase: 'Drag on the model or on the UV panel to erase the active paint layer. Alt + drag turns the avatar.',
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** What the app that embeds the painter provides (ChameleonVRM sets `__paintHost` before this module loads). */
interface PaintHost {
  canvas: HTMLCanvasElement;
  config: HostConfig;
  /** The painter's own texture for a group is ready or gone: show it on the model (null removes it). */
  bindLive(groupId: string, texture: THREE.Texture | null): void;
  /** Same for a mask being drawn on one of the group's effect layers. */
  bindMask(groupId: string, layerId: string, texture: THREE.Texture | null): void;
  /** The painting settled: the app may keep a copy (persistence, export). */
  settled(groupId: string): void;
  /** The group being painted changed (a click on the model). */
  selected(groupId: string | null): void;
  /** Effect layers of a group that can have a mask drawn. */
  maskLayers(groupId: string): { id: string; label: string; texture: THREE.Texture | null }[];
  /** A mask was drawn: its pixels (sRGB RGBA, image order). */
  maskDone(groupId: string, layerId: string, canvas: HTMLCanvasElement): void;
  /** Mask drawing started or ended (the app may show the mask mode in its panel). */
  maskMode(groupId: string | null): void;
}
const HOST = (globalThis as { __paintHost?: PaintHost }).__paintHost;
const viewEl: HTMLCanvasElement = HOST ? HOST.canvas : $<HTMLCanvasElement>('view');
const root: HTMLElement = HOST ? $('paintui') : document.body;
const studio = new Studio(viewEl, HOST?.config);
studio.active = !HOST; // a hosted painter listens only while its workspace is open
let presets: BrushPreset[] = [];
const board = new Artboard($<HTMLCanvasElement>('board'), studio, () => presets);
let tool: AppTool = 'brush';
/** Set while a mask is being drawn: the texture group, the mask's paint id and the effect layer it belongs to. */
let maskCtx = null as { groupId: string; id: string; layerId: string } | null;
let texFilter = '';

const say = (msg: string) => ($('status').textContent = msg);
studio.onStatus = say;
studio.onTarget = (id, target) => {
  if (!HOST) return;
  if (id.startsWith('mask:')) {
    const [, gid, ...rest] = id.split(':');
    HOST.bindMask(gid, rest.join(':'), target.display.texture);
  } else HOST.bindLive(id, target.display.texture);
};
board.onStatus = say;
studio.onChange = refresh;
// the 3D overlay follows every edit at once; the panels are refreshed in batches
board.onChange = () => {
  studio.wantHover = tool === 'pen';
  studio.occludedDrag = !RASTER_TOOLS.includes(tool);
  studio.showHandles(board.materialId, board.selection, !RASTER_TOOLS.includes(tool), board.penAnchors(), board.penHover());
  refresh();
};

// ---- input routing ------------------------------------------------------------

const pressure = (e: PointerEvent) => {
  studio.twist = e.pointerType === 'pen' ? e.twist || 0 : 0;
  return e.pointerType === 'pen' ? e.pressure || 0.5 : 1;
};

/** Pointer input over the 3D model: paint on the surface, or edit vectors at the surface's UV. */
// while painting, the UV panel shows a live copy of the texture (small, read back every third frame)
studio.onLivePreview = (id) => {
  if (id !== board.materialId) return;
  const canvas = studio.livePreview(id, 768);
  if (canvas) board.livePreview(canvas);
};

// the UV panel's paint backdrop is a snapshot: refresh it once the texture settles after a stroke or vector edit
studio.onTextureIdle = () => {
  void board.refreshBackdrop();
  const id = board.materialId;
  if (HOST && id && !id.startsWith('mask:')) HOST.settled(id);
};

// strokes and vector edits land on one texture: the one pressed (and selected) first
// a press on another texture selects it and edits it; during a stroke or vector drag only the texture it started on is taken
studio.acceptHit = (hit: SurfaceHit, starting: boolean) => {
  if (maskCtx) return hit.materialId === maskCtx.id || hit.materialId.startsWith('mask:') && hit.materialId === board.materialId;
  if (starting && hit.materialId !== board.materialId) selectMaterial(hit.materialId);
  return hit.materialId === board.materialId;
};

let shapeStart: { x: number; y: number; uv: { x: number; y: number } } | null = null;
/** The last pointer position (and its UV) of a drag that stayed on one side of every UV seam. */
let dragLast: { x: number; y: number; uv: { x: number; y: number } } | null = null;
let penLast: { x: number; y: number } | null = null; // where the pen last clicked on the model
studio.onSurface = (kind, hit: SurfaceHit | null, e) => {
  if (kind === 'hover') {
    // the pen's rubber band follows the pointer over the model, without a button held
    if (!hit || tool !== 'pen') return;
    board.moveUv(v2(hit.u, hit.v), e);
    studio.showHandles(board.materialId, board.selection, true, board.penAnchors(), board.penHover());
    return;
  }
  if (kind === 'break') {
    // the pointer jumped across a UV seam: the next point starts a new line, not a stroke through the gap
    if (RASTER_TOOLS.includes(tool)) studio.paintGap(e.pointerId);
    return;
  }
  if (POINT_TOOLS.includes(tool)) {
    if (!hit || kind !== 'down') return;
    if (hit.materialId !== board.materialId) selectMaterial(hit.materialId);
    else pointTool(board.materialId, hit.u, hit.v);
    return;
  }
  if (RASTER_TOOLS.includes(tool)) {
    if (!hit) {
      if (kind === 'up') studio.paintUp(e.pointerId);
      return;
    }
    // the brush paints only the selected texture: a press on another part selects it and does not paint,
    // so a part in front of the selected one (an eyebrow over a face) is never painted by accident
    if (kind === 'down') {
      if (hit.materialId !== board.materialId) selectMaterial(hit.materialId);
      else studio.paintDown(board.materialId, hit.u, hit.v, pressure(e), e.pointerId);
    } else if (kind === 'move') {
      if (hit.materialId === board.materialId) studio.paintMove(board.materialId, hit.u, hit.v, pressure(e), e.pointerId);
    } else studio.paintUp(e.pointerId);
    return;
  }
  // a vector tool: the surface point is a UV on some material
  if (!hit) {
    if (kind === 'up') board.upUv(board.hover() ?? v2(0, 0), e);
    return;
  }
  // a click near a visible anchor or handle grabs it exactly; otherwise the surface point is used
  const snap = kind === 'down' && hit.materialId === board.materialId ? studio.snapToHandle(e.clientX, e.clientY) : null;
  const uv = snap ? v2(snap.u, snap.v) : v2(hit.u, hit.v);
  if (kind === 'down') {
    if (hit.materialId !== board.materialId) selectMaterial(hit.materialId);
    // the pen starts a new anchor, except on an existing anchor (then it drags it, as the older 3D path tool did)
    if (tool === 'pen' && snap && board.penAnchors().length === 0 && board.grabAnchor(uv)) return;
    // a path cannot run across a UV seam (the texture jumps there): clicking on the far side of one ends the
    // path and starts a new one, instead of drawing a line through all the texture in between
    if (tool === 'pen' && !snap && board.penAnchors().length > 0 && penLast && board.materialId
      && studio.seamBetween(penLast.x, penLast.y, e.clientX, e.clientY, board.materialId)) {
      board.endPen();
      say('That click is across a UV seam, so it starts a new path.');
    }
    penLast = tool === 'pen' ? { x: e.clientX, y: e.clientY } : null;
    shapeStart = tool === 'rect' || tool === 'ellipse' ? { x: e.clientX, y: e.clientY, uv } : null;
    dragLast = { x: e.clientX, y: e.clientY, uv };
    board.downUv(uv, e);
  } else if (kind === 'move') {
    // dragging an anchor, handle or shape corner across a UV seam would throw it onto the other island (and the
    // line to it across the whole texture): it stays at the seam until the pointer comes back to the same side
    if (board.hasDrag() && dragLast && board.materialId
      && studio.seamBetween(dragLast.x, dragLast.y, e.clientX, e.clientY, board.materialId)) return;
    if (hit.materialId === board.materialId || !board.hasDrag()) {
      board.moveUv(uv, e);
      if (board.hasDrag()) dragLast = { x: e.clientX, y: e.clientY, uv };
    }
  } else {
    if (dragLast && board.hasDrag() && board.materialId
      && studio.seamBetween(dragLast.x, dragLast.y, e.clientX, e.clientY, board.materialId)) {
      board.upUv(dragLast.uv, e);
      dragLast = null;
      shapeStart = null;
      return;
    }
    dragLast = null;
    // a rectangle or ellipse dragged across a UV seam would cover the texture between the islands: drop it
    if (shapeStart && board.materialId && studio.seamBetween(shapeStart.x, shapeStart.y, e.clientX, e.clientY, board.materialId)) {
      say('That shape crosses a UV seam, so it was not made. Draw it on one side of the seam.');
      board.upUv(shapeStart.uv, e);
    } else board.upUv(uv, e);
    shapeStart = null;
  }
};

/** The Move tool's drag: the offset starts at the sliders' value and follows the pointer. */
let moveDrag: { start: { x: number; y: number }; off: { x: number; y: number } } | null = null;
function moveDragInput(kind: 'down' | 'move' | 'up', uv: { x: number; y: number }) {
  const id = board.materialId;
  if (kind === 'down') {
    const t = id ? studio.ensureTarget(id) : null;
    if (!id || t?.activeLayer?.kind !== 'paint') { say('Select a paint layer (a pasted image) to move.'); return; }
    moveDrag = { start: uv, off: { x: Number($<HTMLInputElement>('moveX').value) / 100, y: Number($<HTMLInputElement>('moveY').value) / 100 } };
  } else if (kind === 'move' && moveDrag && id) {
    const fx = Math.max(-1, Math.min(1, moveDrag.off.x + uv.x - moveDrag.start.x));
    const fy = Math.max(-1, Math.min(1, moveDrag.off.y + uv.y - moveDrag.start.y));
    studio.moveActiveLayer(id, fx, fy);
    $<HTMLInputElement>('moveX').value = String(Math.round(fx * 100));
    $<HTMLInputElement>('moveY').value = String(Math.round(fy * 100));
  } else moveDrag = null;
}

/** Raster input on the UV panel. */
board.onRaster = (kind, uv, e) => {
  const id = board.materialId;
  if (!id) return;
  if (tool === 'move') { moveDragInput(kind, uv); return; }
  if (POINT_TOOLS.includes(tool)) { if (kind === 'down') pointTool(id, uv.x, uv.y); return; }
  if (kind === 'down') studio.paintDown(id, uv.x, uv.y, pressure(e), e.pointerId);
  else if (kind === 'move') studio.paintMove(id, uv.x, uv.y, pressure(e), e.pointerId);
  else studio.paintUp(e.pointerId);
};

// ---- materials ------------------------------------------------------------------

/** Make a material the one being edited in both panels. */
function selectMaterial(id: string | null) {
  if (id === board.materialId) return;
  if (maskCtx && id !== maskCtx.id) {
    // a click on another part of the model while a mask is drawn: stay on the mask of the same texture only
    if (id && !id.startsWith('mask:')) { say('Finish or cancel the mask first (Done or Cancel above the 3D view).'); return; }
  }
  board.setMaterial(id);
  studio.focusMaterial(id);
  if (HOST && id && !id.startsWith('mask:')) HOST.selected(id);
  refresh();
}

/** After a model loads, select the material with the same name as before, else the first one. */
function syncMaterial(preferKey: string | null) {
  const list = studio.materialList();
  const pick = list.find((m) => m.key === preferKey) ?? list.find((m) => m.id === board.materialId) ?? list[0] ?? null;
  board.setMaterial(pick ? pick.id : null);
  studio.focusMaterial(pick ? pick.id : null);
  refresh();
}

/** A model load replaces the textures. Raster paint on them would be lost, so ask first. Vector drawings are kept. */
function confirmReplace(): boolean {
  if (!studio.hasRasterWork()) return true;
  return confirm('Loading a model replaces the textures, and the paint strokes on them would be lost. Vector drawings are kept. Continue?');
}

async function afterLoad(prevKey: string | null) {
  syncMaterial(prevKey);
  const name = board.materialId ? studio.nameOf(board.materialId) : 'no paintable material';
  $('modelName').textContent = name;
}

// ---- tools ----------------------------------------------------------------------

function setTool(t: AppTool) {
  tool = t;
  // the move tool uses the raster input path (so it does not paint) but drags the active layer
  const raster = RASTER_TOOLS.includes(t) || t === 'move';
  board.rasterMode = raster;
  if (RASTER_TOOLS.includes(t) && !POINT_TOOLS.includes(t)) studio.setMode(t === 'erase' ? 'erase' : 'brush');
  else if (!raster) board.setTool(t as Tool);
  $('toolHint').textContent = t === 'move'
    ? 'Drag to move the active paint layer (a pasted or uploaded image) across the texture.'
    : raster ? RASTER_HINTS[t as 'brush' | 'erase' | 'fill' | 'pick'] : TOOL_HINTS[t as Tool];
  viewEl.style.cursor = t === 'move' ? 'move' : raster ? 'crosshair' : 'default';
  refresh();
}

function renderTools() {
  const all: AppTool[] = ['select', 'direct', 'pen', 'rect', 'ellipse', 'brush', 'erase', 'fill', 'pick', 'move'];
  for (const t of all) $(`t-${t}`).classList.toggle('on', tool === t);
}

// ---- panels -----------------------------------------------------------------------

/** The textures list (Chameleon-style): click to edit, eye to hide on the model. */
function renderTextures() {
  const list = $('texList');
  list.replaceChildren();
  const all = studio.materialList();
  const q = texFilter.trim().toLowerCase();
  const shown = all.filter((m) => !q || m.name.toLowerCase().includes(q));
  $('texCount').textContent = `${all.length} texture${all.length === 1 ? '' : 's'}`;
  if (!shown.length) {
    list.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: all.length ? 'No texture matches.' : 'Load a model to see its textures.' }));
    return;
  }
  for (const m of shown) {
    const row = document.createElement('div');
    row.className = 'tex-row' + (m.id === board.materialId ? ' on' : '');
    const eye = Object.assign(document.createElement('button'), {
      className: 'eye',
      textContent: studio.isHidden(m.id) ? '○' : '●',
      title: studio.isHidden(m.id) ? 'Show on the model' : 'Hide on the model',
    });
    eye.onclick = (e) => {
      e.stopPropagation();
      studio.setHidden(m.id, !studio.isHidden(m.id));
    };
    const name = Object.assign(document.createElement('span'), { className: 'name', textContent: m.name });
    const tag = Object.assign(document.createElement('span'), { className: 'tag', textContent: studio.isHidden(m.id) ? 'hidden' : '' });
    row.append(eye, name, tag);
    row.onclick = () => selectMaterial(m.id);
    list.append(row);
  }
}

function layerRow(t: PaintTarget, layer: Layer, index: number, count: number) {
  const isVector = layer.kind === 'vector';
  const active = isVector ? layer.docLayerId === board.layerId : layer.id === t.activeLayerId;
  const row = document.createElement('div');
  row.className = 'layer' + (active ? ' active' : '');
  const vis = Object.assign(document.createElement('input'), { type: 'checkbox', checked: layer.visible, title: 'Visible' });
  vis.onchange = () => {
    if (isVector && layer.docLayerId !== undefined) board.updateLayer(layer.docLayerId, { visible: vis.checked });
    else {
      layer.visible = vis.checked;
      t.dirty = true;
      refresh();
    }
  };
  const name = document.createElement('span');
  name.className = 'name';
  name.append(layer.name);
  name.append(Object.assign(document.createElement('span'), { className: 'kind', textContent: isVector ? 'vector' : 'paint' }));
  name.onclick = () => {
    if (isVector && layer.docLayerId !== undefined) board.layerId = layer.docLayerId;
    else t.activeLayerId = layer.id;
    refresh();
  };
  const btns = document.createElement('div');
  btns.className = 'btns';
  if (isVector && layer.docLayerId !== undefined) {
    const id = layer.docLayerId;
    const up = Object.assign(document.createElement('button'), { textContent: '↑', title: 'Move up' });
    up.disabled = index === 0;
    up.onclick = () => board.moveLayer(id, 'up');
    const down = Object.assign(document.createElement('button'), { textContent: '↓', title: 'Move down' });
    down.disabled = index === count - 1;
    down.onclick = () => board.moveLayer(id, 'down');
    btns.append(up, down);
  }
  if (!isVector) {
    const up = Object.assign(document.createElement('button'), { textContent: '↑', title: 'Move up' });
    up.onclick = () => { t.moveLayer(layer.id, 'up'); refresh(); };
    const down = Object.assign(document.createElement('button'), { textContent: '↓', title: 'Move down' });
    down.onclick = () => { t.moveLayer(layer.id, 'down'); refresh(); };
    btns.append(up, down);
  }
  const toggle = (text: string, title: string, on: boolean, set: (v: boolean) => void) => {
    const b = Object.assign(document.createElement('button'), { textContent: text, title, className: 'tg' + (on ? ' on' : '') });
    b.onclick = () => { set(!on); t.dirty = true; refresh(); };
    return b;
  };
  btns.append(toggle('⤵', 'Clip to the layer below: only shows where that layer has paint', !!layer.clip, (v) => (layer.clip = v)));
  if (!isVector) btns.append(toggle('α', 'Alpha lock: paint only recolours pixels that are already painted', !!layer.lockAlpha, (v) => (layer.lockAlpha = v)));
  if (!isVector && !layer.mask) {
    const add = Object.assign(document.createElement('button'), { textContent: '◐+', title: 'Add a layer mask: paint to reveal, erase to hide' });
    add.onclick = () => { studio.addMask(board.materialId!, layer.id); refresh(); };
    btns.append(add);
  }
  if (!isVector && layer.mask) {
    const editing = t.isEditingMask(layer.id);
    const em = Object.assign(document.createElement('button'), { textContent: '◐', title: editing ? 'Painting the mask (click to paint the layer)' : 'Paint the layer mask instead of the layer', className: 'tg' + (editing ? ' on' : '') });
    em.onclick = () => { studio.editMask(board.materialId!, layer.id, !editing); refresh(); };
    const rm = Object.assign(document.createElement('button'), { textContent: '◐×', title: 'Delete the layer mask' });
    rm.onclick = () => { studio.removeMask(board.materialId!, layer.id); refresh(); };
    btns.append(em, rm);
    if (editing) row.classList.add('editing-mask');
  }
  const del = Object.assign(document.createElement('button'), { textContent: '×', title: 'Delete layer' });
  del.onclick = () => {
    if (isVector && layer.docLayerId !== undefined) board.removeLayer(layer.docLayerId);
    else {
      t.removeLayer(layer.id);
      refresh();
    }
  };
  btns.append(del);
  const left = document.createElement('div');
  left.style.display = 'flex';
  left.style.gap = '2px';
  left.append(vis);
  row.append(left, name, btns);
  if (layer.groupId !== undefined) row.classList.add('in-group');
  const mix = document.createElement('div');
  mix.className = 'layer-mix';
  {
    const grp = document.createElement('select');
    grp.title = 'Group (folder)';
    grp.add(new Option('No group', ''));
    for (const g of t.groups) grp.add(new Option(g.name, String(g.id)));
    grp.add(new Option('New group…', 'new'));
    grp.value = layer.groupId === undefined ? '' : String(layer.groupId);
    grp.onchange = () => {
      if (grp.value === 'new') t.addGroup(layer.id);
      else t.setLayerGroup(layer.id, grp.value === '' ? null : Number(grp.value));
      refresh();
    };
    mix.append(grp);
  }
  if (!isVector) {
    // blend mode and opacity of a paint layer
    const mode = document.createElement('select');
    mode.title = 'Blend mode';
    for (const [id, label] of BLEND_MODES) mode.add(new Option(label, id));
    mode.value = layer.blend ?? 'normal';
    mode.onchange = () => { layer.blend = mode.value; t.dirty = true; refresh(); };
    const op = Object.assign(document.createElement('input'), { type: 'range', min: '0', max: '100', step: '1', value: String(Math.round(layer.opacity * 100)), title: 'Layer opacity' });
    const out = document.createElement('output');
    out.textContent = `${Math.round(layer.opacity * 100)}%`;
    op.oninput = () => { layer.opacity = Number(op.value) / 100; out.textContent = `${op.value}%`; t.dirty = true; };
    op.onchange = () => refresh();
    mix.append(mode, op, out);
  }
  row.append(mix);
  return row;
}

function groupRow(t: PaintTarget, g: LayerGroup, members: number) {
  const row = document.createElement('div');
  row.className = 'layer group';
  const vis = Object.assign(document.createElement('input'), { type: 'checkbox', checked: g.visible, title: 'Visible' });
  vis.onchange = () => { g.visible = vis.checked; t.dirty = true; refresh(); };
  const name = document.createElement('span');
  name.className = 'name';
  name.append(`${g.collapsed ? '▸' : '▾'} 📁 ${g.name}`);
  name.append(Object.assign(document.createElement('span'), { className: 'kind', textContent: `${members} layer${members === 1 ? '' : 's'}` }));
  name.onclick = () => { g.collapsed = !g.collapsed; refresh(); };
  name.ondblclick = () => {
    const n = window.prompt('Group name', g.name);
    if (n?.trim()) { g.name = n.trim(); refresh(); }
  };
  name.title = 'Click to fold, double-click to rename';
  const btns = document.createElement('div');
  btns.className = 'btns';
  const up = Object.assign(document.createElement('button'), { textContent: '↑', title: 'Move group up' });
  up.onclick = () => { t.moveGroup(g.id, 'up'); refresh(); };
  const down = Object.assign(document.createElement('button'), { textContent: '↓', title: 'Move group down' });
  down.onclick = () => { t.moveGroup(g.id, 'down'); refresh(); };
  const del = Object.assign(document.createElement('button'), { textContent: '×', title: 'Ungroup: the layers stay' });
  del.onclick = () => { t.removeGroup(g.id); refresh(); };
  btns.append(up, down, del);
  const left = document.createElement('div');
  left.append(vis);
  row.append(left, name, btns);
  const mix = document.createElement('div');
  mix.className = 'layer-mix';
  const mode = document.createElement('select');
  mode.title = 'Blend mode of the group';
  for (const [id, label] of BLEND_MODES) mode.add(new Option(label, id));
  mode.value = g.blend ?? 'normal';
  mode.onchange = () => { g.blend = mode.value; t.dirty = true; refresh(); };
  const op = Object.assign(document.createElement('input'), { type: 'range', min: '0', max: '100', step: '1', value: String(Math.round(g.opacity * 100)), title: 'Group opacity' });
  const out = document.createElement('output');
  out.textContent = `${Math.round(g.opacity * 100)}%`;
  op.oninput = () => { g.opacity = Number(op.value) / 100; out.textContent = `${op.value}%`; t.dirty = true; };
  op.onchange = () => refresh();
  mix.append(mode, op, out);
  row.append(mix);
  return row;
}

/** Layers of the material being edited, top first, with the locked source texture at the bottom. */
function renderLayers() {
  // the move sliders show for a paint layer; they move the active layer, so they are shown only then
  const moveTarget = board.materialId ? studio.ensureTarget(board.materialId) : null;
  $('moveRow').style.display = moveTarget?.activeLayer?.kind === 'paint' ? '' : 'none';
  const box = $('layers');
  box.replaceChildren();
  if (!board.materialId) {
    box.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'Load a model to see its layers.' }));
    return;
  }
  const t = studio.ensureTarget(board.materialId);
  if (t) {
    const list = [...t.layers].reverse();
    const shown = new Set<number>();
    list.forEach((l, i) => {
      const g = l.groupId === undefined ? undefined : t.groups.find((x) => x.id === l.groupId);
      if (g && !shown.has(g.id)) {
        shown.add(g.id);
        box.append(groupRow(t, g, list.filter((m) => m.groupId === g.id).length));
      }
      if (g?.collapsed) return;
      box.append(layerRow(t, l, i, list.length));
    });
    for (const g of t.groups) if (!shown.has(g.id)) box.append(groupRow(t, g, 0)); // an empty folder
  }
  const source = document.createElement('div');
  source.className = 'layer locked-row';
  source.append(
    Object.assign(document.createElement('span'), { textContent: '🔒' }),
    Object.assign(document.createElement('span'), { className: 'name', textContent: 'Original Texture' }),
  );
  source.lastElementChild!.insertAdjacentHTML('beforeend', '<span class="kind">source · locked</span>');
  box.append(source);
}

function renderBackdrop() {
  $('guide').classList.toggle('on', board.showGuide);
  $('matName').textContent = board.materialId ? studio.nameOf(board.materialId) : '';
}


/** Fill the style controls from the first selected path, or from the defaults for new paths. */
function renderStyle() {
  const sel = board.firstSelectedStyle();
  const fill: FillStyle | null = sel ? sel.fill : board.style.fill;
  const stroke: StrokeStyle | null = sel ? sel.stroke : board.style.stroke;
  const set = (id: string, fn: (el: HTMLInputElement | HTMLSelectElement) => void) => {
    const el = $<HTMLInputElement>(id);
    if (document.activeElement !== el) fn(el);
  };
  set('fillOn', (el) => ((el as HTMLInputElement).checked = !!fill));
  set('fillColor', (el) => (el.value = fill?.color ?? '#e9c46a'));
  set('fillOp', (el) => (el.value = String(Math.round((fill?.opacity ?? 1) * 100))));
  set('strokeOn', (el) => ((el as HTMLInputElement).checked = !!stroke));
  set('strokeColor', (el) => (el.value = stroke?.color ?? '#264653'));
  set('strokeOp', (el) => (el.value = String(Math.round((stroke?.opacity ?? 1) * 100))));
  // with paths selected, the brush panel shows and edits their brush
  if (sel && stroke) {
    set('size', (el) => { el.value = String(Math.round(stroke.width * studio.resolution)); $('sizeOut').textContent = el.value; });
    set('flow', (el) => { el.value = String(Math.round((stroke.flow ?? 1) * 100)); $('flowOut').textContent = `${el.value}%`; });
    set('opacity', (el) => { el.value = String(Math.round(stroke.opacity * 100)); $('opacityOut').textContent = `${el.value}%`; });
    set('stab', (el) => { el.value = String(Math.round((stroke.stabilizer ?? 0) * 100)); $('stabOut').textContent = `${el.value}%`; });
    set('color', (el) => (el.value = stroke.color));
    set('preset', (el) => (el.value = stroke.brush ?? ''));
  }
  const px = Math.round((stroke?.width ?? 0.012) * studio.resolution);
  set('strokeW', (el) => (el.value = String(px)));
  $('strokeWOut').textContent = `${px}px`;
  set('strokeBrush', (el) => (el.value = stroke?.brush ?? ''));
}

/** Read the style controls and apply them. `final` ends a drag and makes one undo step. */
function applyStyle(final: boolean) {
  const fill: FillStyle | null = $<HTMLInputElement>('fillOn').checked
    ? { color: $<HTMLInputElement>('fillColor').value, opacity: Number($<HTMLInputElement>('fillOp').value) / 100 }
    : null;
  const brush = $<HTMLSelectElement>('strokeBrush').value || null;
  // keep the other stroke fields (flow, stabilizer) of the selected paths
  const base = board.firstSelectedStyle()?.stroke ?? {};
  const stroke: StrokeStyle | null = $<HTMLInputElement>('strokeOn').checked
    ? {
        ...base,
        color: $<HTMLInputElement>('strokeColor').value,
        width: Number($<HTMLInputElement>('strokeW').value) / studio.resolution,
        opacity: Number($<HTMLInputElement>('strokeOp').value) / 100,
        brush,
      }
    : null;
  $('strokeWOut').textContent = `${$<HTMLInputElement>('strokeW').value}px`;
  if (board.selection.length && board.firstSelectedStyle()) board.styleSelection({ fill, stroke }, final);
  // the default style is what new paths get, so it always carries the brush the panel shows
  board.style = { fill, stroke };
}

/** A Krita preset file is a PNG: the picture in it is the brush's own preview. */
const thumbUrls = new Map<string, string>();
function thumbFor(p: BrushPreset): string | null {
  const bytes = studio.bundle?.rawKpp(p.id);
  if (!bytes) return null;
  let url = thumbUrls.get(p.id);
  if (!url) {
    url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/png' }));
    thumbUrls.set(p.id, url);
  }
  return url;
}

function fillPresets(list: BrushPreset[]) {
  for (const id of ['preset', 'strokeBrush']) {
    const sel = $<HTMLSelectElement>(id);
    const first = sel.options[0];
    sel.replaceChildren(first);
    for (const p of list) sel.append(new Option(`${p.name}${p.notes.length ? ' *' : ''}`, p.id));
  }
  // the brush library as pictures: click one to paint with it
  const grid = $('brushGrid');
  grid.replaceChildren();
  const add = (id: string, label: string, url: string | null) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.id = id;
    b.title = label;
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = label;
      img.loading = 'lazy';
      b.append(img);
    } else b.classList.add('round');
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = label;
    b.append(nm);
    if (!url) b.firstChild!.before(document.createTextNode('Round'));
    b.onclick = () => {
      const sel = $<HTMLSelectElement>('preset');
      sel.value = id;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
    grid.append(b);
  };
  add('', 'Round', null);
  for (const p of list) add(p.id, p.name, thumbFor(p));
  syncBrushUi();
}

/** Highlight the chosen brush in the library and show it large above it. */
function syncBrushUi() {
  const id = $<HTMLSelectElement>('preset').value;
  for (const b of $('brushGrid').children) (b as HTMLElement).classList.toggle('on', (b as HTMLElement).dataset.id === id);
  const p = presets.find((x) => x.id === id) ?? null;
  const img = $<HTMLImageElement>('brushImg');
  const url = p ? thumbFor(p) : null;
  img.hidden = !url;
  if (url) img.src = url;
  $('brushName').textContent = p ? p.name : 'Round (procedural)';
}

async function choosePreset(id: string) {
  const preset = presets.find((p) => p.id === id) ?? null;
  $('presetNote').textContent = preset ? `${preset.engine}${preset.notes.length ? ': ' + preset.notes.join('; ') : ''}` : '';
  try {
    await studio.setPreset(preset);
    say(preset ? `Brush: ${preset.name}` : 'Round brush');
    syncBrushUi();
  } catch (err) {
    say(`Could not load that brush: ${(err as Error).message}`);
  }
}

/** True when the panel's brush controls should edit the selected paths: only with a vector tool active.
 *  In paint mode (brush or erase) the same controls choose the brush for painting. */
function editsSelectedPaths(): boolean {
  return (tool === 'select' || tool === 'direct' || tool === 'pen' || tool === 'rect' || tool === 'ellipse')
    && board.selection.length > 0 && !!board.firstSelectedStyle()?.stroke;
}

/** Set the brush for the selected paths and for new paths drawn after this. */
function setVectorBrush(brush: string | null) {
  board.setStrokeBrush(brush);
  if (board.style.stroke) board.style = { ...board.style, stroke: { ...board.style.stroke, brush } };
}

/** Apply the Brush panel's size, flow, opacity, stabilizer and colour to the selected paths. */
function applySelectedBrush(final: boolean) {
  if (!editsSelectedPaths()) return;
  const base = board.firstSelectedStyle()?.stroke;
  if (!base) return;
  board.styleSelection({
    stroke: {
      ...base,
      width: Number($<HTMLInputElement>('size').value) / studio.resolution,
      opacity: Number($<HTMLInputElement>('opacity').value) / 100,
      flow: Number($<HTMLInputElement>('flow').value) / 100,
      stabilizer: Number($<HTMLInputElement>('stab').value) / 100,
      color: $<HTMLInputElement>('color').value,
    },
  }, final);
}

function syncSettings() {
  const size = Number($<HTMLInputElement>('size').value);
  const flow = Number($<HTMLInputElement>('flow').value) / 100;
  const opacity = Number($<HTMLInputElement>('opacity').value) / 100;
  const stab = Number($<HTMLInputElement>('stab').value) / 100;
  const rotate = $<HTMLSelectElement>('rotMode').value as 'fixed' | 'direction' | 'stylus';
  const angle = Number($<HTMLInputElement>('angle').value);
  studio.settings = { size, flow, opacity, stabilizer: stab, color: $<HTMLInputElement>('color').value, rotate, angle };
  $('angleOut').textContent = `${angle}°`;
  $('sizeOut').textContent = String(size);
  $('flowOut').textContent = `${Math.round(flow * 100)}%`;
  $('opacityOut').textContent = `${Math.round(opacity * 100)}%`;
  $('stabOut').textContent = `${Math.round(stab * 100)}%`;
}

// Panel refreshes are batched to one per frame, so a drag that changes the document many times
// per frame rebuilds the lists once.
let refreshQueued = false;
function refresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    renderTools();
    renderTextures();
    renderLayers();
    renderStyle();
    syncBrushUi();
    renderBackdrop();
    studio.wantHover = tool === 'pen';
    renderSymmetryBar();
  studio.occludedDrag = !RASTER_TOOLS.includes(tool);
    studio.showHandles(board.materialId, board.selection, !RASTER_TOOLS.includes(tool), board.penAnchors(), board.penHover());
    $('undo').toggleAttribute('disabled', !studio.canUndo());
    $('fillOpts').hidden = tool !== 'fill';
    scheduleSave();
  });
}

// ---- wiring ------------------------------------------------------------------------

for (const t of ['select', 'direct', 'pen', 'rect', 'ellipse', 'brush', 'erase', 'fill', 'pick', 'move'] as AppTool[]) {
  $(`t-${t}`).onclick = () => setTool(t);
}

$('undo').onclick = () => {
  if (!studio.undo()) say('Nothing to undo.');
  refresh();
};
$('redo').onclick = () => {
  if (studio.redo() || (board.materialId && studio.redoVector(board.materialId))) say('Redone.');
  else say('Nothing to redo.');
  refresh();
};

window.addEventListener('keydown', (e) => {
  if (HOST && !studio.active) return;
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z' && !e.shiftKey) {
    e.preventDefault();
    if (!studio.undo()) say('Nothing to undo.');
    refresh();
  } else if (mod && (key === 'y' || (key === 'z' && e.shiftKey))) {
    e.preventDefault();
    if (studio.redo() || (board.materialId && studio.redoVector(board.materialId))) say('Redone.');
    refresh();
  } else if (!mod && key === 'g') setTool('fill');
  else if (!mod && key === 'i') setTool('pick');
  else if (!mod && key === '\\' && !e.repeat) compareOn();
  else if (!mod && key === 'b') setTool('brush');
  else if (!mod && key === 'e') setTool('erase');
  else if (!mod && key === 'm') setTool('move');
});

window.addEventListener('keyup', (e) => { if (e.key === '\\') compareOff(); });

$('guide').onclick = () => {
  board.showGuide = !board.showGuide;
  board.draw();
  refresh();
};

$('resetCam').onclick = () => studio.resetCamera();

$<HTMLInputElement>('texFilter').oninput = (e) => {
  texFilter = (e.target as HTMLInputElement).value;
  renderTextures();
};
$('showAll').onclick = () => studio.showAll();
$('hideAll').onclick = () => {
  for (const m of studio.materialList()) studio.setHidden(m.id, true);
};

// ---- collapsible panels: the textures list (left) and the UV texture (right). The 3D view takes the space.
function togglePanel(bodyClass: 'left-off' | 'uv-off', buttonId: string) {
  const shown = root.classList.contains(bodyClass);
  root.classList.toggle(bodyClass, !shown);
  $(buttonId).classList.toggle('on', shown);
  studio.resize();
  board.resize();
  board.draw();
}
$('togLeft').onclick = () => togglePanel('left-off', 'togLeft');
$('togUv').onclick = () => togglePanel('uv-off', 'togUv');
// keep both canvases sized to their panels, however the layout changes
new ResizeObserver(() => studio.resize()).observe(viewEl.parentElement ?? $('viewSlot'));
new ResizeObserver(() => { board.resize(); board.draw(); }).observe($('board').parentElement!);

// ---- symmetry: a checkbox, a slider and a typed value per axis (UV coordinates 0..1)
function bindSymmetry(axis: 'x' | 'y') {
  const cap = axis.toUpperCase();
  const box = $<HTMLInputElement>(`sym${cap}`);
  const slider = $<HTMLInputElement>(`sym${cap}At`);
  const typed = $<HTMLInputElement>(`sym${cap}Num`);
  const at = `${axis}At` as 'xAt' | 'yAt';
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  box.onchange = () => {
    studio.setSymmetry({ [axis]: box.checked } as Partial<Symmetry>);
    board.draw();
  };
  slider.oninput = () => {
    typed.value = slider.value;
    studio.setSymmetry({ [at]: parseFloat(slider.value) } as Partial<Symmetry>);
    board.draw();
  };
  typed.oninput = () => {
    const v = parseFloat(typed.value);
    if (!Number.isFinite(v)) return; // wait for a complete number
    slider.value = String(clamp(v));
    studio.setSymmetry({ [at]: clamp(v) } as Partial<Symmetry>);
    board.draw();
  };
  typed.onchange = () => {
    const v = clamp(parseFloat(typed.value) || 0.5);
    typed.value = String(v);
    slider.value = String(v);
  };
}
bindSymmetry('x');
bindSymmetry('y');
for (const axis of ['X', 'Y']) {
  $(`symBar${axis}`).onclick = () => {
    const box = $<HTMLInputElement>(`sym${axis}`);
    box.checked = !box.checked;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    renderSymmetryBar();
  };
}
function renderSymmetryBar() {
  $('symBarX').classList.toggle('on', studio.symmetry.x);
  $('symBarY').classList.toggle('on', studio.symmetry.y);
}
function syncSymmetryFields() {
  for (const [axis, at] of [['X', studio.symmetry.xAt], ['Y', studio.symmetry.yAt]] as const) {
    $<HTMLInputElement>(`sym${axis}At`).value = String(at);
    $<HTMLInputElement>(`sym${axis}Num`).value = String(Math.round(at * 1000) / 1000);
  }
}
board.onSymmetry = () => { syncSymmetryFields(); scheduleSave(); };
$('symCenter').onclick = () => {
  studio.setSymmetry({ xAt: 0.5, yAt: 0.5 });
  syncSymmetryFields();
  board.draw();
  scheduleSave();
};

// ---- saving the session -------------------------------------------------------------
// The model and the Krita bundle are saved when loaded. Settings, vector drawings and paint layers are saved
// shortly after edits settle (at most 10 s behind). Automated test browsers skip this, unless ?persist is given.
const query = new URLSearchParams(location.search);
const persistent = !!HOST || !navigator.webdriver || query.has('persist'); // the host app decides what is kept
let restoring = true;
let saveTimer = 0;
let saveSince = 0;

/** Every control's value, by id (file inputs are skipped; they cannot be restored). */
function inputState(): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input[id], select[id]').forEach((el) => {
    if (el.id === 'texFilter') return;
    if (el instanceof HTMLInputElement && el.type === 'file') return;
    out[el.id] = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value;
  });
  return out;
}

/** Set controls back and fire their events, so the app state follows them. */
function applyInputState(state: Record<string, string | boolean>) {
  for (const [id, v] of Object.entries(state)) {
    const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
    if (!el) continue;
    if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = Boolean(v);
    else el.value = String(v);
    el.dispatchEvent(new Event('input'));
    el.dispatchEvent(new Event('change'));
  }
}

async function saveSession() {
  saveSince = 0;
  try {
    await store.put('state', { inputs: inputState(), hidden: studio.exportHidden() });
    await store.put('vectors', studio.exportVectors());
    await store.put('paint', await studio.exportPaint());
  } catch (err) {
    console.warn('Could not save the session:', err);
  }
}

function scheduleSave() {
  if (!persistent || restoring) return;
  const now = Date.now();
  if (!saveSince) saveSince = now;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveSession(), now - saveSince > 10000 ? 0 : 1500);
}

async function restoreSession() {
  let modelLoaded = false;
  try {
    const model = HOST ? null : await store.get<{ name: string; buffer: ArrayBuffer }>('model');
    if (HOST) {
      studio.attachHost();
      modelLoaded = true;
      await afterLoad(null);
    } else if (model) {
      await studio.loadGlb(model.buffer);
      modelLoaded = true;
      await afterLoad(null);
    } else {
      // the demo model must exist before the paint and vectors below can be matched to its materials
      studio.loadDemoModel();
    }
    const bundle = await store.get<{ name: string; bytes: Uint8Array }>('bundle');
    if (bundle) {
      const loaded = await studio.loadBundle(bundle.bytes);
      presets = loaded.presets;
      fillPresets(presets);
    }
    const state = await store.get<{ inputs: Record<string, string | boolean>; hidden: string[] }>('state');
    if (state) {
      applyInputState(state.inputs);
      studio.restoreHidden(state.hidden);
    }
    // paint first: restoring it rebuilds the layers, and vector layers are drawn into them afterwards
    const paint = await store.get<Parameters<Studio['restorePaint']>[0]>('paint');
    if (paint) await studio.restorePaint(paint);
    const vectors = await store.get<Record<string, VectorDoc>>('vectors');
    if (vectors) studio.restoreVectors(vectors);
    say('Restored your last session.');
  } catch (err) {
    say(`Could not restore the saved session: ${(err as Error).message}`);
  }
  if (!modelLoaded) {
    syncMaterial(null);
    $('modelName').textContent = 'Demo sphere';
  }
  restoring = false;
  refresh();
}

window.addEventListener('beforeunload', () => {
  if (persistent && !restoring) void saveSession();
});
document.addEventListener('input', scheduleSave);
document.addEventListener('change', scheduleSave);

$('demo').onclick = () => {
  if (!confirmReplace()) return;
  const prev = board.materialId ? studio.nameOf(board.materialId) : null;
  studio.loadDemoModel();
  void afterLoad(prev);
};
$<HTMLInputElement>('glb').onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  if (!confirmReplace()) {
    (e.target as HTMLInputElement).value = '';
    return;
  }
  say(`Loading ${file.name}…`);
  const prev = board.materialId ? studio.nameOf(board.materialId) : null;
  try {
    const buffer = await file.arrayBuffer();
    await studio.loadGlb(buffer);
    $('modelName').textContent = file.name;
    await afterLoad(prev);
    if (persistent) void store.put('model', { name: file.name, buffer }).catch((err) => console.warn(err));
    scheduleSave();
  } catch (err) {
    say(`Could not load the model: ${(err as Error).message}`);
  }
};

$<HTMLSelectElement>('res').onchange = (e) => {
  studio.resolution = Number((e.target as HTMLSelectElement).value);
  say(`New textures will be ${studio.resolution}px. Existing ones keep their size.`);
  renderStyle();
};

/** The brushes built into the app (the Deevad bundle). Loaded first; a saved or chosen bundle replaces them. */
async function loadBuiltinBrushes() {
  try {
    const res = await fetch(builtinBrushes);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bundle = studio.useBundle(Bundle.fromZip(new Uint8Array(await res.arrayBuffer())));
    presets = bundle.presets;
    fillPresets(presets);
  } catch (err) {
    say(`Built-in brushes not loaded: ${(err as Error).message}`);
  }
}

/** Accepts a Krita .bundle (or a .zip of one) to replace the brushes, or a single .kpp brush to add to them. */
$<HTMLInputElement>('bundle').onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  say(`Reading ${file.name}…`);
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isPreset = file.name.toLowerCase().endsWith('.kpp');
    const next = isPreset
      ? studio.bundle?.withPreset(file.name, bytes) ?? Bundle.fromPreset(file.name, bytes)
      : Bundle.fromZip(bytes);
    const bundle = studio.useBundle(next);
    presets = bundle.presets;
    fillPresets(presets);
    if (persistent) void store.put('bundle', { name: 'brushes', bytes: bundle.toZip() }).catch((err) => console.warn(err));
    const failed = bundle.failed.length ? ` (${bundle.failed.length} preset(s) could not be read)` : '';
    say(`${isPreset ? 'Added' : bundle.title}: ${presets.length} presets${failed}.`);
  } catch (err) {
    say(`Not a Krita brush file: ${(err as Error).message}`);
  }
};
$<HTMLSelectElement>('preset').onchange = (e) => {
  const id = (e.target as HTMLSelectElement).value;
  // with paths selected in a vector tool the preset is the paths' brush; in paint mode it chooses the painting brush
  if (editsSelectedPaths()) setVectorBrush(id || null);
  else choosePreset(id);
};
$<HTMLSelectElement>('strokeBrush').onchange = (e) => {
  const brush = (e.target as HTMLSelectElement).value || null;
  if (editsSelectedPaths()) setVectorBrush(brush);
  else applyStyle(true);
};

for (const id of ['size', 'flow', 'opacity', 'stab', 'color', 'rotMode', 'angle']) {
  $(id).addEventListener('input', () => {
    syncSettings();
    applySelectedBrush(false);
  });
  $(id).addEventListener('change', () => applySelectedBrush(true));
}
syncSettings();
$('clipIslands').addEventListener('change', () => studio.setClipIslands($<HTMLInputElement>('clipIslands').checked));

for (const id of ['fillOn', 'strokeOn']) $(id).addEventListener('change', () => applyStyle(true));
for (const id of ['fillColor', 'fillOp', 'strokeColor', 'strokeOp', 'strokeW']) {
  $(id).addEventListener('input', () => applyStyle(false));
  $(id).addEventListener('change', () => applyStyle(true));
}

$('addPaint').onclick = () => {
  studio.addPaintLayer(board.materialId ?? undefined);
  refresh();
};
$('addVector').onclick = () => board.addLayer();

$('export').onclick = async () => {
  try {
    download(await studio.exportPng(board.materialId ?? undefined), 'texture.png');
  } catch (err) {
    say((err as Error).message);
  }
};
$('exportSvg').onclick = () => download(new Blob([board.exportSvg()], { type: 'image/svg+xml' }), 'uv-vectors.svg');
$<HTMLInputElement>('importSvg').onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    board.importSvg(await file.text());
  } catch (err) {
    say(`Could not import that SVG: ${(err as Error).message}`);
  }
};

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// HUD: frame timing, refreshed twice a second
let lastStamps = 0;
let lastT = performance.now();
setInterval(() => {
  const now = performance.now();
  const stamps = studio.painter.stats.stampsDrawn;
  const perSec = Math.round(((stamps - lastStamps) * 1000) / (now - lastT));
  lastStamps = stamps;
  lastT = now;
  $('hud').textContent = `frame ${studio.timing.frameMs.toFixed(1)} ms · update ${studio.timing.updateMs.toFixed(1)} ms · ${perSec} stamps/s`;
}, 500);

setTool('brush');
await loadBuiltinBrushes();
if (HOST) {
  restoring = true; // the app loads a model's session when the painter is opened (see __paint.open)
} else if (persistent) {
  void restoreSession();
} else {
  studio.loadDemoModel();
  syncMaterial(null);
  $('modelName').textContent = 'Demo sphere';
  restoring = false;
}
// ---- drawing masks -----------------------------------------------------------------------
// A mask is painted on its own target over the same UVs as the texture. White shows an effect layer, black hides it.
// The model shows the mask live; Done hands its pixels to the app, which keeps them as the layer's mask image.

const SRGB_TO_LINEAR = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    t[i] = Math.round((c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) * 255);
  }
  return t;
})();

function startMask(layerId: string) {
  const gid = board.materialId;
  if (!HOST || !gid || gid.startsWith('mask:') || maskCtx) return;
  const layer = HOST.maskLayers(gid).find((l) => l.id === layerId);
  if (!layer) return;
  const id = studio.beginMask(gid, layerId, layer.texture, 'white');
  maskCtx = { groupId: gid, id, layerId };
  studio.ensureTarget(id);
  board.setMaterial(id);
  studio.focusMaterial(id);
  setTool('brush');
  setBrushColor('#000000');
  $('maskInfo').textContent = `· ${layer.label}`;
  $('maskBar').classList.add('show');
  $('maskBtn').classList.add('on');
  $('maskBtn').textContent = 'Finish Mask';
  HOST.maskMode(gid);
  say('Drawing a mask: paint black to hide the effect, white to show it.');
  refresh();
}

// ---- fill, eyedropper, swatches -------------------------------------------------------

const SWATCH_KEY = 'cvrm.swatches';
let swatches: string[] = [];
try { swatches = (JSON.parse(localStorage.getItem(SWATCH_KEY) ?? '[]') as string[]).filter((c) => /^#[0-9a-f]{6}$/i.test(c)).slice(0, 14); } catch { /* storage may be blocked */ }

function renderSwatches() {
  const box = $('swatches');
  box.replaceChildren();
  for (const c of swatches) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.style.background = c;
    b.title = c;
    b.onclick = () => setBrushColor(c);
    box.append(b);
  }
}

function rememberColor(hex: string) {
  hex = hex.toLowerCase();
  swatches = [hex, ...swatches.filter((c) => c !== hex)].slice(0, 14);
  try { localStorage.setItem(SWATCH_KEY, JSON.stringify(swatches)); } catch { /* ignore */ }
  renderSwatches();
}

/** A click with the fill or eyedropper tool. */
function pointTool(id: string, u: number, v: number) {
  if (tool === 'pick') {
    const hex = studio.pickAt(id, u, v);
    if (!hex) { say('Nothing painted there.'); return; }
    setBrushColor(hex);
    rememberColor(hex);
    say(`Picked ${hex}.`);
  } else {
    rememberColor($<HTMLInputElement>('color').value);
    if (!studio.fillAt(id, u, v)) say('Nothing to fill there.');
  }
  refresh();
}

function syncFillOptions() {
  const o = studio.fillOptions;
  o.tolerance = Number($<HTMLInputElement>('fillTol').value) / 100;
  o.grow = Number($<HTMLInputElement>('fillGrow').value);
  o.contiguous = $<HTMLInputElement>('fillContig').checked;
  o.allLayers = $<HTMLInputElement>('fillAll').checked;
  $('fillTolOut').textContent = `${$<HTMLInputElement>('fillTol').value}%`;
  $('fillGrowOut').textContent = `${o.grow}px`;
}
for (const id of ['fillTol', 'fillGrow', 'fillContig', 'fillAll']) $(id).addEventListener('input', syncFillOptions);
syncFillOptions();
renderSwatches();
$('color').addEventListener('change', () => rememberColor($<HTMLInputElement>('color').value));

// hold to compare with the original texture
const compareOn = () => studio.setCompare(true);
const compareOff = () => studio.setCompare(false);
$('compare').addEventListener('pointerdown', compareOn);
for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) $('compare').addEventListener(ev, compareOff);
window.addEventListener('blur', compareOff);

function setBrushColor(hex: string) {
  const el = $<HTMLInputElement>('color');
  el.value = hex;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function endMask(commit: boolean) {
  if (!maskCtx || !HOST) return;
  const { groupId, id, layerId } = maskCtx;
  if (commit) {
    studio.flush();
    const t = studio.targetOf(id);
    if (t) {
      const px = t.readback(); // sRGB; the mask is read as raw values, so undo the encoding
      for (let i = 0; i < px.length; i += 4) {
        px[i] = SRGB_TO_LINEAR[px[i]];
        px[i + 1] = SRGB_TO_LINEAR[px[i + 1]];
        px[i + 2] = SRGB_TO_LINEAR[px[i + 2]];
        px[i + 3] = 255;
      }
      const canvas = document.createElement('canvas');
      canvas.width = t.width;
      canvas.height = t.height;
      canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(px.buffer as ArrayBuffer), t.width, t.height), 0, 0);
      HOST.maskDone(groupId, layerId, canvas);
    }
  }
  HOST.bindMask(groupId, layerId, null);
  maskCtx = null;
  studio.endMask(groupId);
  studio.discardMask(id);
  board.setMaterial(groupId);
  studio.focusMaterial(groupId);
  $('maskBar').classList.remove('show');
  $('maskBtn').classList.remove('on');
  $('maskBtn').textContent = 'Draw Mask';
  HOST.maskMode(null);
  say(commit ? 'Mask applied.' : 'Mask cancelled.');
  refresh();
}

/** Fill the whole mask with white or black (a new paint layer, so it can be undone). */
function fillMask(color: string) {
  if (!maskCtx) return;
  const t = studio.targetOf(maskCtx.id);
  if (!t) return;
  const c = document.createElement('canvas');
  c.width = Math.max(2, Math.round(t.width / 32));
  c.height = Math.max(2, Math.round(t.height / 32));
  const g = c.getContext('2d')!;
  g.fillStyle = color;
  g.fillRect(0, 0, c.width, c.height);
  studio.pasteImage(maskCtx.id, c, 'Fill');
}

function maskMenu() {
  const gid = board.materialId;
  if (!HOST || !gid) { say('Pick a texture first.'); return; }
  const layers = HOST.maskLayers(gid);
  if (!layers.length) { say('This texture has no effect layer yet. Add one in the Textures panel (Add effect layer), then draw its mask.'); return; }
  if (layers.length === 1) { startMask(layers[0].id); return; }
  root.querySelector('.mask-menu')?.remove();
  const menu = document.createElement('div');
  menu.className = 'mask-menu';
  const r = $('maskBtn').getBoundingClientRect();
  menu.style.left = `${r.left}px`;
  menu.style.top = `${r.bottom + 4}px`;
  const head = document.createElement('div');
  head.className = 'hint';
  head.textContent = 'Draw the mask of:';
  menu.append(head);
  for (const l of layers) {
    const b = document.createElement('button');
    b.textContent = l.label;
    b.onclick = () => { menu.remove(); startMask(l.id); };
    menu.append(b);
  }
  root.append(menu);
  const away = (e: Event) => { if (!menu.contains(e.target as Node)) { menu.remove(); document.removeEventListener('pointerdown', away, true); } };
  setTimeout(() => document.addEventListener('pointerdown', away, true), 0);
}
$('maskBtn').onclick = () => (maskCtx ? endMask(true) : maskMenu());
$('maskDone').onclick = () => endMask(true);
$('maskCancel').onclick = () => endMask(false);
$('maskFill').onclick = () => fillMask('#ffffff');
$('maskClear').onclick = () => fillMask('#000000');
$('maskHide').onclick = () => setBrushColor('#000000');
$('maskShow').onclick = () => setBrushColor('#ffffff');

// ---- the splitter between the 3D view and the UV panel: drag it, double-click to reset -----------
{
  const split = $('splitter');
  const KEY = 'paintui.uv';
  const DEFAULT_UV = 440;
  const apply = (px: number) => {
    const total = root.getBoundingClientRect().width;
    const left = root.classList.contains('left-off') ? 0 : $('leftAside').getBoundingClientRect().width;
    const right = (root.querySelector('aside.right') as HTMLElement).getBoundingClientRect().width;
    const max = Math.max(200, total - left - right - 260);
    const v = Math.round(Math.min(max, Math.max(180, px)));
    root.style.setProperty('--uv', `${v}px`);
    return v;
  };
  try { const saved = Number(localStorage.getItem(KEY)); if (saved) root.style.setProperty('--uv', `${saved}px`); } catch { /* storage may be blocked */ }
  split.addEventListener('pointerdown', (e) => {
    split.setPointerCapture(e.pointerId);
    split.classList.add('drag');
    document.body.classList.add('ps-resizing');
    e.preventDefault();
  });
  split.addEventListener('pointermove', (e) => {
    if (!split.hasPointerCapture(e.pointerId)) return;
    const right = (root.querySelector('aside.right') as HTMLElement).getBoundingClientRect();
    apply(right.left - e.clientX - 3);
    // the canvases follow through their resize observers
  });
  const end = (e: PointerEvent) => {
    if (!split.hasPointerCapture(e.pointerId)) return;
    split.releasePointerCapture(e.pointerId);
    split.classList.remove('drag');
    document.body.classList.remove('ps-resizing');
    try { localStorage.setItem(KEY, String(parseInt(getComputedStyle(root).getPropertyValue('--uv')) || DEFAULT_UV)); } catch { /* ignore */ }
  };
  split.addEventListener('pointerup', end);
  split.addEventListener('pointercancel', end);
  split.addEventListener('dblclick', () => { apply(DEFAULT_UV); try { localStorage.removeItem(KEY); } catch { /* ignore */ } });
  split.addEventListener('keydown', (e) => {
    const cur = parseInt(getComputedStyle(root).getPropertyValue('--uv')) || DEFAULT_UV;
    if (e.key === 'ArrowLeft') apply(cur + 24);
    else if (e.key === 'ArrowRight') apply(cur - 24);
  });
}

// ---- the app's handle on the painter ------------------------------------------------------
let loadedSig = '';
let loadedEpoch = -1;
const api = {
  /** Show the workspace for a model. The model's saved session is restored the first time (and after a new avatar loads). */
  async open(sig: string, epoch: number, groupId: string | null) {
    if (sig !== loadedSig || epoch !== loadedEpoch) {
      restoring = true;
      store.setScope(sig);
      if (loadedSig) { // another avatar: start from nothing, its own session comes back below
        if (maskCtx) endMask(false);
        board.setMaterial(null);
      }
      loadedSig = sig;
      loadedEpoch = epoch;
      await restoreSession();
    } else studio.refreshGroups();
    studio.active = true;
    if (groupId) selectMaterial(groupId);
    refresh();
  },
  /** Everything a .cvrmpaint project holds (see src/project.js). */
  async exportProject() {
    if (maskCtx) endMask(true);
    studio.flush();
    return { state: { inputs: inputState(), hidden: studio.exportHidden() }, vectors: studio.exportVectors(), paint: await studio.exportPaint() };
  },
  /** Put a project's layers, vector paths and settings on the open model (matched by texture name). Returns how many textures got paint. */
  async importProject(p: { state?: { inputs: Record<string, string | boolean>; hidden: string[] }; vectors?: Record<string, VectorDoc>; paint: Parameters<Studio['restorePaint']>[0] }) {
    restoring = true;
    try {
      if (p.state) {
        applyInputState(p.state.inputs);
        studio.restoreHidden(p.state.hidden);
      }
      await studio.restorePaint(p.paint);
      if (p.vectors) studio.restoreVectors(p.vectors);
    } finally {
      restoring = false;
    }
    refresh();
    for (const id of [...studio.targets.keys()]) if (!id.startsWith('mask:')) HOST?.settled(id);
    await saveSession();
    return Object.keys(p.paint).filter((k) => [...studio.targets.keys()].some((id) => studio.nameOf(id) === k)).length;
  },
  /** Hide the workspace: finish a mask, save, and let the app keep a copy of every painted texture. */
  async close() {
    if (maskCtx) endMask(true);
    studio.flush();
    studio.active = false;
    studio.showHandles(null, [], false); // the path overlay lives in the app's scene: take it down with the painter
    for (const id of [...studio.targets.keys()]) if (!id.startsWith('mask:')) HOST?.settled(id);
    await saveSession();
  },
  select(groupId: string | null) { selectMaterial(groupId); },
  /** A different avatar is loaded: forget the selection and the paths drawn on the old one. */
  reset() {
    if (maskCtx) endMask(false);
    board.setMaterial(null);
    studio.showHandles(null, [], false);
  },
  /** Draw a mask for one of the selected texture's effect layers (the app's "Draw mask" button). */
  startMask(groupId: string, layerId: string) { if (board.materialId !== groupId) selectMaterial(groupId); startMask(layerId); },
  frame() { return studio.frame(); },
  readPaint(id: string): { width: number; height: number; data: Uint8Array } | null {
    studio.flush();
    const t = studio.targetOf(id);
    return t ? { width: t.width, height: t.height, data: t.readbackPaint() } : null;
  },
  /** Textures were added or removed (a prop). */
  refreshGroups() { studio.refreshGroups(); refresh(); },
  get maskId() { return maskCtx?.id ?? null; },
  get painting() { return studio.active; },
};
if (HOST) (window as unknown as { __paint: typeof api }).__paint = api;
(window as unknown as { studio: Studio }).studio = studio;
(window as unknown as { board: Artboard }).board = board;
(window as unknown as { ready: boolean }).ready = true;

/** Put an image file or blob on the selected texture as a new paint layer. */
async function placeImage(blob: Blob, name: string) {
  if (!board.materialId) { say('Pick a texture first.'); return; }
  try {
    const bmp = await createImageBitmap(blob);
    const layer = studio.pasteImage(board.materialId, bmp, name);
    bmp.close();
    say(layer ? `Added image "${name}" as a paint layer.` : 'Could not place the image.');
  } catch (err) {
    say(`Not an image: ${(err as Error).message}`);
  }
}

// paste an image or SVG text (from another app or a copied vector) onto the selected texture
document.addEventListener('paste', (e) => {
  if (HOST && !studio.active) return;
  const el = e.target as HTMLElement | null;
  if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
  const items = [...(e.clipboardData?.items ?? [])];
  const image = items.find((it) => it.type.startsWith('image/'));
  if (image) {
    const blob = image.getAsFile();
    if (blob) { e.preventDefault(); void placeImage(blob, 'Pasted image'); }
    return;
  }
  const text = e.clipboardData?.getData('text/plain') ?? '';
  if (!/<svg[\s>]/i.test(text)) return;
  e.preventDefault();
  board.importSvg(text);
  say('Pasted vectors.');
});

// move the active paint layer (an image you pasted or uploaded, or any paint layer) with the sliders
for (const id of ['moveX', 'moveY']) {
  $(id).addEventListener('input', () => {
    if (board.materialId) studio.moveActiveLayer(board.materialId, Number($<HTMLInputElement>('moveX').value) / 100, Number($<HTMLInputElement>('moveY').value) / 100);
  });
}

$<HTMLInputElement>('importImage').onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = '';
  if (file) await placeImage(file, file.name.replace(/\.[^.]+$/, ''));
};
