import { artworkSvg, copyPaintData, emptyPaintData, hasPaint, imageSize, normalizePaintData, renderArtwork, renderMaskBase } from './vectorPaint.js';
import { saveBlob, uvGuideCanvas } from './paintKit.js';
import { SurfacePaintEngine, createSurfaceAnchor, resolveSurfaceAnchor } from './surfacePaintEngine.js';
import { BUILTIN_BRUSHES, loadBrushPreset } from './kritaBrushes.js';

const h = (tag, props = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'style') Object.assign(el.style, value);
    else if (key === 'checked' || key === 'disabled' || key === 'hidden') el[key] = !!value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child != null) el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return el;
};

const clone = (value) => JSON.parse(JSON.stringify(value));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function resizeDocument(data, width, height) {
  const next = copyPaintData(data);
  const oldW = Number(next.canvasWidth) || width, oldH = Number(next.canvasHeight) || height;
  if (oldW !== width || oldH !== height) {
    const sx = width / oldW, sy = height / oldH, sw = Math.sqrt(sx * sy);
    for (const layer of next.layers) {
      for (const obj of layer.objects ?? []) {
        if (obj.type === 'path') {
          for (const point of obj.points ?? []) {
            point.x *= sx; point.y *= sy;
            if (Number.isFinite(point.width)) point.width *= sw;
            for (const key of ['in', 'out']) if (point[key]) { point[key].x *= sx; point[key].y *= sy; }
          }
        } else {
          obj.x *= sx; obj.y *= sy;
          if (Number.isFinite(obj.w)) obj.w *= sx;
          if (Number.isFinite(obj.h)) obj.h *= sy;
          if (obj.fontSize) obj.fontSize *= sw;
        }
      }
      for (const stroke of layer.strokes ?? []) {
        for (const point of stroke.points ?? []) { point.x *= sx; point.y *= sy; }
        stroke.width *= sw;
      }
    }
  }
  next.canvasWidth = width; next.canvasHeight = height;
  return next;
}
const activeLayer = (data) => data.layers.find((layer) => layer.id === data.activeLayerId) ?? data.layers.at(-1);
const colorInput = (value, label, onChange) => {
  const input = h('input', { type: 'color', value, 'aria-label': label });
  input.addEventListener('input', () => onChange(input.value));
  return input;
};
const svgText = (value) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function objectPoints(obj) {
  if (obj.type === 'path') return obj.points || [];
  if (obj.type === 'rect' || obj.type === 'ellipse' || obj.type === 'image') return [{ x: obj.x, y: obj.y }, { x: obj.x + obj.w, y: obj.y + obj.h }];
  return [{ x: obj.x, y: obj.y }, { x: obj.x + (obj.text || '').length * (obj.fontSize || 48) * 0.6, y: obj.y + (obj.fontSize || 48) }];
}
function boundsOf(obj) {
  const points = objectPoints(obj);
  const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
  const pad = Math.max(6, Number(obj.strokeWidth || 0) / 2);
  const x = Math.min(...xs) - pad, y = Math.min(...ys) - pad;
  return { x, y, w: Math.max(1, Math.max(...xs) - Math.min(...xs) + pad * 2), h: Math.max(1, Math.max(...ys) - Math.min(...ys) + pad * 2) };
}
function moveObject(obj, dx, dy) {
  if (obj.type === 'path') {
    for (const p of obj.points) {
      p.x += dx; p.y += dy;
      for (const k of ['in', 'out']) if (p[k]) { p[k].x += dx; p[k].y += dy; }
    }
  } else { obj.x += dx; obj.y += dy; }
}
function scaleObject(obj, startBounds, nextBounds) {
  const sx = nextBounds.w / Math.max(1, startBounds.w), sy = nextBounds.h / Math.max(1, startBounds.h);
  const tx = (x) => nextBounds.x + (x - startBounds.x) * sx;
  const ty = (y) => nextBounds.y + (y - startBounds.y) * sy;
  if (obj.type === 'path') {
    for (const p of obj.points) {
      p.x = tx(p.x); p.y = ty(p.y);
      for (const k of ['in', 'out']) if (p[k]) { p[k].x = tx(p[k].x); p[k].y = ty(p[k].y); }
    }
  } else {
    obj.x = tx(obj.x); obj.y = ty(obj.y);
    if (obj.type === 'text') obj.fontSize = Math.max(6, (obj.fontSize || 48) * Math.sqrt(Math.abs(sx * sy)));
    else { obj.w *= sx; obj.h *= sy; }
  }
}
function pointIn(point, rect, padding = 0) {
  return point.x >= rect.x - padding && point.x <= rect.x + rect.w + padding && point.y >= rect.y - padding && point.y <= rect.y + rect.h + padding;
}

/** UV editor for a single texture group. Artwork stays in UV/image pixel space and is saved per avatar. */
export function openVectorEditor({ group, manager, toast = () => {}, previewCanvas = null, resizePreview = () => {}, texturesPanel = null, paintContext = null, onClose = () => {}, onSwitchTexture = () => {}, getCameraState = () => false, onToggleCamera = async () => {}, onResetPosition = () => {}, onTPose = () => {}, startInMaskMode = false, maskTargetLayer: initialMaskTargetLayer = null }) {
  const g = group;
  // Texture Paint has three non-destructive document targets: the overlay, the
  // original/base image, and the replacement image. The two source images are
  // represented as locked-by-default source layers in the layer list.
  let paintTarget = 'overlay';
  const sourceForTarget = () => paintTarget === 'base' ? (g.map?.image ?? null)
    : paintTarget === 'replace' ? (g.replacePaintBaseMedia?.texture?.image ?? g.replace?.texture?.image ?? null)
      : (g.replace?.texture?.image ?? g.map?.image ?? null);
  const initialSource = sourceForTarget();
  const [sourceWidth, sourceHeight] = imageSize(initialSource, 2048);
  let normalPaintData = copyPaintData(g.paintData ?? emptyPaintData());
  let basePaintData = copyPaintData(g.basePaintData ?? emptyPaintData());
  let replacePaintData = copyPaintData(g.replacePaintData ?? emptyPaintData());
  const width = normalPaintData.canvasWidth || sourceWidth, height = normalPaintData.canvasHeight || sourceHeight;
  normalPaintData.canvasWidth = width; normalPaintData.canvasHeight = height;
  basePaintData = resizeDocument(basePaintData, width, height);
  replacePaintData = resizeDocument(replacePaintData, width, height);
  let maskTargetLayer = initialMaskTargetLayer ?? g.layers?.[0] ?? null;
  let maskTargetRevision = maskTargetLayer?._maskEditRevision ?? 0;
  let maskPaintData = copyPaintData(maskTargetLayer?.maskPaintData ?? emptyPaintData());
  maskPaintData.canvasWidth = width; maskPaintData.canvasHeight = height;
  let maskMode = !!startInMaskMode;
  const documentForTarget = (target) => target === 'base' ? basePaintData : target === 'replace' ? replacePaintData : normalPaintData;
  const setDocumentForTarget = (target, value) => {
    const next = copyPaintData(value);
    if (target === 'base') basePaintData = next;
    else if (target === 'replace') replacePaintData = next;
    else normalPaintData = next;
  };
  const persistCurrentTarget = (commit = true) => {
    if (maskMode) return;
    if (paintTarget === 'base' || paintTarget === 'replace') {
      setDocumentForTarget(paintTarget, data);
      if (commit) manager.setTexturePaintData?.(g, paintTarget, data, true);
      else manager.persistTexturePaintDocument?.(g, paintTarget, data);
    } else {
      normalPaintData = copyPaintData(data);
      if (commit) manager.setPaintData(g, data, true);
      else manager.persistPaintDocument?.(g, normalPaintData);
    }
  };
  const sourceIsLocked = () => paintTarget === 'base' ? g.basePaintLocked !== false : paintTarget === 'replace' ? g.replacePaintLocked !== false : false;
  let data = copyPaintData(maskMode ? maskPaintData : normalPaintData);
  let tool = startInMaskMode ? 'pen' : 'select';
  let selectedId = null;
  let selectedLayerId = data.activeLayerId;
  let draft = null;
  let gesture = null;
  let zoom = Math.min(1, 720 / Math.max(width, height));
  let panX = 0, panY = 0;
  let showGuide = false;
  let mirrorX = false;
  let mirrorY = false;
  let fillColor = '#ff5a9e';
  let strokeColor = '#ffffff';
  let brushColor = '#ffffff';
  let strokeWidth = 10;
  let brushWidth = 18;
  let opacity = 1;
  let fillEnabled = !!startInMaskMode;
  let strokeEnabled = true;
  let cursorPos = null;
  let showTextureStack = false;
  let maskBaseCanvas = document.createElement('canvas');
  maskBaseCanvas.width = width; maskBaseCanvas.height = height;
  let maskCanvas = document.createElement('canvas');
  maskCanvas.width = width; maskCanvas.height = height;
  let undoStack = [copyPaintData(data)];
  let undoIndex = 0;
  const surfaceState = { enabled: false, tool: 'brush', addPoint: false, selectedNode: -1, cursor: null, brush: { ...BUILTIN_BRUSHES[0] } };
  let surfaceEngine = null;
  let surfaceVectorDrag = null;
  let surfaceOverlayRaf = 0;

  const overlay = h('div', { class: 've-backdrop' });
  const windowEl = h('section', { class: 've-window', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Texture Paint editor: ${g.label}` });
  const originalCanvasParent = previewCanvas?.parentNode ?? null;
  const originalCanvasNextSibling = previewCanvas?.nextSibling ?? null;
  const originalTexturesParent = texturesPanel?.parentNode ?? null;
  const originalTexturesNextSibling = texturesPanel?.nextSibling ?? null;
  const originalTexturesInlineStyle = texturesPanel?.getAttribute('style');
  const onVectorImageReady = () => {
    if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); }
    else persistCurrentTarget(true);
    draw();
  };
  const close = ({ keepTexturesPanel = false } = {}) => {
    // Keep the document editable: save structured objects, never bake them
    // into the source material texture during close. Preserve an in-progress
    // Pen path as vector points without calling commit()/updatePaintTexture().
    if (draft?.type === 'path' && draft.points?.length >= 2) {
      const pendingPath = { id: newId(), ...draft };
      delete pendingPath.cursor;
      activeLayer(data).objects.push(pendingPath);
      draft = null;
    }
    // If the editor closes mid-stroke or while dragging a surface point, commit
    // the last valid state instead of having dispose() cancel the active gesture.
    if (surfaceEngine?.active) surfaceEngine.end();
    if (surfaceVectorDrag) { surfaceVectorDrag = null; commit(); }
    if (maskMode) {
      maskPaintData = copyPaintData(data);
      refreshMaskOutput(true);
    } else persistCurrentTarget(true);
    surfaceEngine?.dispose();
    surfaceEngine = null;
    if (surfaceOverlayRaf) cancelAnimationFrame(surfaceOverlayRaf);
    if (surfaceInput) surfaceInput.style.pointerEvents = 'none';
    manager.setLivePaintTexture?.(g, null, false);
    manager.setPaintPreviewTarget?.(g, 'auto');
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('vector-paint-image-ready', onVectorImageReady);
    window.removeEventListener('chameleon-camera-state', syncCameraControls);
    texturesPanel?.removeEventListener('click', onTexturePanelClose);
    if (previewCanvas && originalCanvasParent) {
      previewCanvas.classList.remove('ve-in-preview');
      if (originalCanvasNextSibling?.parentNode === originalCanvasParent) originalCanvasParent.insertBefore(previewCanvas, originalCanvasNextSibling);
      else originalCanvasParent.append(previewCanvas);
      resizePreview();
    }
    document.body.classList.remove('ve-split-mode');
    if (texturesPanel) {
      texturesPanel.classList.remove('ve-textures-popout', 've-textures-docked');
      if (originalTexturesInlineStyle == null) texturesPanel.removeAttribute('style');
      else texturesPanel.setAttribute('style', originalTexturesInlineStyle);
      if (originalTexturesParent) {
        if (originalTexturesNextSibling?.parentNode === originalTexturesParent) originalTexturesParent.insertBefore(texturesPanel, originalTexturesNextSibling);
        else originalTexturesParent.append(texturesPanel);
      }
      texturesPanel.hidden = keepTexturesPanel ? !texturesPanelVisible : texturesPanelOriginalHidden;
      textureRailButton?.setAttribute('aria-pressed', String(keepTexturesPanel ? texturesPanelVisible : !texturesPanelOriginalHidden));
    }
    overlay.remove();
    onClose({ keepTexturesPanel });
  };

  const title = h('h2', {}, 'Texture Paint ', h('small', {}, g.label));
  const toolButtons = {};
  const toolDef = [['select', 'Select'], ['pen', 'Pen'], ['rect', 'Rectangle'], ['ellipse', 'Ellipse'], ['brush', 'Brush'], ['eraser', 'Eraser'], ['text', 'Text']];
  const toolBar = h('div', { class: 've-tools', role: 'toolbar', 'aria-label': 'Drawing tools' });
  for (const [id, label] of toolDef) {
    const btn = h('button', { type: 'button', class: id === tool ? 'is-active' : '', title: label, 'aria-label': label, 'aria-pressed': String(id === tool) }, label === 'Rectangle' ? '▭' : label === 'Ellipse' ? '◯' : label === 'Select' ? '↖' : label === 'Pen' ? 'Pen' : label === 'Brush' ? '✎' : label === 'Eraser' ? '⌫' : label === 'Text' ? 'T' : label);
    btn.addEventListener('click', () => setTool(id));
    toolButtons[id] = btn;
    toolBar.append(btn);
  }

  const undoBtn = h('button', { type: 'button', title: 'Undo (Ctrl+Z)', disabled: true }, '↶');
  const addImageQuickBtn = h('button', { type: 'button', class: 've-quick-action', title: 'Import an image as an editable layer' }, '+ Image');
  const finishPathBtn = h('button', { type: 'button', class: 've-quick-action', title: 'Finish the current Bézier path (Enter)', disabled: true }, 'Finish Path');
  const surfaceModeBtn = h('button', { type: 'button', class: 've-quick-action ve-surface-toggle', 'aria-pressed': 'false', title: 'Enable direct GPU painting on the 3D model' }, '3D Paint: Off');
  const surfaceVectorBtn = h('button', { type: 'button', class: 've-quick-action', 'aria-pressed': 'false', title: 'Create editable vector points directly on the model surface' }, 'Surface Vector');
  const surfaceEraserBtn = h('button', { type: 'button', class: 've-quick-action', 'aria-pressed': 'false', title: 'Erase committed Texture Paint overlay on the 3D model' }, '3D Eraser');
  const surfaceAddPointBtn = h('button', { type: 'button', class: 've-quick-action', 'aria-pressed': 'false', disabled: true, title: 'Append points to the selected surface vector' }, 'Add Point');
  const surfaceSmoothBtn = h('button', { type: 'button', class: 've-quick-action', disabled: true, title: 'Toggle the selected point between sharp and smooth curved handles' }, 'Make Curved');
  const redoBtn = h('button', { type: 'button', title: 'Redo (Ctrl+Y)', disabled: true }, '↷');
  const mirrorXBox = h('input', { type: 'checkbox', checked: false, 'aria-label': 'Mirror left and right' });
  const mirrorYBox = h('input', { type: 'checkbox', checked: false, 'aria-label': 'Mirror top and bottom' });
  mirrorXBox.addEventListener('change', () => { mirrorX = mirrorXBox.checked; status.textContent = mirrorX ? 'Horizontal symmetry on for new artwork.' : 'Horizontal symmetry off.'; });
  mirrorYBox.addEventListener('change', () => { mirrorY = mirrorYBox.checked; status.textContent = mirrorY ? 'Vertical symmetry on for new artwork.' : 'Vertical symmetry off.'; });
  const guideBtn = h('button', { type: 'button', class: 've-guide-toggle', 'aria-pressed': 'false', title: 'Show or hide the mesh UV wireframe on the drawing canvas' }, 'UV Guide: Off');
  const maskBtn = h('button', { type: 'button', class: `ve-mask-toggle${maskMode ? ' is-active' : ''}`, 'aria-pressed': String(maskMode), title: 'Paint a grayscale mask for the selected texture-effect layer' }, maskMode ? 'Exit Mask' : 'Draw Mask');
  maskBtn.addEventListener('click', () => {
    if (!maskMode && !maskTargetLayer && g.layers?.length) maskTargetLayer = g.layers[0];
    if (!maskMode && !maskTargetLayer) { status.textContent = 'Add a texture-effect layer before drawing a mask.'; return; }
    if (!maskMode && maskTargetLayer?.mask?.animated && !maskTargetLayer.maskPaintTexture && !window.confirm('This mask is animated. Entering Draw Mask captures its current frame for editable painting, so the painted result will be static. The original animated source is preserved and can be restored with Clear mask artwork. Continue?')) return;
    switchMaskMode(!maskMode);
  });
  guideBtn.addEventListener('click', () => { showGuide = !showGuide; guideBtn.textContent = `UV Guide: ${showGuide ? 'On' : 'Off'}`; guideBtn.classList.toggle('is-active', showGuide); guideBtn.setAttribute('aria-pressed', String(showGuide)); draw(); });
  const zoomRange = h('input', { type: 'range', min: '10', max: '400', step: '5', value: String(Math.round(zoom * 100)), 'aria-label': 'Canvas zoom' });
  zoomRange.addEventListener('input', () => setZoom(Number(zoomRange.value) / 100));
  const zoomValue = h('span', { class: 've-zoom-value' }, `${Math.round(zoom * 100)}%`);
  const cameraToggleBtn = h('button', { type: 'button', class: 've-camera-toggle', 'aria-pressed': String(!!getCameraState()) }, getCameraState() ? 'Camera: On' : 'Camera: Off');
  const resetPositionBtn = h('button', { type: 'button', class: 've-reset-position', title: 'Stop tracking and restore the avatar to its original resting pose and view' }, 'Reset Position');
  const tPoseBtn = h('button', { type: 'button', class: 've-tpose', title: 'Stop tracking and pose the avatar in a T-pose' }, 'T-Pose');
  tPoseBtn.addEventListener('click', () => { onTPose(); syncCameraControls(); status.textContent = 'T-pose applied. Camera tracking is off.'; });
  function syncCameraControls() {
    const on = !!getCameraState();
    cameraToggleBtn.textContent = on ? 'Camera: On' : 'Camera: Off';
    cameraToggleBtn.classList.toggle('is-active', on);
    cameraToggleBtn.setAttribute('aria-pressed', String(on));
    cameraToggleBtn.title = on ? 'Turn camera tracking off and freeze the current avatar pose' : 'Turn camera tracking on';
  }
  cameraToggleBtn.addEventListener('click', async () => {
    const next = !getCameraState();
    cameraToggleBtn.disabled = true;
    try {
      await onToggleCamera(next);
    } catch (err) {
      console.error('[vector editor] camera toggle failed:', err);
      toast(`Camera control failed: ${err.message || err}`, 6000);
    } finally {
      cameraToggleBtn.disabled = false;
      syncCameraControls();
    }
  });
  resetPositionBtn.addEventListener('click', () => {
    onResetPosition();
    syncCameraControls();
    status.textContent = 'Avatar reset to its original resting pose and view. Camera is off.';
  });
  window.addEventListener('chameleon-camera-state', syncCameraControls);
  const header = h('header', { class: 've-header' }, title, h('div', { class: 've-header-actions' }, cameraToggleBtn, tPoseBtn, resetPositionBtn, h('button', { type: 'button', class: 've-close', 'aria-label': 'Close editor', onclick: close }, '×')));
  const toolbar = h('div', { class: 've-toolbar' }, toolBar,
    h('span', { class: 've-toolbar-sep' }),
    undoBtn, redoBtn, maskBtn, addImageQuickBtn, finishPathBtn, surfaceModeBtn, surfaceVectorBtn,
    h('label', { class: 've-toggle' }, mirrorXBox, 'Mirror X'),
    h('label', { class: 've-toggle' }, mirrorYBox, 'Mirror Y'),
    h('label', { class: 've-zoom' }, 'Zoom', zoomRange, zoomValue));

  const canvas = h('canvas', { class: 've-canvas', width: String(width), height: String(height), 'aria-label': 'UV texture drawing canvas' });
  const canvasHolder = h('div', { class: 've-canvas-holder', 'aria-label': 'UV canvas viewport' }, canvas);
  const texturePreviewBtn = h('button', { type: 'button', class: 've-texture-preview', 'aria-pressed': 'false', title: 'Preview the UV texture stack, including active UV effect layers' }, 'Texture: Base');
  texturePreviewBtn.addEventListener('click', () => { showTextureStack = !showTextureStack; texturePreviewBtn.textContent = `Texture: ${showTextureStack ? 'Effects' : 'Base'}`; texturePreviewBtn.classList.toggle('is-active', showTextureStack); texturePreviewBtn.setAttribute('aria-pressed', String(showTextureStack)); draw(); });
  const textureNote = h('span', { class: 've-preview-note' }, 'Scroll to zoom · right-drag to pan');
  const showTexturesBtn = h('button', { type: 'button', class: 've-textures-toggle', 'aria-pressed': 'false' }, 'Show Textures');
  const stage = h('div', { class: 've-stage' }, h('div', { class: 've-stage-head' }, h('strong', {}, 'UV TEXTURE'), texturePreviewBtn, guideBtn, showTexturesBtn, textureNote), canvasHolder);
  const status = h('div', { class: 've-status' }, 'Texture and mask layers stay editable when Texture Paint closes; only live material previews are rasterized.');
  const texturesDock = h('aside', { class: 've-textures-dock', 'aria-label': 'Texture selection panel' });
  const modelCanvasWrap = h('div', { class: 've-model-canvas-wrap' });
  const surfaceInput = h('canvas', { class: 've-surface-input', 'aria-label': 'Direct 3D painting input' });
  surfaceInput.style.pointerEvents = 'none';
  const modelPanel = h('section', { class: 've-model-panel' }, h('div', { class: 've-model-head' }, h('strong', {}, 'LIVE 3D MODEL'), h('span', {}, 'Updates as you draw')), modelCanvasWrap);
  if (previewCanvas) { previewCanvas.classList.add('ve-in-preview'); modelCanvasWrap.append(previewCanvas); modelCanvasWrap.append(surfaceInput); document.body.classList.add('ve-split-mode'); }
  else modelPanel.hidden = true;

  let texturesPanelVisible = !!texturesPanel && !texturesPanel.hidden;
  if (texturesPanelVisible) {
    showTexturesBtn.textContent = 'Hide Textures';
    showTexturesBtn.classList.add('is-active');
    showTexturesBtn.setAttribute('aria-pressed', 'true');
  }
  const texturesPanelOriginalHidden = texturesPanel?.hidden ?? true;
  if (texturesPanel) {
    texturesPanel.classList.remove('ve-textures-popout');
    texturesPanel.classList.add('ve-textures-docked');
    // The original panel uses fixed positioning. Set these inline as well as in CSS so it
    // cannot float over the toolbar or the live model if stylesheet order/caching differs.
    for (const [key, value] of Object.entries({ position: 'relative', inset: 'auto', transform: 'none', width: '100%', height: '100%', minHeight: '0', maxHeight: 'none', boxSizing: 'border-box', zIndex: 'auto' })) {
      texturesPanel.style.setProperty(key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`), value, 'important');
    }
    texturesPanel.hidden = false;
    texturesDock.append(texturesPanel);
    texturesDock.hidden = !texturesPanelVisible;
  } else texturesDock.hidden = true;
  const textureRailButton = document.querySelector('#btn-textures');
  function setTexturesPanelVisible(visible) {
    if (!texturesPanel) { toast('Texture panel is unavailable.'); return; }
    texturesPanelVisible = !!visible;
    texturesDock.hidden = !texturesPanelVisible;
    texturesPanel.hidden = false;
    showTexturesBtn.textContent = texturesPanelVisible ? 'Hide Textures' : 'Show Textures';
    showTexturesBtn.classList.toggle('is-active', texturesPanelVisible);
    showTexturesBtn.setAttribute('aria-pressed', String(texturesPanelVisible));
    textureRailButton?.setAttribute('aria-pressed', String(texturesPanelVisible));
  }
  showTexturesBtn.addEventListener('click', () => setTexturesPanelVisible(!texturesPanelVisible));
  const onTexturePanelClose = (ev) => {
    if (ev.target?.closest?.('[data-close="textures"]')) requestAnimationFrame(() => {
      if (texturesPanel?.hidden) {
        texturesPanelVisible = false;
        texturesDock.hidden = true;
        showTexturesBtn.textContent = 'Show Textures';
        showTexturesBtn.classList.remove('is-active');
        showTexturesBtn.setAttribute('aria-pressed', 'false');
        textureRailButton?.setAttribute('aria-pressed', 'false');
      }
    });
  };
  texturesPanel?.addEventListener('click', onTexturePanelClose);
  const layersList = h('div', { class: 've-layer-list' });
  const layerNameInput = h('input', { type: 'text', maxlength: '60', value: activeLayer(data).name, 'aria-label': 'Selected layer name' });
  layerNameInput.addEventListener('change', () => { const layer = activeLayer(data); layer.name = layerNameInput.value.trim() || layer.name; commit(); renderLayers(); });
  const addLayerBtn = h('button', { type: 'button' }, '+ Paint Layer');
  const addImageLayerBtn = h('button', { type: 'button' }, '+ Image');
  const imageLayerInput = h('input', { type: 'file', accept: 'image/*', hidden: true, 'aria-label': 'Choose image for a new image layer' });
  const removeLayerBtn = h('button', { type: 'button' }, 'Delete');
  const moveLayerUpBtn = h('button', { type: 'button' }, '↑');
  const moveLayerDownBtn = h('button', { type: 'button' }, '↓');
  const fillInput = colorInput(fillColor, 'Fill colour', (v) => { fillColor = v; updateSelected({ fill: fillEnabled ? v : 'transparent' }); });
  const strokeInput = colorInput(strokeColor, 'Stroke colour', (v) => { strokeColor = v; updateSelected({ stroke: strokeEnabled ? v : 'transparent' }); });
  const widthInput = h('input', { type: 'range', min: '1', max: '160', value: String(strokeWidth), 'aria-label': 'Vector stroke width' });
  const widthNumber = h('input', { type: 'number', min: '1', max: '160', step: '1', value: String(strokeWidth), class: 've-number ve-width-number', 'aria-label': 'Vector stroke width value' });
  const brushInput = h('input', { type: 'range', min: '1', max: '160', value: String(brushWidth), 'aria-label': 'Brush size' });
  const opacityInput = h('input', { type: 'range', min: '1', max: '100', value: '100', 'aria-label': 'Object opacity' });
  const fillCheck = h('input', { type: 'checkbox', checked: fillEnabled });
  const strokeCheck = h('input', { type: 'checkbox', checked: strokeEnabled });
  if (maskMode) { fillEnabled = true; fillCheck.checked = true; }
  fillCheck.addEventListener('change', () => { fillEnabled = fillCheck.checked; updateSelected({ fill: fillEnabled ? fillColor : 'transparent' }); });
  strokeCheck.addEventListener('change', () => { strokeEnabled = strokeCheck.checked; updateSelected({ stroke: strokeEnabled ? strokeColor : 'transparent' }); });
  const liveWidth = (value) => {
    strokeWidth = clamp(Number(value) || 1, 1, 160);
    widthInput.value = String(strokeWidth); widthNumber.value = String(strokeWidth);
    if (draft) draft.strokeWidth = strokeWidth;
    const obj = activeLayer(data).objects.find((x) => x.id === selectedId);
    if (obj) updateSelected({ strokeWidth }, { history: false });
    else draw();
  };
  widthInput.addEventListener('input', () => liveWidth(widthInput.value));
  widthInput.addEventListener('change', recordPropertyEdit);
  widthNumber.addEventListener('input', () => { if (widthNumber.value !== '') liveWidth(widthNumber.value); });
  widthNumber.addEventListener('change', recordPropertyEdit);
  brushInput.addEventListener('input', () => { brushWidth = Number(brushInput.value); draw(); });
  opacityInput.addEventListener('input', () => { opacity = Number(opacityInput.value) / 100; updateSelected({ opacity }, { history: false }); });
  opacityInput.addEventListener('change', () => recordPropertyEdit());
  const rotateInput = h('input', { type: 'number', min: '-180', max: '180', step: '1', value: '0', class: 've-number', 'aria-label': 'Rotation in degrees' });
  rotateInput.addEventListener('change', () => updateSelected({ rotation: clamp(Number(rotateInput.value) || 0, -180, 180) }));
  const deleteObjectBtn = h('button', { type: 'button', class: 've-danger' }, 'Delete selected');
  deleteObjectBtn.addEventListener('click', deleteSelected);
  const surfaceBrushPreset = h('select', { class: 've-surface-preset', 'aria-label': '3D brush preset' }, ...BUILTIN_BRUSHES.map((brush) => h('option', { value: brush.id }, brush.name)));
  const importBrushBtn = h('button', { type: 'button' }, 'Import Krita brush / tip');
  const brushPresetFile = h('input', { type: 'file', accept: '.kpp,.myb,.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp,application/json', hidden: true, 'aria-label': 'Import Krita or MyPaint brush preset' });
  const surfaceColorInput = colorInput(surfaceState.brush.color, '3D brush colour', (v) => { surfaceState.brush.color = v; });
  const surfaceSizeInput = h('input', { type: 'range', min: '1', max: '256', step: '1', value: String(surfaceState.brush.size), 'aria-label': '3D brush diameter' });
  const surfaceHardnessInput = h('input', { type: 'range', min: '0', max: '100', step: '1', value: String(surfaceState.brush.hardness * 100), 'aria-label': '3D brush hardness' });
  const surfaceOpacityInput = h('input', { type: 'range', min: '1', max: '100', step: '1', value: String(surfaceState.brush.opacity * 100), 'aria-label': '3D brush opacity' });
  const surfaceNodeSizeInput = h('input', { type: 'range', min: '1', max: '256', step: '1', value: '18', disabled: true, 'aria-label': 'Selected vector point width' });
  const surfaceNodeModeBtn = h('button', { type: 'button', disabled: true }, 'Point: Sharp');
  surfaceBrushPreset.addEventListener('change', () => {
    const selected = BUILTIN_BRUSHES.find((item) => item.id === surfaceBrushPreset.value);
    if (selected) { surfaceState.brush = { ...selected }; syncSurfaceBrushControls(); }
  });
  importBrushBtn.addEventListener('click', () => brushPresetFile.click());
  brushPresetFile.addEventListener('change', async () => {
    const file = brushPresetFile.files?.[0]; if (!file) return;
    try {
      const preset = await loadBrushPreset(file);
      surfaceState.brush = preset;
      const option = h('option', { value: preset.id }, `${preset.name} · ${preset.sourceEngine || 'Imported'}`);
      surfaceBrushPreset.append(option); surfaceBrushPreset.value = preset.id;
      syncSurfaceBrushControls();
      await surfaceEngine?.setBrushTip?.(preset.tipDataUrl || null, preset.tipMode || 0);
      status.textContent = `Loaded ${preset.name}. ${preset.sourceEngine || 'GPU'} settings were mapped to the live 3D brush.${preset.approximation ? ` ${preset.approximation}` : ''}`;
    } catch (err) { toast(err.message || 'Could not import brush preset.', 8000); }
    brushPresetFile.value = '';
  });
  surfaceSizeInput.addEventListener('input', () => { surfaceState.brush.size = Number(surfaceSizeInput.value); });
  surfaceHardnessInput.addEventListener('input', () => { surfaceState.brush.hardness = Number(surfaceHardnessInput.value) / 100; });
  surfaceOpacityInput.addEventListener('input', () => { surfaceState.brush.opacity = Number(surfaceOpacityInput.value) / 100; });
  surfaceColorInput.addEventListener('change', () => { surfaceState.brush.color = surfaceColorInput.value; });
  surfaceNodeSizeInput.addEventListener('input', () => {
    const obj = activeLayer(data).objects.find((item) => item.id === selectedId && item.surfaceVector);
    const point = obj?.points?.[surfaceState.selectedNode];
    if (point) { point.width = Number(surfaceNodeSizeInput.value); draw(); renderSurfaceOverlay(); }
  });
  surfaceNodeSizeInput.addEventListener('change', () => { if (activeLayer(data).objects.some((item) => item.id === selectedId && item.surfaceVector)) commit(); });
  surfaceNodeModeBtn.addEventListener('click', () => toggleSurfacePointCurve());
  surfaceAddPointBtn.addEventListener('click', () => {
    const obj = activeLayer(data).objects.find((item) => item.id === selectedId && item.surfaceVector);
    if (!obj) { status.textContent = 'Select a surface vector first.'; return; }
    surfaceState.addPoint = !surfaceState.addPoint;
    surfaceAddPointBtn.classList.toggle('is-active', surfaceState.addPoint);
    surfaceAddPointBtn.setAttribute('aria-pressed', String(surfaceState.addPoint));
    surfaceAddPointBtn.textContent = surfaceState.addPoint ? 'Finish Adding' : 'Add Point';
    status.textContent = surfaceState.addPoint ? 'Click the model to append points to the selected vector.' : 'Point insertion finished.';
  });
  function syncSurfaceBrushControls() {
    surfaceSizeInput.value = String(surfaceState.brush.size);
    surfaceHardnessInput.value = String(Math.round(surfaceState.brush.hardness * 100));
    surfaceOpacityInput.value = String(Math.round(surfaceState.brush.opacity * 100));
    surfaceColorInput.value = surfaceState.brush.color || '#ff4d9d';
    surfaceEngine?.setBrushTip?.(surfaceState.brush.tipDataUrl || null, surfaceState.brush.tipMode || 0).catch((error) => toast(error.message || 'Could not load brush tip.', 8000));
  }
  function toggleSurfacePointCurve() {
    const obj = activeLayer(data).objects.find((item) => item.id === selectedId && item.surfaceVector);
    const point = obj?.points?.[surfaceState.selectedNode];
    if (!point) return;
    const smooth = point.curveMode !== 'smooth';
    point.curveMode = smooth ? 'smooth' : 'sharp';
    if (smooth && obj.points.length > 1) {
      const prev = obj.points[Math.max(0, surfaceState.selectedNode - 1)];
      const next = obj.points[Math.min(obj.points.length - 1, surfaceState.selectedNode + 1)];
      const dx = (next.x - prev.x) / 6, dy = (next.y - prev.y) / 6;
      point.in = { x: point.x - dx, y: point.y - dy };
      point.out = { x: point.x + dx, y: point.y + dy };
    } else { point.in = { x: point.x, y: point.y }; point.out = { x: point.x, y: point.y }; }
    surfaceSmoothBtn.textContent = smooth ? 'Make Sharp' : 'Make Curved';
    surfaceNodeModeBtn.textContent = smooth ? 'Point: Curved' : 'Point: Sharp';
    commit(); renderSurfaceOverlay();
  }
  const propsPanel = h('aside', { class: 've-side' },
    h('section', { class: 've-panel-group ve-surface-panel' }, h('h3', {}, '3D Surface Paint'), surfaceModeBtn, surfaceVectorBtn, surfaceEraserBtn, surfaceAddPointBtn, surfaceSmoothBtn, h('label', { class: 've-field' }, 'Brush preset', surfaceBrushPreset), importBrushBtn, brushPresetFile, h('label', { class: 've-field' }, 'Brush colour', surfaceColorInput), h('label', { class: 've-field' }, 'Brush diameter', surfaceSizeInput), h('label', { class: 've-field' }, 'Hardness', surfaceHardnessInput), h('label', { class: 've-field' }, 'Opacity', surfaceOpacityInput), h('label', { class: 've-field' }, 'Selected point width', surfaceNodeSizeInput), surfaceNodeModeBtn, h('p', { class: 've-help' }, 'GPU dabs are batched into a WebGL render target. Krita MyPaint, Paintbrush and Airbrush presets are translated to GPU approximations; PNG/JPEG/WebP brush tips can be imported. Full Krita paintop execution, MyPaint sensor curves, smudge, clone, filter and spray are not yet implemented.')),
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Layers'), h('div', { class: 've-layer-actions' }, addLayerBtn, addImageLayerBtn, removeLayerBtn, moveLayerUpBtn, moveLayerDownBtn), imageLayerInput, layersList, h('label', { class: 've-field' }, 'Layer name', layerNameInput)),
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Vector style'),
      h('label', { class: 've-check' }, fillCheck, 'Fill'), fillInput,
      h('label', { class: 've-check' }, strokeCheck, 'Stroke'), strokeInput,
      h('label', { class: 've-field' }, 'Stroke width', h('div', { class: 've-range-row' }, widthInput, widthNumber)),
      h('label', { class: 've-field' }, 'Opacity', opacityInput),
      h('label', { class: 've-field' }, 'Rotation', rotateInput),
      deleteObjectBtn),
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Brush'),
      h('label', { class: 've-field' }, 'Brush colour', colorInput(brushColor, 'Brush colour', (v) => { brushColor = v; })),
      h('label', { class: 've-field' }, 'Brush size', brushInput),
      h('p', { class: 've-help' }, 'Brush and eraser show a live size outline on the canvas.')) ,
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Mask paint'),
      h('label', { class: 've-field' }, 'Effect layer', h('select', { class: 've-mask-target', 'aria-label': 'Effect layer to mask' })),
      h('p', { class: 've-help' }, 'Add Mask supplies the starting grayscale image. Draw Mask adds editable layers over it: white reveals the effect, black hides it. Image layers use alpha as a stencil. The imported source mask is preserved separately.'),
      h('button', { type: 'button', class: 've-danger ve-clear-mask-art', disabled: !maskMode }, 'Clear mask artwork · Restore source mask')));

  const exportPngBtn = h('button', { type: 'button' }, 'Export texture PNG');
  const exportOverlayBtn = h('button', { type: 'button' }, 'Export overlay PNG');
  const exportSvgBtn = h('button', { type: 'button' }, 'Export artwork SVG');
  const footer = h('footer', { class: 've-footer' }, status, h('div', { class: 've-export-actions' }, exportPngBtn, exportOverlayBtn, exportSvgBtn));
  windowEl.append(header, toolbar, h('main', { class: 've-main' }, texturesDock, modelPanel, stage, propsPanel), footer);
  overlay.append(windowEl);
  document.body.append(overlay);
  window.addEventListener('vector-paint-image-ready', onVectorImageReady);
  if (previewCanvas) requestAnimationFrame(resizePreview);

  if (previewCanvas && paintContext?.THREE && paintContext?.renderer && paintContext?.camera) {
    surfaceEngine = new SurfacePaintEngine({
      THREE: paintContext.THREE,
      renderer: paintContext.renderer,
      camera: paintContext.camera,
      canvas: previewCanvas,
      meshes: g.meshes || [],
      width, height,
      onLiveTexture: (texture, enabled, erase) => manager.setLivePaintTexture?.(g, texture, enabled, erase, paintTarget),
      onCommit: (stroke) => {
        if (maskMode) { status.textContent = 'Direct 3D mask painting is not enabled in this first GPU pass. Use the UV Mask canvas for masks.'; return; }
        if (sourceIsLocked()) { status.textContent = 'The selected source texture is locked. Unlock it before painting.'; return; }
        const layer = activeLayer(data);
        const points = stroke.points.map((point) => ({ x: point.u * width, y: point.v * height, pressure: point.pressure, anchor: point.anchor }));
        layer.strokes.push({ id: newId(), points, width: stroke.width, color: stroke.color, opacity: stroke.opacity, brushId: stroke.brushId, hardness: stroke.hardness, spacing: stroke.spacing, erase: !!stroke.erase });
        commit(); draw();
        status.textContent = `GPU surface stroke committed (${points.length} UV samples).`;
      },
      onStatus: (message) => { status.textContent = message; },
    });
  }
  function setSurfaceMode(enabled, tool = surfaceState.tool) {
    if (maskMode && enabled) { status.textContent = 'Direct 3D mask painting is not yet connected to the effect-mask pipeline. Use the UV mask canvas for mask work.'; return; }
    if (enabled && sourceIsLocked()) { status.textContent = 'Unlock the selected source texture in the layer list before enabling 3D painting.'; return; }
    surfaceState.enabled = !!enabled;
    surfaceState.tool = tool;
    if (!enabled) { surfaceState.addPoint = false; surfaceAddPointBtn.classList.remove('is-active'); surfaceAddPointBtn.setAttribute('aria-pressed', 'false'); surfaceAddPointBtn.textContent = 'Add Point'; }
    if (surfaceInput) surfaceInput.style.pointerEvents = surfaceState.enabled ? 'auto' : 'none';
    surfaceModeBtn.textContent = `3D Paint: ${surfaceState.enabled ? 'On' : 'Off'}`;
    surfaceModeBtn.classList.toggle('is-active', surfaceState.enabled);
    surfaceModeBtn.setAttribute('aria-pressed', String(surfaceState.enabled));
    surfaceVectorBtn.classList.toggle('is-active', surfaceState.tool === 'vector');
    surfaceVectorBtn.setAttribute('aria-pressed', String(surfaceState.tool === 'vector'));
    surfaceEraserBtn.classList.toggle('is-active', surfaceState.tool === 'eraser');
    surfaceEraserBtn.setAttribute('aria-pressed', String(surfaceState.tool === 'eraser'));
    if (!surfaceState.enabled) { surfaceEngine?.cancel(); surfaceVectorDrag = null; surfaceState.cursor = null; }
    if (surfaceState.enabled) startSurfaceOverlayLoop();
    else if (surfaceOverlayRaf) { cancelAnimationFrame(surfaceOverlayRaf); surfaceOverlayRaf = 0; renderSurfaceOverlay(); }
  }
  surfaceModeBtn.addEventListener('click', () => setSurfaceMode(!surfaceState.enabled, 'brush'));
  surfaceVectorBtn.addEventListener('click', () => { setSurfaceMode(true, surfaceState.tool === 'vector' ? 'brush' : 'vector'); surfaceEraserBtn.classList.remove('is-active'); surfaceEraserBtn.setAttribute('aria-pressed', 'false'); });
  surfaceEraserBtn.addEventListener('click', () => { setSurfaceMode(true, 'eraser'); surfaceEraserBtn.classList.add('is-active'); surfaceEraserBtn.setAttribute('aria-pressed', 'true'); surfaceVectorBtn.classList.remove('is-active'); surfaceVectorBtn.setAttribute('aria-pressed', 'false'); });
  function resizeSurfaceOverlay() {
    if (!surfaceInput) return;
    const rect = surfaceInput.getBoundingClientRect(); const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width * dpr)), hgt = Math.max(1, Math.round(rect.height * dpr));
    if (surfaceInput.width !== w || surfaceInput.height !== hgt) { surfaceInput.width = w; surfaceInput.height = hgt; }
    return { width: rect.width, height: rect.height, dpr };
  }
  function projectSurfaceNode(point, rect) {
    const THREE = paintContext?.THREE;
    const v = resolveSurfaceAnchor(THREE, g.meshes || [], point.anchor, paintContext?.camera);
    if (!v || v.z < -1 || v.z > 1) return null;
    return { x: (v.x * .5 + .5) * rect.width, y: (-v.y * .5 + .5) * rect.height };
  }
  function projectSurfaceBrushRadius(point, rect) {
    const THREE = paintContext?.THREE;
    const anchor = point?.anchor;
    if (!THREE || !anchor) return Math.max(2, Number(point?.width || 8) * 0.12);
    const mesh = (g.meshes || []).find((item) => item.uuid === anchor.meshUuid);
    const uvAttr = mesh?.geometry?.attributes?.uv;
    if (!mesh || !uvAttr || !anchor.vertices?.length) return 4;
    const [ia, ib, ic] = anchor.vertices;
    const ax = uvAttr.getX(ia), ay = uvAttr.getY(ia);
    const bx = uvAttr.getX(ib), by = uvAttr.getY(ib);
    const cx = uvAttr.getX(ic), cy = uvAttr.getY(ic);
    const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denom) < 1e-9) return 4;
    const getVertex = (index) => mesh.getVertexPosition ? mesh.getVertexPosition(index, new THREE.Vector3()) : new THREE.Vector3().fromBufferAttribute(mesh.geometry.attributes.position, index);
    const va = getVertex(ia), vb = getVertex(ib), vc = getVertex(ic);
    const projectUv = (u, v) => {
      const wa = ((by - cy) * (u - cx) + (cx - bx) * (v - cy)) / denom;
      const wb = ((cy - ay) * (u - cx) + (ax - cx) * (v - cy)) / denom;
      const wc = 1 - wa - wb;
      const local = va.clone().multiplyScalar(wa).add(vb.clone().multiplyScalar(wb)).add(vc.clone().multiplyScalar(wc));
      const world = mesh.localToWorld(local);
      const projected = world.project(paintContext.camera);
      if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y) || projected.z < -1 || projected.z > 1) return null;
      return { x: (projected.x * .5 + .5) * rect.width, y: (-projected.y * .5 + .5) * rect.height };
    };
    const base = projectSurfaceNode(point, rect);
    if (!base) return 4;
    const du = Math.max(0.00001, Number(point.width || 8) * 0.5 / Math.max(1, width));
    const dv = Math.max(0.00001, Number(point.width || 8) * 0.5 / Math.max(1, height));
    const alongU = projectUv(anchor.uv[0] + du, anchor.uv[1]);
    const alongV = projectUv(anchor.uv[0], anchor.uv[1] + dv);
    const ru = alongU ? Math.hypot(alongU.x - base.x, alongU.y - base.y) : 0;
    const rv = alongV ? Math.hypot(alongV.x - base.x, alongV.y - base.y) : 0;
    return Math.max(1.5, Math.min(48, (ru + rv) * 0.5));
  }
  function renderSurfaceOverlay() {
    if (!surfaceInput || !paintContext?.THREE) return;
    const info = resizeSurfaceOverlay(); if (!info) return;
    const ctx = surfaceInput.getContext('2d');
    ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0);
    ctx.clearRect(0, 0, info.width, info.height);
    if (surfaceState.tool === 'vector') {
      for (const layer of data.layers) {
        if (!layer.visible) continue;
        for (const obj of layer.objects || []) {
          if (!obj.surfaceVector) continue;
          const projected = (obj.points || []).map((point, index) => ({ point, index, screen: projectSurfaceNode(point, info), radius: projectSurfaceBrushRadius(point, info) })).filter((item) => item.screen);
          if (projected.length > 1) {
            ctx.save();
            ctx.strokeStyle = obj.stroke || '#ff4d9d'; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
            for (let i = 0; i < projected.length - 1; i++) {
              const a = projected[i], b = projected[i + 1];
              const prev = projected[Math.max(0, i - 1)].screen;
              const next = projected[Math.min(projected.length - 1, i + 2)].screen;
              const curvedA = a.point.curveMode === 'smooth';
              const curvedB = b.point.curveMode === 'smooth';
              const c1 = curvedA ? { x: a.screen.x + (b.screen.x - prev.x) / 6, y: a.screen.y + (b.screen.y - prev.y) / 6 } : a.screen;
              const c2 = curvedB ? { x: b.screen.x - (next.x - a.screen.x) / 6, y: b.screen.y - (next.y - a.screen.y) / 6 } : b.screen;
              let prior = a.screen;
              const widthA = Math.max(1, a.radius * 2), widthB = Math.max(1, b.radius * 2);
              for (let step = 1; step <= 14; step++) {
                const t = step / 14, mt = 1 - t;
                const current = { x: mt*mt*mt*a.screen.x + 3*mt*mt*t*c1.x + 3*mt*t*t*c2.x + t*t*t*b.screen.x, y: mt*mt*mt*a.screen.y + 3*mt*mt*t*c1.y + 3*mt*t*t*c2.y + t*t*t*b.screen.y };
                const smooth = t*t*(3-2*t);
                ctx.beginPath(); ctx.moveTo(prior.x, prior.y); ctx.lineTo(current.x, current.y);
                ctx.lineWidth = Math.max(1, widthA + (widthB - widthA) * smooth); ctx.stroke();
                prior = current;
              }
            }
            ctx.restore();
          }
          for (const item of projected) {
            const selected = obj.id === selectedId && item.index === surfaceState.selectedNode;
            if (selected) {
              ctx.beginPath(); ctx.arc(item.screen.x, item.screen.y, item.radius, 0, Math.PI * 2);
              ctx.strokeStyle = '#fff36b'; ctx.lineWidth = 1.5; ctx.stroke();
            }
            if (selected && item.point.curveMode === 'smooth' && projected.length > 1) {
              const prev = projected[Math.max(0, item.index - 1)].screen;
              const next = projected[Math.min(projected.length - 1, item.index + 1)].screen;
              const handleIn = { x: item.screen.x - (next.x - prev.x) / 6, y: item.screen.y - (next.y - prev.y) / 6 };
              const handleOut = { x: item.screen.x + (next.x - prev.x) / 6, y: item.screen.y + (next.y - prev.y) / 6 };
              ctx.beginPath(); ctx.moveTo(handleIn.x, handleIn.y); ctx.lineTo(item.screen.x, item.screen.y); ctx.lineTo(handleOut.x, handleOut.y);
              ctx.strokeStyle = '#fff36b'; ctx.lineWidth = 1; ctx.stroke();
              for (const handle of [handleIn, handleOut]) { ctx.beginPath(); ctx.arc(handle.x, handle.y, 3, 0, Math.PI * 2); ctx.fillStyle = '#ffffff'; ctx.fill(); ctx.strokeStyle = '#17212b'; ctx.stroke(); }
            }
            const r = selected ? 6 : 4;
            ctx.beginPath(); ctx.arc(item.screen.x, item.screen.y, r, 0, Math.PI * 2);
            ctx.fillStyle = selected ? '#fff36b' : '#ff4d9d'; ctx.fill();
            ctx.lineWidth = 2; ctx.strokeStyle = '#17212b'; ctx.stroke();
          }
        }
      }
    }
    if (surfaceState.cursor) {
      ctx.beginPath(); ctx.arc(surfaceState.cursor.x, surfaceState.cursor.y, Math.max(2, surfaceState.cursor.radius || surfaceState.brush.size / 2), 0, Math.PI * 2);
      ctx.strokeStyle = surfaceState.brush.color || '#ffffff'; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.beginPath(); ctx.arc(surfaceState.cursor.x, surfaceState.cursor.y, 2, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
    }
  }
  function startSurfaceOverlayLoop() {
    if (surfaceOverlayRaf || !surfaceState.enabled) return;
    const tick = () => { surfaceOverlayRaf = 0; if (!surfaceState.enabled) return; renderSurfaceOverlay(); surfaceOverlayRaf = requestAnimationFrame(tick); };
    surfaceOverlayRaf = requestAnimationFrame(tick);
  }
  function getNearestSurfaceNode(clientX, clientY) {
    const rect = surfaceInput.getBoundingClientRect();
    let nearest = null, best = 14 * 14;
    for (const layer of data.layers) for (const obj of layer.objects || []) {
      if (!obj.surfaceVector || !layer.visible) continue;
      obj.points.forEach((point, index) => {
        const pos = projectSurfaceNode(point, rect); if (!pos) return;
        const dx = clientX - rect.left - pos.x, dy = clientY - rect.top - pos.y, d = dx*dx + dy*dy;
        if (d < best) { best = d; nearest = { obj, index, layer }; }
      });
    }
    return nearest;
  }
  function recalcSurfaceHandles(obj) {
    if (!obj?.surfaceVector) return;
    for (let i = 0; i < obj.points.length; i++) {
      const point = obj.points[i];
      if (point.curveMode !== 'smooth') { point.in = { x: point.x, y: point.y }; point.out = { x: point.x, y: point.y }; continue; }
      const prev = obj.points[Math.max(0, i - 1)], next = obj.points[Math.min(obj.points.length - 1, i + 1)];
      const dx = (next.x - prev.x) / 6, dy = (next.y - prev.y) / 6;
      point.in = { x: point.x - dx, y: point.y - dy }; point.out = { x: point.x + dx, y: point.y + dy };
    }
  }
  surfaceInput.addEventListener('contextmenu', (event) => event.preventDefault());
  surfaceInput.addEventListener('pointerdown', (event) => {
    if (!surfaceState.enabled || !surfaceEngine) return;
    event.preventDefault(); event.stopPropagation(); surfaceInput.setPointerCapture(event.pointerId);
    if (surfaceState.tool === 'brush' || surfaceState.tool === 'eraser') {
      if (sourceIsLocked()) { status.textContent = 'Unlock the selected source texture before painting directly on the model.'; return; }
      if (activeLayer(data).locked) { status.textContent = 'The selected paint layer is locked. Unlock it before painting.'; return; }
      const style = { ...surfaceState.brush, erase: surfaceState.tool === 'eraser' };
      if (surfaceEngine.begin(event, style)) status.textContent = `${surfaceState.tool === 'eraser' ? 'Erasing' : 'Painting'} directly on the ${paintTarget === 'overlay' ? 'Texture Paint overlay' : paintTarget === 'base' ? 'original texture' : 'replacement texture'} · GPU accelerated.`;
      return;
    }
    if (sourceIsLocked()) { status.textContent = 'Unlock the selected source texture before editing 3D vector points.'; return; }
    const nearest = getNearestSurfaceNode(event.clientX, event.clientY);
    if (nearest) {
      if (nearest.layer.locked) { status.textContent = 'That vector layer is locked. Unlock it before moving its points.'; return; }
      selectedId = nearest.obj.id; data.activeLayerId = nearest.layer.id; surfaceState.selectedNode = nearest.index;
      surfaceAddPointBtn.disabled = false;
      surfaceVectorDrag = { pointerId: event.pointerId, obj: nearest.obj, index: nearest.index };
      surfaceNodeSizeInput.disabled = false; surfaceSmoothBtn.disabled = false; surfaceNodeModeBtn.disabled = false;
      const point = nearest.obj.points[nearest.index];
      surfaceNodeSizeInput.value = String(point.width || surfaceState.brush.size);
      const smooth = point.curveMode === 'smooth'; surfaceSmoothBtn.textContent = smooth ? 'Make Sharp' : 'Make Curved'; surfaceNodeModeBtn.textContent = smooth ? 'Point: Curved' : 'Point: Sharp';
      renderLayers(); renderProperties(); renderSurfaceOverlay(); return;
    }
    if (activeLayer(data).locked) { status.textContent = 'The selected paint layer is locked. Unlock it before adding vector points.'; return; }
    const hit = surfaceEngine.hit(event.clientX, event.clientY);
    if (!hit?.uv) return;
    let obj = data.layers.flatMap((layer) => layer.objects || []).find((item) => item.id === selectedId && item.surfaceVector);
    if (!obj || !surfaceState.addPoint) {
      obj = { id: newId(), type: 'path', surfaceVector: true, variableWidth: true, points: [], closed: false, fill: 'transparent', stroke: surfaceState.brush.color || '#ff4d9d', strokeWidth: surfaceState.brush.size, opacity: surfaceState.brush.opacity, rotation: 0 };
      activeLayer(data).objects.push(obj); selectedId = obj.id;
    }
    const anchor = createSurfaceAnchor(paintContext.THREE, hit, g.meshes || []);
    const point = { x: hit.uv.x * width, y: hit.uv.y * height, width: surfaceState.brush.size, curveMode: 'sharp', anchor };
    obj.points.push(point); surfaceState.selectedNode = obj.points.length - 1;
    surfaceAddPointBtn.disabled = false;
    recalcSurfaceHandles(obj);
    surfaceNodeSizeInput.disabled = false; surfaceSmoothBtn.disabled = false; surfaceNodeModeBtn.disabled = false;
    surfaceNodeSizeInput.value = String(point.width); surfaceSmoothBtn.textContent = 'Make Curved'; surfaceNodeModeBtn.textContent = 'Point: Sharp';
    commit(); renderProperties(); renderSurfaceOverlay();
  });
  surfaceInput.addEventListener('pointermove', (event) => {
    if (!surfaceState.enabled) return;
    event.stopPropagation();
    const rect = surfaceInput.getBoundingClientRect();
    if (surfaceEngine?.active) surfaceEngine.sample(event);
    let cursorAnchor = surfaceEngine?.lastSample?.anchor ?? null;
    if (!surfaceEngine?.active && (surfaceState.tool === 'brush' || surfaceState.tool === 'eraser')) {
      const cursorHit = surfaceEngine?.hit(event.clientX, event.clientY);
      if (cursorHit) cursorAnchor = createSurfaceAnchor(paintContext.THREE, cursorHit);
    }
    const cursorRadius = cursorAnchor ? projectSurfaceBrushRadius({ anchor: cursorAnchor, width: surfaceState.brush.size }, rect) : surfaceState.brush.size / 2;
    surfaceState.cursor = { x: event.clientX - rect.left, y: event.clientY - rect.top, radius: cursorRadius };
    if (surfaceVectorDrag?.pointerId === event.pointerId) {
      const hit = surfaceEngine?.hit(event.clientX, event.clientY);
      if (hit?.uv) {
        const p = surfaceVectorDrag.obj.points[surfaceVectorDrag.index];
        p.x = hit.uv.x * width; p.y = hit.uv.y * height; p.anchor = createSurfaceAnchor(paintContext.THREE, hit, g.meshes || []);
        recalcSurfaceHandles(surfaceVectorDrag.obj);
      }
    }
    renderSurfaceOverlay();
  });
  const finishSurfacePointer = (event) => {
    if (surfaceEngine?.active) surfaceEngine.end();
    if (surfaceVectorDrag?.pointerId === event.pointerId) { commit(); surfaceVectorDrag = null; draw(); }
    renderSurfaceOverlay();
  };
  surfaceInput.addEventListener('pointerup', finishSurfacePointer);
  surfaceInput.addEventListener('pointercancel', finishSurfacePointer);

  const maskTargetSelect = propsPanel.querySelector('.ve-mask-target');
  const clearMaskArtBtn = propsPanel.querySelector('.ve-clear-mask-art');
  clearMaskArtBtn?.addEventListener('click', () => {
    if (!maskMode || !maskTargetLayer) return;
    if (hasPaint(maskPaintData) && !window.confirm('Clear all editable artwork for this mask and restore the original imported mask? This cannot be undone.')) return;
    maskPaintData = emptyPaintData();
    maskPaintData.canvasWidth = width; maskPaintData.canvasHeight = height;
    data = copyPaintData(maskPaintData);
    manager.clearPaintMaskEdits?.(g, maskTargetLayer);
    maskTargetRevision = maskTargetLayer?._maskEditRevision ?? 0;
    resetActiveHistory();
    loadMaskTarget();
    renderLayers(); renderProperties(); draw();
    status.textContent = 'Editable mask artwork cleared. The original mask source is restored.';
  });
  function loadMaskTarget() {
    const image = maskTargetLayer?.maskBase?.texture?.image ?? maskTargetLayer?.mask?.texture?.image ?? null;
    const normalized = renderMaskBase(image, width, height);
    const baseCtx = maskBaseCanvas.getContext('2d');
    baseCtx.clearRect(0, 0, width, height);
    baseCtx.drawImage(normalized, 0, 0);
    const targetCtx = maskCanvas.getContext('2d');
    targetCtx.clearRect(0, 0, width, height);
    targetCtx.drawImage(maskBaseCanvas, 0, 0);
    if (maskMode && hasPaint(data)) refreshMaskOutput(false);
    else if (maskMode) manager.clearPaintMaskPreview?.(g, maskTargetLayer);
  }
  function refreshMaskOutput(commitToModel = false, includeDraft = false) {
    if (!maskTargetLayer) return;
    if ((maskTargetLayer._maskEditRevision ?? 0) !== maskTargetRevision) {
      status.textContent = 'This mask source changed while Texture Paint was open. Close and reopen Draw Mask to avoid overwriting the newer source.';
      return;
    }
    let renderData = data;
    if (includeDraft && draft && ['rect', 'ellipse', 'path'].includes(draft.type)) {
      renderData = copyPaintData(data);
      const preview = { id: -1, ...draft };
      delete preview.cursor;
      activeLayer(renderData).objects.push(preview);
    }
    const hasArtwork = hasPaint(renderData);
    const ctx = maskCanvas.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(maskBaseCanvas, 0, 0);
    if (!hasArtwork) {
      manager.clearPaintMaskPreview?.(g, maskTargetLayer);
      if (commitToModel) manager.clearPaintMaskEdits?.(g, maskTargetLayer);
      return;
    }
    ctx.drawImage(renderArtwork(renderData, width, height, { mask: true }), 0, 0);
    manager.setPaintMaskCanvas(g, maskTargetLayer, maskCanvas);
    if (commitToModel) {
      // Capture both the target generation and document snapshot. If the mask is
      // replaced while an IndexedDB write is pending, stale editor data must not
      // be written into the newly selected source mask.
      const targetRevision = maskTargetRevision;
      const documentSnapshot = copyPaintData(data);
      Promise.resolve(manager.persistPaintMaskBase?.(g, maskTargetLayer, maskBaseCanvas, targetRevision))
        .then(() => {
          if ((maskTargetLayer?._maskEditRevision ?? 0) !== targetRevision) return false;
          return manager.persistPaintMaskDocument?.(g, maskTargetLayer, documentSnapshot, targetRevision);
        })
        .catch((err) => { status.textContent = `Could not save editable mask data: ${err.message || err}`; });
    }
  }
  function resetActiveHistory() {
    undoStack = [copyPaintData(data)];
    undoIndex = 0;
    syncHistoryButtons();
  }
  function switchMaskMode(next) {
    if (maskMode === next) return;
    if (next && surfaceState.enabled) setSurfaceMode(false);
    // Keep an in-progress Bézier path as editable data when changing modes.
    if (draft?.type === 'path' && draft.points?.length >= 2) {
      const pendingPath = { id: newId(), ...draft };
      delete pendingPath.cursor;
      activeLayer(data).objects.push(pendingPath);
      draft = null;
      finishPathBtn.disabled = true;
    }
    if (maskMode) {
      maskPaintData = copyPaintData(data);
      if ((maskTargetLayer?._maskEditRevision ?? 0) === maskTargetRevision) {
        manager.persistPaintMaskDocument?.(g, maskTargetLayer, maskPaintData, maskTargetRevision);
      }
    } else persistCurrentTarget(false);
    maskMode = next;
    if (maskMode) {
      maskTargetRevision = maskTargetLayer?._maskEditRevision ?? 0;
      maskPaintData = copyPaintData(maskTargetLayer?.maskPaintData ?? maskPaintData ?? emptyPaintData());
      maskPaintData.canvasWidth = width; maskPaintData.canvasHeight = height;
    }
    data = copyPaintData(maskMode ? maskPaintData : documentForTarget(paintTarget));
    if (!maskMode) manager.setPaintPreviewTarget?.(g, paintTarget === 'overlay' ? 'auto' : paintTarget);
    selectedId = null; draft = null; gesture = null;
    resetActiveHistory();
    maskBtn.textContent = maskMode ? 'Exit Mask' : 'Draw Mask';
    maskBtn.classList.toggle('is-active', maskMode);
    maskBtn.setAttribute('aria-pressed', String(maskMode));
    if (clearMaskArtBtn) clearMaskArtBtn.disabled = !maskMode || !hasPaint(maskPaintData);
    if (maskMode) {
      // Masks are coverage maps, so enter with the Pen selected and filled shapes enabled.
      fillEnabled = true; fillCheck.checked = true;
      setTool('pen');
      const hasMaskArtwork = maskPaintData.layers.some((layer) => layer.objects.length || layer.strokes.length);
      if (hasMaskArtwork) refreshMaskOutput(false); else loadMaskTarget();
      status.textContent = 'Mask mode: vector shapes and image alpha reveal in white; brush reveals; eraser hides in black.';
    }
    else { status.textContent = 'Texture painting mode.'; }
    renderLayers(); renderProperties(); draw();
  }
  if (g.layers?.length) {
    maskTargetSelect.replaceChildren(...g.layers.map((layer, i) => h('option', { value: String(layer.id) }, `Effect ${i + 1}${layer.on ? ' · on' : ''}`)));
    maskTargetSelect.value = String(maskTargetLayer?.id ?? g.layers[0].id);
  } else { maskTargetSelect.disabled = true; }
  maskTargetSelect.addEventListener('change', () => {
    if (maskMode && draft?.type === 'path' && draft.points?.length >= 2) finishPath();
    if (maskMode && hasPaint(data) && (maskTargetLayer?._maskEditRevision ?? 0) === maskTargetRevision) {
      manager.persistPaintMaskDocument?.(g, maskTargetLayer, data, maskTargetRevision);
    }
    maskTargetLayer = g.layers.find((layer) => String(layer.id) === maskTargetSelect.value) ?? g.layers[0];
    maskTargetRevision = maskTargetLayer?._maskEditRevision ?? 0;
    maskPaintData = copyPaintData(maskTargetLayer?.maskPaintData ?? emptyPaintData()); maskPaintData.canvasWidth = width; maskPaintData.canvasHeight = height;
    if (maskMode) { data = copyPaintData(maskPaintData); selectedId = null; resetActiveHistory(); }
    loadMaskTarget(); draw();
  });
  loadMaskTarget();

  function setTool(next) {
    if (draft && tool === 'pen') finishPath();
    tool = next;
    for (const [id, btn] of Object.entries(toolButtons)) {
      btn.classList.toggle('is-active', id === tool);
      btn.setAttribute('aria-pressed', String(id === tool));
    }
    canvas.style.cursor = tool === 'select' ? 'default' : tool === 'text' ? 'text' : 'none';
    status.textContent = `${tool[0].toUpperCase()}${tool.slice(1)} tool selected.`;
    draw();
  }

  function syncZoom() {
    const cssW = Math.round(width * zoom), cssH = Math.round(height * zoom);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.style.left = `${Math.round(panX)}px`;
    canvas.style.top = `${Math.round(panY)}px`;
    zoomValue.textContent = `${Math.round(zoom * 100)}%`;
    zoomRange.value = String(Math.round(zoom * 100));
  }
  function setZoom(nextZoom, clientX = null, clientY = null) {
    const rect = canvasHolder.getBoundingClientRect();
    const anchorX = clientX == null ? rect.width / 2 : clientX - rect.left;
    const anchorY = clientY == null ? rect.height / 2 : clientY - rect.top;
    const worldX = (anchorX - panX) / zoom;
    const worldY = (anchorY - panY) / zoom;
    zoom = clamp(nextZoom, 0.1, 4);
    panX = anchorX - worldX * zoom;
    panY = anchorY - worldY * zoom;
    syncZoom();
  }
  function fitCanvasInHolder() {
    const rect = canvasHolder.getBoundingClientRect();
    const availableW = Math.max(120, rect.width - 32);
    const availableH = Math.max(120, rect.height - 32);
    zoom = clamp(Math.min(availableW / width, availableH / height, 1), 0.1, 4);
    panX = Math.max(0, (rect.width - width * zoom) / 2);
    panY = Math.max(0, (rect.height - height * zoom) / 2);
    syncZoom();
  }

  function pushHistory() {
    undoStack.splice(undoIndex + 1);
    undoStack.push(copyPaintData(data));
    if (undoStack.length > 60) undoStack.shift();
    undoIndex = undoStack.length - 1;
    syncHistoryButtons();
  }
  function syncHistoryButtons() {
    undoBtn.disabled = undoIndex <= 0;
    redoBtn.disabled = undoIndex >= undoStack.length - 1;
  }
  function commit({ history = true } = {}) {
    data = normalizePaintData(data);
    if (history) pushHistory();
    if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); }
    else persistCurrentTarget(true);
    renderLayers();
  }
  function undo() {
    if (undoIndex <= 0) return;
    undoIndex--;
    data = copyPaintData(undoStack[undoIndex]);
    selectedId = null;
    if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); }
    else persistCurrentTarget(true);
    syncHistoryButtons(); renderLayers();
  }
  function redo() {
    if (undoIndex >= undoStack.length - 1) return;
    undoIndex++;
    data = copyPaintData(undoStack[undoIndex]);
    selectedId = null;
    if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); }
    else persistCurrentTarget(true);
    syncHistoryButtons(); renderLayers();
  }
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);

  function requestTextureTarget(target) {
    if (maskMode) { status.textContent = 'Exit Draw Mask before editing the original or replacement texture.'; return; }
    if (target === 'base' && !g.map?.image) { status.textContent = 'This material does not have an original image texture to edit.'; return; }
    if (target === 'replace' && !g.replace?.texture?.image) { status.textContent = 'Add a replacement texture before editing it.'; return; }
    if (paintTarget === target) return;
    if (surfaceState.enabled) setSurfaceMode(false);
    if (draft?.type === 'path' && draft.points?.length >= 2) finishPath();
    else draft = null;
    persistCurrentTarget(false);
    paintTarget = target;
    manager.setPaintPreviewTarget?.(g, target);
    setDocumentForTarget(target, resizeDocument(documentForTarget(target), width, height));
    data = copyPaintData(documentForTarget(target));
    selectedId = null; draft = null; gesture = null;
    resetActiveHistory();
    status.textContent = target === 'base'
      ? `Editing original texture: ${g.label}. Unlock the Original Texture source layer to draw.`
      : target === 'replace'
        ? (g.replace?.animated ? 'Editing current replacement frame. This painted replacement is static; use a UV Effect to preserve animation.' : `Editing replacement texture: ${g.replace?.name || g.label}.`)
        : 'Editing Texture Paint overlay.';
    renderProperties(); renderLayers(); draw();
  }

  function renderLayers() {
    if (clearMaskArtBtn) clearMaskArtBtn.disabled = !maskMode || !hasPaint(data);
    const selected = activeLayer(data);
    selectedLayerId = selected.id;
    layerNameInput.value = selected.name;
    const vectorRows = [...data.layers].reverse().map((layer) => {
      const row = h('div', { class: `ve-layer${layer.id === selectedLayerId ? ' is-active' : ''}` });
      const select = h('button', { type: 'button', class: 've-layer-select', title: `Select ${layer.name}` },
        h('span', { class: 've-layer-name' }, layer.name),
        h('small', {}, `${layer.objects.length + layer.strokes.length}`));
      select.addEventListener('click', () => {
        data.activeLayerId = layer.id; selectedId = null; renderProperties(); renderLayers();
      });
      select.addEventListener('dblclick', () => {
        const next = prompt('Layer name', layer.name);
        if (next?.trim()) { layer.name = next.trim().slice(0, 60); commit(); }
      });
      const vis = h('button', { type: 'button', class: 've-layer-vis', title: layer.visible ? 'Hide layer' : 'Show layer', 'aria-label': layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}` }, layer.visible ? '◉ Hide' : '○ Show');
      vis.addEventListener('click', () => { layer.visible = !layer.visible; commit(); });
      const lock = h('button', { type: 'button', class: 've-layer-lock', title: layer.locked ? 'Unlock layer' : 'Lock layer', 'aria-label': layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}` }, layer.locked ? '🔒' : '◇');
      lock.addEventListener('click', () => { layer.locked = !layer.locked; commit(); });
      row.append(select, vis, lock);
      return row;
    });
    const sourceRows = [];
    if (!maskMode) {
      const overlayRow = h('div', { class: `ve-layer ve-source-layer${paintTarget === 'overlay' ? ' is-active' : ''}` });
      const overlaySelect = h('button', { type: 'button', class: 've-layer-select', title: 'Edit the transparent Texture Paint overlay' },
        h('span', { class: 've-layer-name' }, 'Paint Overlay'), h('small', {}, 'editable'));
      overlaySelect.addEventListener('click', () => requestTextureTarget('overlay'));
      overlayRow.append(overlaySelect);
      sourceRows.push(overlayRow);
      const addSourceRow = (target, label, available) => {
        if (!available) return;
        const locked = target === 'base' ? g.basePaintLocked !== false : g.replacePaintLocked !== false;
        const selected = paintTarget === target;
        const row = h('div', { class: `ve-layer ve-source-layer${selected ? ' is-active' : ''}` });
        const select = h('button', { type: 'button', class: 've-layer-select', title: `Edit ${label}` },
          h('span', { class: 've-layer-name' }, label),
          h('small', {}, locked ? 'source · locked' : 'source · editable'));
        select.addEventListener('click', () => requestTextureTarget(target));
        const lock = h('button', { type: 'button', class: 've-layer-lock', title: locked ? `Unlock ${label} for painting` : `Lock ${label}`, 'aria-label': locked ? `Unlock ${label}` : `Lock ${label}` }, locked ? '🔒' : '◇');
        lock.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (target === 'replace' && g.replace?.animated && !g.replacePaintBaseMedia && locked) {
            const accepted = window.confirm('This replacement is animated. Editing it will capture the current frame and make the painted result static. To preserve animation, use Follow UV instead. Continue?');
            if (!accepted) return;
          }
          lock.disabled = true;
          Promise.resolve().then(() => manager.setSourcePaintLocked?.(g, target, !locked)).then(() => {
            status.textContent = locked ? `${label} unlocked. Select it to draw directly on this texture.` : `${label} locked.`;
            renderLayers();
            draw();
          }).catch((err) => {
            lock.disabled = false;
            status.textContent = err?.message || `Could not unlock ${label}.`;
          });
        });
        row.append(select, lock);
        sourceRows.push(row);
      };
      addSourceRow('base', 'Original Texture', !!g.map?.image);
      addSourceRow('replace', `Replacement Texture${g.replace?.animated ? ' · animated' : ''}`, !!g.replace?.texture?.image);
    }
    layersList.replaceChildren(...vectorRows, ...sourceRows);
    const canDelete = data.layers.length > 1;
    removeLayerBtn.disabled = !canDelete;
    addLayerBtn.disabled = data.layers.length >= 40 || (!maskMode && sourceIsLocked());
    addImageLayerBtn.disabled = !maskMode && sourceIsLocked();
    addImageQuickBtn.disabled = !maskMode && sourceIsLocked();
    moveLayerUpBtn.disabled = data.layers.indexOf(selected) === data.layers.length - 1;
    moveLayerDownBtn.disabled = data.layers.indexOf(selected) === 0;
    draw();
  }
  addLayerBtn.addEventListener('click', () => {
    if (!maskMode && sourceIsLocked()) { status.textContent = 'Unlock the selected source texture before adding paint to it.'; return; }
    const id = data.nextLayerId++;
    data.layers.push({ id, name: `Paint Layer ${data.layers.length + 1}`, visible: true, locked: false, objects: [], strokes: [] });
    data.activeLayerId = id; commit();
  });
  addImageLayerBtn.addEventListener('click', () => imageLayerInput.click());
  addImageQuickBtn.addEventListener('click', () => imageLayerInput.click());
  finishPathBtn.addEventListener('click', () => finishPath());
  imageLayerInput.addEventListener('change', async () => {
    const file = imageLayerInput.files?.[0];
    imageLayerInput.value = '';
    if (!file) return;
    if (!maskMode && sourceIsLocked()) { status.textContent = 'Unlock the selected source texture before adding an image layer.'; return; }
    if (!file.type.startsWith('image/')) { toast('Choose an image file for an image layer.'); return; }
    try {
      const src = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('Could not read the image.')); reader.readAsDataURL(file); });
      const image = new Image(); image.src = src; await image.decode();
      const scale = Math.min((width * 0.8) / image.naturalWidth, (height * 0.8) / image.naturalHeight, 1);
      const w = Math.max(1, image.naturalWidth * scale), hgt = Math.max(1, image.naturalHeight * scale);
      const id = data.nextLayerId++;
      const layer = { id, name: file.name.replace(/\.[^.]+$/, '').slice(0, 60) || `Image ${id}`, visible: true, locked: false, objects: [{ id: newId(), type: 'image', src, x: (width - w) / 2, y: (height - hgt) / 2, w, h: hgt, opacity: 1, rotation: 0 }], strokes: [] };
      data.layers.push(layer); data.activeLayerId = id; selectedId = layer.objects[0].id; commit(); renderProperties();
      toast(`Image layer added: ${file.name}`);
    } catch (err) { toast(err.message || 'Could not add that image.'); }
  });
  removeLayerBtn.addEventListener('click', () => {
    if (data.layers.length <= 1) return;
    data.layers = data.layers.filter((layer) => layer.id !== data.activeLayerId);
    data.activeLayerId = data.layers.at(-1).id; selectedId = null; commit();
  });
  moveLayerUpBtn.addEventListener('click', () => moveLayer(1));
  moveLayerDownBtn.addEventListener('click', () => moveLayer(-1));
  function moveLayer(delta) {
    const i = data.layers.findIndex((layer) => layer.id === data.activeLayerId), j = i + delta;
    if (j < 0 || j >= data.layers.length) return;
    [data.layers[i], data.layers[j]] = [data.layers[j], data.layers[i]]; commit();
  }

  function updateSelected(patch, options = {}) {
    const layer = activeLayer(data);
    const obj = layer.objects.find((x) => x.id === selectedId);
    if (!obj) return;
    Object.assign(obj, patch);
    commit({ history: options.history !== false });
  }
  function recordPropertyEdit() {
    const snapshot = copyPaintData(data);
    const current = undoStack[undoIndex];
    if (JSON.stringify(snapshot) !== JSON.stringify(current)) { pushHistory(); if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); } else persistCurrentTarget(true); draw(); }
  }
  function deleteSelected() {
    const layer = activeLayer(data);
    const before = layer.objects.length;
    layer.objects = layer.objects.filter((obj) => obj.id !== selectedId);
    if (before !== layer.objects.length) { selectedId = null; commit(); }
  }
  function currentStyle() {
    return { fill: fillEnabled ? fillColor : 'transparent', stroke: strokeEnabled ? strokeColor : 'transparent', strokeWidth, opacity };
  }
  function newId() { return data.nextId++; }
  function coord(ev) {
    const rect = canvas.getBoundingClientRect();
    return { x: clamp((ev.clientX - rect.left) / rect.width * width, 0, width), y: clamp((ev.clientY - rect.top) / rect.height * height, 0, height) };
  }
  function drawTextureStack(ctx) {
    const source = sourceForTarget();
    if (source) { try { ctx.drawImage(source, 0, 0, width, height); } catch (err) { console.warn('[vector editor] base texture preview unavailable:', err); } }
    else { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height); }
    for (const effect of g.layers ?? []) {
      if (!effect.on || effect.mode !== 'uv') continue;
      const image = effect.layer?.texture?.image;
      if (!image) continue;
      const layerCanvas = document.createElement('canvas'); layerCanvas.width = width; layerCanvas.height = height;
      const layerCtx = layerCanvas.getContext('2d');
      try { layerCtx.drawImage(image, 0, 0, width, height); } catch { continue; }
      const maskImage = effect.maskPaintTexture?.image ?? effect.mask?.texture?.image;
      if (maskImage) {
        try {
          const maskCanvasPreview = document.createElement('canvas'); maskCanvasPreview.width = width; maskCanvasPreview.height = height;
          const maskCtx = maskCanvasPreview.getContext('2d'); maskCtx.drawImage(maskImage, 0, 0, width, height);
          const pixels = layerCtx.getImageData(0, 0, width, height);
          const maskPixels = maskCtx.getImageData(0, 0, width, height).data;
          const toLinear = (v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
          for (let i = 0; i < pixels.data.length; i += 4) {
            const luminance = (0.2126 * toLinear(maskPixels[i] / 255) + 0.7152 * toLinear(maskPixels[i + 1] / 255) + 0.0722 * toLinear(maskPixels[i + 2] / 255)) * (maskPixels[i + 3] / 255);
            pixels.data[i + 3] = Math.round(pixels.data[i + 3] * luminance);
          }
          layerCtx.putImageData(pixels, 0, 0);
        } catch (err) { console.warn('[vector editor] effect mask preview unavailable:', err); }
      }
      ctx.save(); ctx.globalAlpha = Number(effect.opacity ?? 1); ctx.drawImage(layerCanvas, 0, 0); ctx.restore();
    }
  }
  function draw() {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#f1f1f1'; ctx.fillRect(0, 0, width, height);
    if (maskMode) {
      const source = sourceForTarget();
      if (source) { try { ctx.globalAlpha = 0.22; ctx.drawImage(source, 0, 0, width, height); ctx.globalAlpha = 1; } catch {} }
      ctx.drawImage(maskCanvas, 0, 0, width, height);
      if (showGuide) { try { ctx.save(); ctx.globalAlpha = 0.9; ctx.drawImage(uvGuideCanvas(g).canvas, 0, 0, width, height); ctx.restore(); } catch (err) { console.warn('[vector editor] UV guide unavailable:', err); } }
      ctx.fillStyle = 'rgba(10,18,28,.45)'; ctx.fillRect(0, 0, width, 42);
      ctx.fillStyle = '#fff'; ctx.font = `${Math.max(18, width / 80)}px system-ui`; ctx.fillText('MASK · WHITE REVEALS / BLACK HIDES', 16, 28);
      if (draft) drawDraft(ctx);
      const maskSelected = activeLayer(data).objects.find((x) => x.id === selectedId);
      if (maskSelected) drawSelection(ctx, maskSelected);
    } else {
      const source = sourceForTarget();
      if (showTextureStack) drawTextureStack(ctx);
      else if (source) { try { ctx.drawImage(source, 0, 0, width, height); } catch (err) { console.warn('[vector editor] texture preview unavailable:', err); } }
      else { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, width, height); }
      // The editor displays the existing always-on-top paint overlay while
      // editing a source image, matching the live avatar material preview.
      if (paintTarget !== 'overlay' && !maskMode && g.paintVisible !== false && g.paintCanvas) {
        try { ctx.drawImage(g.paintCanvas, 0, 0, width, height); } catch {}
      }
      if (showGuide) {
        try { const guide = uvGuideCanvas(g).canvas; ctx.drawImage(guide, 0, 0, width, height); } catch (err) { console.warn('[vector editor] UV guide unavailable:', err); }
      }
      ctx.drawImage(renderArtwork(data, width, height), 0, 0);
      if (draft) drawDraft(ctx);
      const obj = activeLayer(data).objects.find((x) => x.id === selectedId);
      if (obj) drawSelection(ctx, obj);
    }
    if (cursorPos && (tool === 'brush' || tool === 'eraser')) {
      ctx.save(); ctx.beginPath(); ctx.arc(cursorPos.x, cursorPos.y, Math.max(0.5, brushWidth / 2), 0, Math.PI * 2);
      ctx.strokeStyle = maskMode ? '#f6e85c' : (tool === 'eraser' ? '#ff6969' : '#ffffff');
      ctx.lineWidth = Math.max(2, width / 1200); ctx.setLineDash([7, 4]); ctx.stroke(); ctx.restore();
    }
  }
  function drawDraft(ctx) {
    ctx.save(); ctx.strokeStyle = tool === 'eraser' ? '#ff6b6b' : '#2d8cff'; ctx.fillStyle = 'rgba(45,140,255,.12)'; ctx.lineWidth = Math.max(1, Number(draft.strokeWidth || width / 1200)); ctx.setLineDash([8, 5]);
    if (draft.type === 'path') {
      const pts = [...draft.points];
      if (draft.cursor) pts.push({ x: draft.cursor.x, y: draft.cursor.y, in: draft.cursor, out: draft.cursor });
      if (pts.length) {
        ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1].out ?? pts[i - 1], b = pts[i].in ?? pts[i];
          ctx.bezierCurveTo(a.x, a.y, b.x, b.y, pts[i].x, pts[i].y);
        }
        ctx.stroke();
        for (const p of draft.points) { ctx.setLineDash([]); ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(4, width / 350), 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill(); ctx.stroke(); ctx.setLineDash([8, 5]); }
      }
    } else if (draft.type === 'rect') {
      ctx.strokeRect(draft.x, draft.y, draft.w, draft.h);
    } else if (draft.type === 'ellipse') {
      ctx.beginPath(); ctx.ellipse(draft.x + draft.w / 2, draft.y + draft.h / 2, Math.abs(draft.w / 2), Math.abs(draft.h / 2), 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }
  function drawSelection(ctx, obj) {
    const b = boundsOf(obj);
    ctx.save(); ctx.strokeStyle = '#2d8cff'; ctx.fillStyle = '#fff'; ctx.lineWidth = Math.max(2, width / 1800); ctx.setLineDash([10, 6]);
    ctx.strokeRect(b.x, b.y, b.w, b.h); ctx.setLineDash([]);
    const size = Math.max(8, width / 300);
    for (const [x, y] of [[b.x,b.y],[b.x+b.w,b.y],[b.x,b.y+b.h],[b.x+b.w,b.y+b.h]]) { ctx.fillRect(x-size/2,y-size/2,size,size); ctx.strokeRect(x-size/2,y-size/2,size,size); }
    if (obj.type === 'path') {
      for (const p of obj.points) {
        ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(5, width / 500), 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill(); ctx.stroke();
        for (const k of ['in', 'out']) if (p[k] && (p[k].x !== p.x || p[k].y !== p.y)) {
          ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p[k].x, p[k].y); ctx.stroke();
          ctx.beginPath(); ctx.arc(p[k].x, p[k].y, Math.max(4, width / 700), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  function hitObject(point) {
    const layer = activeLayer(data);
    for (let i = layer.objects.length - 1; i >= 0; i--) {
      const obj = layer.objects[i];
      const b = boundsOf(obj), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      const copies = [{ mirrorX: false, mirrorY: false, dx: 0, dy: 0 }];
      if (obj.mirrorX) copies.push({ mirrorX: true, mirrorY: false, dx: width - 2 * cx, dy: 0 });
      if (obj.mirrorY) copies.push({ mirrorX: false, mirrorY: true, dx: 0, dy: height - 2 * cy });
      if (obj.mirrorX && obj.mirrorY) copies.push({ mirrorX: true, mirrorY: true, dx: width - 2 * cx, dy: height - 2 * cy });
      for (const copy of copies) {
        if (pointIn({ x: point.x - copy.dx, y: point.y - copy.dy }, b, Math.max(8, width / 200))) return { obj, ...copy };
      }
    }
    return null;
  }
  function pointHandle(point, obj) {
    if (obj.type !== 'path') return null;
    const radius = Math.max(10, width / 180);
    for (let i = 0; i < obj.points.length; i++) {
      const p = obj.points[i];
      for (const k of ['in', 'out']) if (p[k] && Math.hypot(p[k].x - p.x, p[k].y - p.y) > 2 && Math.hypot(point.x - p[k].x, point.y - p[k].y) < radius) return { kind: 'handle', index: i, key: k };
      if (Math.hypot(point.x - p.x, point.y - p.y) < radius) return { kind: 'anchor', index: i };
    }
    return null;
  }
  function pointerDown(ev) {
    if (ev.button !== 0) return;
    canvas.setPointerCapture(ev.pointerId);
    const p = coord(ev), layer = activeLayer(data);
    cursorPos = p;
    if (maskMode && !maskTargetLayer) { status.textContent = 'Add a texture-effect layer before drawing a mask.'; return; }
    if (maskMode && (maskTargetLayer?._maskEditRevision ?? 0) !== maskTargetRevision) { status.textContent = 'The source mask changed. Close and reopen Draw Mask before editing it.'; return; }
    if (!maskMode && sourceIsLocked()) { status.textContent = 'The selected source texture is locked. Unlock it in the layer list first.'; return; }
    if (layer.locked) { status.textContent = 'This layer is locked. Unlock it in the layer list first.'; return; }
    if (tool === 'brush' || tool === 'eraser') {
      const stroke = { id: newId(), points: [p], color: brushColor, width: brushWidth, opacity, erase: tool === 'eraser', mirrorX, mirrorY };
      layer.strokes.push(stroke); gesture = { kind: 'stroke', stroke }; if (maskMode) refreshMaskOutput(false); draw(); return;
    }
    if (tool === 'pen') {
      if (!draft) draft = { type: 'path', points: [], ...currentStyle(), mirrorX, mirrorY };
      if (draft.points.length > 2 && Math.hypot(p.x - draft.points[0].x, p.y - draft.points[0].y) < Math.max(12, width / 160)) {
        draft.closed = true; finishPath(); return;
      }
      draft.cursor = null;
      const anchor = { x: p.x, y: p.y, in: { x: p.x, y: p.y }, out: { x: p.x, y: p.y } };
      draft.points.push(anchor); finishPathBtn.disabled = draft.points.length < 2; gesture = { kind: 'pen-handle', anchor, start: p, moved: false }; if (maskMode) refreshMaskOutput(false, true); draw(); return;
    }
    if (tool === 'rect' || tool === 'ellipse') {
      draft = { type: tool, x: p.x, y: p.y, w: 0, h: 0, ...currentStyle(), mirrorX, mirrorY };
      gesture = { kind: 'shape', start: p }; draw(); return;
    }
    if (tool === 'text') {
      const text = prompt('Text to place on the texture');
      if (text) { layer.objects.push({ id: newId(), type: 'text', x: p.x, y: p.y, text, fontSize: Math.max(18, Math.round(width / 32)), fontFamily: 'sans-serif', fill: fillColor, stroke: 'transparent', strokeWidth, opacity, mirrorX, mirrorY }); selectedId = layer.objects.at(-1).id; commit(); renderProperties(); }
      return;
    }
    const selected = layer.objects.find((obj) => obj.id === selectedId);
    if (selected) {
      const handle = pointHandle(p, selected);
      if (handle) { gesture = { kind: 'point', handle, last: p }; return; }
      const b = boundsOf(selected), corner = Math.max(12, width / 140);
      const corners = [{ x:b.x,y:b.y, sx:-1,sy:-1 },{ x:b.x+b.w,y:b.y,sx:1,sy:-1 },{ x:b.x,y:b.y+b.h,sx:-1,sy:1 },{ x:b.x+b.w,y:b.y+b.h,sx:1,sy:1 }];
      const grip = corners.find((c) => Math.hypot(c.x-p.x,c.y-p.y) < corner);
      if (grip) { gesture = { kind:'resize', start:p, startBounds:b, original:clone(selected), grip }; return; }
    }
    const hit = hitObject(p);
    const obj = hit?.obj;
    selectedId = obj?.id ?? null;
    if (obj) gesture = { kind: 'move', last: p, mirrorX: hit.mirrorX, mirrorY: hit.mirrorY };
    renderProperties(); renderLayers();
  }
  function pointerMove(ev) {
    if (!gesture) {
      cursorPos = coord(ev);
      if (draft?.type === 'path') draft.cursor = cursorPos;
      draw();
      return;
    }
    const p = coord(ev), layer = activeLayer(data);
    cursorPos = p;
    if (gesture.kind === 'stroke') {
      const pts = gesture.stroke.points, last = pts.at(-1);
      if (Math.hypot(p.x - last.x, p.y - last.y) > Math.max(1.5, brushWidth / 8)) pts.push(p);
      if (maskMode) refreshMaskOutput(false);
      draw();
    } else if (gesture.kind === 'pen-handle') {
      draft.cursor = null;
      if (Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > 2) {
        gesture.moved = true;
        const dx = p.x - gesture.anchor.x, dy = p.y - gesture.anchor.y;
        gesture.anchor.out = { x: p.x, y: p.y };
        gesture.anchor.in = { x: gesture.anchor.x - dx, y: gesture.anchor.y - dy };
      }
      if (maskMode) refreshMaskOutput(false, true);
      draw();
    } else if (gesture.kind === 'shape') {
      draft.w = p.x - gesture.start.x; draft.h = p.y - gesture.start.y; if (maskMode) refreshMaskOutput(false, true); draw();
    } else if (gesture.kind === 'move') {
      const obj = layer.objects.find((x) => x.id === selectedId); if (!obj) return;
      const dx = (p.x - gesture.last.x) * (gesture.mirrorX ? -1 : 1);
      const dy = (p.y - gesture.last.y) * (gesture.mirrorY ? -1 : 1);
      moveObject(obj, dx, dy); gesture.last = p; if (maskMode) refreshMaskOutput(false); draw();
    } else if (gesture.kind === 'point') {
      const obj = layer.objects.find((x) => x.id === selectedId); if (!obj) return;
      const pt = obj.points[gesture.handle.index], dx = p.x - gesture.last.x, dy = p.y - gesture.last.y;
      if (gesture.handle.kind === 'anchor') {
        pt.x += dx; pt.y += dy;
        for (const k of ['in','out']) if (pt[k]) { pt[k].x += dx; pt[k].y += dy; }
      } else { pt[gesture.handle.key] = { x: p.x, y: p.y }; }
      gesture.last = p; if (maskMode) refreshMaskOutput(false); draw();
    } else if (gesture.kind === 'resize') {
      const obj = layer.objects.find((x) => x.id === selectedId); if (!obj) return;
      const b = gesture.startBounds, g0 = gesture.grip;
      const nx = g0.sx < 0 ? p.x : b.x, ny = g0.sy < 0 ? p.y : b.y;
      const nw = Math.max(2, g0.sx < 0 ? b.x+b.w-p.x : p.x-b.x), nh = Math.max(2, g0.sy < 0 ? b.y+b.h-p.y : p.y-b.y);
      const scaled = clone(gesture.original); scaleObject(scaled, b, { x:nx, y:ny, w:nw, h:nh }); Object.assign(obj, scaled); if (maskMode) refreshMaskOutput(false); draw();
    }
  }
  function pointerUp() {
    if (!gesture) return;
    const kind = gesture.kind;
    gesture = null;
    if (kind === 'pen-handle') { if (draft) draft.cursor = null; draw(); return; }
    if (kind === 'shape' && draft) {
      const obj = { id:newId(), ...draft };
      delete obj.cursor;
      if (obj.w < 0) { obj.x += obj.w; obj.w = -obj.w; }
      if (obj.h < 0) { obj.y += obj.h; obj.h = -obj.h; }
      if (Math.abs(obj.w) > 2 && Math.abs(obj.h) > 2) { activeLayer(data).objects.push(obj); selectedId = obj.id; }
      draft = null; commit(); renderProperties(); return;
    }
    if (kind === 'stroke' || kind === 'move' || kind === 'point' || kind === 'resize') commit();
  }
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointercancel', pointerUp);

  let panGesture = null;
  canvasHolder.addEventListener('contextmenu', (ev) => ev.preventDefault());
  canvasHolder.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 2) return;
    ev.preventDefault();
    panGesture = { pointerId: ev.pointerId, x: ev.clientX, y: ev.clientY, panX, panY };
    canvasHolder.setPointerCapture(ev.pointerId);
    canvasHolder.classList.add('is-panning');
  });
  canvasHolder.addEventListener('pointermove', (ev) => {
    if (!panGesture || panGesture.pointerId !== ev.pointerId) return;
    panX = panGesture.panX + (ev.clientX - panGesture.x);
    panY = panGesture.panY + (ev.clientY - panGesture.y);
    syncZoom();
  });
  const endPan = (ev) => {
    if (!panGesture || (ev?.pointerId != null && panGesture.pointerId !== ev.pointerId)) return;
    panGesture = null; canvasHolder.classList.remove('is-panning');
  };
  canvasHolder.addEventListener('pointerup', endPan);
  canvasHolder.addEventListener('pointercancel', endPan);
  canvasHolder.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    setZoom(zoom * Math.exp(-ev.deltaY * 0.0015), ev.clientX, ev.clientY);
  }, { passive: false });
  canvas.addEventListener('pointerleave', () => { if (!gesture) { cursorPos = null; draw(); } });
  canvas.addEventListener('dblclick', (ev) => { ev.preventDefault(); if (tool === 'pen' && draft) finishPath(); });

  function finishPath() {
    if (!draft || draft.type !== 'path') return;
    const obj = { id: newId(), ...draft };
    delete obj.cursor;
    // In mask mode, finishing a 3+ point Pen path closes it so its fill becomes a solid mask region.
    if (maskMode && fillEnabled && obj.points.length >= 3) obj.closed = true;
    if (obj.points.length >= 2) { activeLayer(data).objects.push(obj); selectedId = obj.id; commit(); }
    draft = null; gesture = null; finishPathBtn.disabled = true; renderProperties(); draw();
  }
  function renderProperties() {
    const obj = activeLayer(data).objects.find((x) => x.id === selectedId);
    deleteObjectBtn.disabled = !obj;
    rotateInput.disabled = !obj;
    if (obj) {
      fillCheck.checked = obj.fill !== 'transparent';
      strokeCheck.checked = obj.stroke !== 'transparent';
      fillEnabled = obj.fill !== 'transparent'; strokeEnabled = obj.stroke !== 'transparent';
      fillCheck.checked = fillEnabled; strokeCheck.checked = strokeEnabled;
      if (/^#[0-9a-f]{6}$/i.test(obj.fill || '')) { fillInput.value = obj.fill; fillColor = obj.fill; }
      if (/^#[0-9a-f]{6}$/i.test(obj.stroke || '')) { strokeInput.value = obj.stroke; strokeColor = obj.stroke; }
      strokeWidth = Number(obj.strokeWidth || 2);
      widthInput.value = String(strokeWidth); widthNumber.value = String(strokeWidth);
      opacity = Number(obj.opacity ?? 1);
      opacityInput.value = String(Math.round(opacity * 100));
      rotateInput.value = String(obj.rotation || 0);
    }
  }

  function currentImageCanvas(includeArt = true) {
    const result = document.createElement('canvas'); result.width = width; result.height = height;
    const ctx = result.getContext('2d');
    const source = sourceForTarget();
    if (source) ctx.drawImage(source, 0, 0, width, height); else { ctx.fillStyle = '#fff'; ctx.fillRect(0,0,width,height); }
    if (includeArt) ctx.drawImage(renderArtwork(data, width, height), 0, 0);
    return result;
  }
  function canvasBlob(target) {
    return new Promise((resolve, reject) => target.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Could not create the PNG. The source texture may not allow export.')), 'image/png'));
  }
  exportPngBtn.addEventListener('click', async () => {
    try { saveBlob(await canvasBlob(currentImageCanvas(true)), `${g.label.replace(/[^\w.-]+/g, '_')}-painted.png`); toast('Painted texture PNG exported.'); }
    catch (err) { toast(err.message || 'PNG export failed.', 6000); }
  });
  exportOverlayBtn.addEventListener('click', async () => {
    try { saveBlob(await canvasBlob(renderArtwork(data, width, height)), `${g.label.replace(/[^\w.-]+/g, '_')}-paint-overlay.png`); toast('Transparent paint overlay exported.'); }
    catch (err) { toast(err.message || 'PNG export failed.', 6000); }
  });
  exportSvgBtn.addEventListener('click', () => {
    const svg = artworkSvg(data, width, height);
    saveBlob(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${g.label.replace(/[^\w.-]+/g, '_')}-artwork.svg`);
    toast('Editable SVG artwork exported.');
  });

  function onKeyDown(ev) {
    const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(ev.target?.tagName);
    if (typing && !(ev.ctrlKey || ev.metaKey)) return;
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      if (draft?.type === 'path') { draft = null; finishPathBtn.disabled = true; draw(); } else close();
    }
    else if (ev.key === 'Enter' && draft?.type === 'path') finishPath();
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'z') { ev.preventDefault(); ev.stopPropagation(); ev.shiftKey ? redo() : undo(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'y') { ev.preventDefault(); ev.stopPropagation(); redo(); }
    else if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedId) { ev.preventDefault(); deleteSelected(); }
    else if (ev.key === 'v') setTool('select');
    else if (ev.key === 'p') setTool('pen');
    else if (ev.key === 'b') setTool('brush');
    else if (ev.key === 'e') setTool('eraser');
  }
  window.addEventListener('keydown', onKeyDown, true);

  if (maskMode) { maskBtn.classList.add('is-active'); maskBtn.textContent = 'Exit Mask'; }
  syncZoom(); renderLayers(); renderProperties(); syncHistoryButtons(); draw();
  requestAnimationFrame(fitCanvasInHolder);
  overlay.addEventListener('pointerdown', (ev) => { if (ev.target === overlay) close(); });
  return { close };
}
