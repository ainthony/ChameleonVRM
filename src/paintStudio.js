import paintHtml from './paintUi.html?raw';
import paintCss from './paintUi.css?raw';
import { textureSig } from './avatarLibrary.js';

/**
 * Texture painting. The painter (src/studio, loaded the first time it is opened) runs inside this page on the
 * avatar's own renderer, scene and camera, so tracking keeps driving the avatar while you paint on it. It paints
 * into one transparent GPU texture per ChameleonVRM texture; that texture is drawn over the original by the flat
 * shader (uPaint), and a picture of it is kept for saving and for the exported .vrm.
 *
 * Painted textures are `TextureManager` groups (props included, see TextureManager.syncProps).
 */
export function initPaintStudio({ manager, props, getActive, toast, scene, renderer, camera, canvas, getRoot, setViewHost, controls }) {
  let root = null; // #paintui
  let api = null; // window.__paint
  let loading = null;
  let open = false;
  let epoch = 0; // bumped whenever an avatar loads: the painter rebuilds its textures for it
  let moved = null; // where the canvas and the textures panel live when the painter is closed
  const settleTimers = new Map();
  const el = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- what can be painted ----
  const groupById = (id) => manager.groups.find((g) => g.key === id) ?? null;
  /** Props are textures too (see TextureManager.syncProps), so they are painted like any other texture. */
  const paintable = (g) => g.materials.length && g.meshes.some((m) => m.geometry?.attributes?.uv);
  const groups = () => manager.groups.filter(paintable).map((g) => ({ id: g.key, key: g.key, name: g.label, materials: g.materials }));

  function baseImage(id) {
    const g = groupById(id);
    const img = (g?.replace?.texture ?? g?.map)?.image;
    if (!img) return null;
    if ((img.naturalWidth ?? img.videoWidth ?? img.width ?? 0) === 0) return null;
    return img;
  }

  const host = {
    canvas,
    config: { renderer, scene, camera, root: getRoot, groups, baseImage },
    bindLive(id, texture) {
      const g = groupById(id);
      if (g) manager.setPaintLive(g, texture);
    },
    bindMask(id, layerId, texture) {
      const g = groupById(id);
      const layer = g?.layers.find((l) => String(l.id) === layerId);
      if (g && layer) manager.setMaskLive(g, layer, texture);
    },
    settled(id) {
      clearTimeout(settleTimers.get(id));
      settleTimers.set(id, setTimeout(() => settleNow(id), 700));
    },
    selected(id) {
      const g = groupById(id);
      for (const x of manager.groups) x.open = x === g;
      manager.emit();
      requestAnimationFrame(() => document.querySelector('#texDock .tx-group.open, #texDock .open')?.scrollIntoView?.({ block: 'nearest' }));
    },
    maskLayers(id) {
      const g = groupById(id);
      return g
        ? g.layers.map((l, i) => ({ id: String(l.id), label: `Effect layer ${i + 1}${l.layer?.name ? ` · ${l.layer.name}` : ''}`, texture: l.mask?.texture ?? null }))
        : [];
    },
    async maskDone(id, layerId, canvasEl) {
      const g = groupById(id);
      const layer = g?.layers.find((l) => String(l.id) === layerId);
      if (!g || !layer) return;
      const blob = await new Promise((r) => canvasEl.toBlob(r, 'image/png'));
      if (!blob) return;
      await manager.setFile(g, 'mask', new File([blob], 'drawn-mask.png', { type: 'image/png' }), layer);
    },
    maskMode() {},
  };

  /** Keep a picture of the painted texture (for saving and export), or drop it when nothing is painted. */
  function settleNow(id) {
    clearTimeout(settleTimers.get(id));
    settleTimers.delete(id);
    const r = api?.readPaint(id);
    if (!r) return;
    let any = false;
    for (let i = 3; i < r.data.length; i += 4) if (r.data[i]) { any = true; break; }
    const g = groupById(id);
    if (!g) return;
    if (!any) {
      if (g.paintCanvas) manager.setPaintCanvas(g, null);
      return;
    }
    const c = document.createElement('canvas');
    c.width = r.width;
    c.height = r.height;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.data.buffer, r.data.byteOffset, r.data.length), r.width, r.height), 0, 0);
    manager.setPaintCanvas(g, c);
  }

  // props are added or removed: the painter's list of textures follows
  props.onChange(() => api?.refreshGroups());

  // ---------------------------------------------------------------- the workspace ----
  async function ensureWorkspace() {
    if (root) return true;
    if (loading) return loading;
    loading = (async () => {
      toast('Loading the painter…', 0);
      const style = document.createElement('style');
      style.id = 'paintui-css';
      style.textContent = paintCss;
      document.head.append(style);
      const holder = document.createElement('div');
      holder.innerHTML = paintHtml;
      root = holder.firstElementChild;
      document.body.append(root);
      // the app's own models of "which texture is selected" and "which tool is next" live in the painter
      window.__paintHost = host;
      await import('./studio/main.ts');
      api = window.__paint;
      wireButtons();
      new ResizeObserver(() => window.dispatchEvent(new Event('resize'))).observe(el('viewSlot'));
      toast('Painter ready.', 1500);
      return true;
    })().catch((err) => {
      console.error(err);
      toast(`Couldn't load the painter: ${err.message}`, 8000);
      root?.remove();
      root = null;
      loading = null;
      return false;
    });
    return loading;
  }

  function wireButtons() {
    el('done').onclick = () => close();
    el('pbPause').onclick = () => { controls.toggleFreeze(); updateButtons(); };
    el('pbCam').onclick = async () => { await controls.toggleCamera(); updateButtons(); };
    el('pbTpose').onclick = () => { controls.tpose(); updateButtons(); };
    el('pbReset').onclick = () => { controls.resetPosition(); updateButtons(); };
    el('togLeft').title = 'Show or hide the textures panel';
  }

  function updateButtons() {
    if (!root) return;
    const frozen = controls.isFrozen();
    el('pbPause').textContent = frozen ? 'Resume Animations' : 'Pause Animations';
    const on = controls.isTracking();
    el('pbCam').textContent = `Camera: ${on ? 'On' : 'Off'}`;
    el('pbCam').classList.toggle('is-on', on);
    el('pbTpose').classList.toggle('on', controls.isTposed());
  }

  async function show(groupId) {
    const a = getActive();
    if (!a?.file) return toast('Load a model first.');
    if (!(await ensureWorkspace())) return;
    if (open) return api.select(groupId);
    open = true;
    root.hidden = false;
    document.body.classList.add('painting');
    // the avatar's canvas and the textures panel move into the workspace (and come back when it closes)
    moved = {
      canvas: { parent: canvas.parentElement, next: canvas.nextSibling },
      panel: null,
    };
    el('viewSlot').append(canvas);
    const panel = document.getElementById('panel-textures');
    if (panel) {
      moved.panel = { el: panel, parent: panel.parentElement, next: panel.nextSibling, hidden: panel.hidden };
      el('texDock').append(panel);
      panel.hidden = false;
      panel.classList.add('in-paint');
    }
    manager.paintUi = { active: true, select: (g) => api?.select(g.key), editMask: (g, layer) => api?.startMask?.(g.key, String(layer.id)) };
    manager.emit();
    setViewHost(el('viewSlot'));
    await api.open(textureSig(a.file), epoch, groupId ?? null);
    updateButtons();
    const sync = setInterval(() => (open ? updateButtons() : clearInterval(sync)), 400);
  }

  async function close() {
    if (!open) return;
    open = false;
    controls.releasePose?.();
    await api.close();
    for (const id of [...settleTimers.keys()]) settleNow(id);
    manager.paintUi = null;
    if (moved?.canvas) moved.canvas.parent?.insertBefore(canvas, moved.canvas.next);
    if (moved?.panel) {
      const { el: panel, parent, next, hidden } = moved.panel;
      parent.insertBefore(panel, next);
      panel.classList.remove('in-paint');
      panel.hidden = hidden;
    }
    moved = null;
    setViewHost(null);
    root.hidden = true;
    document.body.classList.remove('painting');
    manager.emit();
  }

  return {
    open: (groupId) => show(groupId),
    close,
    /** Called every frame by the app, after the avatar is posed and before it renders. */
    frame() { if (open && api) api.frame(); },
    get isOpen() { return open; },
    /** A new avatar loaded: the painter starts again from this model's saved session next time. */
    newAvatar() { epoch++; api?.reset(); },
  };
}
