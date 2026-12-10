// Hiding every texture of a mesh that carries expression morph binds must still give a loadable VRM (both versions).
let cur = '', rejections = 0;
process.on('unhandledRejection', (e) => { rejections++; console.log(`  [${cur}] loader error:`, e.message); });
import { setup, exportVrm } from './export.mjs';
import { MODELS } from './shim.mjs';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin } from '@pixiv/three-vrm';
import { parseGlb } from '../../src/glb.js';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
for (const [k, f] of Object.entries(MODELS)) {
  cur = k; rejections = 0;
  const { file, vrm, tm, props } = await setup(f);
  const { json } = parseGlb(await file.arrayBuffer());
  const meshes = new Set();
  if (json.extensions.VRMC_vrm) { const ex = json.extensions.VRMC_vrm.expressions; for (const e of [...Object.values(ex.preset), ...Object.values(ex.custom || {})]) for (const b of e.morphTargetBinds || []) meshes.add(json.nodes[b.node].mesh); }
  else for (const g of json.extensions.VRM.blendShapeMaster.blendShapeGroups) for (const b of g.binds || []) meshes.add(b.mesh);
  const mats = new Set(); for (const mi of meshes) for (const p of json.meshes[mi].primitives) mats.add(p.material);
  const hide = tm.groups.filter((g) => g.materials.some((m) => mats.has(m.userData.gltfMaterial)));
  hide.forEach((g) => (g.hidden = true));
  const { blob } = await exportVrm({ file, vrm, textures: tm, props, options: {} });
  const warnings = []; const warn = console.warn; console.warn = (...a) => warnings.push(a.join(' '));
  const loader = new GLTFLoader(); loader.register((p) => new VRMLoaderPlugin(p));
  const gltf = await loader.loadAsync(URL.createObjectURL(blob));
  await new Promise((r) => setTimeout(r, 300)); console.warn = warn;
  const out = gltf.userData.vrm; out.expressionManager.setValue('blink', 1); out.update(0.016);
  ok(rejections === 0 && warnings.length === 0, `${k}: face mesh fully hidden (${hide.length} textures) -> export loads with ${rejections} errors, ${warnings.length} warnings`);
}
