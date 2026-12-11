import { solveArm } from './limbs.js';
import { initI18n, bindLangSelect, t } from './i18n/index.js';
import { unzip } from './unzip.js';
import { initDropZone } from './dropZone.js';
import * as THREE from 'three';
import { loadVRM, disposeVRM } from './avatar.js';
import { applyFlatShading, screenSize, setLighting } from './flatMaterial.js';
import { TextureManager } from './textures.js';
import { initTexturePanel } from './texturePanel.js';
import { initPaintStudio } from './paintStudio.js';
import { fetchRemote } from './remote.js';
import { exportVrm } from './exportVrm.js';
import { initExportPanel } from './exportPanel.js';
import { PropManager } from './props.js';
import { initPropsPanel } from './propsPanel.js';
import { hydrateIcons } from './icons.js';
import {
  Tracker,
  applyFaceRig,
  applyPoseRig,
  applyHandRigs,
  applyExpressions,
  recordReaction,
  reactionLevel,
  startExpressionCalibration,
  startPositionCalibration,
  resetPositionCalibration,
  updatePositionCalibration,
  isPositionCalibrated,
  PERF,
  LEVELS,
  relaxFace,
  restBody,
  relaxHands,
  settings,
} from './tracking.js';
import { loadPrefs, savePrefs, saveFile, loadFile, removeFile } from './storage.js';
import { makeZip } from './zip.js';
import { readProject, fileHash } from './project.js';
import {
  listSaved, saveAvatar, loadSaved, deleteSaved, setSavedThumb, migrateLegacy, textureSig,
  fetchExamples, fetchExampleFile, fetchExampleAsset, fetchPreset, exampleThumb, setExampleThumb,
} from './avatarLibrary.js';
import { initAvatarPanel } from './avatarPanel.js';
import { enhanceSliders } from './sliderNumber.js';
import { enhanceDuals } from './rangeDual.js';
import { createTrackView } from './trackView.js';
import { History } from './history.js';
import { confirmDialog } from './dialog.js';

enhanceSliders(); // a typing box beside every slider

const $ = (id) => document.getElementById(id);
const STALE_MS = 500; // treat a tracker as "lost" after this long without a result

// ---------------------------------------------------------------- prefs ----
const DEFAULT_VIEW = { yaw: 0, pitch: 0, x: 0, y: 0, zoom: 1 };
const prefs = loadPrefs({
  v: 5,
  lastAvatar: '',
  lighting: { tint: '#ffffff', gain: 1, hue: 0, sat: 1 },
  bg: '#00b140', // chroma green for OBS-style keying
  bgImage: false, // a custom picture is saved in the browser (key 'bg-image')
  bgClear: false, // true: transparent canvas over a checkerboard
  view: { ...DEFAULT_VIEW },
  ...settings,
});
if (!prefs.exprEnabled || typeof prefs.exprEnabled !== 'object') prefs.exprEnabled = { ...settings.exprEnabled };
// v3 changed what "mirror" means and added body/hand settings: drop stale direction flags.
if (prefs.v < 3) {
  for (const k of ['mirror', 'swapBlink', 'flipEyeX', 'flipEyeY', 'body']) {
    prefs[k] = settings[k];
  }
  prefs.v = 3;
}
// v4: arms and fingers are automatic now (no checkboxes), and "swap hands" is gone.
if (prefs.v < 4) {
  prefs.arms = prefs.arms3d = prefs.hands = true;
  prefs.v = 4;
}
Object.keys(settings).forEach((k) => (settings[k] = prefs[k]));
const view = { ...DEFAULT_VIEW, ...prefs.view };
const persist = () => savePrefs({ ...prefs, ...settings, view });

// ------------------------------------------------------------- renderer ----
const canvas = $('stage');
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: false,                 // big saver on an A9X; the flat style hides it well
  alpha: true, // only used while the background is set to transparent
  powerPreference: 'high-performance',
});
// Render resolution follows the performance level (see applyPerf below).
let level = prefs.perf === 'auto' || !PERF[prefs.perf] ? 'balanced' : prefs.perf;
const setRatio = () => renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PERF[level].ratio));
setRatio();
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 40);
camera.position.set(0, 1.35, 1.0);
let camDist = 1.0;
let vrm = null;
let pivotY = 1.3; // the avatar turns and tilts around its head height, not its feet

// The avatar lives in a root group so user rotation/position never fights the
// rotation three-vrm applies to the VRM scene itself.
const avatarRoot = new THREE.Group();
scene.add(avatarRoot);

const setBackground = (hex, clear = false) => {
  scene.background = clear ? null : new THREE.Color(hex);
  renderer.setClearColor(0x000000, 0);
  document.body.classList.toggle('checker', clear);
  document.body.style.background = clear ? '' : hex;
};
setBackground(prefs.bg, prefs.bgClear);

// Custom background picture, scaled to cover the window like CSS background-size: cover.
let bgTex = null;
// The avatar normally fills the window; while painting it fills the painter's 3D box instead.
let viewHost = null;
const viewSize = () => {
  const r = viewHost?.getBoundingClientRect();
  return r && r.width > 8 && r.height > 8 ? { w: Math.round(r.width), h: Math.round(r.height) } : { w: window.innerWidth, h: window.innerHeight };
};
function fitBgImage() {
  if (!bgTex) return;
  const img = bgTex.image;
  const ia = (img.naturalWidth || img.width) / (img.naturalHeight || img.height);
  const va = viewSize().w / viewSize().h;
  const rx = va > ia ? 1 : va / ia;
  const ry = va > ia ? ia / va : 1;
  bgTex.repeat.set(rx, ry);
  bgTex.offset.set((1 - rx) / 2, (1 - ry) / 2);
}
function applyBgImage() {
  if (bgTex && !prefs.bgClear) scene.background = bgTex;
}
async function setBgImage(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    URL.revokeObjectURL(url);
    throw new Error(`Couldn't read "${file.name}" as an image.`);
  }
  bgTex?.dispose();
  bgTex = new THREE.Texture(img);
  bgTex.colorSpace = THREE.SRGBColorSpace;
  bgTex.needsUpdate = true;
  fitBgImage();
  applyBgImage();
}
function clearBgImage() {
  bgTex?.dispose();
  bgTex = null;
  prefs.bgImage = false;
  removeFile('bg-image');
  $('bg-remove').hidden = true;
  setBackground(prefs.bg, prefs.bgClear);
}
if (prefs.bgImage) {
  loadFile('bg-image')
    .then((f) => (f ? setBgImage(f).then(() => ($('bg-remove').hidden = false)) : (prefs.bgImage = false)))
    .catch(() => (prefs.bgImage = false));
}

function resize() {
  const { w, h } = viewSize();
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  fitBgImage();
  renderer.getDrawingBufferSize(screenSize); // spray layer is sampled in window coords
}
window.addEventListener('resize', resize);
resize();

// ----------------------------------------------------------- view control ----
const TAU = Math.PI * 2;
const PITCH_MAX = THREE.MathUtils.degToRad(80);
const wrap = (a) => ((((a + Math.PI) % TAU) + TAU) % TAU) - Math.PI;

const sliders = {
  yaw: $('view-yaw'),
  pitch: $('view-pitch'),
  zoom: $('view-zoom'),
  x: $('view-x'),
  y: $('view-y'),
};

function applyView() {
  view.yaw = wrap(view.yaw);
  view.pitch = THREE.MathUtils.clamp(view.pitch, -PITCH_MAX, PITCH_MAX);
  view.zoom = THREE.MathUtils.clamp(view.zoom, 0.25, 6);
  view.x = THREE.MathUtils.clamp(view.x, -3, 3);
  view.y = THREE.MathUtils.clamp(view.y, -3, 3);
  avatarRoot.rotation.set(view.pitch, view.yaw, 0); // turn about the avatar's own up axis, then tilt
  avatarRoot.position.set(view.x, pivotY + view.y, 0);
  if (vrm) vrm.scene.position.y = -pivotY;
  camera.zoom = view.zoom;
  camera.updateProjectionMatrix();
  sliders.yaw.value = THREE.MathUtils.radToDeg(view.yaw);
  sliders.pitch.value = THREE.MathUtils.radToDeg(view.pitch);
  sliders.zoom.value = view.zoom;
  sliders.x.value = view.x;
  sliders.y.value = view.y;
}
applyView();

sliders.yaw.addEventListener('input', () => { view.yaw = THREE.MathUtils.degToRad(+sliders.yaw.value); applyView(); });
sliders.pitch.addEventListener('input', () => { view.pitch = THREE.MathUtils.degToRad(+sliders.pitch.value); applyView(); });
sliders.zoom.addEventListener('input', () => { view.zoom = +sliders.zoom.value; applyView(); });
sliders.x.addEventListener('input', () => { view.x = +sliders.x.value; applyView(); });
sliders.y.addEventListener('input', () => { view.y = +sliders.y.value; applyView(); });
for (const s of Object.values(sliders)) s.addEventListener('change', persist);

function resetView() {
  Object.assign(view, DEFAULT_VIEW);
  applyView();
  persist();
}
$('reset-view').addEventListener('click', resetView);
// (no double-click reset while painting: a double click there adds a path point)
canvas.addEventListener('dblclick', () => { if (!document.body.classList.contains('painting')) resetView(); });

// World units per screen pixel at the avatar's distance.
function worldPerPixel() {
  const h = 2 * camDist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
  return h / viewSize().h;
}
function pan(dx, dy) {
  const k = worldPerPixel();
  view.x += dx * k;
  view.y -= dy * k;
}

// One finger / left mouse: rotate. Two fingers: pinch to zoom + drag to move.
// Mouse: right-drag or Shift-drag moves, wheel zooms.
const pointers = new Map();
let pinch = null;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  pinch = null;
});
canvas.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x;
  const dy = e.clientY - p.y;
  p.x = e.clientX;
  p.y = e.clientY;

  if (pointers.size === 1) {
    if (e.buttons & 2 || e.shiftKey) pan(dx, dy);
    else {
      view.yaw += dx * 0.008;   // drag sideways: turn
      view.pitch += dy * 0.006; // drag up/down: tilt
    }
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (pinch && pinch.dist > 0) {
      view.zoom *= dist / pinch.dist;
      pan(mid.x - pinch.mid.x, mid.y - pinch.mid.y);
    }
    pinch = { dist, mid };
  }
  applyView();
});
const endPointer = (e) => {
  if (!pointers.delete(e.pointerId)) return;
  pinch = null;
  persist();
};
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
let wheelSave = 0;
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    view.zoom *= Math.exp(-e.deltaY * 0.0015);
    applyView();
    clearTimeout(wheelSave);
    wheelSave = setTimeout(persist, 300);
  },
  { passive: false }
);

// ------------------------------------------------------------- messages ----
const toastEl = $('toast');
let toastTimer;
function toast(msg, ms = 4000) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (toastEl.hidden = true), ms);
}

// --------------------------------------------------------------- avatar ----
const textures = new TextureManager();
const followQ = new THREE.Quaternion();
const followQ2 = new THREE.Quaternion();
/**
 * A bone's world position, and which way its "up" points now (the way it points at rest is the avatar's own up), for
 * Chowder layers that follow a bone. The picture only borrows the bone's roll from this, not its tilt or turn.
 */
function boneWorld(bone, out, axis) {
  const h = vrm?.humanoid;
  const custom = bone.startsWith('n:');
  const node = custom ? props.bones?.get(bone)?.node : (h?.getNormalizedBoneNode(bone) ?? h?.getRawBoneNode(bone));
  if (!node) return false;
  node.getWorldPosition(out);
  node.getWorldQuaternion(followQ);
  const rest = custom ? props.rest?.get(node)?.q : vrm.scene.getWorldQuaternion(followQ2);
  // how far the bone has turned from its rest pose, applied to the avatar's up
  axis.set(0, 1, 0).applyQuaternion(rest ? followQ.multiply(rest.clone().invert()) : followQ);
  return true;
}
// the Textures panel offers the same bones as the Props panel
textures.skeletonBones = () => props.bones ?? new Map();
textures.hasHumanBone = (b) => !!vrm?.humanoid?.getNormalizedBoneNode(b);
function followBones() {
  textures.followBones(camera, boneWorld);
}
const props = new PropManager();
props.afterPose = (p) => textures.refreshProp(p);
// props are textures too: the Textures panel lists them and every edit and effect applies to them
props.onChange(() => textures.syncProps(props));
/** A download link for a blob, released after the browser has had time to start the download. */
const downloadUrl = (blob, ms = 60000) => {
  const u = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(u), ms);
  return u;
};

/** What kind of file is this really? (Extensions lie; headers don't.) */
async function sniff(file) {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const text = String.fromCharCode(...head);
  if (text.startsWith('glTF')) return 'glb';
  if (text.startsWith('UnityFS') || /\.vsfavatar$/i.test(file.name)) return 'unity';
  return 'unknown';
}

const VSF_HELP =
  'VSFAvatar is a Unity asset bundle and can\'t run in a browser. Export it as VRM 1.0 from Unity (UniVRM), or use the VRM add-on in Blender, then load the .vrm here.';

function frameAvatar() {
  // Measure with the root transform cleared, so the user's view offset doesn't leak into the framing.
  avatarRoot.position.set(0, 0, 0);
  avatarRoot.rotation.set(0, 0, 0);
  vrm.scene.position.y = 0;
  avatarRoot.updateMatrixWorld(true);
  const head = vrm.humanoid?.getNormalizedBoneNode('head');
  const y = head ? head.getWorldPosition(new THREE.Vector3()).y : 1.4;
  // Frame head and shoulders; use the zoom/move controls for anything else.
  pivotY = y;
  camDist = THREE.MathUtils.clamp(y * 0.6, 0.45, 1.4);
  camera.position.set(0, y + 0.02, camDist);
  camera.lookAt(0, y - 0.04, 0);
}

/**
 * Put a .vrm on screen. `item` says where it came from (saved / example / temp).
 * Resolves 'ok', 'failed', or 'stale' (a newer load took over while this one was downloading; nothing was changed).
 */
let showSeq = 0;
async function showAvatar(file, item) {
  toast('Loading model…', 0);
  const seq = ++showSeq;
  history.hold();
  try {
    const url = URL.createObjectURL(file);
    let next;
    try {
      next = await loadVRM(url);
    } finally {
      URL.revokeObjectURL(url); // the model is fully parsed by now
    }
    if (seq !== showSeq) {
      disposeVRM(next); // a newer avatar was picked meanwhile: it owns the stage, this one is dropped
      return 'stale';
    }
    if (vrm) {
      avatarRoot.remove(vrm.scene);
      props.release();
      disposeVRM(vrm);
    }
    vrm = next;
    poseHold = false;
    applyFlatShading(vrm);
    avatarRoot.add(vrm.scene);
    tposeHold = false;
    paintStudio.newAvatar();
    $('hint').hidden = true;
    // Re-applies this model's saved choices; an example's preset is applied only the first time it is opened.
    const texturesReady = textures
      .attach(vrm, textureSig(file))
      .then(async () => {
        if (!item.preset) return;
        if (item.force) textures.resetAll(); // a dropped bundle always shows its look
        else if (textures.hasSavedState()) return;
        await textures.applyPreset(item.preset, assetLoader(item));
      })
      .catch((err) => console.error('[textures]', err));
    const propsReady = props
      .attach(vrm, textureSig(file))
      .then(() => item.preset?.props && (item.force || !props.hasSavedState()) && props.applyList(item.preset.props, assetLoader(item)))
      .catch((err) => console.error('[props]', err));
    // Undo starts from how the avatar looks once its saved choices (or the example's look) are on.
    Promise.all([texturesReady, propsReady]).then(() => {
      item.force = false;
      if (seq === showSeq) history.reset();
    });
    restBody(vrm, 1); // snap straight to arms-down instead of the T-pose
    frameAvatar();
    applyView();
    needThumb = hasThumb(item) ? 0 : 100; // a preview picture is taken a moment after loading

    renderReactions();
    const em = vrm.expressionManager;
    const eyeMode = vrm.lookAt?.applier?.constructor?.type ?? 'none';
    const missing = ['blink', 'aa', 'lookUp', 'lookLeft'].filter((n) => !em?.getExpression(n));
    toast(
      `Loaded (VRM ${vrm.meta?.metaVersion ?? '?'}). Eyes: ${eyeMode}` +
        (eyeMode === 'bone' ? ' (set Look At to BlendShape in Blender for blendshape eyes)' : '') +
        (missing.length ? ` · missing: ${missing.join(', ')}` : ''),
      6000
    );
    return 'ok';
  } catch (err) {
    console.error(err);
    if (seq !== showSeq) return 'stale';
    toast(`Couldn't load model: ${err.message}`, 8000);
    history.reset();
    return 'failed';
  }
}

/** VRM 1.0 says it outright; VRM 0.x only has a licence name, and the "no derivatives" ones forbid modified copies. */
const NO_DERIVATIVES = new Set(['CC_BY_ND', 'CC_BY_NC_ND']);
const modificationProhibited = (meta) => meta?.modification === 'prohibited' || NO_DERIVATIVES.has(meta?.licenseName);

/** Show `item`; if it can't be loaded the previously shown avatar is still on screen, so it stays the active one. */
async function activate(item, file) {
  const prev = active;
  const prevLast = prefs.lastAvatar;
  active = item;
  const result = await showAvatar(file, item);
  if (result === 'failed' && active === item) {
    active = prev;
    prefs.lastAvatar = prevLast;
    persist();
  }
  return result;
}

// ----------------------------------------------------- avatar library ----
let examples = [];
let active = null; // { key, kind: 'saved' | 'example' | 'temp', entry?, ex?, preset?, file }
let needThumb = 0;
const hasThumb = (item) => (item.kind === 'saved' ? !!item.entry.thumb : item.kind === 'example' ? !!exampleThumb(item.ex) : true);

/** A small square picture of the avatar (default view), as a data URL. */
function snapshot() {
  const saved = { ...view };
  Object.assign(view, DEFAULT_VIEW);
  applyView();
  followBones();
  renderer.render(scene, camera);
  const side = Math.min(canvas.width, canvas.height);
  const c = document.createElement('canvas');
  c.width = c.height = 160;
  c.getContext('2d').drawImage(canvas, (canvas.width - side) / 2, (canvas.height - side) / 2, side, side, 0, 0, 160, 160);
  Object.assign(view, saved);
  applyView();
  return c.toDataURL('image/jpeg', 0.78);
}

function storeThumb() {
  if (!active || !vrm) return;
  const url = snapshot();
  if (active.kind === 'saved') setSavedThumb(active.entry.id, (active.entry.thumb = url));
  else if (active.kind === 'example') setExampleThumb(active.ex, url);
  avatars.render();
}

const avatars = initAvatarPanel({
  list: $('av-list'),
  getExamples: () => examples,
  getActiveKey: () => active?.key,
  onSelect: (key) => selectAvatar(key),
  onDelete: async (id) => {
    await deleteSaved(id);
    if (active?.key === `saved:${id}`) {
      active = { ...active, kind: 'temp', key: null };
      prefs.lastAvatar = '';
      persist();
    }
    avatars.render();
    syncAvatarFooter();
  },
});

/** Preset files are named relative to the preset itself (it may sit in a sub-folder of public/avatars). */
const assetLoader = (item) => (path) => {
  if (item.assets) {
    // files that came in a dropped zip
    const f = item.assets.get(path.toLowerCase()) ?? item.assets.get(path.split('/').pop().toLowerCase());
    if (!f) throw new Error(`Missing preset file ${path}`);
    return f;
  }
  return fetchExampleAsset((item.ex?.preset?.replace(/[^/]*$/, '') ?? '') + path);
};

function syncAvatarFooter() {
  $('av-restore').hidden = !active?.preset;
  $('av-export').disabled = !vrm;
  $('ex-go').disabled = !vrm;
  const note = $('av-copyright');
  const text = active?.kind === 'example' ? active.ex?.copyright : '';
  note.textContent = text ? `${active.ex.name}: ${text}` : '';
  note.hidden = !text;
}

async function selectAvatar(key) {
  let item;
  if (key.startsWith('saved:')) {
    const entry = listSaved().find((a) => `saved:${a.id}` === key);
    if (!entry) return;
    item = { key, kind: 'saved', entry };
  } else {
    const ex = examples.find((e) => `example:${e.file}` === key);
    if (!ex) return;
    item = { key, kind: 'example', ex };
  }
  setPanel('avatars', false);
  try {
    if (item.kind === 'saved') {
      item.file = await loadSaved(item.entry.id);
      if (!item.file) throw new Error('that avatar is missing from this browser\'s storage. Upload it again.');
    } else {
      toast('Downloading example…', 0);
      [item.file, item.preset] = await Promise.all([fetchExampleFile(item.ex), fetchPreset(item.ex)]);
    }
  } catch (err) {
    console.error(err);
    return toast(`Couldn't open it: ${err.message}`, 7000);
  }
  prefs.lastAvatar = key;
  persist();
  await activate(item, item.file);
  avatars.render();
  syncAvatarFooter();
}

async function onModelPicked(file, bundle = null) {
  const kind = await sniff(file);
  if (kind === 'unity') return toast(VSF_HELP, 12000);
  if (kind !== 'glb') return toast('That doesn\'t look like a .vrm file.', 6000);
  let item;
  try {
    const entry = await saveAvatar(file);
    item = { key: `saved:${entry.id}`, kind: 'saved', entry, file, ...bundle };
    prefs.lastAvatar = item.key;
    persist();
  } catch (err) {
    console.warn('[avatars] save failed', err);
    item = { key: null, kind: 'temp', file, ...bundle };
    toast('Loaded, but this browser had no room to save it. It will be gone after a reload.', 8000);
  }
  setPanel('avatars', false);
  await activate(item, file);
  avatars.render();
  syncAvatarFooter();
}

/** A dropped example .zip: the .vrm, its preset (saved look) and the files the preset uses. */
/** Wait until the avatar that was just loaded has its textures listed (the painter works on those). */
async function waitForTextures() {
  const until = performance.now() + 60000;
  while (performance.now() < until && !(vrm && textures.groups.length)) await new Promise((r) => setTimeout(r, 250));
  await new Promise((r) => setTimeout(r, 1500));
}

/** A .cvrmpaint: its model is loaded first when the file carries one and it is not the avatar on screen. */
async function applyPaintProject(project) {
  const m = project.meta.model;
  const loaded = active?.file ? await fileHash(active.file) : null;
  if (project.modelFile && (!loaded || (m?.sha256 && loaded !== m.sha256))) {
    await onModelPicked(project.modelFile, {});
    await waitForTextures();
  }
  await paintStudio.applyProject(project);
}

async function onProjectDropped(file) {
  toast(`Reading ${file.name}…`, 0);
  try {
    await applyPaintProject(await readProject(file));
  } catch (err) {
    toast(err.message, 6000);
  }
}

async function onBundleDropped(zipFile) {
  toast(`Reading ${zipFile.name}…`, 0);
  let entries;
  try {
    entries = await unzip(zipFile);
  } catch (err) {
    return toast(err.message, 6000);
  }
  const names = [...entries.keys()].filter((n) => !/(^|\/)(__MACOSX\/|\._|\.DS_Store)/.test(n));
  const vrmName = names.find((n) => /\.vrm$/i.test(n));
  const projectName = names.find((n) => /\.cvrmpaint$/i.test(n));
  if (!vrmName) return toast('There is no .vrm file in that zip.', 6000);
  const presetName = names.find((n) => /\.preset\.json$/i.test(n)) ?? names.find((n) => /preset[^/]*\.json$/i.test(n)) ?? names.find((n) => /\.json$/i.test(n));
  let preset = null;
  if (presetName) {
    try { preset = JSON.parse(new TextDecoder().decode(entries.get(presetName))); } catch { toast('The saved look in that zip could not be read. Loading the model only.', 6000); }
  }
  // files are named relative to the preset, as in public/avatars
  const dir = presetName ? presetName.replace(/[^/]*$/, '') : '';
  const assets = new Map();
  for (const n of names) {
    if (n === vrmName || n === presetName || n === projectName) continue;
    const f = new File([entries.get(n)], n.split('/').pop());
    assets.set((dir && n.startsWith(dir) ? n.slice(dir.length) : n).toLowerCase(), f);
    if (!assets.has(f.name.toLowerCase())) assets.set(f.name.toLowerCase(), f);
  }
  const vrmFile = new File([entries.get(vrmName)], vrmName.split('/').pop(), { type: 'model/gltf-binary' });
  await onModelPicked(vrmFile, { preset, assets, force: !!preset });
  if (projectName) {
    // painted layers saved with the example (paint only: the model in the zip is the one it is matched to)
    try {
      const project = await readProject(new Blob([entries.get(projectName)]));
      await waitForTextures();
      await paintStudio.applyProject(project);
    } catch (err) {
      toast(`The paint project in that zip could not be opened: ${err.message}`, 6000);
    }
  }
}

async function exportExample() {
  if (!active || !vrm) return toast('Pick an avatar first.');
  const base = active.file.name.replace(/\.[^.]+$/, '');
  toast('Preparing example…', 0);
  try {
    const { textures: list, files } = await textures.exportPreset();
    const { list: propList, files: propFiles } = await props.exportList();
    const bytes = async (f) => new Uint8Array(await f.arrayBuffer());
    const zip = {
      [`${base}.vrm`]: await bytes(active.file),
      [`${base}.preset.json`]: new TextEncoder().encode(JSON.stringify({ title: base.replace(/_/g, ' '), textures: list, ...(propList.length ? { props: propList } : {}) }, null, 2)),
      [`${base}.jpg`]: new Uint8Array(await (await fetch(snapshot())).arrayBuffer()),
    };
    for (const [path, f] of [...files, ...propFiles]) zip[path] = await bytes(f);
    const a = document.createElement('a');
    a.href = downloadUrl(makeZip(zip));
    a.download = `${base}-example.zip`;
    document.body.append(a);
    a.click();
    a.remove();
    toast('Unzip it into public/avatars in your project, then push. See the README.', 8000);
  } catch (err) {
    console.error(err);
    toast(`Couldn't export: ${err.message}`, 6000);
  }
}

let exporting = false; // one export at a time
$('av-export').addEventListener('click', exportExample);
$('ex-go').addEventListener('click', async () => {
  if (!active || !vrm) return toast('Pick an avatar first.');
  if (!prefs.skipExportNote) {
    const r = await confirmDialog({
      title: 'Before you export',
      body: [
        'Built into the .vrm: what is ticked in the Export panel - replaced textures, recolours, transparency, hidden parts, texture painting, UV effect layers (flattened into the texture) and visible props.',
        'Never included: screen-space effect layers and the Lighting settings.',
      ],
      okText: 'Export',
      checkLabel: "Don't show this again",
    });
    if (!r.ok) return;
    if (r.checked) {
      prefs.skipExportNote = true;
      $('show-export-note').checked = false;
      persist();
    }
  }
  if (modificationProhibited(vrm.meta) && !window.confirm("This avatar's licence says modification is prohibited. Export a modified copy anyway?")) return;
  if (exporting) return;
  exporting = true;
  const base = active.file.name.replace(/\.[^.]+$/, '');
  try {
    const { blob, notes } = await exportVrm({ file: active.file, vrm, textures, props, options: exportPanel.options(), onStatus: (s) => toast(s, 0) });
    const a = document.createElement('a');
    a.href = downloadUrl(blob);
    a.download = `${base}-chameleonvrm.vrm`;
    document.body.append(a);
    a.click();
    a.remove();
    toast(`Exported ${(blob.size / 1e6).toFixed(1)} MB.${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`, notes.length ? 9000 : 4000);
  } catch (err) {
    console.error(err);
    toast(`Couldn't export the VRM: ${err.message}`, 7000);
  } finally {
    exporting = false;
  }
});
$('av-restore').addEventListener('click', async () => {
  if (!active?.preset) return;
  await history.batch(async () => {
    textures.resetAll();
    await textures.applyPreset(active.preset, assetLoader(active));
    await props.applyList(active.preset.props ?? [], assetLoader(active));
  });
  toast('Example look restored.', 2500);
});

async function bootAvatar() {
  const migrated = await migrateLegacy(); // v1-v10 kept one avatar under 'vrm'
  examples = await fetchExamples();
  const last = prefs.lastAvatar || (migrated ? `saved:${migrated.id}` : '');
  const exists = (k) => (k.startsWith('saved:') ? listSaved().some((a) => `saved:${a.id}` === k) : examples.some((e) => `example:${e.file}` === k));
  // Returning users get their last avatar; first-time users get the first example.
  const pick = last && exists(last) ? last : listSaved()[0] ? `saved:${listSaved()[0].id}` : examples[0] ? `example:${examples[0].file}` : '';
  avatars.render();
  syncAvatarFooter();
  if (pick) await selectAvatar(pick);
  else $('hint').hidden = false;
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to evict saved avatars
  navigator.storage?.estimate?.().then((e) => {
    if (e?.quota) $('av-note').textContent = `Saved avatars stay in this browser only (using ${(e.usage / 1e6).toFixed(0)} MB of ${(e.quota / 1e6).toFixed(0)} MB). Clearing site data removes them.`;
  }).catch(() => {});
}

// ------------------------------------------------------------------ UI ----
$('pick-vrm').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = ''; // picking the same file again should still fire
  if (f) onModelPicked(f);
});
$('av-url-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('av-url');
  const raw = input.value;
  try {
    toast('Downloading…', 0);
    const file = await fetchRemote(raw, {
      fallbackExt: '.vrm',
      onProgress: (f, n) => toast(f ? `Downloading… ${Math.round(f * 100)}%` : `Downloading… ${(n / 1e6).toFixed(1)} MB`, 0),
    });
    input.value = '';
    await onModelPicked(file);
  } catch (err) {
    toast(err.message, 9000);
  }
});

$('bg').value = prefs.bg;
$('bgClear').checked = !!prefs.bgClear;
$('bgClear').addEventListener('change', (e) => {
  prefs.bgClear = e.target.checked;
  setBackground(prefs.bg, prefs.bgClear);
  applyBgImage();
  persist();
});
$('bg-pick').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    await setBgImage(f);
    await saveFile('bg-image', f);
    prefs.bgImage = true;
    prefs.bgClear = false;
    $('bgClear').checked = false;
    setBackground(prefs.bg, false);
    applyBgImage();
    $('bg-remove').hidden = false;
    persist();
  } catch (err) {
    toast(err.message, 5000);
  }
});
$('bg-remove').addEventListener('click', () => {
  clearBgImage();
  persist();
});
$('bg').addEventListener('input', (e) => {
  prefs.bg = e.target.value;
  prefs.bgClear = false; // picking a colour switches the checkerboard and any picture off
  $('bgClear').checked = false;
  clearBgImage();
  setBackground(prefs.bg);
  persist();
});

for (const key of ['mirror', 'swapBlink', 'flipEyeX', 'flipEyeY']) {
  const box = $(key);
  box.checked = !!settings[key];
  box.addEventListener('change', () => {
    settings[key] = box.checked;
    persist();
  });
}

for (const key of ['expressions', 'physics']) {
  const box = $(key);
  box.checked = !!settings[key];
  box.addEventListener('change', () => {
    settings[key] = box.checked;
    persist();
    if (key === 'expressions') tracker?.setExpressions(box.checked);
  });
}

const exprGain = $('exprGain');
exprGain.value = settings.exprGain;
exprGain.addEventListener('input', () => { settings.exprGain = +exprGain.value; });
exprGain.addEventListener('change', persist);

$('calib').addEventListener('click', () => {
  if (!tracking) return toast('Start the camera first, then hold a relaxed, neutral face.', 5000);
  toast('Hold a relaxed, neutral face…', 0);
  startExpressionCalibration(() => {
    persist();
    toast('Calibrated. Your resting face is now neutral.');
  });
});

// Face reactions: record a face, pick the VRM expression it turns on.
const reactList = $('react-list');
function expressionChoices() {
  const names = Object.keys(vrm?.expressionManager?.expressionMap ?? {});
  return names.filter((n) => !/^(blink|blinkLeft|blinkRight|lookUp|lookDown|lookLeft|lookRight|neutral)$/i.test(n));
}
function renderReactions() {
  reactList.textContent = '';
  const choices = expressionChoices();
  for (const r of settings.reactions) {
    const row = document.createElement('div');
    row.className = 'react-row';
    const sel = document.createElement('select');
    const opts = choices.includes(r.expr) || !r.expr ? choices : [r.expr, ...choices];
    for (const n of opts) sel.add(new Option(n, n));
    sel.value = r.expr ?? opts[0] ?? '';
    sel.onchange = () => { r.expr = sel.value; persist(); };
    const rec = document.createElement('button');
    rec.type = 'button';
    const has = r.vec && Object.keys(r.vec).length;
    rec.textContent = t(has ? 'Re-record' : 'Record');
    rec.onclick = () => {
      if (!tracking) return toast(t('Start the camera first, then pull the face you want to record.'), 5000);
      toast(t('Pull the face now and hold it…'), 0);
      setTimeout(() => recordReaction((vec) => {
        r.vec = vec;
        persist();
        renderReactions();
        toast(t('Recorded. That face now triggers {0}.', r.expr), 4000);
      }), 1500);
    };
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '✕';
    del.title = t('Remove');
    del.onclick = () => { settings.reactions = settings.reactions.filter((x) => x !== r); persist(); renderReactions(); };
    const sens = document.createElement('input');
    sens.type = 'range'; sens.min = '0'; sens.max = '1'; sens.step = '0.05'; sens.value = String(r.sens ?? 0.5);
    sens.title = t('Sensitivity');
    sens.oninput = () => { r.sens = +sens.value; };
    sens.onchange = persist;
    const meter = document.createElement('meter');
    meter.min = 0; meter.max = 1; meter.value = 0; meter.dataset.react = r.id;
    meter.title = t(has ? 'Recorded' : 'Not recorded yet');
    row.append(sel, rec, del, sens, meter);
    reactList.append(row);
  }
}
$('react-add').addEventListener('click', () => {
  const used = new Set(settings.reactions.map((r) => r.expr));
  const expr = expressionChoices().find((n) => !used.has(n)) ?? expressionChoices()[0] ?? '';
  settings.reactions = [...settings.reactions, { id: `r${Date.now().toString(36)}`, expr, vec: null, sens: 0.5 }];
  persist();
  renderReactions();
});
if (!Array.isArray(settings.reactions)) settings.reactions = [];
renderReactions();
setInterval(() => {
  if (!settings.reactions.length) return;
  for (const m of reactList.querySelectorAll('meter[data-react]')) m.value = reactionLevel(m.dataset.react);
}, 120);

function applyPerf() {
  tracker?.setLevel(level);
  setRatio();
  resize();
}
const perfSel = $('perf');
perfSel.value = settings.perf;
perfSel.addEventListener('change', () => {
  settings.perf = perfSel.value;
  level = settings.perf === 'auto' ? 'balanced' : settings.perf;
  lowFps = 0;
  applyPerf();
  persist();
});

const gain = $('torsoGain');
gain.value = settings.torsoGain;
gain.addEventListener('input', () => { settings.torsoGain = +gain.value; });
gain.addEventListener('change', persist);

// Eye and mouth limits: plain sliders bound straight to the settings
for (const [id, key] of [['eyeGain', 'eyeGain'], ['mouthMax', 'mouthMax'], ['limA', 'limA'], ['limI', 'limI'], ['limU', 'limU'], ['limE', 'limE'], ['limO', 'limO'], ['minA', 'minA'], ['minI', 'minI'], ['minU', 'minU'], ['minE', 'minE'], ['minO', 'minO'], ['mouthDead', 'mouthDead']]) {
  const el = $(id);
  el.value = settings[key];
  el.addEventListener('input', () => { settings[key] = +el.value; });
  el.addEventListener('change', persist);
}
enhanceDuals();
$('mouthBlend').checked = settings.mouthBlend;
$('mouthBlend').addEventListener('change', (e) => {
  settings.mouthBlend = e.target.checked;
  tracker?.setExpressions(settings.expressions);
  persist();
});
const steady = $('steady');
steady.value = settings.steady;
steady.addEventListener('input', () => { settings.steady = +steady.value; });
steady.addEventListener('change', persist);

// Whole-model lighting (colour grade applied to every material).
$('app-version').textContent = `v${__APP_VERSION__}`;
const light = { tint: $('light-tint'), gain: $('light-gain'), hue: $('light-hue'), sat: $('light-sat') };
function syncLightUI() {
  const L = prefs.lighting;
  light.tint.value = L.tint;
  light.gain.value = Math.round(L.gain * 100);
  light.hue.value = L.hue;
  light.sat.value = Math.round(L.sat * 100);
  setLighting(L);
}
function readLightUI() {
  prefs.lighting = { tint: light.tint.value, gain: light.gain.value / 100, hue: +light.hue.value, sat: light.sat.value / 100 };
  syncLightUI();
}
prefs.lighting = { tint: '#ffffff', gain: 1, hue: 0, sat: 1, ...prefs.lighting };
for (const el of Object.values(light)) {
  el.addEventListener('input', readLightUI);
  el.addEventListener('change', persist);
}
$('light-reset').addEventListener('click', () => {
  prefs.lighting = { tint: '#ffffff', gain: 1, hue: 0, sat: 1 };
  syncLightUI();
  persist();
});
syncLightUI();

$('show-export-note').checked = !prefs.skipExportNote;
$('show-export-note').addEventListener('change', (e) => {
  prefs.skipExportNote = !e.target.checked;
  persist();
});

// ------------------------------------------------------------ undo / redo ----
const history = new History({
  capture: () => ({ textures: textures.snapshot(), props: props.snapshot(), lighting: { ...prefs.lighting } }),
  apply: async (snap) => {
    prefs.lighting = { ...snap.lighting };
    syncLightUI();
    persist();
    await Promise.all([textures.restoreSnapshot(snap.textures), props.restoreSnapshot(snap.props)]);
  },
});
textures.onCommit = props.onCommit = () => history.record();
for (const el of Object.values(light)) el.addEventListener('change', () => history.record());
$('light-reset').addEventListener('click', () => history.record());

window.addEventListener('keydown', async (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  if (document.body.classList.contains('painting')) return; // the painter has its own undo; this one would also bring hidden textures back
  const k = e.key.toLowerCase();
  const redo = (k === 'z' && e.shiftKey) || k === 'y';
  const undo = k === 'z' && !e.shiftKey;
  if (!undo && !redo) return;
  // Let text boxes keep their own undo for what is being typed; sliders, number boxes and buttons use ours.
  const t = e.target;
  const typing = t.isContentEditable || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'color', 'file'].includes(t.type) && !t.classList.contains('num'));
  if (typing) return;
  e.preventDefault();
  let done = false;
  try {
    done = await (redo ? history.redo() : history.undo());
  } catch (err) {
    console.error(err);
    return toast(`Couldn't ${redo ? 'redo' : 'undo'}: ${err.message}`, 4000);
  }
  toast(done ? (redo ? 'Redo' : 'Undo') : redo ? 'Nothing to redo' : 'Nothing to undo', 1200);
});

// Which emotions are auto-detected.
const emoBoxes = [...document.querySelectorAll('[data-emo]')];
function syncExprSummary() {
  const on = emoBoxes.filter((b) => b.checked).map((b) => b.dataset.emo[0].toUpperCase() + b.dataset.emo.slice(1));
  $('expr-sum').textContent = on.length === emoBoxes.length ? 'all' : on.length ? on.join(', ') : 'none';
}
for (const b of emoBoxes) {
  b.checked = settings.exprEnabled[b.dataset.emo] !== false;
  b.addEventListener('change', () => {
    settings.exprEnabled = { ...settings.exprEnabled, [b.dataset.emo]: b.checked };
    syncExprSummary();
    persist();
  });
}
syncExprSummary();

// Face-position calibration (camera not facing you head-on).
function syncPosUI() {
  const on = isPositionCalibrated();
  $('pos-reset').hidden = !on;
  $('pos-calib').textContent = on ? 'Recalibrate face position' : 'Calibrate face position';
}
$('pos-calib').addEventListener('click', () => {
  if (!tracking) return toast('Start the camera first, then look at your screen as you normally would.', 5000);
  toast('Look at your screen like you normally do… hold still.', 0);
  startPositionCalibration(() => {
    persist();
    syncPosUI();
    toast('Calibrated. This posture is now "looking straight ahead".');
  });
});
$('pos-reset').addEventListener('click', () => {
  resetPositionCalibration();
  persist();
  syncPosUI();
  toast('Face position calibration cleared.', 2500);
});
syncPosUI();


// ----------------------------------------------------------- panels + rail ----
hydrateIcons();

const panels = { info: $('panel-info'), settings: $('panel-settings'), textures: $('panel-textures'), props: $('panel-props'), avatars: $('panel-avatars'), export: $('panel-export'), background: $('panel-background') };
const railBtn = { info: $('btn-info'), settings: $('btn-settings'), textures: $('btn-textures'), props: $('btn-props'), avatars: $('btn-avatars'), export: $('btn-export'), background: $('btn-bg') };

let exportPanel; // set below, once the panel exists
function setPanel(name, open) {
  const narrow = window.innerWidth < 720;
  const centered = (k) => k === 'avatars' || k === 'export';
  for (const [k, el] of Object.entries(panels)) {
    if (k === name) continue;
    // Info and Settings share the right side; on small screens only one panel fits at all.
    const sameSide = (k === 'textures' || k === 'props') === (name === 'textures' || name === 'props');
    if (open && (sameSide || narrow || centered(name) || centered(k))) el.hidden = true;
  }
  panels[name].hidden = !open;
  for (const [k, el] of Object.entries(panels)) railBtn[k]?.setAttribute('aria-pressed', String(!el.hidden));
  if (name === 'export' && open) exportPanel?.render();
}
for (const name of Object.keys(panels)) {
  railBtn[name]?.addEventListener('click', () => setPanel(name, panels[name].hidden));
}
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => setPanel(b.dataset.close, false)));

const propsUi = initPropsPanel({
  list: $('pr-list'),
  count: $('pr-count'),
  addBtn: $('pr-add'),
  input: $('pick-prop'),
  urlForm: $('pr-url-form'),
  urlInput: $('pr-url'),
  fetchRemote,
  manager: props,
  toast,
});

// Drag and drop: .vrm = avatar, .zip = an example bundle (avatar + its look), images / GIFs / videos / .glb = props
initDropZone({
  overlay: $('drop-overlay'),
  propsPanel: $('panel-props'),
  openProps: () => { if (panels.props.hidden) setPanel('props', true); },
  onVrm: (f) => onModelPicked(f),
  onZip: (f) => onBundleDropped(f),
  onProject: (f) => onProjectDropped(f),
  onProps: async (files) => {
    if (!vrm) return toast('Load a model first, then drop props on it.', 4000);
    if (panels.props.hidden) setPanel('props', true);
    await propsUi.addFiles(files);
  },
  busy: () => document.body.classList.contains('painting'),
  toast,
});

exportPanel = initExportPanel({
  list: $('ex-list'),
  propsList: $('ex-props-list'),
  texCount: $('ex-tex-count'),
  propCount: $('ex-prop-count'),
  sizeSelect: $('ex-size'),
  selectAll: $('ex-all'),
  selectNone: $('ex-none'),
  summary: $('ex-summary'),
  textures,
  props,
});

// "Hold T-pose": the avatar's own rest pose (arms out) for painting sleeves and gloves; the face keeps tracking.
let tposeHold = false;
// Camera turned off from the painter: the avatar keeps the pose it had instead of relaxing to idle.
let poseHold = false;
const paintStudio = initPaintStudio({
  manager: textures,
  props,
  getActive: () => active,
  toast,
  scene,
  renderer,
  camera,
  canvas,
  getRoot: () => avatarRoot,
  setViewHost: (el) => {
    viewHost = el;
    resize();
    applyView();
  },
  controls: {
    toggleFreeze: () => freezeBtn.click(),
    isFrozen: () => animsFrozen,
    toggleCamera: async () => {
      if (camBusy) return;
      if (tracking) { stopCamera(); poseHold = true; } else await startCamera();
    },
    releasePose: () => { poseHold = false; },
    isTracking: () => tracking,
    tpose: () => {
      tposeHold = !tposeHold;
      toast(tposeHold ? 'T-pose held. Click again to let the avatar move.' : 'T-pose released.', 2000);
    },
    isTposed: () => tposeHold,
    resetPosition: () => {
      tposeHold = false;
      poseHold = false;
      resetView();
      toast('View reset.', 1500);
    },
  },
});

initTexturePanel({
  openPaint: (g) => paintStudio.open(g?.key),
  getBase: () => (active?.file.name ?? 'avatar').replace(/\.[^.]+$/, ''),
  list: $('tx-list'),
  filter: $('tx-filter'),
  count: $('tx-count'),
  showAllBtn: $('tx-showall'),
  manager: textures,
  toast,
});

// --------------------------------------------------------------- camera ----
const video = $('cam');
let tracker = null;
let tracking = false;

async function syncOptionalTrackers() {
  if (!tracker) return;
  try {
    if (settings.body) await tracker.enablePose();
    else tracker.disablePose();
    if (settings.hands) await tracker.enableHands();
    else tracker.disableHands();
  } catch (err) {
    console.error(err);
    toast(`Couldn't start body/hand tracking: ${err.message}`, 8000);
  }
}

for (const key of ['body', 'hands']) {
  const box = $(key);
  box.checked = !!settings[key];
  box.addEventListener('change', async () => {
    settings[key] = box.checked;
    persist();
    if (tracker) {
      toast(box.checked ? 'Loading tracker…' : 'Tracker off.', box.checked ? 0 : 2000);
      await syncOptionalTrackers();
      if (box.checked) toast('Ready.');
    }
  });
}

const camBtn = $('start');
function setCamUI(on) {
  camBtn.dataset.icon = on ? 'cameraOff' : 'camera';
  camBtn.setAttribute('aria-pressed', String(on));
  camBtn.title = camBtn.ariaLabel = on ? 'Stop camera' : 'Start camera';
  hydrateIcons(camBtn.parentElement);
}
let camBusy = false;

const camSel = $('cam-select');

async function refreshCameras() {
  let devs = [];
  try {
    devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput' && d.deviceId);
  } catch {
    /* no permission yet / unsupported */
  }
  camSel.replaceChildren(new Option('Default (front camera)', ''));
  devs.forEach((d, i) => camSel.append(new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
  camSel.value = devs.some((d) => d.deviceId === settings.cameraId) ? settings.cameraId : '';
}
navigator.mediaDevices?.addEventListener?.('devicechange', refreshCameras);
refreshCameras();

/** Open the chosen camera (falls back to the default one if it has gone away). */
async function openStream() {
  const size = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 30 } };
  const get = (v) => navigator.mediaDevices.getUserMedia({ video: { ...size, ...v }, audio: false });
  let stream;
  if (settings.cameraId) {
    try {
      stream = await get({ deviceId: { exact: settings.cameraId } });
    } catch (err) {
      if (!['OverconstrainedError', 'NotFoundError'].includes(err.name)) throw err;
      settings.cameraId = '';
      persist();
      toast('That camera isn\'t available any more; using the default one.', 4000);
    }
  }
  stream ??= await get({ facingMode: 'user' });
  video.srcObject?.getTracks().forEach((t) => t.stop());
  video.srcObject = stream;
  await video.play();
  await refreshCameras(); // device names only appear once permission is granted
}

camSel.addEventListener('change', async () => {
  settings.cameraId = camSel.value;
  persist();
  if (!tracking) return;
  if (isPositionCalibrated()) {
    resetPositionCalibration();
    persist();
    syncPosUI();
  }
  toast('Switching camera…', 0);
  try {
    await openStream();
    toast('Camera switched.' + ' Re-run "Calibrate face position" if the new camera sits at a different angle.', 5000);
  } catch (err) {
    console.error(err);
    toast(`Couldn't switch camera: ${err.message}`, 6000);
  }
});

async function startCamera() {
  camBusy = true;
  camBtn.disabled = true;
  toast('Starting camera and tracking…', 0);
  try {
    await openStream();
    tracker ??= await Tracker.create();
    tracker.setLevel(level);
    await syncOptionalTrackers();
    tracking = true;
    poseHold = false;
    setCamUI(true);
    toast('Tracking started.');
  } catch (err) {
    console.error(err);
    video.srcObject?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    toast(`Couldn't start tracking: ${err.message}`, 8000);
  } finally {
    camBusy = false;
    camBtn.disabled = false;
  }
}

function stopCamera() {
  tracking = false;
  poseHold = false; // (the painter's Camera button sets it after this)
  // the loop relaxes the avatar back to its idle pose
  video.srcObject?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  setCamUI(false);
  toast('Camera off.', 2000);
}

camBtn.addEventListener('click', () => {
  if (camBusy) return;
  if (tracking) stopCamera();
  else startCamera();
});

// ------------------------------------------- picture-in-picture (avatar only) ----
// The canvas is streamed into a <video>, which the browser can float above other windows.
// Only the canvas is streamed, so no controls appear in it. The stream exists only while it is open.
const pipBtn = $('btn-pip');
const pipVideo = document.createElement('video');
pipVideo.muted = true;
pipVideo.playsInline = true;
pipVideo.setAttribute('playsinline', '');
pipVideo.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1';
document.body.append(pipVideo);
const stdPip = !!(document.pictureInPictureEnabled && pipVideo.requestPictureInPicture);
const webkitPip = !!pipVideo.webkitSupportsPresentationMode?.('picture-in-picture');
pipBtn.hidden = !(stdPip || webkitPip) || !canvas.captureStream;

const pipOpen = () => document.pictureInPictureElement === pipVideo || pipVideo.webkitPresentationMode === 'picture-in-picture';
function pipClosed() {
  pipVideo.srcObject?.getTracks().forEach((t) => t.stop());
  pipVideo.srcObject = null;
  pipBtn.setAttribute('aria-pressed', 'false');
}
pipVideo.addEventListener('leavepictureinpicture', pipClosed);
pipVideo.addEventListener('webkitpresentationmodechanged', () => pipOpen() || pipClosed());

pipBtn.addEventListener('click', async () => {
  try {
    if (pipOpen()) {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else pipVideo.webkitSetPresentationMode('inline');
      return;
    }
    pipVideo.srcObject = canvas.captureStream(30);
    await pipVideo.play();
    if (stdPip) await pipVideo.requestPictureInPicture();
    else pipVideo.webkitSetPresentationMode('picture-in-picture');
    pipBtn.setAttribute('aria-pressed', 'true');
  } catch (err) {
    console.error(err);
    pipClosed();
    toast(`Couldn't open the pop-out: ${err.message}`, 6000);
  }
});

// ------------------------------------------------- hide interface (eye) ----
// Hidden UI returns while the pointer is over the right edge / bottom-right corner (a tap does it on touch).
const hideBtn = $('btn-hideui');
let uiHidden = false;
let peekTimer = 0;
const setPeek = (on) => document.body.classList.toggle('ui-peek', on);

function inPeekZone(x, y) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (x > w - 64 || (x > w - 200 && y > h - 180)) return true;
  for (const el of Object.values(panels)) {
    if (el.hidden) continue;
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  }
  return false;
}

function setUiHidden(hide) {
  uiHidden = hide;
  document.body.classList.toggle('ui-hidden', hide);
  hideBtn.dataset.icon = hide ? 'eyeOff' : 'eye';
  hideBtn.setAttribute('aria-pressed', String(hide));
  hideBtn.title = hideBtn.ariaLabel = hide ? 'Show interface' : 'Hide interface (move to the right edge or bottom-right to bring it back)';
  hydrateIcons(hideBtn.parentElement);
  if (hide) {
    for (const name of Object.keys(panels)) setPanel(name, false);
    // keep it visible for a moment so the change is obvious, then let hover/tap take over
    setPeek(true);
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => setPeek(false), 1200);
  } else {
    setPeek(false);
  }
}
hideBtn.addEventListener('click', () => setUiHidden(!uiHidden));

window.addEventListener('pointermove', (e) => {
  if (!uiHidden || e.pointerType === 'touch') return;
  clearTimeout(peekTimer);
  setPeek(inPeekZone(e.clientX, e.clientY));
});
window.addEventListener('pointerdown', (e) => {
  if (!uiHidden) return;
  clearTimeout(peekTimer);
  if (inPeekZone(e.clientX, e.clientY)) {
    setPeek(true);
    if (e.pointerType === 'touch') peekTimer = setTimeout(() => setPeek(false), 4000);
  } else if (e.pointerType === 'touch') {
    setPeek(false);
  }
});
document.documentElement.addEventListener('mouseleave', () => uiHidden && setPeek(false));

// ----------------------------------------------------------------- loop ----
const clock = new THREE.Clock();
let frames = 0;
let lowFps = 0;
let fpsAt = performance.now();

// "Stop animations": freezes every GIF / video / animated prop where it is, to win back speed.
let animsFrozen = false;
function allMedia() {
  const out = [];
  for (const g of textures.groups) {
    if (g.replace) out.push(g.replace);
    for (const l of g.layers) out.push(l.layer, l.mask);
  }
  for (const p of props.props) out.push(p.media);
  return out.filter(Boolean);
}
function pauseVideos(pause) {
  for (const m of allMedia()) {
    const v = m.texture?.image;
    if (v instanceof HTMLVideoElement) {
      if (pause) v.pause();
      else v.play().catch(() => {});
    }
  }
}
const drawTrackView = createTrackView($('track-view'));
const trackBtn = $('btn-track');
trackBtn.setAttribute('aria-pressed', String(!!settings.trackView));
trackBtn.addEventListener('click', () => {
  settings.trackView = !settings.trackView;
  trackBtn.setAttribute('aria-pressed', String(settings.trackView));
  persist();
  toast(settings.trackView ? 'Tracking view on (landmarks only).' : 'Tracking view off.');
});
const freezeBtn = $('btn-freeze');
freezeBtn.addEventListener('click', () => {
  animsFrozen = !animsFrozen;
  freezeBtn.setAttribute('aria-pressed', String(animsFrozen));
  freezeBtn.dataset.icon = animsFrozen ? 'play' : 'pause';
  freezeBtn.title = animsFrozen ? 'Resume animations' : 'Stop all moving textures and props (use it if the model slows down)';
  freezeBtn.setAttribute('aria-label', freezeBtn.title);
  hydrateIcons();
  if (!animsFrozen) pauseVideos(false);
  toast(animsFrozen ? 'Animations stopped.' : 'Animations running.');
});

// three.js asks for the next frame only after this callback returns, so an exception here would end rendering for
// good. Anything that throws (a tracker error, a lost GPU context) is logged, and the next frame runs as usual.
let lastLoopError = 0;
const loopFailed = (err) => {
  const now = performance.now();
  if (now - lastLoopError > 5000) console.error('[loop]', err);
  lastLoopError = now;
};
renderer.setAnimationLoop(() => {
  try {
    frame();
  } catch (err) {
    loopFailed(err);
  }
});
function frame() {
  const dt = Math.min(clock.getDelta(), 0.1);
  const now = performance.now();

  try {
  if (animsFrozen) pauseVideos(true);
  else {
    textures.tick(now);
    props.tick(now); // advance animated textures (GIF / APNG / WebP)
  }

  if (vrm) {
    if (tposeHold) vrm.humanoid.resetNormalizedPose();
    if (tracking && tracker) {
      tracker.update(video);
      drawTrackView(tracker, settings.trackView, now);

      // Face
      const faceFresh = now - tracker.faceAt < STALE_MS;
      if (faceFresh) applyFaceRig(vrm, tracker.face);
      else relaxFace(vrm);
      updatePositionCalibration(tracker, faceFresh);
      applyExpressions(vrm, tracker, faceFresh);

      // Body: tracked arms/torso when available, otherwise the arms-down rest pose.
      if (tposeHold) {
        // arms and body stay in the T-pose
      } else if (settings.body && tracker.pose && now - tracker.poseAt < STALE_MS) {
        applyPoseRig(vrm, tracker.pose, settings.hands && tracker.handLm && now - tracker.handsAt < STALE_MS ? tracker.hands : null);
      } else {
        restBody(vrm);
      }

      // Fingers
      if (tposeHold) {
        relaxHands(vrm);
      } else if (settings.hands && tracker.handLm && now - tracker.handsAt < STALE_MS) {
        applyHandRigs(vrm, tracker.hands, tracker.pose);
      } else {
        relaxHands(vrm);
      }
    } else if (poseHold && !tposeHold) {
      drawTrackView(null, false, now); // keep the pose the avatar had when the camera was turned off
    } else {
      drawTrackView(null, false, now);
      relaxFace(vrm);
      if (!tposeHold) restBody(vrm);
      relaxHands(vrm);
      applyExpressions(vrm, null, false);
    }
    // Spring bones (hair/cloth) can be costly on old GPUs/CPUs; "Fast" turns them off.
    const physics = settings.physics && PERF[level].physics;
    if (!physics && vrm.springBoneManager) {
      const sb = vrm.springBoneManager;
      vrm.springBoneManager = null;
      vrm.update(dt);
      vrm.springBoneManager = sb;
    } else {
      vrm.update(dt); // applies look-at -> expressions, spring bones, etc.
    }
  }
  } catch (err) {
    loopFailed(err); // tracking or posing failed this frame: still draw the avatar as it is
  }
  try {
    paintStudio.frame(); // the painter picks and paints against the pose just applied
  } catch (err) {
    loopFailed(err);
  }
  renderer.setRenderTarget(null);
  followBones();
  renderer.render(scene, camera);
  if (needThumb && --needThumb === 0) storeThumb();

  frames++;
  if (now - fpsAt > 1000) {
    const fps = (frames * 1000) / (now - fpsAt);
    const ms = tracker?.ms.face ? ` · face ${Math.round(tracker.ms.face)}ms · ${level}` : '';
    $('fps').textContent = `${Math.round(fps)} fps${ms}`;
    frames = 0;
    fpsAt = now;

    // Auto: if it stays slow with tracking on, drop one quality level (never goes back up by itself).
    if (settings.perf === 'auto' && tracking) {
      lowFps = fps < 18 ? lowFps + 1 : 0;
      const i = LEVELS.indexOf(level);
      if (lowFps >= 2 && i < LEVELS.length - 1) {
        level = LEVELS[i + 1];
        lowFps = 0;
        applyPerf();
        toast(`Auto quality: switched to ${level} to keep it smooth.`, 4000);
      }
    }
  }
}

// ----------------------------------------------------------------- boot ----
bindLangSelect(document.getElementById('lang'));
initI18n();
bootAvatar();

// Test/debug handle: only exists when the page is opened with #debug.
if (location.hash === '#debug') window.__chameleon = { textures, props, settings, solveArm, drawTrackView, get vrm() { return vrm; }, get avatarRoot() { return avatarRoot; }, view, applyView, get active() { return active; } };
