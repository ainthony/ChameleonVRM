import paintHtml from './paintUi.html?raw';
import paintCss from './paintUi.css?raw';
import { textureSig } from './avatarLibrary.js';
import { buildProject, readProject, fileHash, PROJECT_EXT } from './project.js';
import { t } from './i18n/index.js';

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
    el('pjSave').onclick = () => saveProject();
    el('pjOpen').onclick = () => el('pjFile').click();
    el('pjFile').onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) await openProject(f);
    };
    el('pbPause').onclick = () => { controls.toggleFreeze(); updateButtons(); };
    el('pbCam').onclick = async () => { await controls.toggleCamera(); updateButtons(); };
    el('pbTpose').onclick = () => { controls.tpose(); updateButtons(); };
    el('pbReset').onclick = () => { controls.resetPosition(); updateButtons(); };
    el('togLeft').title = 'Show or hide the textures panel';
  }

  // ---------------------------------------------------------------- project files ----
  /** Save the paint as a .cvrmpaint: asks where to put it when the browser can, otherwise downloads it. */
  async function saveProject() {
    const a = getActive();
    if (!a?.file || !api) return toast(t('Load a model first.'));
    const name = `${a.file.name.replace(/\.[^.]+$/, '')}${PROJECT_EXT}`;
    let handle = null;
    if (window.showSaveFilePicker) {
      try { // asked first, while the click still counts as a user action
        handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'ChameleonVRM paint project', accept: { 'application/zip': [PROJECT_EXT] } }] });
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    try {
      const blob = await buildProject({ data: await api.exportProject(), file: a.file, includeModel: el('pjModel').checked });
      if (handle) {
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
      } else {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      }
      toast(t('Saved {0}.', handle?.name ?? name), 4000);
    } catch (err) {
      console.error(err);
      toast(`Couldn't save: ${err.message}`, 6000);
    }
  }

  /** Apply a read project to the loaded model. The painter is opened out of sight when it is not already. */
  async function applyProject(project) {
    const a = getActive();
    if (!a?.file) return toast(t('Load a model first.'));
    const m = project.meta.model;
    const same = m?.sha256 ? (await fileHash(a.file)) === m.sha256 : m && m.name === a.file.name && m.size === a.file.size;
    const keys = new Set(manager.groups.map((g) => g.key));
    const fits = Object.keys(project.data.paint).filter((k) => keys.has(k)).length;
    if (!same && !fits) return toast(t('That project is for a different model ({0}). Load that model first.', m?.name ?? '?'), 7000);
    if (!(await ensureWorkspace())) return;
    const wasOpen = open;
    if (!wasOpen) await api.open(textureSig(a.file), epoch, null);
    const n = await api.importProject(project.data);
    if (!wasOpen) await api.close();
    toast(t('Project opened. {0} textures restored.', n), 4000);
  }

  async function openProject(file) {
    try {
      await applyProject(await readProject(file));
    } catch (err) {
      toast(t(err.message), 6000);
    }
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
    openProject,
    applyProject,
    close,
    /** Called every frame by the app, after the avatar is posed and before it renders. */
    frame() { if (open && api) api.frame(); },
    get isOpen() { return open; },
    /** A new avatar loaded: the painter starts again from this model's saved session next time. */
    newAvatar() { epoch++; api?.reset(); },
  };
}
