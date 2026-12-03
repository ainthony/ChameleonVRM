import { solveArm } from './limbs.js';
import * as THREE from 'three';
import { loadVRM, disposeVRM } from './avatar.js';
import { applyFlatShading, screenSize, setLighting } from './flatMaterial.js';
import { TextureManager } from './textures.js';
import { initTexturePanel } from './texturePanel.js';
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
  resetTrackedPose,
  setTrackedTPose,
  settings,
} from './tracking.js';
import { loadPrefs, savePrefs, saveFile, loadFile, removeFile } from './storage.js';
import { makeZip } from './zip.js';
import {
  listSaved, saveAvatar, loadSaved, deleteSaved, setSavedThumb, migrateLegacy, textureSig,
  fetchExamples, fetchExampleFile, fetchExampleAsset, fetchPreset, exampleThumb, setExampleThumb,
} from './avatarLibrary.js';
import { initAvatarPanel } from './avatarPanel.js';
import { enhanceSliders } from './sliderNumber.js';
import { enhanceDuals } from './rangeDual.js';
import { History } from './history.js';
import { confirmDialog } from './dialog.js';
import { SurfacePaintGPU } from './surfacePaintGPU.js';
import { MeshBVH, SkinnedMeshBVH } from 'three-mesh-bvh';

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
let surfacePaintResolutionScale = 1;
const setRatio = () => renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PERF[level].ratio * surfacePaintResolutionScale));
setRatio();
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const surfacePaintGPU = new SurfacePaintGPU(scene, renderer);
const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 40);
camera.position.set(0, 1.35, 1.0);
let camDist = 1.0;
let vrm = null;
let pivotY = 1.3; // the avatar turns and tilts around its head height, not its feet
const avatarRoot = new THREE.Group();
scene.add(avatarRoot);

// Shared raycasting entry point for Texture Paint's direct 3D surface mode.
// UV coordinates are returned in the same top-left pixel space as the UV guide.
const surfaceRaycaster = new THREE.Raycaster();
surfaceRaycaster.firstHitOnly = true;
const surfaceStaticBvhCache = new WeakMap();
const surfaceDynamicBvhCache = new WeakMap();
const surfaceSkeletonUpdateFrame = new WeakMap();
const surfacePointer = new THREE.Vector2();
const surfaceHits = [];
const surfaceMaterialSetCache = new WeakMap();
let surfacePaintModeActive = false;
let visibleSurfaceMeshes = [];
let surfaceMeshByUuid = new Map();
let surfaceMeshByKey = new Map();
let surfaceMeshKeyCache = new WeakMap();
const surfaceProjectionFrameCache = new WeakMap();
const surfaceProjectedAnchorCache = new WeakMap();
const surfaceUvTriangleCache = new WeakMap();
let surfaceTransformFrame = -1;
function updateSurfaceWorldMatrices() {
  const frame = Math.floor(performance.now() / 16);
  if (frame === surfaceTransformFrame) return;
  avatarRoot.updateMatrixWorld(true);
  camera.updateWorldMatrix(true, false);
  surfaceTransformFrame = frame;
}
function surfaceMeshKey(object) {
  const cached = surfaceMeshKeyCache.get(object);
  if (cached) return cached;
  const path = [];
  for (let node = object; node && node !== avatarRoot; node = node.parent) {
    const index = node.parent?.children.indexOf(node) ?? 0;
    path.push(`${encodeURIComponent(node.name || node.type || 'node')}#${index}`);
  }
  const key = path.reverse().join('/');
  surfaceMeshKeyCache.set(object, key);
  return key;
}
let surfaceMeshCacheDirty = true;
function installSurfaceBvh(object) {
  if (object.userData?.surfaceBvhInstalled) return;
  const geometry = object.geometry;
  const dynamic = !!object.isSkinnedMesh || !!(object.morphTargetInfluences && geometry.morphAttributes?.position?.length);
  try {
    if (dynamic) {
      // SkinnedMeshBVH uses getVertexPosition() so raycasts follow the current
      // skeleton and morph targets. It currently assumes one material per mesh.
      if (Array.isArray(object.material) || !object.skeleton && !object.morphTargetInfluences) return;
      let state = surfaceDynamicBvhCache.get(object);
      if (!state) {
        state = { tree: new SkinnedMeshBVH(object, { maxLeafSize: 12 }), bones: null, morphs: null };
        surfaceDynamicBvhCache.set(object, state);
      }
      object.raycast = (raycaster, intersects) => {
        object.updateWorldMatrix(true, false);
        const skeleton = object.skeleton;
        const poseFrame = Math.floor(performance.now() / 16);
        if (skeleton && surfaceSkeletonUpdateFrame.get(skeleton) !== poseFrame) {
          skeleton.update();
          surfaceSkeletonUpdateFrame.set(skeleton, poseFrame);
        }
        const boneMatrices = skeleton?.boneMatrices;
        let changed = false;
        if (boneMatrices) {
          if (!state.bones || state.bones.length !== boneMatrices.length) {
            state.bones = boneMatrices.slice();
            changed = true;
          } else {
            for (let i = 0; i < boneMatrices.length; i++) {
              if (Math.abs(boneMatrices[i] - state.bones[i]) > 1e-6) { changed = true; break; }
            }
            if (changed) state.bones.set(boneMatrices);
          }
        }
        const morphs = object.morphTargetInfluences;
        if (morphs) {
          if (!state.morphs || state.morphs.length !== morphs.length) {
            state.morphs = morphs.slice();
            changed = true;
          } else {
            for (let i = 0; i < morphs.length; i++) {
              if (Math.abs(morphs[i] - state.morphs[i]) > 1e-6) { changed = true; break; }
            }
            if (changed) state.morphs = morphs.slice();
          }
        }
        if (changed) state.tree.refit();
        state.tree.raycastObject3D(object, raycaster, intersects);
      };
    } else {
      let tree = surfaceStaticBvhCache.get(geometry);
      if (!tree) {
        tree = new MeshBVH(geometry, { maxLeafSize: 12 });
        surfaceStaticBvhCache.set(geometry, tree);
      }
      object.raycast = (raycaster, intersects) => {
        object.updateWorldMatrix(true, false);
        tree.raycastObject3D(object, raycaster, intersects);
      };
    }
    object.userData.surfaceBvhInstalled = true;
  } catch (error) {
    console.warn('[texture paint] BVH acceleration unavailable for mesh:', object.name, error);
  }
}

function rebuildSurfaceMeshCache() {
  visibleSurfaceMeshes = [];
  surfaceMeshByUuid = new Map();
  surfaceMeshByKey = new Map();
  surfaceMeshKeyCache = new WeakMap();
  if (avatarRoot) avatarRoot.traverse((object) => {
    if (!object.isMesh || !object.geometry?.attributes?.uv) return;
    for (let parent = object; parent; parent = parent.parent) if (parent.visible === false) return;
    visibleSurfaceMeshes.push(object);
    surfaceMeshByUuid.set(object.uuid, object);
    surfaceMeshByKey.set(surfaceMeshKey(object), object);
    installSurfaceBvh(object);
  });
  surfaceMeshCacheDirty = false;
}
function mappedTextureUv(texture, uv, updateMatrix = false) {
  const result = uv.clone();
  if (texture) {
    if (updateMatrix && texture.matrixAutoUpdate) texture.updateMatrix();
    texture.transformUv(result);
  }
  return result;
}

function buildSurfaceUvTriangleIndex(group) {
  const materials = group?.materials instanceof Set ? [...group.materials] : [...(group?.materials ?? [])];
  const updatedTextureMatrices = new WeakSet();
  const gridSize = 32;
  const grid = Array.from({ length: gridSize * gridSize }, () => []);
  const triangles = [];
  for (const object of group?.meshes ?? []) {
    const geometry = object?.geometry;
    const position = geometry?.attributes?.position;
    if (!object?.isMesh || !position) continue;
    const meshMaterials = Array.isArray(object.material) ? object.material : [object.material];
    const index = geometry.index;
    const uvTriangle = (faceIndex, materialIndex) => {
      const material = meshMaterials[materialIndex] ?? meshMaterials[0];
      if (!material || !materials.includes(material)) return;
      const texture = material.map ?? group.map ?? null;
      if (texture?.matrixAutoUpdate && !updatedTextureMatrices.has(texture)) {
        texture.updateMatrix();
        updatedTextureMatrices.add(texture);
      }
      const channel = Math.max(0, Number(texture?.channel) || 0);
      const uvAttribute = geometry.attributes[channel === 0 ? 'uv' : `uv${channel}`];
      if (!uvAttribute) return;
      const offset = faceIndex * 3;
      const vertices = [0, 1, 2].map((corner) => {
        const slot = offset + corner;
        return index ? index.getX(slot) : slot;
      });
      const uvs = vertices.map((vertex) => mappedTextureUv(
        texture,
        new THREE.Vector2(uvAttribute.getX(vertex), uvAttribute.getY(vertex))
      ));
      const tri = {
        object,
        meshKey: surfaceMeshKey(object),
        faceIndex,
        vertices,
        uvs: uvs.map((uv) => [uv.x, uv.y]),
      };
      const minX = Math.min(...uvs.map((uv) => uv.x));
      const maxX = Math.max(...uvs.map((uv) => uv.x));
      const minY = Math.min(...uvs.map((uv) => uv.y));
      const maxY = Math.max(...uvs.map((uv) => uv.y));
      const cell = (v) => Math.max(0, Math.min(gridSize - 1, Math.floor(v * gridSize)));
      const x0 = cell(minX), x1 = cell(maxX), y0 = cell(minY), y1 = cell(maxY);
      triangles.push(tri);
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) grid[gy * gridSize + gx].push(tri);
      }
    };
    if (Array.isArray(object.material) && geometry.groups?.length) {
      for (const groupRange of geometry.groups) {
        const first = Math.max(0, Math.floor(groupRange.start / 3));
        const elementCount = index?.count ?? position.count;
        const last = Math.min(
          Math.ceil(elementCount / 3),
          Math.ceil((groupRange.start + groupRange.count) / 3)
        );
        for (let face = first; face < last; face++) uvTriangle(face, groupRange.materialIndex ?? 0);
      }
    } else {
      const faceCount = Math.floor((index?.count ?? position.count) / 3);
      for (let face = 0; face < faceCount; face++) uvTriangle(face, 0);
    }
  }
  return { gridSize, grid, triangles };
}

function surfaceAnchorFromUv(group, pixelX, pixelY, textureWidth, textureHeight) {
  if (!group || !(textureWidth > 0) || !(textureHeight > 0)) return null;
  let index = surfaceUvTriangleCache.get(group);
  if (!index) {
    index = buildSurfaceUvTriangleIndex(group);
    surfaceUvTriangleCache.set(group, index);
  }
  const px = pixelX / textureWidth, py = pixelY / textureHeight;
  const gx = Math.max(0, Math.min(index.gridSize - 1, Math.floor(px * index.gridSize)));
  const gy = Math.max(0, Math.min(index.gridSize - 1, Math.floor(py * index.gridSize)));
  const candidates = index.grid[gy * index.gridSize + gx] ?? [];
  for (const tri of candidates) {
    const [a, b, c] = tri.uvs;
    const denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(denominator) < 1e-10) continue;
    const w0 = ((b[1] - c[1]) * (px - c[0]) + (c[0] - b[0]) * (py - c[1])) / denominator;
    const w1 = ((c[1] - a[1]) * (px - c[0]) + (a[0] - c[0]) * (py - c[1])) / denominator;
    const w2 = 1 - w0 - w1;
    if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
    return {
      meshUuid: tri.object.uuid,
      meshKey: tri.meshKey,
      faceIndex: tri.faceIndex,
      vertices: tri.vertices,
      barycentric: [w0, w1, w2],
      uv: { x: px, y: py },
      uvVertices: tri.uvs,
    };
  }
  return null;
}

function raycastSurfaceUv(clientX, clientY, group, textureWidth, textureHeight, { includeAnchor = false, includeWorld = false } = {}) {
  let materialSet = group?.materials instanceof Set ? group.materials : null;
  if (!materialSet && group && typeof group === 'object') {
    materialSet = surfaceMaterialSetCache.get(group);
    if (!materialSet) {
      materialSet = new Set(group.materials ?? []);
      surfaceMaterialSetCache.set(group, materialSet);
    }
  }
  if (!vrm || !materialSet?.size || !avatarRoot) return null;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height || clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null;
  surfacePointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  updateSurfaceWorldMatrices();
  for (const mesh of visibleSurfaceMeshes) {
    if (!mesh.userData?.surfaceBvhInstalled) mesh.updateWorldMatrix(true, false);
  }
  surfaceRaycaster.setFromCamera(surfacePointer, camera);

  // Cache the whole visible avatar mesh list. Traversing the complete VRM tree
  // on every pointer sample was a major source of drawing latency. Refresh the
  // cache when surface mode starts or the avatar is replaced.
  if (surfaceMeshCacheDirty) rebuildSurfaceMeshCache();
  surfaceHits.length = 0;
  surfaceRaycaster.intersectObjects(visibleSurfaceMeshes, false, surfaceHits);
  for (const hit of surfaceHits) {
    const materialList = Array.isArray(hit.object.material) ? hit.object.material : [hit.object.material];
    const materialIndex = Number(hit.face?.materialIndex ?? 0);
    const material = materialList[materialIndex] ?? materialList[0];
    // The first visible surface is authoritative. If it belongs to another
    // texture group, do not skip it and accidentally paint through the model.
    if (!materialSet.has(material) || (!hit.uv && !hit.uv1)) return null;
    const object = hit.object;
    const texture = material.map ?? group.map ?? null;
    if (texture?.matrixAutoUpdate) texture.updateMatrix();
    const channel = Math.max(0, Number(texture?.channel) || 0);
    const uvAttribute = object.geometry?.attributes?.[channel === 0 ? 'uv' : `uv${channel}`];
    const hitUv = channel === 0 ? hit.uv : (hit.uv1 ?? hit.uv);
    if (!uvAttribute || !hitUv) return null;
    const paintUv = mappedTextureUv(texture, hitUv);
    const rectX = (clientX - rect.left) / rect.width;
    const rectY = (clientY - rect.top) / rect.height;
    const result = {
      x: Math.max(0, Math.min(textureWidth - 1, paintUv.x * textureWidth)),
      y: Math.max(0, Math.min(textureHeight - 1, paintUv.y * textureHeight)),
      uv: { x: paintUv.x, y: paintUv.y },
      meshUuid: object.uuid,
      faceIndex: hit.faceIndex,
      screen: { x: rectX, y: rectY },
      // The lightweight reference is sufficient for brush interpolation and
      // eraser continuity; full barycentric anchors are only needed by vectors.
      surfaceAnchor: { meshUuid: object.uuid, faceIndex: hit.faceIndex },
    };
    if (includeWorld || includeAnchor) object.updateWorldMatrix(true, false);
    if (includeWorld) {
      const normal = hit.face.normal.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(object.matrixWorld)).normalize();
      result.world = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
      result.normal = { x: normal.x, y: normal.y, z: normal.z };
    }
    if (includeAnchor) {
      const a = object.getVertexPosition ? object.getVertexPosition(hit.face.a, new THREE.Vector3()) : new THREE.Vector3().fromBufferAttribute(object.geometry.attributes.position, hit.face.a);
      const b = object.getVertexPosition ? object.getVertexPosition(hit.face.b, new THREE.Vector3()) : new THREE.Vector3().fromBufferAttribute(object.geometry.attributes.position, hit.face.b);
      const c = object.getVertexPosition ? object.getVertexPosition(hit.face.c, new THREE.Vector3()) : new THREE.Vector3().fromBufferAttribute(object.geometry.attributes.position, hit.face.c);
      a.applyMatrix4(object.matrixWorld); b.applyMatrix4(object.matrixWorld); c.applyMatrix4(object.matrixWorld);
      const v0 = b.clone().sub(a), v1 = c.clone().sub(a), v2 = hit.point.clone().sub(a);
      const d00 = v0.dot(v0), d01 = v0.dot(v1), d11 = v1.dot(v1), d20 = v2.dot(v0), d21 = v2.dot(v1);
      const denominator = d00 * d11 - d01 * d01;
      const v = Math.abs(denominator) > 1e-12 ? (d11 * d20 - d01 * d21) / denominator : 0;
      const w = Math.abs(denominator) > 1e-12 ? (d00 * d21 - d01 * d20) / denominator : 0;
      result.surfaceAnchor = {
        meshUuid: object.uuid,
        meshKey: surfaceMeshKey(object),
        faceIndex: hit.faceIndex,
        vertices: [hit.face.a, hit.face.b, hit.face.c],
        barycentric: [1 - v - w, v, w],
        uv: { x: paintUv.x, y: paintUv.y },
        uvVertices: [
          mappedTextureUv(texture, new THREE.Vector2(uvAttribute.getX(hit.face.a), uvAttribute.getY(hit.face.a))).toArray(),
          mappedTextureUv(texture, new THREE.Vector2(uvAttribute.getX(hit.face.b), uvAttribute.getY(hit.face.b))).toArray(),
          mappedTextureUv(texture, new THREE.Vector2(uvAttribute.getX(hit.face.c), uvAttribute.getY(hit.face.c))).toArray(),
        ],
      };
    }
    return result;
  }
  return null;
}
function projectSurfaceAnchor(anchor) {
  if (!anchor?.meshUuid || !Array.isArray(anchor.vertices) || !Array.isArray(anchor.barycentric)) return null;
  if (surfaceMeshCacheDirty) rebuildSurfaceMeshCache();
  const object = surfaceMeshByUuid.get(anchor.meshUuid) || (anchor.meshKey ? surfaceMeshByKey.get(anchor.meshKey) : null);
  if (!object?.geometry?.attributes?.position) return null;
  updateSurfaceWorldMatrices();
  const cachedProjection = surfaceProjectedAnchorCache.get(anchor);
  if (cachedProjection?.frame === surfaceTransformFrame) return cachedProjection.value;
  object.updateWorldMatrix(true, false);
  if (object.skeleton) {
    const poseFrame = Math.floor(performance.now() / 16);
    if (surfaceProjectionFrameCache.get(object) !== poseFrame) {
      object.skeleton.update();
      surfaceProjectionFrameCache.set(object, poseFrame);
    }
  }
  const vertices = anchor.vertices;
  const bary = anchor.barycentric;
  const position = new THREE.Vector3();
  for (let i = 0; i < 3; i++) {
    const vertex = object.getVertexPosition
      ? object.getVertexPosition(vertices[i], new THREE.Vector3())
      : new THREE.Vector3().fromBufferAttribute(object.geometry.attributes.position, vertices[i]);
    position.addScaledVector(vertex.applyMatrix4(object.matrixWorld), Number(bary[i]) || 0);
  }
  position.project(camera);
  if (position.z < -1 || position.z > 1) return null;
  const result = { x: position.x * 0.5 + 0.5, y: 0.5 - position.y * 0.5 };
  surfaceProjectedAnchorCache.set(anchor, { frame: surfaceTransformFrame, value: result });
  return result;
}

// The avatar lives in avatarRoot so user rotation/position never fights the
// rotation three-vrm applies to the VRM scene itself.

const setBackground = (hex, clear = false) => {
  scene.background = clear ? null : new THREE.Color(hex);
  renderer.setClearColor(0x000000, 0);
  document.body.classList.toggle('checker', clear);
  document.body.style.background = clear ? '' : hex;
};
setBackground(prefs.bg, prefs.bgClear);

// Custom background picture, scaled to cover the window like CSS background-size: cover.
let bgTex = null;
function fitBgImage() {
  if (!bgTex) return;
  const img = bgTex.image;
  const ia = (img.naturalWidth || img.width) / (img.naturalHeight || img.height);
  const va = window.innerWidth / window.innerHeight;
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
  // The editor temporarily reparents the existing WebGL canvas into its live-model pane.
  // Size the same renderer to that pane so the preview remains interactive and correctly proportioned.
  const previewParent = canvas.parentElement?.classList.contains('ve-model-canvas-wrap') ? canvas.parentElement : null;
  const rect = previewParent?.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect?.width || window.innerWidth));
  const h = Math.max(1, Math.round(rect?.height || window.innerHeight));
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
canvas.addEventListener('dblclick', (event) => { if (!surfacePaintModeActive) resetView(event); });

// World units per screen pixel at the avatar's distance.
function worldPerPixel() {
  const h = 2 * camDist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / camera.zoom;
  return h / window.innerHeight;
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
function setSurfacePaintModeActive(active) {
  surfacePaintModeActive = !!active;
  surfacePaintResolutionScale = surfacePaintModeActive ? 0.82 : 1;
  setRatio();
  resize();
  if (!surfacePaintModeActive) surfacePaintGPU.end();
  if (surfacePaintModeActive) rebuildSurfaceMeshCache();
  // Clear any in-progress orbit gesture before handing pointer input to the
  // Texture Paint editor. All identifiers exist before this callback is used.
  pointers.clear();
  pinch = null;
  canvas.style.cursor = surfacePaintModeActive ? 'none' : '';
}
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (surfacePaintModeActive) return;
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  pinch = null;
});
canvas.addEventListener('pointermove', (e) => {
  if (surfacePaintModeActive) return;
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
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    view.zoom *= Math.exp(-e.deltaY * 0.0015);
    applyView();
    persist();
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
const props = new PropManager();
const objectUrls = [];
const urlFor = (file) => {
  const u = URL.createObjectURL(file);
  objectUrls.push(u);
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

/** Put a .vrm on screen. `item` says where it came from (saved / example / temp). */
let showSeq = 0;
async function showAvatar(file, item) {
  toast('Loading model…', 0);
  const seq = ++showSeq;
  history.hold();
  try {
    const next = await loadVRM(urlFor(file));
    if (vrm) {
      avatarRoot.remove(vrm.scene);
      surfaceMeshCacheDirty = true;
      props.release();
      disposeVRM(vrm);
    }
    vrm = next;
    applyFlatShading(vrm);
    avatarRoot.add(vrm.scene);
    surfaceMeshCacheDirty = true;
    if (surfacePaintModeActive) rebuildSurfaceMeshCache();
    $('hint').hidden = true;
    // Re-applies this model's saved choices; an example's preset is applied only the first time it is opened.
    const texturesReady = textures
      .attach(vrm, textureSig(file))
      .then(() => item.preset && !textures.hasSavedState() && textures.applyPreset(item.preset, assetLoader(item)))
      .catch((err) => console.error('[textures]', err));
    const propsReady = props
      .attach(vrm, textureSig(file))
      .then(() => item.preset?.props && !props.hasSavedState() && props.applyList(item.preset.props, assetLoader(item)))
      .catch((err) => console.error('[props]', err));
    // Undo starts from how the avatar looks once its saved choices (or the example's look) are on.
    Promise.all([texturesReady, propsReady]).then(() => seq === showSeq && history.reset());
    restBody(vrm, 1); // snap straight to arms-down instead of the T-pose
    frameAvatar();
    applyView();
    needThumb = hasThumb(item) ? 0 : 100; // a preview picture is taken a moment after loading

    const em = vrm.expressionManager;
    const eyeMode = vrm.lookAt?.applier?.constructor?.type ?? 'none';
    const missing = ['blink', 'aa', 'lookUp', 'lookLeft'].filter((n) => !em?.getExpression(n));
    toast(
      `Loaded (VRM ${vrm.meta?.metaVersion ?? '?'}). Eyes: ${eyeMode}` +
        (eyeMode === 'bone' ? ' (set Look At to BlendShape in Blender for blendshape eyes)' : '') +
        (missing.length ? ` · missing: ${missing.join(', ')}` : ''),
      6000
    );
  } catch (err) {
    console.error(err);
    toast(`Couldn't load model: ${err.message}`, 8000);
    if (seq === showSeq) history.reset();
  }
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
  surfacePaintGPU.flushPendingUvPaint();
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
const assetLoader = (item) => (path) => fetchExampleAsset((item.ex?.preset?.replace(/[^/]*$/, '') ?? '') + path);

function syncAvatarFooter() {
  $('av-restore').hidden = !(active?.kind === 'example' && active.preset);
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
  active = item;
  prefs.lastAvatar = key;
  persist();
  await showAvatar(item.file, item);
  avatars.render();
  syncAvatarFooter();
}

async function onModelPicked(file) {
  const kind = await sniff(file);
  if (kind === 'unity') return toast(VSF_HELP, 12000);
  if (kind !== 'glb') return toast('That doesn\'t look like a .vrm file.', 6000);
  let item;
  try {
    const entry = await saveAvatar(file);
    item = { key: `saved:${entry.id}`, kind: 'saved', entry, file };
    prefs.lastAvatar = item.key;
    persist();
  } catch (err) {
    console.warn('[avatars] save failed', err);
    item = { key: null, kind: 'temp', file };
    toast('Loaded, but this browser had no room to save it. It will be gone after a reload.', 8000);
  }
  active = item;
  setPanel('avatars', false);
  await showAvatar(file, item);
  avatars.render();
  syncAvatarFooter();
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
    a.href = urlFor(makeZip(zip));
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

$('av-export').addEventListener('click', exportExample);
$('ex-go').addEventListener('click', async () => {
  if (!active || !vrm) return toast('Pick an avatar first.');
  if (!prefs.skipExportNote) {
    const r = await confirmDialog({
      title: 'Before you export',
      body: [
        'Built into the .vrm: what is ticked in the Export panel - replaced textures, recolours, transparency, hidden parts, UV effect layers (flattened into the texture) and visible props.',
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
  if (vrm.meta?.modification === 'prohibited' && !window.confirm("This avatar's licence says modification is prohibited. Export a modified copy anyway?")) return;
  const base = active.file.name.replace(/\.[^.]+$/, '');
  try {
    const { blob, notes } = await exportVrm({ file: active.file, vrm, textures, props, options: exportPanel.options(), onStatus: (s) => toast(s, 0) });
    const a = document.createElement('a');
    a.href = urlFor(blob);
    a.download = `${base}-chameleonvrm.vrm`;
    document.body.append(a);
    a.click();
    a.remove();
    toast(`Exported ${(blob.size / 1e6).toFixed(1)} MB.${notes.length ? ` Note: ${notes.join('; ')}.` : ''}`, notes.length ? 9000 : 4000);
  } catch (err) {
    console.error(err);
    toast(`Couldn't export the VRM: ${err.message}`, 7000);
  }
});
$('av-restore').addEventListener('click', async () => {
  if (active?.kind !== 'example' || !active.preset) return;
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
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) onModelPicked(f);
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
  const k = e.key.toLowerCase();
  const redo = (k === 'z' && e.shiftKey) || k === 'y';
  const undo = k === 'z' && !e.shiftKey;
  if (!undo && !redo) return;
  // Let text boxes keep their own undo for what is being typed; sliders, number boxes and buttons use ours.
  const t = e.target;
  const typing = t.isContentEditable || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'color', 'file'].includes(t.type) && !t.classList.contains('num'));
  if (typing) return;
  e.preventDefault();
  const done = await (redo ? history.redo() : history.undo());
  toast(done ? (redo ? 'Redo' : 'Undo') : redo ? 'Nothing to redo' : 'Nothing to undo', 1200);
});

// Which emotions are auto-detected.
const emoBoxes = [...document.querySelectorAll('[data-emo]')];
function syncExprSummary() {
  const on = emoBoxes.filter((b) => b.checked).map((b) => b.parentElement.textContent.trim());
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

initPropsPanel({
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

initTexturePanel({
  getBase: () => (active?.file.name ?? 'avatar').replace(/\.[^.]+$/, ''),
  list: $('tx-list'),
  filter: $('tx-filter'),
  count: $('tx-count'),
  showAllBtn: $('tx-showall'),
  manager: textures,
  toast,
  previewCanvas: canvas,
  resizePreview: resize,
  texturesPanel: $('panel-textures'),
  getCameraState: () => tracking,
  onToggleCamera: async (nextOn) => {
    if (nextOn) {
      if (!tracking) await startCamera();
    } else {
      stopCamera({ preservePose: true });
    }
  },
  onResetPosition: resetVectorPreviewPosition,
  onTPose: setVectorPreviewTPose,
  getAnimationsPaused: () => animsFrozen,
  onToggleAnimations: (paused) => setAnimationsFrozen(paused),
  onSurfacePaintModeChange: setSurfacePaintModeActive,
  surfaceRaycast: raycastSurfaceUv,
  surfaceProject: projectSurfaceAnchor,
  surfaceAnchorFromUv,
  onSurfacePreviewStart: (options, group) => {
    surfacePaintGPU.begin(options, group?.key ?? null);
    if (!options.erase) textures.setLivePaintTexture(group, surfacePaintGPU.uvRenderTarget?.texture ?? null);
  },
  onSurfacePreview: (sample, pressure) => surfacePaintGPU.add(sample, pressure),
  onSurfacePreviewEnd: (group, { keepTexture = false } = {}) => {
    surfacePaintGPU.end();
    if (!keepTexture && group) {
      textures.clearLivePaintTexture(group);
      surfacePaintGPU.clearTarget();
    }
  },
});

// --------------------------------------------------------------- camera ----
const video = $('cam');
let tracker = null;
let tracking = false;
let trackingPoseFrozen = false;

async function syncOptionalTrackers() {
  if (!tracker) return null;
  try {
    if (settings.body) await tracker.enablePose();
    else tracker.disablePose();
    if (settings.hands) await tracker.enableHands();
    else tracker.disableHands();
    return null;
  } catch (err) {
    // Face tracking is independent; an optional pose/hand model must not prevent it.
    console.error('[tracking] optional body/hand tracker failed:', err);
    return err;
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
      const err = await syncOptionalTrackers();
      if (box.checked) toast(err ? `Optional tracking unavailable: ${err.message}` : 'Ready.');
    }
  });
}

const camBtn = $('start');
function setCamUI(on) {
  camBtn.dataset.icon = on ? 'cameraOff' : 'camera';
  camBtn.setAttribute('aria-pressed', String(on));
  camBtn.title = camBtn.ariaLabel = on ? 'Stop camera' : 'Start camera';
  hydrateIcons(camBtn.parentElement);
  window.dispatchEvent(new CustomEvent('chameleon-camera-state', { detail: { on: !!on, frozen: trackingPoseFrozen } }));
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

async function waitForVideoFrame(el, timeoutMs = 10000) {
  if (el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && el.videoWidth > 0) return;
  await new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener('loadeddata', check);
      el.removeEventListener('error', fail);
    };
    const check = () => {
      if (el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && el.videoWidth > 0) {
        cleanup();
        resolve();
      }
    };
    const fail = () => {
      cleanup();
      reject(new Error('The camera opened but did not provide a video frame. Check that another app is not using it.'));
    };
    el.addEventListener('loadeddata', check);
    el.addEventListener('error', fail, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for the camera video. Check camera permission and close other apps using the webcam.'));
    }, timeoutMs);
    check();
  });
}

/** Open the chosen camera (falls back to the default one if it has gone away). */
async function openStream() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Camera access is unavailable. Open ChameleonVRM on localhost or HTTPS and allow camera permission in your browser.');
  }
  const size = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };
  const get = (v) => navigator.mediaDevices.getUserMedia({ video: { ...size, ...v }, audio: false });
  let stream;
  if (settings.cameraId) {
    try {
      stream = await get({ deviceId: { exact: settings.cameraId } });
    } catch (err) {
      if (!['OverconstrainedError', 'NotFoundError', 'NotReadableError', 'AbortError'].includes(err.name)) throw err;
      settings.cameraId = '';
      persist();
      toast('The selected camera is unavailable; trying the default camera.', 4000);
    }
  }
  stream ??= await get({ facingMode: 'user' });
  video.srcObject?.getTracks().forEach((t) => t.stop());
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play();
  await waitForVideoFrame(video);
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

    // Start face tracking immediately. Pose/hand models are optional and can be
    // much larger or slower to fetch; never let them hold up face tracking startup.
    trackingPoseFrozen = false;
    tracking = true;
    setCamUI(true);
    toast('Face tracking started. Looking for your face…', 5000);
    syncOptionalTrackers().then((optionalTrackerError) => {
      if (tracking && optionalTrackerError) {
        toast(`Face tracking is running, but body/hand tracking is unavailable: ${optionalTrackerError.message}`, 9000);
      }
    });
    // Distinguish a running camera from a model that is not finding a face.
    const startAt = performance.now();
    setTimeout(() => {
      if (!tracking || !tracker || tracker.faceAt >= startAt) return;
      toast('Camera is running, but no face has been detected yet. Face the camera, improve the lighting, and check the browser console if this continues.', 8000);
    }, 6000);
  } catch (err) {
    console.error('[camera] start failed:', err);
    video.srcObject?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    toast(`Couldn't start camera/tracking: ${err.message}`, 10000);
  } finally {
    camBusy = false;
    camBtn.disabled = false;
  }
}

function stopCamera({ preservePose = false } = {}) {
  tracking = false;
  // Texture Paint can stop the webcam without sending the rig back to idle.
  // The renderer leaves all tracked bones/expressions untouched while frozen.
  trackingPoseFrozen = !!preservePose;
  video.srcObject?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  setCamUI(false);
  toast(preservePose ? 'Camera off. Avatar pose frozen.' : 'Camera off.', 2000);
}

function setVectorPreviewTPose() {
  // A T-pose is a deliberate pose, so stop tracking and leave the rig frozen there.
  if (tracking) stopCamera({ preservePose: true });
  else {
    trackingPoseFrozen = true;
    video.srcObject?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    setCamUI(false);
  }
  resetPositionCalibration();
  if (vrm) {
    setTrackedTPose(vrm);
    vrm.scene.updateMatrixWorld(true);
    frameAvatar();
  }
  toast('Avatar moved to a T-pose. Camera remains off.', 3000);
}

function resetVectorPreviewPosition() {
  // Reset is deliberately a pose reset, not just a camera zoom reset. Stop
  // tracking first so the next render frame cannot immediately overwrite it.
  if (tracking) stopCamera({ preservePose: true });
  else {
    trackingPoseFrozen = true;
    video.srcObject?.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    setCamUI(false);
  }
  resetPositionCalibration();
  if (vrm) {
    vrm.humanoid?.resetNormalizedPose?.();
    resetTrackedPose(vrm);
    vrm.scene.updateMatrixWorld(true);
    frameAvatar();
  }
  resetView();
  toast('Avatar returned to its original resting pose and view. Camera remains off.', 3500);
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
const freezeBtn = $('btn-freeze');
function setAnimationsFrozen(paused, { notify = true } = {}) {
  animsFrozen = !!paused;
  freezeBtn.setAttribute('aria-pressed', String(animsFrozen));
  freezeBtn.dataset.icon = animsFrozen ? 'play' : 'pause';
  freezeBtn.title = animsFrozen ? 'Resume animations' : 'Stop all moving textures and props (use it if the model slows down)';
  freezeBtn.setAttribute('aria-label', freezeBtn.title);
  hydrateIcons();
  pauseVideos(animsFrozen);
  window.dispatchEvent(new CustomEvent('chameleon-animation-state', { detail: { paused: animsFrozen } }));
  if (notify) toast(animsFrozen ? 'Animations stopped.' : 'Animations running.');
}
freezeBtn.addEventListener('click', () => setAnimationsFrozen(!animsFrozen));

renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1);
  const now = performance.now();

  if (animsFrozen) pauseVideos(true);
  else {
    textures.tick(now);
    props.tick(now); // advance animated textures (GIF / APNG / WebP)
  }

  if (vrm) {
    if (tracking && tracker) {
      tracker.update(video);

      // Face
      const faceFresh = now - tracker.faceAt < STALE_MS;
      if (faceFresh) applyFaceRig(vrm, tracker.face);
      else relaxFace(vrm);
      updatePositionCalibration(tracker, faceFresh);
      applyExpressions(vrm, tracker, faceFresh);

      // Body: tracked arms/torso when available, otherwise the arms-down rest pose.
      if (settings.body && tracker.pose && now - tracker.poseAt < STALE_MS) {
        applyPoseRig(vrm, tracker.pose, settings.hands && tracker.handLm && now - tracker.handsAt < STALE_MS ? tracker.hands : null);
      } else {
        restBody(vrm);
      }

      // Fingers
      if (settings.hands && tracker.handLm && now - tracker.handsAt < STALE_MS) {
        applyHandRigs(vrm, tracker.hands, tracker.pose);
      } else {
        relaxHands(vrm);
      }
    } else if (!trackingPoseFrozen) {
      relaxFace(vrm);
      restBody(vrm);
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
  // Surface brush dabs are accumulated as dynamic UV-space points. Flush them
  // immediately before the model render so the live material samples this frame's
  // newest paint instead of waiting until pointer-up/commit.
  surfacePaintGPU.flushPendingUvPaint();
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
});

// ----------------------------------------------------------------- boot ----
bootAvatar();

// Test/debug handle: only exists when the page is opened with #debug.
if (location.hash === '#debug') window.__chameleon = { textures, props, settings, solveArm, get vrm() { return vrm; } };
