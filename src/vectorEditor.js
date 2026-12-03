import { artworkSvg, clearArtworkCache, copyPaintData, drawBrushPath, emptyPaintData, hasPaint, imageSize, normalizePaintData, renderArtwork, renderMaskBase } from './vectorPaint.js';
import { saveBlob, uvGuideCanvas } from './paintKit.js';
import { addKritaBrushFiles, BUILTIN_BRUSHES, ensureStarterKritaBrushes, loadKritaBrushLibrary, removeKritaBrush } from './kritaBrushes.js';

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
    if (next.symmetry) { if (Number.isFinite(next.symmetry.x)) next.symmetry.x *= sx; if (Number.isFinite(next.symmetry.y)) next.symmetry.y *= sy; }
    for (const layer of next.layers) {
      for (const obj of layer.objects ?? []) {
        if (obj.type === 'path') {
          for (const point of obj.points ?? []) {
            point.x *= sx; point.y *= sy;
            for (const key of ['in', 'out']) if (point[key]) { point[key].x *= sx; point[key].y *= sy; }
          }
          if (obj.brush) obj.brush.size = Math.max(1, Number(obj.brush.size || 18) * sw);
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
  const pad = Math.max(6, Number(obj.strokeWidth || 0) / 2, obj.brush ? Number(obj.brush.size || 18) / 2 : 0);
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
    if (obj.brush) obj.brush.size = Math.max(1, Number(obj.brush.size || 18) * Math.sqrt(Math.abs(sx * sy)));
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
export function openVectorEditor({ group, manager, toast = () => {}, previewCanvas = null, resizePreview = () => {}, texturesPanel = null, onClose = () => {}, onSwitchTexture = () => {}, getCameraState = () => false, onToggleCamera = async () => {}, onResetPosition = () => {}, onTPose = () => {}, getAnimationsPaused = () => false, onToggleAnimations = () => {}, onSurfacePaintModeChange = () => {}, surfaceRaycast = null, surfaceProject = null, surfaceAnchorFromUv = null, onSurfacePreviewStart = () => {}, onSurfacePreview = () => {}, onSurfacePreviewEnd = () => {}, startInMaskMode = false, maskTargetLayer: initialMaskTargetLayer = null }) {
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
  let symmetryX = clamp(Number(data.symmetry?.x ?? width / 2), 0, width);
  let symmetryY = clamp(Number(data.symmetry?.y ?? height / 2), 0, height);
  let symmetryDrag = null;
  let surfacePaintMode = false;
  let surfacePointerId = null;
  let surfaceNeedsNewSegment = false;
  let lastSurfaceSample = null;
  let surfacePointerScreen = null;
  let surfaceOverlayCanvas = null;
  let surfaceOverlayObserver = null;
  let surfaceOverlayFrameId = null;
  let surfacePreviewFrameId = null;
  let surfaceCanvasDrawTimer = null;
  let surfacePreviewPendingDraft = false;
  const surfaceEventCoords = new WeakMap();
  const surfaceAnchorResolutionAttempted = new WeakSet();
  let surfaceMoveFrameId = null;
  let pendingSurfaceMove = null;
  let tool = startInMaskMode ? 'pen' : 'select';
  let selectedId = null;
  let selectedPointIndex = null;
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
  let maskGrayValue = 255;
  let strokeWidth = 10;
  let brushWidth = 18;
  let brushOpacity = 1;
  let brushLibrary = [...BUILTIN_BRUSHES];
  let selectedBrushId = BUILTIN_BRUSHES[0].id;
  let brushRuntime = clone(BUILTIN_BRUSHES[0].runtime);
  let brushPathsEnabled = true;
  let opacity = 1;
  let fillEnabled = !!startInMaskMode;
  let strokeEnabled = true;
  let cursorPos = null;
  let showTextureStack = false;
  let maskBaseCanvas = document.createElement('canvas');
  maskBaseCanvas.width = width; maskBaseCanvas.height = height;
  let maskCanvas = document.createElement('canvas');
  maskCanvas.width = width; maskCanvas.height = height;
  // Low-resolution transient target used only while painting directly on the
  // model. The full-resolution maskCanvas/document remains the saved source.
  let maskPreviewCanvas = document.createElement('canvas');
  let undoStack = [copyPaintData(data)];
  let undoIndex = 0;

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
    if (maskMode) {
      maskPaintData = copyPaintData(data);
      refreshMaskOutput(true);
    } else persistCurrentTarget(true);
    if (surfacePreviewFrameId != null) { cancelAnimationFrame(surfacePreviewFrameId); surfacePreviewFrameId = null; }
    if (surfaceMoveFrameId != null) { cancelAnimationFrame(surfaceMoveFrameId); surfaceMoveFrameId = null; }
    pendingSurfaceMove = null;
    if (surfaceCanvasDrawTimer != null) { clearTimeout(surfaceCanvasDrawTimer); surfaceCanvasDrawTimer = null; }
    stopSurfaceOverlayLoop();
    if (surfacePaintMode) { surfacePaintMode = false; onSurfacePaintModeChange(false); if (previewCanvas) previewCanvas.style.cursor = ''; }
    onSurfacePreviewEnd(g);
    surfaceOverlayObserver?.disconnect(); surfaceOverlayObserver = null;
    surfaceOverlayCanvas?._removeResizeListener?.();
    surfaceOverlayCanvas?.remove(); surfaceOverlayCanvas = null;
    manager.setPaintPreviewTarget?.(g, 'auto');
    if (previewCanvas) {
      previewCanvas.removeEventListener('pointerdown', surfacePointerDown);
      previewCanvas.removeEventListener('pointermove', surfacePointerMove);
      previewCanvas.removeEventListener('pointerup', surfacePointerUp);
      previewCanvas.removeEventListener('pointercancel', surfacePointerUp);
    }
    clearArtworkCache(); // free the cached composites when the editor closes
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('vector-paint-image-ready', onVectorImageReady);
    window.removeEventListener('chameleon-camera-state', syncCameraControls);
    window.removeEventListener('chameleon-animation-state', syncAnimationControls);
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
  const redoBtn = h('button', { type: 'button', title: 'Redo (Ctrl+Y)', disabled: true }, '↷');
  const mirrorXBox = h('input', { type: 'checkbox', checked: false, 'aria-label': 'Mirror left and right across the vertical X symmetry line' });
  const mirrorYBox = h('input', { type: 'checkbox', checked: false, 'aria-label': 'Mirror top and bottom across the horizontal Y symmetry line' });
  mirrorXBox.addEventListener('change', () => { mirrorX = mirrorXBox.checked; status.textContent = mirrorX ? 'X symmetry enabled. Drag the cyan vertical line or edit its coordinate.' : 'X symmetry disabled.'; draw(); });
  mirrorYBox.addEventListener('change', () => { mirrorY = mirrorYBox.checked; status.textContent = mirrorY ? 'Y symmetry enabled. Drag the gold horizontal line or edit its coordinate.' : 'Y symmetry disabled.'; draw(); });
  const symmetryXInput = h('input', { type: 'number', min: '0', max: String(width), step: '1', value: String(Math.round(symmetryX)), 'aria-label': 'Vertical X symmetry line coordinate in texture pixels' });
  const symmetryYInput = h('input', { type: 'number', min: '0', max: String(height), step: '1', value: String(Math.round(symmetryY)), 'aria-label': 'Horizontal Y symmetry line coordinate in texture pixels' });
  const symmetryControls = h('div', { class: 've-symmetry-controls', role: 'group', 'aria-label': 'Symmetry axis positions' },
    h('strong', {}, 'SYMMETRY AXES'),
    h('label', { class: 've-axis-field ve-axis-x' }, h('span', {}, 'X'), symmetryXInput, h('small', {}, 'px')),
    h('label', { class: 've-axis-field ve-axis-y' }, h('span', {}, 'Y'), symmetryYInput, h('small', {}, 'px')),
    h('span', { class: 've-axis-hint' }, 'Drag the cyan vertical or gold horizontal guide on the canvas'));
  const surfacePaintBtn = h('button', { type: 'button', class: 've-surface-paint-toggle', disabled: !previewCanvas || typeof surfaceRaycast !== 'function', 'aria-pressed': 'false', title: 'Draw directly on the 3D avatar; artwork is stored in UV space and remains editable' }, 'Paint on Model');
  surfacePaintBtn.addEventListener('click', () => {
    surfacePaintMode = !surfacePaintMode;
    surfacePaintBtn.classList.toggle('is-active', surfacePaintMode);
    surfacePaintBtn.setAttribute('aria-pressed', String(surfacePaintMode));
    surfacePaintBtn.textContent = surfacePaintMode ? '3D Paint: On' : 'Paint on Model';
    surfacePaintBtn.title = surfacePaintMode ? 'Turn off direct 3D surface painting and return to the UV canvas' : 'Draw directly on the 3D avatar; artwork is stored in UV space and remains editable';
    if (!surfacePaintMode && surfacePointerId != null) { pointerUp(); surfacePointerId = null; surfaceNeedsNewSegment = false; }
    if (surfacePaintMode) startSurfaceOverlayLoop();
    else {
      stopSurfaceOverlayLoop();
      drawSurfaceOverlay(); // clears projected handles/lines from the live-model overlay
      if (!maskMode) persistCurrentTarget(true);
      onSurfacePreviewEnd(g, { keepTexture: false });
    }
    onSurfacePaintModeChange(surfacePaintMode);
    if (previewCanvas) previewCanvas.style.cursor = surfacePaintMode ? 'none' : '';
    status.textContent = surfacePaintMode
      ? '3D surface painting enabled. Draw on the avatar with the selected vector tool or Krita brush; artwork is saved in UV space.'
      : '3D surface painting disabled. Continue drawing on the UV canvas.';
    draw();
  });
  function setSymmetryAxis(axis, value, persist = true) {
    const next = clamp(Number(value), 0, axis === 'x' ? width : height);
    if (!Number.isFinite(next)) return;
    if (axis === 'x') { symmetryX = next; symmetryXInput.value = String(Math.round(next)); }
    else { symmetryY = next; symmetryYInput.value = String(Math.round(next)); }
    data.symmetry = { x: symmetryX, y: symmetryY };
    draw();
    if (!persist) return;
    if (maskMode) {
      maskPaintData = copyPaintData(data);
      if ((maskTargetLayer?._maskEditRevision ?? 0) === maskTargetRevision) manager.persistPaintMaskDocument?.(g, maskTargetLayer, maskPaintData, maskTargetRevision);
    } else persistCurrentTarget(false);
  }
  symmetryXInput.addEventListener('change', () => setSymmetryAxis('x', symmetryXInput.value));
  symmetryYInput.addEventListener('change', () => setSymmetryAxis('y', symmetryYInput.value));
  const syncSymmetryFields = () => {
    symmetryXInput.value = String(Math.round(symmetryX));
    symmetryYInput.value = String(Math.round(symmetryY));
  };
  const syncSymmetryFromData = () => {
    symmetryX = clamp(Number(data.symmetry?.x ?? width / 2), 0, width);
    symmetryY = clamp(Number(data.symmetry?.y ?? height / 2), 0, height);
    data.symmetry = { x: symmetryX, y: symmetryY };
    syncSymmetryFields();
  };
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
  const animationToggleBtn = h('button', { type: 'button', class: 've-animation-toggle', 'aria-pressed': String(!!getAnimationsPaused()) }, getAnimationsPaused() ? 'Resume Animations' : 'Pause Animations');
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
  function syncAnimationControls(event) {
    const paused = typeof event?.detail?.paused === 'boolean' ? event.detail.paused : !!getAnimationsPaused();
    animationToggleBtn.textContent = paused ? 'Resume Animations' : 'Pause Animations';
    animationToggleBtn.classList.toggle('is-active', paused);
    animationToggleBtn.setAttribute('aria-pressed', String(paused));
    animationToggleBtn.title = paused ? 'Resume animated textures and props' : 'Pause animated textures and props at their current frame';
  }
  animationToggleBtn.addEventListener('click', () => {
    const nextPaused = !getAnimationsPaused();
    try {
      onToggleAnimations(nextPaused);
      syncAnimationControls();
    } catch (err) {
      console.error('[texture paint] animation toggle failed:', err);
      toast(`Animation control failed: ${err.message || err}`, 6000);
    }
  });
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
  window.addEventListener('chameleon-animation-state', syncAnimationControls);
  syncAnimationControls();
  const header = h('header', { class: 've-header' }, title, h('div', { class: 've-header-actions' }, animationToggleBtn, cameraToggleBtn, tPoseBtn, resetPositionBtn, h('button', { type: 'button', class: 've-close', 'aria-label': 'Close editor', onclick: close }, '×')));
  const toolbar = h('div', { class: 've-toolbar' }, toolBar,
    h('span', { class: 've-toolbar-sep' }),
    undoBtn, redoBtn, maskBtn, addImageQuickBtn, finishPathBtn, surfacePaintBtn,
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
  const modelPanel = h('section', { class: 've-model-panel' }, h('div', { class: 've-model-head' }, h('strong', {}, 'LIVE 3D MODEL'), h('span', {}, 'Updates as you draw')), modelCanvasWrap);
  const splitHandle = h('div', {
    class: 've-model-splitter', role: 'separator', tabindex: '0',
    'aria-label': 'Resize the 3D model and drawing canvas panels',
    'aria-orientation': 'vertical', 'aria-valuemin': '220', 'aria-valuemax': '900',
    'aria-valuenow': '360', title: 'Drag to resize the 3D model and drawing canvas. Double-click to reset.'
  }, h('span', {}, '⋮'));
  if (previewCanvas) {
    previewCanvas.classList.add('ve-in-preview');
    modelCanvasWrap.append(previewCanvas);
    // Screen-space overlay for 3D Pen anchors/handles and tool previews. It is
    // non-interactive so all pointer input continues to reach the WebGL canvas.
    surfaceOverlayCanvas = h('canvas', { class: 've-surface-overlay', 'aria-hidden': 'true' });
    modelCanvasWrap.append(surfaceOverlayCanvas);
    const resizeSurfaceOverlay = () => {
      if (!surfaceOverlayCanvas) return;
      const rect = modelCanvasWrap.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const hgt = Math.max(1, Math.round(rect.height * dpr));
      if (surfaceOverlayCanvas.width !== w || surfaceOverlayCanvas.height !== hgt) {
        surfaceOverlayCanvas.width = w; surfaceOverlayCanvas.height = hgt;
      }
      surfaceOverlayCanvas.style.width = `${rect.width}px`;
      surfaceOverlayCanvas.style.height = `${rect.height}px`;
      drawSurfaceOverlay();
    };
    if (typeof ResizeObserver !== 'undefined') { surfaceOverlayObserver = new ResizeObserver(resizeSurfaceOverlay); surfaceOverlayObserver.observe(modelCanvasWrap); }
    window.addEventListener('resize', resizeSurfaceOverlay);
    surfaceOverlayCanvas._removeResizeListener = () => window.removeEventListener('resize', resizeSurfaceOverlay);
    requestAnimationFrame(resizeSurfaceOverlay);
    document.body.classList.add('ve-split-mode');
  } else { modelPanel.hidden = true; splitHandle.hidden = true; }

  // Resizable boundary between the live 3D preview and UV drawing canvas.
  // Desktop uses horizontal dragging (X); the narrow-screen stacked layout uses Y.
  let splitDrag = null;
  const isStackedSplit = () => window.matchMedia('(max-width: 560px)').matches;
  const applySplitSize = (size, stacked = isStackedSplit()) => {
    const mainRect = main.getBoundingClientRect();
    const dockWidth = texturesDock.hidden ? 0 : texturesDock.getBoundingClientRect().width;
    const sideWidth = propsPanel.getBoundingClientRect().width || 250;
    const minModel = stacked ? 110 : 220;
    const minStage = stacked ? 170 : 280;
    const available = stacked ? mainRect.height : mainRect.width - dockWidth - sideWidth - splitHandle.offsetWidth;
    const maxModel = Math.max(minModel, available - minStage - 8);
    const next = Math.round(Math.max(minModel, Math.min(maxModel, size)));
    modelPanel.style.flex = `0 0 ${next}px`;
    modelPanel.style.width = stacked ? '100%' : `${next}px`;
    modelPanel.style.height = stacked ? `${next}px` : '';
    splitHandle.setAttribute('aria-valuenow', String(next));
    splitHandle.setAttribute('aria-valuemax', String(Math.round(maxModel)));
    return next;
  };
  splitHandle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const stacked = isStackedSplit();
    const rect = modelPanel.getBoundingClientRect();
    splitDrag = { pointerId: event.pointerId, stacked, start: stacked ? event.clientY : event.clientX, size: stacked ? rect.height : rect.width };
    splitHandle.setPointerCapture?.(event.pointerId);
    splitHandle.classList.add('is-dragging');
    document.body.classList.add('ve-resizing-split');
  });
  splitHandle.addEventListener('pointermove', (event) => {
    if (!splitDrag || event.pointerId !== splitDrag.pointerId) return;
    const coordinate = splitDrag.stacked ? event.clientY : event.clientX;
    applySplitSize(splitDrag.size + coordinate - splitDrag.start, splitDrag.stacked);
    requestAnimationFrame(resizePreview);
  });
  const endSplitDrag = (event) => {
    if (!splitDrag || (event && event.pointerId !== splitDrag.pointerId)) return;
    splitDrag = null;
    splitHandle.classList.remove('is-dragging');
    document.body.classList.remove('ve-resizing-split');
    resizePreview();
  };
  splitHandle.addEventListener('pointerup', endSplitDrag);
  splitHandle.addEventListener('pointercancel', endSplitDrag);
  splitHandle.addEventListener('lostpointercapture', endSplitDrag);
  splitHandle.addEventListener('dblclick', () => {
    modelPanel.style.flex = '';
    modelPanel.style.width = '';
    modelPanel.style.height = '';
    splitHandle.setAttribute('aria-valuenow', isStackedSplit() ? '180' : '360');
    requestAnimationFrame(resizePreview);
  });
  splitHandle.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const stacked = isStackedSplit();
    const rect = modelPanel.getBoundingClientRect();
    const delta = (event.key === 'ArrowLeft' || event.key === 'ArrowUp') ? -20 : 20;
    applySplitSize((stacked ? rect.height : rect.width) + delta, stacked);
    resizePreview();
  });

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
  const brushInput = h('input', { type: 'range', min: '1', max: '512', value: String(brushWidth), 'aria-label': 'Brush size' });
  const brushHardnessInput = h('input', { type: 'range', min: '0', max: '100', value: String(Math.round((brushRuntime.hardness ?? 1) * 100)), 'aria-label': 'Brush hardness' });
  const brushFlowInput = h('input', { type: 'range', min: '1', max: '100', value: String(Math.round((brushRuntime.flow ?? 1) * 100)), 'aria-label': 'Brush flow' });
  const brushSpacingInput = h('input', { type: 'range', min: '3', max: '200', value: String(Math.round((brushRuntime.spacing ?? 0.12) * 100)), 'aria-label': 'Brush spacing' });
  const brushOpacityInput = h('input', { type: 'range', min: '1', max: '100', value: '100', 'aria-label': 'Brush opacity' });
  const pressureSizeCheck = h('input', { type: 'checkbox', checked: true, 'aria-label': 'Use pen pressure for brush size' });
  const pressureOpacityCheck = h('input', { type: 'checkbox', checked: false, 'aria-label': 'Use pen pressure for brush opacity' });
  const brushPresetSelect = h('select', { class: 've-brush-preset', 'aria-label': 'Brush preset' });
  const brushPreview = h('img', { class: 've-brush-preview', alt: 'Selected brush preset preview', hidden: true });
  const brushImportBtn = h('button', { type: 'button', class: 've-brush-import' }, 'Import Other Krita Resources');
  const brushRemoveBtn = h('button', { type: 'button', class: 've-brush-remove', disabled: true }, 'Remove Imported Brush');
  const brushFileInput = h('input', { type: 'file', accept: '.zip,.bundle,.kpp,.myb,.gbr,.gih,.png,image/png', multiple: true, hidden: true, 'aria-label': 'Choose Krita brush presets' });
  const brushStatus = h('p', { class: 've-help ve-brush-status' }, 'Loading the bundled Krita starter brushes…');
  const brushColorPicker = colorInput(brushColor, 'Brush colour', (v) => {
    brushColor = v;
    if (updateSelectedBrushPathFromControls()) commit({ history: false });
    draw();
  });
  brushColorPicker.addEventListener('change', () => recordPropertyEdit());
  const brushColorField = h('label', { class: 've-field' }, 'Brush colour', brushColorPicker);
  const brushPathCheck = h('input', { type: 'checkbox', checked: brushPathsEnabled, 'aria-label': 'Use selected Krita brush on Pen paths' });
  brushPathCheck.addEventListener('change', () => {
    brushPathsEnabled = brushPathCheck.checked;
    const obj = selectedBrushPath();
    if (obj) {
      if (brushPathsEnabled) updateSelectedBrushPathFromControls(true);
      else { delete obj.brush; delete obj.brushPresetId; delete obj.brushColor; delete obj.brushOpacity; }
      commit();
    } else if (draft?.type === 'path') {
      if (brushPathsEnabled) Object.assign(draft, currentBrushPathProperties());
      else { delete draft.brush; delete draft.brushPresetId; delete draft.brushColor; delete draft.brushOpacity; }
      draw();
    }
  });
  const maskGrayInput = h('input', { type: 'range', min: '0', max: '255', value: String(maskGrayValue), 'aria-label': 'Mask grayscale value' });
  const maskGrayPreview = h('span', { class: 've-mask-gray-preview', style: { background: `rgb(${maskGrayValue}, ${maskGrayValue}, ${maskGrayValue})` } });
  const maskGrayField = h('label', { class: 've-field ve-mask-gray-field', hidden: true }, 'Mask value · black hides / white reveals', h('div', { class: 've-mask-gray-row' }, maskGrayInput, maskGrayPreview));
  const opacityInput = h('input', { type: 'range', min: '1', max: '100', value: '100', 'aria-label': 'Object opacity' });
  const fillCheck = h('input', { type: 'checkbox', checked: fillEnabled });
  const strokeCheck = h('input', { type: 'checkbox', checked: strokeEnabled });
  if (maskMode) { fillEnabled = true; fillCheck.checked = true; }
  fillCheck.addEventListener('change', () => { fillEnabled = fillCheck.checked; updateSelected({ fill: fillEnabled ? (maskMode ? maskColorCss() : fillColor) : 'transparent' }); });
  strokeCheck.addEventListener('change', () => { strokeEnabled = strokeCheck.checked; updateSelected({ stroke: strokeEnabled ? (maskMode ? maskColorCss() : strokeColor) : 'transparent' }); });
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
  const syncBrushPathLive = () => {
    const updatedSelected = updateSelectedBrushPathFromControls();
    if (draft?.type === 'path' && draft.brush) Object.assign(draft, currentBrushPathProperties());
    if (updatedSelected) commit({ history: false });
    draw();
  };
  const finalizeBrushPathEdit = () => recordPropertyEdit();
  brushInput.addEventListener('input', () => { brushWidth = Number(brushInput.value); brushRuntime.size = brushWidth; syncBrushPathLive(); });
  brushInput.addEventListener('change', finalizeBrushPathEdit);
  brushHardnessInput.addEventListener('input', () => { brushRuntime.hardness = Number(brushHardnessInput.value) / 100; syncBrushPathLive(); });
  brushHardnessInput.addEventListener('change', finalizeBrushPathEdit);
  brushFlowInput.addEventListener('input', () => { brushRuntime.flow = Number(brushFlowInput.value) / 100; syncBrushPathLive(); });
  brushFlowInput.addEventListener('change', finalizeBrushPathEdit);
  brushSpacingInput.addEventListener('input', () => { brushRuntime.spacing = Number(brushSpacingInput.value) / 100; syncBrushPathLive(); });
  brushSpacingInput.addEventListener('change', finalizeBrushPathEdit);
  brushOpacityInput.addEventListener('input', () => { brushOpacity = Number(brushOpacityInput.value) / 100; syncBrushPathLive(); });
  brushOpacityInput.addEventListener('change', finalizeBrushPathEdit);
  pressureSizeCheck.addEventListener('change', () => { brushRuntime.pressureSize = pressureSizeCheck.checked; syncBrushPathLive(); finalizeBrushPathEdit(); });
  pressureOpacityCheck.addEventListener('change', () => { brushRuntime.pressureOpacity = pressureOpacityCheck.checked; syncBrushPathLive(); finalizeBrushPathEdit(); });
  maskGrayInput.addEventListener('input', () => {
    maskGrayValue = Number(maskGrayInput.value);
    const channel = maskGrayValue.toString(16).padStart(2, '0');
    brushColor = `#${channel}${channel}${channel}`;
    maskGrayPreview.style.background = `rgb(${maskGrayValue}, ${maskGrayValue}, ${maskGrayValue})`;
    syncBrushPathLive();
  });
  maskGrayInput.addEventListener('change', finalizeBrushPathEdit);
  opacityInput.addEventListener('input', () => { opacity = Number(opacityInput.value) / 100; updateSelected({ opacity }, { history: false }); });
  opacityInput.addEventListener('change', () => recordPropertyEdit());
  const rotateInput = h('input', { type: 'number', min: '-180', max: '180', step: '1', value: '0', class: 've-number', 'aria-label': 'Rotation in degrees' });
  rotateInput.addEventListener('change', () => updateSelected({ rotation: clamp(Number(rotateInput.value) || 0, -180, 180) }));
  const pointSizeInput = h('input', { type: 'range', min: '1', max: '512', step: '1', value: '18', disabled: true, 'aria-label': 'Selected vector point size' });
  pointSizeInput.addEventListener('input', () => {
    const selected = selectedPathPoint();
    if (!selected) return;
    selected.point.size = clamp(Number(pointSizeInput.value) || 1, 1, 512);
    selected.object.variableWidth = !selected.object.brush;
    draw(); drawSurfaceOverlay();
  });
  pointSizeInput.addEventListener('change', () => recordPropertyEdit());
  const smoothPointBtn = h('button', { type: 'button', class: 've-quick-action', disabled: true }, 'Make point curved');
  smoothPointBtn.addEventListener('click', smoothSelectedPoint);
  const sharpPointBtn = h('button', { type: 'button', class: 've-quick-action', disabled: true }, 'Make point sharp');
  sharpPointBtn.addEventListener('click', sharpenSelectedPoint);
  const deleteObjectBtn = h('button', { type: 'button', class: 've-danger' }, 'Delete selected');
  deleteObjectBtn.addEventListener('click', deleteSelected);
  const propsPanel = h('aside', { class: 've-side' },
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Layers'), h('div', { class: 've-layer-actions' }, addLayerBtn, addImageLayerBtn, removeLayerBtn, moveLayerUpBtn, moveLayerDownBtn), imageLayerInput, layersList, h('label', { class: 've-field' }, 'Layer name', layerNameInput)),
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Vector style'),
      h('label', { class: 've-check' }, fillCheck, 'Fill'), fillInput,
      h('label', { class: 've-check' }, strokeCheck, 'Stroke'), strokeInput,
      h('label', { class: 've-field' }, 'Stroke width', h('div', { class: 've-range-row' }, widthInput, widthNumber)),
      h('label', { class: 've-field' }, 'Opacity', opacityInput),
      h('label', { class: 've-field' }, 'Rotation', rotateInput),
      h('label', { class: 've-field' }, 'Selected point size', pointSizeInput),
      smoothPointBtn, sharpPointBtn,
      h('p', { class: 've-help' }, 'Double-click a path to insert another editable point. Curved points use Bézier handles; sharp points have collapsed handles. Point size changes blend smoothly along the curve.'),
      deleteObjectBtn),
    h('section', { class: 've-panel-group ve-brush-panel' }, h('h3', {}, 'Brush library · Krita'),
      brushPresetSelect, brushPreview, brushStatus, brushImportBtn, brushFileInput, brushRemoveBtn,
      brushColorField, maskGrayField,
      h('label', { class: 've-field' }, 'Size', brushInput),
      h('label', { class: 've-field' }, 'Hardness', brushHardnessInput),
      h('label', { class: 've-field' }, 'Flow', brushFlowInput),
      h('label', { class: 've-field' }, 'Opacity', brushOpacityInput),
      h('label', { class: 've-field' }, 'Spacing', brushSpacingInput),
      h('label', { class: 've-check ve-brush-path-toggle' }, brushPathCheck, 'Use selected Krita brush on Pen paths'),
      h('p', { class: 've-help' }, 'Brush paths keep their editable Bézier anchors. Select a brush path and adjust the brush sliders to restyle it at any time; no brush dabs are baked into the vector document.'),
      h('label', { class: 've-check' }, pressureSizeCheck, 'Pen pressure · size'),
      h('label', { class: 've-check' }, pressureOpacityCheck, 'Pen pressure · opacity'),
      h('p', { class: 've-help' }, 'Original Krita .kpp files are retained. Pixel Brush auto tips and bitmap tips are rendered in-browser; GIH tips support constant, incremental, random, pressure and direction selection. Other Krita engines are listed but remain unavailable until their renderer is implemented. Tablet pen pressure, tilt, twist and coalesced samples are read through Pointer Events.')) ,
    h('section', { class: 've-panel-group' }, h('h3', {}, 'Mask paint'),
      h('label', { class: 've-field' }, 'Effect layer', h('select', { class: 've-mask-target', 'aria-label': 'Effect layer to mask' })),
      h('p', { class: 've-help' }, 'Add Mask supplies the starting grayscale image. Draw Mask adds editable layers over it: white reveals the effect, black hides it. Image layers use alpha as a stencil. The imported source mask is preserved separately.'),
      h('button', { type: 'button', class: 've-danger ve-clear-mask-art', disabled: !maskMode }, 'Clear mask artwork · Restore source mask')));

  function updateBrushControls() {
    brushPresetSelect.replaceChildren(...brushLibrary.map((preset) => {
      const supported = preset.runtime?.supported !== false;
      const partial = preset.runtime?.compatibility === 'partial';
      const label = `${preset.name} · ${preset.format}${preset.sourcePack ? ' · starter' : ''}${!supported ? ' · unsupported engine' : partial ? ' · partial compatibility' : ''}`;
      const option = h('option', { value: preset.id, disabled: !supported, title: preset.runtime?.unsupportedReason || preset.runtime?.compatibilityWarnings?.join(' ') || '' }, label);
      return option;
    }));
    if (!brushLibrary.some((preset) => preset.id === selectedBrushId && preset.runtime?.supported !== false)) selectedBrushId = BUILTIN_BRUSHES[0].id;
    brushPresetSelect.value = selectedBrushId;
    const chosen = brushLibrary.find((preset) => preset.id === selectedBrushId) || BUILTIN_BRUSHES[0];
    brushRemoveBtn.disabled = chosen.format === 'Built-in';
    const previewSrc = chosen.previewDataUrl || chosen.runtime?.tipDataUrl || chosen.runtime?.tipFrames?.[0] || '';
    brushPreview.hidden = !previewSrc;
    if (previewSrc) brushPreview.src = previewSrc;
    else brushPreview.removeAttribute('src');
    brushStatus.textContent = chosen.runtime?.supported === false
      ? chosen.runtime.unsupportedReason || `The ${chosen.engineId} engine is not available in this browser renderer.`
      : `${chosen.format} · ${chosen.runtime?.engineId || 'Pixel Brush'}${chosen.sourceAuthor ? ` · ${chosen.sourceAuthor} · ${chosen.sourceLicense}` : ''}${chosen.runtime?.compatibilityWarnings?.length ? ` · Partial: ${chosen.runtime.compatibilityWarnings.join(' ')}` : ''}`;
  }
  function selectBrushPreset(preset) {
    if (!preset || preset.runtime?.supported === false) return;
    // Brush size is a user-level working preference, not a preset-switch side effect.
    // Keep the current size when changing tips/presets; the selected preset still
    // supplies its own hardness, flow, spacing, opacity, dynamics and tip data.
    const preservedBrushWidth = clamp(Number(brushWidth) || 18, 1, 512, 18);
    selectedBrushId = preset.id;
    brushRuntime = clone(preset.runtime);
    brushWidth = preservedBrushWidth;
    brushRuntime.size = brushWidth;
    brushHardnessInput.value = String(Math.round((brushRuntime.hardness ?? 1) * 100));
    brushFlowInput.value = String(Math.round((brushRuntime.flow ?? 1) * 100));
    brushSpacingInput.value = String(Math.round((brushRuntime.spacing ?? 0.12) * 100));
    brushOpacityInput.value = String(Math.round((brushRuntime.opacity ?? 1) * 100));
    brushOpacity = Number(brushRuntime.opacity ?? 1);
    pressureSizeCheck.checked = brushRuntime.pressureSize !== false;
    pressureOpacityCheck.checked = !!brushRuntime.pressureOpacity;
    brushInput.value = String(brushWidth);
    updateBrushControls();
    if (updateSelectedBrushPathFromControls()) recordPropertyEdit();
    if (draft?.type === 'path' && draft.brush) Object.assign(draft, currentBrushPathProperties());
    draw();
  }
  brushPresetSelect.addEventListener('change', () => {
    const preset = brushLibrary.find((entry) => entry.id === brushPresetSelect.value);
    if (!preset) return;
    if (preset.runtime?.supported === false) {
      brushStatus.textContent = preset.runtime.unsupportedReason || 'This Krita engine is not supported yet.';
      brushPresetSelect.value = selectedBrushId;
      return;
    }
    selectBrushPreset(preset);
  });
  brushImportBtn.addEventListener('click', () => brushFileInput.click());
  brushFileInput.addEventListener('change', async () => {
    const files = [...(brushFileInput.files || [])];
    brushFileInput.value = '';
    if (!files.length) return;
    brushImportBtn.disabled = true;
    brushStatus.textContent = `Importing ${files.length} brush resource${files.length === 1 ? '' : 's'}…`;
    try {
      const result = await addKritaBrushFiles(files);
      brushLibrary = [...BUILTIN_BRUSHES, ...result.library];
      updateBrushControls();
      const firstSupported = result.added.find((entry) => entry.runtime?.supported !== false);
      if (firstSupported) selectBrushPreset(firstSupported);
      else if (result.added[0]?.runtime?.unsupportedReason) brushStatus.textContent = result.added[0].runtime.unsupportedReason;
      const unsupported = result.added.filter((entry) => entry.runtime?.supported === false).length;
      status.textContent = `Imported ${result.added.length} brush resource${result.added.length === 1 ? '' : 's'}${unsupported ? `; ${unsupported} require an unsupported Krita engine or external tip` : ''}.`;
      toast(`Imported ${result.added.length} brush resource${result.added.length === 1 ? '' : 's'}.`);
    } catch (error) {
      brushStatus.textContent = error.message || 'Brush import failed.';
      toast(error.message || 'Brush import failed.', 6000);
    } finally { brushImportBtn.disabled = false; }
  });
  brushRemoveBtn.addEventListener('click', async () => {
    const selected = brushLibrary.find((entry) => entry.id === selectedBrushId);
    if (!selected || selected.format === 'Built-in') return;
    if (!window.confirm(`Remove "${selected.name}" from the local brush library? Existing strokes keep their saved brush settings.`)) return;
    brushLibrary = [...BUILTIN_BRUSHES, ...(await removeKritaBrush(selected.id))];
    selectedBrushId = BUILTIN_BRUSHES[0].id;
    selectBrushPreset(BUILTIN_BRUSHES[0]);
    updateBrushControls();
  });
  brushStatus.textContent = 'Loading bundled Krita starter brushes…';
  ensureStarterKritaBrushes().then((result) => {
    brushLibrary = [...BUILTIN_BRUSHES, ...result.library];
    updateBrushControls();
    const starter = result.library.filter((entry) => entry.sourcePack === 'deevad-25.01');
    if (starter.length >= 20) {
      const supported = starter.filter((entry) => entry.runtime?.supported !== false).length;
      brushStatus.textContent = `Starter library ready: ${starter.length} native Krita presets · ${supported} available in this browser renderer · CC0 by David Revoy.`;
    } else {
      brushStatus.textContent = starter.length
        ? `Starter brush library is incomplete (${starter.length}/22). Rebuild the bundled resources with npm run prepare-brushes, then reload ChameleonVRM.`
        : 'The bundled starter brush library could not be installed. Run npm run prepare-brushes, then reload ChameleonVRM. Built-in brushes remain available.';
    }
  }).catch(async (error) => {
    const library = await loadKritaBrushLibrary().catch(() => []);
    brushLibrary = [...BUILTIN_BRUSHES, ...library];
    updateBrushControls();
    const starter = library.filter((entry) => entry.sourcePack === 'deevad-25.01');
    brushStatus.textContent = starter.length
      ? `Starter library is incomplete (${starter.length}/22). Reopen Texture Paint to retry loading the bundled resource. ${error.message || error}`
      : `Bundled starter brushes could not be loaded: ${error.message || error}. Run npm run prepare-brushes and reload ChameleonVRM. Built-in brushes remain available.`;
  });
  function syncBrushModeControls() {
    brushColorField.hidden = maskMode;
    maskGrayField.hidden = !maskMode;
    fillInput.hidden = maskMode;
    strokeInput.hidden = maskMode;
    if (maskMode) {
      const channel = maskGrayValue.toString(16).padStart(2, '0');
      brushColor = `#${channel}${channel}${channel}`;
    }
  }
  syncBrushModeControls();

  const exportPngBtn = h('button', { type: 'button' }, 'Export texture PNG');
  const exportOverlayBtn = h('button', { type: 'button' }, 'Export overlay PNG');
  const exportSvgBtn = h('button', { type: 'button' }, 'Export artwork SVG');
  const footer = h('footer', { class: 've-footer' }, status, h('div', { class: 've-export-actions' }, exportPngBtn, exportOverlayBtn, exportSvgBtn));
  const main = h('main', { class: 've-main' }, texturesDock, modelPanel, splitHandle, stage, propsPanel);
  windowEl.append(header, toolbar, symmetryControls, main, footer);
  overlay.append(windowEl);
  document.body.append(overlay);
  window.addEventListener('vector-paint-image-ready', onVectorImageReady);
  if (previewCanvas) requestAnimationFrame(resizePreview);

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
  function refreshMaskOutput(commitToModel = false, includeDraft = false, preview = false) {
    if (!maskTargetLayer) return;
    if ((maskTargetLayer._maskEditRevision ?? 0) !== maskTargetRevision) {
      status.textContent = 'This mask source changed while Texture Paint was open. Close and reopen Draw Mask to avoid overwriting the newer source.';
      return;
    }
    let renderData = data;
    if (includeDraft && draft && ['rect', 'ellipse', 'path'].includes(draft.type)) {
      renderData = copyPaintData(data);
      const preview = { ...draft, id: 2 ** 52 }; // sorts after every real id, so the draft draws on top
      delete preview.cursor;
      activeLayer(renderData).objects.push(preview);
    }
    const hasArtwork = hasPaint(renderData);
    const output = preview ? maskPreviewCanvas : maskCanvas;
    const art = hasArtwork ? renderArtwork(renderData, width, height, { mask: true, previewMaxSide: preview ? 512 : 0, cacheId: `mask:${g.key}:${maskTargetLayer?.id ?? ''}` }) : null;
    const outWidth = preview ? (art?.width || Math.max(1, Math.round(width * Math.min(1, 512 / Math.max(width, height))))) : width;
    const outHeight = preview ? (art?.height || Math.max(1, Math.round(height * Math.min(1, 512 / Math.max(width, height))))) : height;
    output.width = outWidth; output.height = outHeight;
    const ctx = output.getContext('2d');
    ctx.clearRect(0, 0, outWidth, outHeight);
    ctx.drawImage(maskBaseCanvas, 0, 0, outWidth, outHeight);
    if (!hasArtwork) {
      if (preview) { maskPreviewCanvas.width = 0; maskPreviewCanvas.height = 0; }
      manager.clearPaintMaskPreview?.(g, maskTargetLayer);
      if (commitToModel) manager.clearPaintMaskEdits?.(g, maskTargetLayer);
      return;
    }
    ctx.drawImage(art, 0, 0, outWidth, outHeight);
    manager.setPaintMaskCanvas(g, maskTargetLayer, output, { refresh: !preview });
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
    syncBrushModeControls();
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
    if (maskMode) { data = copyPaintData(maskPaintData); syncSymmetryFromData(); selectedId = null; resetActiveHistory(); }
    loadMaskTarget(); draw();
  });
  loadMaskTarget();

  function setTool(next) {
    if (draft && tool === 'pen') finishPath();
    if (next === 'brush' || next === 'eraser') { selectedId = null; selectedPointIndex = null; }
    tool = next;
    for (const [id, btn] of Object.entries(toolButtons)) {
      btn.classList.toggle('is-active', id === tool);
      btn.setAttribute('aria-pressed', String(id === tool));
    }
    canvas.style.cursor = tool === 'select' ? 'default' : tool === 'text' ? 'text' : tool === 'brush' || tool === 'eraser' ? 'none' : 'crosshair';
    status.textContent = `${tool[0].toUpperCase()}${tool.slice(1)} tool selected.`;
    draw();
    if (surfacePaintMode) drawSurfaceOverlay();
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
  function commit({ history = true, deferSurfaceRaster = false } = {}) {
    if (surfacePreviewFrameId != null) { cancelAnimationFrame(surfacePreviewFrameId); surfacePreviewFrameId = null; surfacePreviewPendingDraft = false; }
    data = normalizePaintData(data);
    if (history) pushHistory();
    if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); }
    else if (deferSurfaceRaster && surfacePaintMode) {
      // The persistent GPU render target already contains these brush dabs.
      // Save the editable document without rebuilding a full CanvasTexture.
      persistCurrentTarget(false);
      onSurfacePreviewEnd(g, { keepTexture: true });
    } else {
      persistCurrentTarget(true);
      if (surfacePaintMode) onSurfacePreviewEnd(g, { keepTexture: false });
    }
    renderLayers();
  }
  function undo() {
    if (undoIndex <= 0) return;
    undoIndex--;
    data = copyPaintData(undoStack[undoIndex]);
    syncSymmetryFromData();
    selectedId = null;
    if (maskMode) { maskPaintData = copyPaintData(data); refreshMaskOutput(true); }
    else persistCurrentTarget(true);
    syncHistoryButtons(); renderLayers();
  }
  function redo() {
    if (undoIndex >= undoStack.length - 1) return;
    undoIndex++;
    data = copyPaintData(undoStack[undoIndex]);
    syncSymmetryFromData();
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
  function selectedPathPoint() {
    const object = activeLayer(data).objects.find((entry) => entry.id === selectedId && entry.type === 'path');
    if (!object || !Number.isInteger(selectedPointIndex) || !object.points?.[selectedPointIndex]) return null;
    return { object, point: object.points[selectedPointIndex] };
  }
  function setPointSmooth(point, smooth, object = null) {
    if (!point) return;
    if (!smooth) {
      point.in = { x: point.x, y: point.y };
      point.out = { x: point.x, y: point.y };
      point.smooth = false;
      delete point.surfaceInAnchor;
      delete point.surfaceOutAnchor;
      delete point.surfaceInScreen;
      delete point.surfaceOutScreen;
      return;
    }
    const path = object || selectedPathPoint()?.object;
    const points = path?.points || [];
    const index = points.indexOf(point);
    const before = points[index > 0 ? index - 1 : (path?.closed ? points.length - 1 : index)];
    const after = points[index < points.length - 1 ? index + 1 : (path?.closed ? 0 : index)];
    let dx = (after?.x ?? point.x) - (before?.x ?? point.x);
    let dy = (after?.y ?? point.y) - (before?.y ?? point.y);
    let length = Math.hypot(dx, dy);
    if (length < 0.001) { dx = 1; dy = 0; length = 1; }
    const previousDistance = Math.hypot(point.x - (before?.x ?? point.x), point.y - (before?.y ?? point.y));
    const nextDistance = Math.hypot((after?.x ?? point.x) - point.x, (after?.y ?? point.y) - point.y);
    const chord = previousDistance > 0 && nextDistance > 0 ? Math.min(previousDistance, nextDistance) : Math.max(previousDistance, nextDistance);
    const handleLength = Math.max(2, (Number.isFinite(chord) && chord > 0 ? chord : 24) / 3);
    const hx = dx / length * handleLength, hy = dy / length * handleLength;
    point.in = { x: point.x - hx, y: point.y - hy };
    point.out = { x: point.x + hx, y: point.y + hy };
    point.smooth = true;
    if (point.surfaceAnchor) {
      point.surfaceInAnchor = surfaceAnchorAtUv(point.surfaceAnchor, point.in);
      point.surfaceOutAnchor = surfaceAnchorAtUv(point.surfaceAnchor, point.out);
    }
  }
  function smoothSelectedPoint() {
    const selected = selectedPathPoint();
    if (!selected) return;
    setPointSmooth(selected.point, true, selected.object);
    recordPropertyEdit(); drawSurfaceOverlay(); renderProperties();
  }
  function sharpenSelectedPoint() {
    const selected = selectedPathPoint();
    if (!selected) return;
    setPointSmooth(selected.point, false, selected.object);
    recordPropertyEdit(); drawSurfaceOverlay(); renderProperties();
  }
  function anchorForUv(uvPoint) {
    return surfaceAnchorFromUv?.(g, uvPoint.x, uvPoint.y, width, height) ?? null;
  }
  function transformedPointForSurface(object, point) {
    const angle = (Number(object?.rotation) || 0) * Math.PI / 180;
    if (!angle || !object?.points?.length) return point;
    const xs = object.points.map((entry) => entry.x), ys = object.points.map((entry) => entry.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) * 0.5;
    const cy = (Math.min(...ys) + Math.max(...ys)) * 0.5;
    const dx = point.x - cx, dy = point.y - cy;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
  }
  function surfaceAnchorAtUv(baseAnchor, uvPoint) {
    const mapped = anchorForUv(uvPoint);
    if (mapped) return mapped;
    const uv = baseAnchor?.uvVertices;
    if (!baseAnchor || !Array.isArray(uv) || uv.length !== 3) return null;
    const px = uvPoint.x / width, py = uvPoint.y / height;
    const [a,b,c] = uv;
    const denominator = (b[1]-c[1])*(a[0]-c[0]) + (c[0]-b[0])*(a[1]-c[1]);
    if (Math.abs(denominator) < 1e-10) return null;
    const w0 = ((b[1]-c[1])*(px-c[0]) + (c[0]-b[0])*(py-c[1])) / denominator;
    const w1 = ((c[1]-a[1])*(px-c[0]) + (a[0]-c[0])*(py-c[1])) / denominator;
    return { ...baseAnchor, barycentric: [w0, w1, 1-w0-w1], uv: { x:px, y:py } };
  }
  function refreshSurfaceAnchors(object) {
    if (!surfaceAnchorFromUv || object?.type !== 'path') return;
    for (const point of object.points ?? []) {
      const anchor = anchorForUv(transformedPointForSurface(object, point));
      if (anchor) point.surfaceAnchor = anchor;
      if (point.in) {
        const handle = anchorForUv(transformedPointForSurface(object, point.in));
        if (handle) point.surfaceInAnchor = handle;
      }
      if (point.out) {
        const handle = anchorForUv(transformedPointForSurface(object, point.out));
        if (handle) point.surfaceOutAnchor = handle;
      }
    }
  }
  function ensureSurfaceAnchors(object) {
    if (!surfacePaintMode || !surfaceAnchorFromUv || object?.type !== 'path') return;
    for (const point of object.points ?? []) {
      if (!point.surfaceAnchor && !surfaceAnchorResolutionAttempted.has(point)) {
        surfaceAnchorResolutionAttempted.add(point);
        point.surfaceAnchor = anchorForUv(point);
      }
      if (point.in && !point.surfaceInAnchor && !surfaceAnchorResolutionAttempted.has(point.in)) {
        surfaceAnchorResolutionAttempted.add(point.in);
        point.surfaceInAnchor = anchorForUv(point.in);
      }
      if (point.out && !point.surfaceOutAnchor && !surfaceAnchorResolutionAttempted.has(point.out)) {
        surfaceAnchorResolutionAttempted.add(point.out);
        point.surfaceOutAnchor = anchorForUv(point.out);
      }
    }
  }
  function insertPointOnPath(object, target, surfaceAnchor = null, screen = null) {
    if (!object || object.type !== 'path' || object.points.length < 2) return false;
    const points = object.points;
    // A double-click on an existing anchor selects it; it should not create
    // a near-duplicate point that makes the curve unstable.
    if (points.some((point) => Math.hypot(point.x - target.x, point.y - target.y) < Math.max(7, width / 500))) return false;
    const segmentCount = points.length - 1 + (object.closed ? 1 : 0);
    let best = null;
    for (let index = 0; index < segmentCount; index++) {
      const from = points[index], to = points[(index + 1) % points.length];
      const c1 = from.out ?? { x:from.x, y:from.y }, c2 = to.in ?? { x:to.x, y:to.y };
      for (let step = 1; step < 40; step++) {
        const t = step / 40, u = 1-t;
        const x = u*u*u*from.x + 3*u*u*t*c1.x + 3*u*t*t*c2.x + t*t*t*to.x;
        const y = u*u*u*from.y + 3*u*u*t*c1.y + 3*u*t*t*c2.y + t*t*t*to.y;
        const distance = Math.hypot(x-target.x, y-target.y);
        if (!best || distance < best.distance) best = { index, t, distance, from, to, c1, c2 };
      }
    }
    if (!best || best.distance > Math.max(16, width / 120)) return false;
    const { index, t, from, to, c1, c2 } = best;
    const lerp = (a,b) => ({ x:a.x+(b.x-a.x)*t, y:a.y+(b.y-a.y)*t });
    const q0 = lerp(from,c1), q1 = lerp(c1,c2), q2 = lerp(c2,to);
    const r0 = lerp(q0,q1), r1 = lerp(q1,q2), mid = lerp(r0,r1);
    const sizeA = Number(from.size ?? object.strokeWidth ?? 2);
    const sizeB = Number(to.size ?? object.strokeWidth ?? 2);
    const smoothT = t*t*(3-2*t);
    const point = {
      x:mid.x, y:mid.y, in:r0, out:r1,
      pressure:Number(from.pressure ?? 1) + (Number(to.pressure ?? 1)-Number(from.pressure ?? 1))*t,
      size:sizeA+(sizeB-sizeA)*smoothT, smooth:true,
    };
    if (surfaceAnchor) {
      point.surfaceAnchor = surfaceAnchor;
      point.surfaceScreen = screen;
      point.surfaceInAnchor = surfaceAnchorAtUv(surfaceAnchor, r0);
      point.surfaceOutAnchor = surfaceAnchorAtUv(surfaceAnchor, r1);
    }
    from.out = q0;
    to.in = q2;
    if (from.surfaceAnchor) from.surfaceOutAnchor = surfaceAnchorAtUv(from.surfaceAnchor, q0);
    if (to.surfaceAnchor) to.surfaceInAnchor = surfaceAnchorAtUv(to.surfaceAnchor, q2);
    const insertAt = index + 1;
    points.splice(insertAt, 0, point);
    if (surfacePaintMode) refreshSurfaceAnchors(object);
    selectedId = object.id;
    selectedPointIndex = insertAt;
    object.variableWidth ||= !object.brush;
    commit();
    renderProperties();
    drawSurfaceOverlay();
    return true;
  }

  function recordPropertyEdit() {
    if (surfacePaintMode) {
      const selected = activeLayer(data).objects.find((entry) => entry.id === selectedId && entry.type === 'path');
      if (selected) refreshSurfaceAnchors(selected);
    }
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
  function maskColorCss() { const channel = maskGrayValue.toString(16).padStart(2, '0'); return `#${channel}${channel}${channel}`; }
  function currentStyle() {
    const paintColor = maskMode ? maskColorCss() : fillColor;
    const lineColor = maskMode ? maskColorCss() : strokeColor;
    return { fill: fillEnabled ? paintColor : 'transparent', stroke: strokeEnabled ? lineColor : 'transparent', strokeWidth, opacity };
  }
  function newId() { return data.nextId++; }
  function selectedBrushPath() {
    return activeLayer(data).objects.find((obj) => obj.id === selectedId && obj.type === 'path') || null;
  }
  function currentBrushPathProperties() {
    const snapshot = clone(brushRuntime);
    snapshot.size = brushWidth;
    if (snapshot.tipDataUrl || snapshot.tipFrames) {
      const resourceId = selectedBrushId || 'imported-brush-tip';
      data.brushResources ||= {};
      data.brushResources[resourceId] = {
        tipDataUrl: snapshot.tipDataUrl,
        tipFrames: snapshot.tipFrames,
        pipeMode: snapshot.pipeMode,
        preserveColor: snapshot.preserveColor,
        firstFrameOnly: snapshot.firstFrameOnly,
      };
      snapshot.tipResourceId = resourceId;
      delete snapshot.tipDataUrl;
      delete snapshot.tipFrames;
    }
    return {
      brush: snapshot,
      brushPresetId: selectedBrushId,
      brushColor: maskMode ? maskColorCss() : brushColor,
      brushOpacity,
    };
  }
  function updateSelectedBrushPathFromControls(enableIfMissing = false) {
    const obj = selectedBrushPath();
    if (!obj || (!obj.brush && !enableIfMissing)) return false;
    Object.assign(obj, currentBrushPathProperties());
    return true;
  }
  function restoreBrushControlsFromPath(obj) {
    if (!obj?.brush) return;
    selectedBrushId = obj.brushPresetId || selectedBrushId;
    brushRuntime = clone(obj.brush);
    const resource = obj.brush.tipResourceId ? data.brushResources?.[obj.brush.tipResourceId] : null;
    if (resource) brushRuntime = { ...brushRuntime, ...resource };
    brushWidth = clamp(Number(brushRuntime.size) || brushWidth, 1, 512, 18);
    brushOpacity = clamp(Number(obj.brushOpacity ?? 1), 0, 1, 1);
    brushColor = obj.brushColor || brushColor;
    brushInput.value = String(brushWidth);
    brushHardnessInput.value = String(Math.round((brushRuntime.hardness ?? 1) * 100));
    brushFlowInput.value = String(Math.round((brushRuntime.flow ?? 1) * 100));
    brushSpacingInput.value = String(Math.round((brushRuntime.spacing ?? 0.12) * 100));
    brushOpacityInput.value = String(Math.round(brushOpacity * 100));
    pressureSizeCheck.checked = brushRuntime.pressureSize !== false;
    pressureOpacityCheck.checked = !!brushRuntime.pressureOpacity;
    brushPathCheck.checked = true;
    brushPathCheck.disabled = false;
    updateBrushControls();
  }
  function coord(ev) {
    const surfacePoint = ev && surfaceEventCoords.get(ev);
    if (surfacePoint) return surfacePoint;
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
      ctx.drawImage(surfacePaintMode && hasPaint(data) && maskPreviewCanvas.width ? maskPreviewCanvas : maskCanvas, 0, 0, width, height);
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
      ctx.drawImage(renderArtwork(data, width, height, { previewMaxSide: surfacePaintMode ? 512 : 0, cacheId: `paint:${g.key}:${paintTarget}` }), 0, 0, width, height);
      if (draft) drawDraft(ctx);
      const obj = activeLayer(data).objects.find((x) => x.id === selectedId);
      if (obj) drawSelection(ctx, obj);
    }
    if (mirrorX || mirrorY) drawSymmetryGuides(ctx);
    if (cursorPos && (tool === 'brush' || tool === 'eraser')) {
      ctx.save(); ctx.beginPath(); ctx.arc(cursorPos.x, cursorPos.y, Math.max(0.5, brushWidth / 2), 0, Math.PI * 2);
      ctx.strokeStyle = maskMode ? '#f6e85c' : (tool === 'eraser' ? '#ff6969' : '#ffffff');
      ctx.lineWidth = Math.max(2, width / 1200); ctx.setLineDash([7, 4]); ctx.stroke(); ctx.restore();
    } else if (cursorPos && ['pen', 'rect', 'ellipse'].includes(tool)) {
      // Use a high-contrast double outline so the vector cursor stays visible
      // on both light textures and dark UV islands.
      const r = Math.max(7, width / 160);
      const drawCursorStroke = (color, lineWidth) => {
        ctx.strokeStyle = color; ctx.lineWidth = lineWidth;
        ctx.beginPath(); ctx.arc(cursorPos.x, cursorPos.y, r, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(cursorPos.x - r * 2, cursorPos.y); ctx.lineTo(cursorPos.x + r * 2, cursorPos.y);
        ctx.moveTo(cursorPos.x, cursorPos.y - r * 2); ctx.lineTo(cursorPos.x, cursorPos.y + r * 2); ctx.stroke();
      };
      ctx.save(); ctx.setLineDash([]); ctx.shadowColor = 'rgba(0,0,0,.9)'; ctx.shadowBlur = 4;
      drawCursorStroke('#071018', 4);
      ctx.shadowBlur = 0; drawCursorStroke(maskMode ? '#ffe36e' : '#00e5ff', 1.8);
      ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(cursorPos.x, cursorPos.y, 1.4, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    if (surfacePaintMode) drawSurfaceOverlay();
  }
  function surfaceLocalPoint(ev) {
    const rect = modelCanvasWrap.getBoundingClientRect();
    return { x: rect.width ? (ev.clientX - rect.left) / rect.width : 0.5, y: rect.height ? (ev.clientY - rect.top) / rect.height : 0.5 };
  }
  function drawSurfaceOverlay() {
    if (!surfaceOverlayCanvas) return;
    const rect = modelCanvasWrap.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const ctx = surfaceOverlayCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    if (!surfacePaintMode) return;
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';

    // The projected spline is an editing aid, not paint. Never draw it while
    // the brush/eraser is active; otherwise it looks like an unwanted 3D stroke.
    const showPathControls = tool === 'pen' || tool === 'select';
    const pathObject = showPathControls
      ? (draft?.type === 'path' ? draft : activeLayer(data).objects.find((obj) => obj.id === selectedId && obj.type === 'path'))
      : null;
    if (pathObject?.points?.length) {
      ensureSurfaceAnchors(pathObject);
      const pts = pathObject.points.map((point) => {
        const projected = point.surfaceAnchor && surfaceProject ? surfaceProject(point.surfaceAnchor) : null;
        const projectedIn = point.surfaceInAnchor && surfaceProject ? surfaceProject(point.surfaceInAnchor) : null;
        const projectedOut = point.surfaceOutAnchor && surfaceProject ? surfaceProject(point.surfaceOutAnchor) : null;
        const screen = point.surfaceAnchor ? projected : point.surfaceScreen;
        if (!screen) return null;
        return {
          ...point,
          screen: { x: screen.x * rect.width, y: screen.y * rect.height },
          screenIn: point.surfaceInAnchor ? (projectedIn ? { x: projectedIn.x * rect.width, y: projectedIn.y * rect.height } : null) : point.surfaceInScreen ? { x: point.surfaceInScreen.x * rect.width, y: point.surfaceInScreen.y * rect.height } : null,
          screenOut: point.surfaceOutAnchor ? (projectedOut ? { x: projectedOut.x * rect.width, y: projectedOut.y * rect.height } : null) : point.surfaceOutScreen ? { x: point.surfaceOutScreen.x * rect.width, y: point.surfaceOutScreen.y * rect.height } : null,
        };
      }).filter(Boolean);
      if (pts.length) {
        if (draft?.type === 'path' && surfacePointerScreen && tool === 'pen') {
          const last = pts.at(-1).screen;
          const current = { x: surfacePointerScreen.x * rect.width, y: surfacePointerScreen.y * rect.height };
          ctx.save(); ctx.setLineDash([5, 5]); ctx.strokeStyle = '#8beeff'; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(current.x, current.y); ctx.stroke(); ctx.restore();
        }
        ctx.strokeStyle = 'rgba(0,0,0,.92)'; ctx.lineWidth = 5;
        ctx.beginPath(); ctx.moveTo(pts[0].screen.x, pts[0].screen.y);
        for (let i = 1; i < pts.length; i++) {
          const a = pts[i - 1], b = pts[i];
          const out = a.screenOut || a.screen;
          const inn = b.screenIn || b.screen;
          ctx.bezierCurveTo(out.x, out.y, inn.x, inn.y, b.screen.x, b.screen.y);
        }
        ctx.stroke();
        ctx.strokeStyle = '#36e4ff'; ctx.lineWidth = 2; ctx.stroke();
        for (const point of pts) {
          const anchor = point.screen;
          for (const key of ['screenIn', 'screenOut']) {
            const handle = point[key];
            if (!handle || Math.hypot(handle.x - anchor.x, handle.y - anchor.y) < 3) continue;
            ctx.strokeStyle = 'rgba(0,0,0,.9)'; ctx.lineWidth = 4;
            ctx.beginPath(); ctx.moveTo(anchor.x, anchor.y); ctx.lineTo(handle.x, handle.y); ctx.stroke();
            ctx.strokeStyle = '#ffc857'; ctx.lineWidth = 1.7;
            ctx.beginPath(); ctx.moveTo(anchor.x, anchor.y); ctx.lineTo(handle.x, handle.y); ctx.stroke();
            ctx.fillStyle = '#ffc857'; ctx.strokeStyle = '#101820'; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.arc(handle.x, handle.y, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          }
          ctx.fillStyle = '#ffffff'; ctx.strokeStyle = '#071018'; ctx.lineWidth = 3;
          ctx.beginPath(); ctx.arc(anchor.x, anchor.y, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
          ctx.strokeStyle = '#00dfff'; ctx.lineWidth = 1.4;
          ctx.beginPath(); ctx.arc(anchor.x, anchor.y, 6, 0, Math.PI * 2); ctx.stroke();
        }
      }
    }
    if ((tool === 'rect' || tool === 'ellipse') && draft?.surfaceStartScreen && surfacePointerScreen) {
      const a = { x: draft.surfaceStartScreen.x * rect.width, y: draft.surfaceStartScreen.y * rect.height };
      const b = { x: surfacePointerScreen.x * rect.width, y: surfacePointerScreen.y * rect.height };
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), w = Math.abs(b.x - a.x), hgt = Math.abs(b.y - a.y);
      ctx.strokeStyle = 'rgba(0,0,0,.9)'; ctx.lineWidth = 5;
      ctx.beginPath();
      if (tool === 'rect') ctx.rect(x, y, w, hgt);
      else ctx.ellipse(x + w / 2, y + hgt / 2, Math.max(1, w / 2), Math.max(1, hgt / 2), 0, 0, Math.PI * 2);
      ctx.stroke(); ctx.strokeStyle = '#36e4ff'; ctx.lineWidth = 2; ctx.stroke();
    }
    if (surfacePointerScreen && ['pen', 'rect', 'ellipse', 'brush', 'eraser', 'select'].includes(tool)) {
      const x = surfacePointerScreen.x * rect.width, y = surfacePointerScreen.y * rect.height;
      ctx.strokeStyle = 'rgba(0,0,0,.9)'; ctx.lineWidth = 4;
      ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.moveTo(x - 13, y); ctx.lineTo(x + 13, y); ctx.moveTo(x, y - 13); ctx.lineTo(x, y + 13); ctx.stroke();
      ctx.strokeStyle = tool === 'eraser' ? '#ff7777' : '#ffffff'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.moveTo(x - 13, y); ctx.lineTo(x + 13, y); ctx.moveTo(x, y - 13); ctx.lineTo(x, y + 13); ctx.stroke();
    }
    ctx.restore();
  }
  function startSurfaceOverlayLoop() {
    if (surfaceOverlayFrameId != null || !surfaceOverlayCanvas) return;
    const tick = () => {
      surfaceOverlayFrameId = null;
      if (!surfacePaintMode || !surfaceOverlayCanvas) return;
      drawSurfaceOverlay();
      surfaceOverlayFrameId = requestAnimationFrame(tick);
    };
    surfaceOverlayFrameId = requestAnimationFrame(tick);
  }
  function stopSurfaceOverlayLoop() {
    if (surfaceOverlayFrameId != null) cancelAnimationFrame(surfaceOverlayFrameId);
    surfaceOverlayFrameId = null;
  }
  function requestSurfaceEditorDraw() {
    if (!surfacePaintMode) { draw(); return; }
    drawSurfaceOverlay();
    // During direct brush/eraser strokes, the 3D model is updated by the GPU
    // render target. Re-rasterizing the full UV document 20 times/second adds
    // CPU work without improving the on-model preview.
    if (surfaceCanvasDrawTimer != null) return;
    // The 3D overlay stays immediate, while the secondary UV canvas redraws at
    // a bounded rate instead of re-rasterizing the whole document per pointer event.
    surfaceCanvasDrawTimer = window.setTimeout(() => {
      surfaceCanvasDrawTimer = null;
      draw();
    }, 33);
  }
  function flushSurfacePaintPreview(includeDraft = surfacePreviewPendingDraft) {
    surfacePreviewPendingDraft = false;
    if (!surfacePaintMode) return;
    if (maskMode) { refreshMaskOutput(false, includeDraft, true); return; }
    let renderData = data;
    if (includeDraft && draft && ['rect', 'ellipse', 'path'].includes(draft.type)) {
      renderData = copyPaintData(data);
      const preview = { ...draft, id: 2 ** 52 }; // sorts after every real id, so the draft draws on top
      delete preview.cursor; delete preview.surfaceCursorScreen; delete preview.surfaceStartScreen;
      activeLayer(renderData).objects.push(preview);
    }
    const snapshot = copyPaintData(renderData);
    if (paintTarget === 'base') {
      const hadTexture = !!g.basePaintTexture;
      g.basePaintData = snapshot;
      manager.updateSourcePaintTexture?.(g, 'base', { preview: true });
      manager.apply?.(g);
    } else if (paintTarget === 'replace') {
      const hadTexture = !!g.replacePaintTexture;
      g.replacePaintData = snapshot;
      manager.updateSourcePaintTexture?.(g, 'replace', { preview: true });
      manager.apply?.(g);
    } else {
      const hadTexture = !!g.paintTexture;
      g.paintData = snapshot;
      manager.updatePaintTexture?.(g, { preview: true });
      manager.apply?.(g);
    }
  }
  function updateSurfacePaintPreview(includeDraft = false) {
    if (!surfacePaintMode) return;
    surfacePreviewPendingDraft ||= includeDraft;
    if (surfacePreviewFrameId != null) return;
    // Coalesce vector edits to one texture update per display frame, not a
    // 50ms timer. Brush strokes bypass this path and stay on the persistent GPU RT.
    surfacePreviewFrameId = requestAnimationFrame(() => {
      surfacePreviewFrameId = null;
      flushSurfacePaintPreview(surfacePreviewPendingDraft);
    });
  }

  function drawSymmetryGuides(ctx) {
    const lineWidth = Math.max(2, width / 1400);
    const dash = Math.max(8, width / 170);
    const font = Math.max(14, width / 110);
    ctx.save();
    ctx.lineWidth = lineWidth;
    ctx.setLineDash([dash, dash * 0.55]);
    if (mirrorX) {
      ctx.strokeStyle = '#00dcff'; ctx.shadowColor = 'rgba(0,0,0,.85)'; ctx.shadowBlur = Math.max(3, width / 500);
      ctx.beginPath(); ctx.moveTo(symmetryX, 0); ctx.lineTo(symmetryX, height); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = '#00dcff'; ctx.fillRect(symmetryX - font * 1.4, 8, font * 2.8, font * 1.6);
      ctx.fillStyle = '#07202a'; ctx.font = `bold ${font}px system-ui`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(`X ${Math.round(symmetryX)}`, symmetryX, 8 + font * .8);
      ctx.setLineDash([dash, dash * .55]);
    }
    if (mirrorY) {
      ctx.strokeStyle = '#ffc857'; ctx.shadowColor = 'rgba(0,0,0,.85)'; ctx.shadowBlur = Math.max(3, width / 500);
      ctx.beginPath(); ctx.moveTo(0, symmetryY); ctx.lineTo(width, symmetryY); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = '#ffc857'; ctx.fillRect(8, symmetryY - font * .8, font * 2.8, font * 1.6);
      ctx.fillStyle = '#33220a'; ctx.font = `bold ${font}px system-ui`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(`Y ${Math.round(symmetryY)}`, 8 + font * 1.4, symmetryY);
    }
    ctx.restore();
  }

  function drawDraft(ctx) {
    ctx.save(); ctx.strokeStyle = tool === 'eraser' ? '#ff6b6b' : '#2d8cff'; ctx.fillStyle = 'rgba(45,140,255,.12)'; ctx.lineWidth = Math.max(1, Number(draft.strokeWidth || width / 1200)); ctx.setLineDash([8, 5]);
    if (draft.type === 'path') {
      const pts = [...draft.points];
      if (draft.cursor) pts.push({ ...draft.cursor, in: draft.cursor, out: draft.cursor });
      if (pts.length) {
        if (draft.brush && pts.length >= 2) {
          drawBrushPath(ctx, { ...draft, points: pts }, width, height, { mask: maskMode, brushResources: data.brushResources, symmetry: { x: symmetryX, y: symmetryY } });
        }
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
      if (obj.mirrorX) copies.push({ mirrorX: true, mirrorY: false, dx: symmetryX * 2 - 2 * cx, dy: 0 });
      if (obj.mirrorY) copies.push({ mirrorX: false, mirrorY: true, dx: 0, dy: symmetryY * 2 - 2 * cy });
      if (obj.mirrorX && obj.mirrorY) copies.push({ mirrorX: true, mirrorY: true, dx: symmetryX * 2 - 2 * cx, dy: symmetryY * 2 - 2 * cy });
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
    (ev.currentTarget?.setPointerCapture ? ev.currentTarget : canvas).setPointerCapture?.(ev.pointerId);
    const p = coord(ev), layer = activeLayer(data);
    cursorPos = p;
    const axisTolerance = Math.max(4, 10 / zoom);
    const nearX = !surfacePaintMode && mirrorX && Math.abs(p.x - symmetryX) <= axisTolerance;
    const nearY = !surfacePaintMode && mirrorY && Math.abs(p.y - symmetryY) <= axisTolerance;
    if (nearX || nearY) {
      const axis = nearX && nearY ? (Math.abs(p.x - symmetryX) <= Math.abs(p.y - symmetryY) ? 'x' : 'y') : nearX ? 'x' : 'y';
      symmetryDrag = axis; gesture = { kind: 'symmetry-axis', axis }; status.textContent = `Dragging ${axis.toUpperCase()} symmetry axis.`; return;
    }
    if (maskMode && !maskTargetLayer) { status.textContent = 'Add a texture-effect layer before drawing a mask.'; return; }
    if (!maskMode && g.paintVisible === false && ['brush','eraser','pen','rect','ellipse'].includes(tool)) manager.setPaintVisible?.(g, true);
    if (maskMode && (maskTargetLayer?._maskEditRevision ?? 0) !== maskTargetRevision) { status.textContent = 'The source mask changed. Close and reopen Draw Mask before editing it.'; return; }
    if (!maskMode && sourceIsLocked()) { status.textContent = 'The selected source texture is locked. Unlock it in the layer list first.'; return; }
    if (layer.locked) { status.textContent = 'This layer is locked. Unlock it in the layer list first.'; return; }
    if (tool === 'brush' || tool === 'eraser') {
      const isPen = ev.pointerType === 'pen';
      const rawPressure = Number(ev.pressure);
      const sample = { ...p, pressure: isPen ? clamp(Number.isFinite(rawPressure) && rawPressure > 0 ? rawPressure : 0.5, 0.05, 1, 1) : 1, tiltX: Number(ev.tiltX) || 0, tiltY: Number(ev.tiltY) || 0, twist: Number(ev.twist) || 0, time: Number(ev.timeStamp) || Date.now() };
      const strokeBrush = clone(brushRuntime);
      strokeBrush.size = brushWidth;
      if (strokeBrush.tipDataUrl) {
        const resourceId = selectedBrushId || 'imported-brush-tip';
        data.brushResources ||= {};
        data.brushResources[resourceId] = {
          tipDataUrl: strokeBrush.tipDataUrl,
          tipFrames: strokeBrush.tipFrames,
          pipeMode: strokeBrush.pipeMode,
          preserveColor: strokeBrush.preserveColor,
          firstFrameOnly: strokeBrush.firstFrameOnly,
        };
        strokeBrush.tipResourceId = resourceId;
        delete strokeBrush.tipDataUrl;
        delete strokeBrush.tipFrames;
      }
      const stroke = { id: newId(), points: [sample], color: maskMode ? maskColorCss() : brushColor, width: brushWidth, opacity: brushOpacity, brush: strokeBrush, erase: tool === 'eraser', mirrorX, mirrorY };
      layer.strokes.push(stroke); gesture = { kind: 'stroke', stroke };
      if (surfacePaintMode) {
        const resource = strokeBrush.tipResourceId ? data.brushResources?.[strokeBrush.tipResourceId] : null;
        onSurfacePreviewStart({
          color: stroke.color,
          opacity: stroke.opacity,
          brush: { ...strokeBrush, tipDataUrl: resource?.tipDataUrl || strokeBrush.tipDataUrl || resource?.tipFrames?.[0], size: brushWidth, preserveColor: !maskMode && !!strokeBrush.preserveColor, colorAsMask: maskMode || !!strokeBrush.colorAsMask },
          erase: stroke.erase,
          textureWidth: width,
          textureHeight: height,
        }, g);
        const surfaceHit = surfaceEventCoords.get(ev) ?? surfacePointFromEvent(ev);
        if (surfaceHit) onSurfacePreview(surfaceHit, sample.pressure);
      } else if (maskMode) refreshMaskOutput(false);
      draw(); return;
    }
    if (tool === 'pen') {
      if (!draft) {
        selectedId = null;
        draft = { type: 'path', points: [], ...currentStyle(), mirrorX, mirrorY };
        if (brushPathsEnabled) Object.assign(draft, currentBrushPathProperties());
      }
      if (draft.points.length > 2 && Math.hypot(p.x - draft.points[0].x, p.y - draft.points[0].y) < Math.max(12, width / 160)) {
        draft.closed = true; finishPath(); return;
      }
      draft.cursor = null;
      const pressure = ev.pointerType === 'pen' ? clamp(Number(ev.pressure) > 0 ? Number(ev.pressure) : 0.5, 0.05, 1, 1) : 1;
      const surfaceScreen = surfacePaintMode && ev.currentTarget === previewCanvas ? surfaceLocalPoint(ev) : null;
      const anchor = { x: p.x, y: p.y, pressure, tiltX: Number(ev.tiltX) || 0, tiltY: Number(ev.tiltY) || 0, twist: Number(ev.twist) || 0, in: { x: p.x, y: p.y }, out: { x: p.x, y: p.y }, ...(surfaceScreen ? { surfaceScreen, surfaceAnchor: surfaceAnchorFromEvent(ev) } : {}) };
      draft.points.push(anchor); finishPathBtn.disabled = draft.points.length < 2; gesture = { kind: 'pen-handle', anchor, start: p, moved: false }; if (surfacePaintMode) updateSurfacePaintPreview(true); else if (maskMode) refreshMaskOutput(false, true); draw(); return;
    }
    if (tool === 'rect' || tool === 'ellipse') {
      draft = { type: tool, x: p.x, y: p.y, w: 0, h: 0, ...currentStyle(), mirrorX, mirrorY };
      if (surfacePaintMode && ev.currentTarget === previewCanvas) draft.surfaceStartScreen = surfaceLocalPoint(ev);
      gesture = { kind: 'shape', start: p }; draw(); return;
    }
    if (tool === 'text') {
      const text = prompt('Text to place on the texture');
      if (text) { layer.objects.push({ id: newId(), type: 'text', x: p.x, y: p.y, text, fontSize: Math.max(18, Math.round(width / 32)), fontFamily: 'sans-serif', fill: maskMode ? maskColorCss() : fillColor, stroke: 'transparent', strokeWidth, opacity, mirrorX, mirrorY }); selectedId = layer.objects.at(-1).id; commit(); renderProperties(); }
      return;
    }
    const selected = layer.objects.find((obj) => obj.id === selectedId);
    if (selected) {
      const handle = pointHandle(p, selected);
      if (handle) {
        selectedPointIndex = handle.index;
        renderProperties();
        gesture = { kind: 'point', handle, last: p };
        return;
      }
      const b = boundsOf(selected), corner = Math.max(12, width / 140);
      const corners = [{ x:b.x,y:b.y, sx:-1,sy:-1 },{ x:b.x+b.w,y:b.y,sx:1,sy:-1 },{ x:b.x,y:b.y+b.h,sx:-1,sy:1 },{ x:b.x+b.w,y:b.y+b.h,sx:1,sy:1 }];
      const grip = corners.find((c) => Math.hypot(c.x-p.x,c.y-p.y) < corner);
      if (grip) { gesture = { kind:'resize', start:p, startBounds:b, original:clone(selected), grip }; return; }
    }
    const hit = hitObject(p);
    const obj = hit?.obj;
    selectedId = obj?.id ?? null;
    selectedPointIndex = null;
    if (obj) gesture = { kind: 'move', last: p, mirrorX: hit.mirrorX, mirrorY: hit.mirrorY };
    renderProperties(); renderLayers();
  }
  function pointerMove(ev) {
    if (gesture?.kind === 'symmetry-axis') {
      const p = coord(ev);
      if (gesture.axis === 'x') setSymmetryAxis('x', p.x, false); else setSymmetryAxis('y', p.y, false);
      return;
    }
    if (!gesture) {
      cursorPos = coord(ev);
      const axisTolerance = Math.max(5, 12 / zoom);
      const overXAxis = !surfacePaintMode && mirrorX && Math.abs(cursorPos.x - symmetryX) <= axisTolerance;
      const overYAxis = !surfacePaintMode && mirrorY && Math.abs(cursorPos.y - symmetryY) <= axisTolerance;
      if (!surfacePaintMode) canvas.style.cursor = overXAxis ? 'ew-resize' : overYAxis ? 'ns-resize'
        : tool === 'select' ? 'default' : tool === 'text' ? 'text' : 'crosshair';
      if (draft?.type === 'path') draft.cursor = {
        ...cursorPos,
        pressure: ev.pointerType === 'pen' ? clamp(Number(ev.pressure) > 0 ? Number(ev.pressure) : 0.5, 0.05, 1, 1) : 1,
        tiltX: Number(ev.tiltX) || 0, tiltY: Number(ev.tiltY) || 0, twist: Number(ev.twist) || 0,
      };
      requestSurfaceEditorDraw();
      return;
    }
    const p = coord(ev), layer = activeLayer(data);
    cursorPos = p;
    if (gesture.kind === 'stroke') {
      const pts = gesture.stroke.points;
      const coalesced = !surfacePaintMode && typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [];
      const samples = coalesced.length ? coalesced : [ev];
      for (const eventSample of samples) {
        const samplePoint = coord(eventSample);
        const isPen = eventSample.pointerType === 'pen';
        const rawPressure = Number(eventSample.pressure);
        const sample = {
          ...samplePoint,
          pressure: isPen ? clamp(Number.isFinite(rawPressure) && rawPressure > 0 ? rawPressure : 0.5, 0.05, 1, 1) : 1,
          tiltX: Number(eventSample.tiltX) || 0,
          tiltY: Number(eventSample.tiltY) || 0,
          twist: Number(eventSample.twist) || 0,
          time: Number(eventSample.timeStamp) || Date.now(),
        };
        const last = pts.at(-1);
        if (Math.hypot(sample.x - last.x, sample.y - last.y) > Math.max(0.35, brushWidth / 18)
          || Math.abs((sample.pressure || 1) - (last.pressure || 1)) > 0.015
          || Math.abs(sample.tiltX - (last.tiltX || 0)) > 1
          || Math.abs(sample.tiltY - (last.tiltY || 0)) > 1) pts.push(sample);
      }
      if (!surfacePaintMode && maskMode) refreshMaskOutput(false);
      requestSurfaceEditorDraw();
    } else if (gesture.kind === 'pen-handle') {
      draft.cursor = null;
      if (Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > 2) {
        gesture.moved = true;
        const dx = p.x - gesture.anchor.x, dy = p.y - gesture.anchor.y;
        gesture.anchor.out = { x: p.x, y: p.y };
        gesture.anchor.in = { x: gesture.anchor.x - dx, y: gesture.anchor.y - dy };
        if (surfacePaintMode && ev.currentTarget === previewCanvas) {
          const handleScreen = surfaceLocalPoint(ev);
          const anchorScreen = gesture.anchor.surfaceScreen || handleScreen;
          const sx = handleScreen.x - anchorScreen.x, sy = handleScreen.y - anchorScreen.y;
          gesture.anchor.surfaceOutScreen = handleScreen;
          gesture.anchor.surfaceInScreen = { x: anchorScreen.x - sx, y: anchorScreen.y - sy };
          const handleAnchor = surfaceAnchorFromEvent(ev);
          gesture.anchor.surfaceOutAnchor = handleAnchor;
          gesture.anchor.surfaceInAnchor = handleAnchor ? surfaceAnchorAtUv(handleAnchor, gesture.anchor.in) : null;
        }
        if (ev.pointerType === 'pen' && Number(ev.pressure) > 0) gesture.anchor.pressure = clamp(Number(ev.pressure), 0.05, 1, 1);
        gesture.anchor.tiltX = Number(ev.tiltX) || 0; gesture.anchor.tiltY = Number(ev.tiltY) || 0; gesture.anchor.twist = Number(ev.twist) || 0;
      }
      if (surfacePaintMode) updateSurfacePaintPreview(true); else if (maskMode) refreshMaskOutput(false, true);
      requestSurfaceEditorDraw();
    } else if (gesture.kind === 'shape') {
      draft.w = p.x - gesture.start.x; draft.h = p.y - gesture.start.y;
      if (surfacePaintMode && ev.currentTarget === previewCanvas) draft.surfaceCursorScreen = surfaceLocalPoint(ev);
      if (surfacePaintMode) updateSurfacePaintPreview(true); else if (maskMode) refreshMaskOutput(false, true); requestSurfaceEditorDraw();
    } else if (gesture.kind === 'move') {
      const obj = layer.objects.find((x) => x.id === selectedId); if (!obj) return;
      const dx = (p.x - gesture.last.x) * (gesture.mirrorX ? -1 : 1);
      const dy = (p.y - gesture.last.y) * (gesture.mirrorY ? -1 : 1);
      moveObject(obj, dx, dy); if (surfacePaintMode) refreshSurfaceAnchors(obj); gesture.last = p; if (surfacePaintMode) updateSurfacePaintPreview(false); else if (maskMode) refreshMaskOutput(false); requestSurfaceEditorDraw();
    } else if (gesture.kind === 'point') {
      const obj = layer.objects.find((x) => x.id === selectedId); if (!obj) return;
      const pt = obj.points[gesture.handle.index], dx = p.x - gesture.last.x, dy = p.y - gesture.last.y;
      if (gesture.handle.kind === 'anchor') {
        pt.x = p.x; pt.y = p.y;
        for (const k of ['in','out']) if (pt[k]) { pt[k].x += dx; pt[k].y += dy; }
        const nextAnchor = surfaceAnchorFromEvent(ev);
        if (nextAnchor) {
          pt.surfaceAnchor = nextAnchor;
          pt.surfaceInAnchor = surfaceAnchorAtUv(nextAnchor, pt.in);
          pt.surfaceOutAnchor = surfaceAnchorAtUv(nextAnchor, pt.out);
        }
      } else {
        pt[gesture.handle.key] = { x: p.x, y: p.y };
        const nextAnchor = surfaceAnchorFromEvent(ev);
        if (nextAnchor) {
          pt[gesture.handle.key === 'in' ? 'surfaceInAnchor' : 'surfaceOutAnchor'] = nextAnchor;
          const opposite = gesture.handle.key === 'in' ? 'out' : 'in';
          pt[opposite === 'in' ? 'surfaceInAnchor' : 'surfaceOutAnchor'] = surfaceAnchorAtUv(nextAnchor, pt[opposite]);
        }
      }
      gesture.last = p; if (surfacePaintMode) updateSurfacePaintPreview(false); else if (maskMode) refreshMaskOutput(false); requestSurfaceEditorDraw();
    } else if (gesture.kind === 'resize') {
      const obj = layer.objects.find((x) => x.id === selectedId); if (!obj) return;
      const b = gesture.startBounds, g0 = gesture.grip;
      const nx = g0.sx < 0 ? p.x : b.x, ny = g0.sy < 0 ? p.y : b.y;
      const nw = Math.max(2, g0.sx < 0 ? b.x+b.w-p.x : p.x-b.x), nh = Math.max(2, g0.sy < 0 ? b.y+b.h-p.y : p.y-b.y);
      const scaled = clone(gesture.original); scaleObject(scaled, b, { x:nx, y:ny, w:nw, h:nh }); Object.assign(obj, scaled); if (surfacePaintMode) refreshSurfaceAnchors(obj); if (surfacePaintMode) updateSurfacePaintPreview(false); else if (maskMode) refreshMaskOutput(false); requestSurfaceEditorDraw();
    }
  }
  function pointerUp() {
    if (!gesture) return;
    const kind = gesture.kind;
    gesture = null;
    if (kind === 'symmetry-axis') {
      symmetryDrag = null; data.symmetry = { x: symmetryX, y: symmetryY };
      if (maskMode) { maskPaintData = copyPaintData(data); if ((maskTargetLayer?._maskEditRevision ?? 0) === maskTargetRevision) manager.persistPaintMaskDocument?.(g, maskTargetLayer, maskPaintData, maskTargetRevision); }
      else persistCurrentTarget(false);
      draw(); return;
    }
    if (kind === 'pen-handle') { if (draft) draft.cursor = null; draw(); drawSurfaceOverlay(); return; }
    if (kind === 'shape' && draft) {
      const obj = { id:newId(), ...draft };
      delete obj.cursor; delete obj.surfaceCursorScreen; delete obj.surfaceStartScreen;
      if (obj.w < 0) { obj.x += obj.w; obj.w = -obj.w; }
      if (obj.h < 0) { obj.y += obj.h; obj.h = -obj.h; }
      if (Math.abs(obj.w) > 2 && Math.abs(obj.h) > 2) { activeLayer(data).objects.push(obj); selectedId = obj.id; }
      draft = null; commit(); renderProperties(); return;
    }
    if (kind === 'stroke' || kind === 'move' || kind === 'point' || kind === 'resize') {
      // The visible world-space dabs are transient; bake the editable UV document on release.
      const gpuBrushStroke = false;
      commit({ deferSurfaceRaster: gpuBrushStroke });
    }
  }
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointercancel', pointerUp);

  // Direct model painting reuses the exact same tools and data model as UV painting.
  // The renderer-side raycaster supplies UV pixel coordinates for each pointer sample.
  function surfacePointFromEvent(ev) {
    if (!surfaceRaycast || !previewCanvas) return null;
    const includeAnchor = tool === 'pen' || tool === 'select';
    const includeWorld = tool === 'eraser' || tool === 'brush';
    try { return surfaceRaycast(ev.clientX, ev.clientY, g, width, height, { includeAnchor, includeWorld }); }
    catch (err) { console.warn('[texture paint] surface raycast failed:', err); return null; }
  }
  function surfaceAnchorFromEvent(ev) {
    const hit = ev && surfaceEventCoords.get(ev);
    return hit?.surfaceAnchor ?? null;
  }
  function surfacePointerDown(ev) {
    if (!surfacePaintMode || ev.button !== 0 || !previewCanvas) return;
    surfacePointerScreen = surfaceLocalPoint(ev);
    const point = surfacePointFromEvent(ev);
    if (!point) { status.textContent = 'Aim at the selected model texture to begin painting.'; return; }
    ev.preventDefault();
    surfacePointerId = ev.pointerId;
    surfaceNeedsNewSegment = false;
    lastSurfaceSample = { x: ev.clientX, y: ev.clientY, uv: point };
    previewCanvas.setPointerCapture?.(ev.pointerId);
    surfaceEventCoords.set(ev, point);
    pointerDown(ev);
    drawSurfaceOverlay();
  }
  function makeSurfaceSyntheticEvent(ev, point) {
    return {
      button: 0, pointerId: ev.pointerId, pointerType: ev.pointerType || 'mouse',
      pressure: Number(ev.pressure) || 0, tiltX: Number(ev.tiltX) || 0, tiltY: Number(ev.tiltY) || 0,
      twist: Number(ev.twist) || 0, timeStamp: Number(ev.timeStamp) || Date.now(),
      clientX: ev.clientX, clientY: ev.clientY, currentTarget: previewCanvas,
      setPointerCapture: () => {}, getCoalescedEvents: () => [], preventDefault: () => {},
      stopPropagation: () => {},
      __uvPoint: point,
    };
  }
  function processSurfacePointerMove(ev) {
    if (!surfacePaintMode || !previewCanvas) return;
    if (surfacePointerId != null && ev.pointerId !== surfacePointerId) return;
    surfacePointerScreen = surfaceLocalPoint(ev);
    const point = surfacePointFromEvent(ev);
    if (!point) {
      cursorPos = null;
      if (surfacePointerId === ev.pointerId && gesture) {
        const drawingTool = ['brush', 'eraser', 'pen', 'rect', 'ellipse'].includes(tool);
        if (drawingTool) {
          if (tool === 'pen' && draft?.type === 'path') finishPath();
          else pointerUp();
          surfaceNeedsNewSegment = true;
          // pointerUp/commit already flushed and selected whether to keep the GPU target.
        } else pointerUp();
      }
      lastSurfaceSample = null;
      requestSurfaceEditorDraw();
      return;
    }
    // A small screen movement can jump a long distance in UV space at a UV seam.
    // Split the current stroke/path instead of drawing a distracting line across islands.
    if (surfacePointerId === ev.pointerId && lastSurfaceSample) {
      const screenDistance = Math.hypot(ev.clientX - lastSurfaceSample.x, ev.clientY - lastSurfaceSample.y);
      const uvDistance = Math.hypot(point.x - lastSurfaceSample.uv.x, point.y - lastSurfaceSample.uv.y);
      if (screenDistance < 48 && uvDistance > Math.max(width, height) * 0.15 && gesture) {
        if (tool === 'pen' && draft?.type === 'path') finishPath();
        else pointerUp();
        surfaceNeedsNewSegment = ['brush', 'eraser', 'pen', 'rect', 'ellipse'].includes(tool);
      }
    }
    surfaceEventCoords.set(ev, point);
    if (surfacePointerId === ev.pointerId && surfaceNeedsNewSegment) {
      const synthetic = makeSurfaceSyntheticEvent(ev, point);
      surfaceEventCoords.set(synthetic, point);
      pointerDown(synthetic);
      surfaceNeedsNewSegment = false;
      lastSurfaceSample = { x: ev.clientX, y: ev.clientY, uv: point };
      return;
    }
    if (surfacePointerId === ev.pointerId || surfacePointerId == null) pointerMove(ev);
    if (surfacePointerId === ev.pointerId && gesture?.kind === 'stroke' && (tool === 'brush' || tool === 'eraser')) {
      onSurfacePreview(point, ev.pointerType === 'pen' && Number(ev.pressure) > 0 ? ev.pressure : 1);
    }
    if (surfacePointerId === ev.pointerId) lastSurfaceSample = { x: ev.clientX, y: ev.clientY, uv: point };
    drawSurfaceOverlay();
  }
  function surfacePointerMove(ev) {
    const coalesced = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : [];
    const source = coalesced.length ? coalesced[coalesced.length - 1] : ev;
    pendingSurfaceMove = {
      pointerId: source.pointerId ?? ev.pointerId,
      button: source.button ?? ev.button,
      clientX: source.clientX,
      clientY: source.clientY,
      pointerType: source.pointerType || ev.pointerType || 'mouse',
      pressure: Number(source.pressure ?? ev.pressure) || 0,
      tiltX: Number(source.tiltX ?? ev.tiltX) || 0,
      tiltY: Number(source.tiltY ?? ev.tiltY) || 0,
      twist: Number(source.twist ?? ev.twist) || 0,
      timeStamp: Number(source.timeStamp ?? ev.timeStamp) || performance.now(),
      currentTarget: previewCanvas,
      preventDefault: () => {},
      stopPropagation: () => {},
      setPointerCapture: () => {},
      getCoalescedEvents: () => [],
    };
    if (surfaceMoveFrameId != null) return;
    surfaceMoveFrameId = requestAnimationFrame(() => {
      surfaceMoveFrameId = null;
      const sample = pendingSurfaceMove;
      pendingSurfaceMove = null;
      if (sample) processSurfacePointerMove(sample);
    });
  }
  function flushPendingSurfaceMove(pointerId) {
    if (!pendingSurfaceMove || (pointerId != null && pendingSurfaceMove.pointerId !== pointerId)) return;
    if (surfaceMoveFrameId != null) cancelAnimationFrame(surfaceMoveFrameId);
    surfaceMoveFrameId = null;
    const sample = pendingSurfaceMove;
    pendingSurfaceMove = null;
    processSurfacePointerMove(sample);
  }
  function surfacePointerUp(ev) {
    if (surfacePointerId !== ev.pointerId) return;
    flushPendingSurfaceMove(ev.pointerId);
    if (gesture) pointerUp();
    surfacePointerId = null;
    surfaceNeedsNewSegment = false;
    lastSurfaceSample = null;
    drawSurfaceOverlay();
  }
  if (previewCanvas) {
    previewCanvas.addEventListener('dblclick', (ev) => {
      if (!surfacePaintMode || tool !== 'select') return;
      const hit = surfacePointFromEvent(ev);
      if (!hit) return;
      const object = activeLayer(data).objects.find((entry) => entry.id === selectedId && entry.type === 'path');
      if (object) insertPointOnPath(object, hit, hit.surfaceAnchor, surfaceLocalPoint(ev));
    });
    previewCanvas.addEventListener('pointerleave', () => { if (surfacePointerId == null) { surfacePointerScreen = null; drawSurfaceOverlay(); } });
    previewCanvas.addEventListener('pointerdown', surfacePointerDown);
    previewCanvas.addEventListener('pointermove', surfacePointerMove);
    previewCanvas.addEventListener('pointerup', surfacePointerUp);
    previewCanvas.addEventListener('pointercancel', surfacePointerUp);
  }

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
  canvas.addEventListener('pointerleave', () => { if (!gesture) { cursorPos = null; canvas.style.cursor = tool === 'select' ? 'default' : tool === 'text' ? 'text' : 'crosshair'; draw(); } });
  canvas.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    if (tool === 'pen' && draft) { finishPath(); return; }
    if (tool !== 'select') return;
    const p = coord(ev);
    const hit = hitObject(p);
    const object = selectedId ? activeLayer(data).objects.find((entry) => entry.id === selectedId && entry.type === 'path') : hit?.obj;
    if (object?.type === 'path') insertPointOnPath(object, p);
  });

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
      brushPathCheck.disabled = obj.type !== 'path';
      if (obj.type === 'path') {
        brushPathCheck.checked = !!obj.brush;
        if (obj.brush) restoreBrushControlsFromPath(obj);
      }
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
      const selectedPoint = obj.type === 'path' && Number.isInteger(selectedPointIndex) ? obj.points[selectedPointIndex] : null;
      pointSizeInput.disabled = !selectedPoint;
      smoothPointBtn.disabled = !selectedPoint;
      sharpPointBtn.disabled = !selectedPoint;
      if (selectedPoint) pointSizeInput.value = String(Math.round(Number(selectedPoint.size ?? obj.strokeWidth ?? 2)));
    } else {
      brushPathCheck.disabled = false;
      brushPathCheck.checked = brushPathsEnabled;
      pointSizeInput.disabled = true;
      smoothPointBtn.disabled = true;
      sharpPointBtn.disabled = true;
    }
  }

  function currentImageCanvas(includeArt = true) {
    const result = document.createElement('canvas'); result.width = width; result.height = height;
    const ctx = result.getContext('2d');
    const source = sourceForTarget();
    if (source) ctx.drawImage(source, 0, 0, width, height); else { ctx.fillStyle = '#fff'; ctx.fillRect(0,0,width,height); }
    if (includeArt) ctx.drawImage(renderArtwork(data, width, height), 0, 0, width, height);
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
    const svg = artworkSvg(data, width, height, { symmetry: { x: symmetryX, y: symmetryY } });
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
