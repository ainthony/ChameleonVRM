import { vrmUrl, MODELS, mkCanvas } from './shim.mjs';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin } from '@pixiv/three-vrm';
import { loadVRM } from '../../src/avatar.js';
import { applyFlatShading } from '../../src/flatMaterial.js';
import { TextureManager } from '../../src/textures.js';
import { exportVrm } from '../../src/exportVrm.js';

export async function setup(name) {
  const file = new File([fs.readFileSync(path.resolve(process.env.MODEL_DIR || '.', name))], name);
  const vrm = await loadVRM(URL.createObjectURL(file));
  applyFlatShading(vrm);
  const tm = new TextureManager();
  await tm.attach(vrm, `${name}|${file.size}`);
  const props = { props: [], rawNode: () => null };
  return { file, vrm, tm, props };
}
export const layerImg = () => { const c = mkCanvas(); c.width = 64; c.height = 64; const x = c.getContext('2d'); x.fillStyle = 'rgba(255,0,0,1)'; x.fillRect(0, 0, 64, 64); return c; };
export async function reload(blob) {
  const loader = new GLTFLoader(); loader.register((p) => new VRMLoaderPlugin(p));
  const gltf = await loader.loadAsync(URL.createObjectURL(blob));
  return gltf.userData.vrm;
}
export { exportVrm };

if (process.argv[1].includes('export')) {
  for (const [k, f] of Object.entries(MODELS)) {
    const { file, vrm, tm, props } = await setup(f);
    const g = tm.groups.find((x) => x.map && x.materials[0].userData.gltfMaterial !== undefined);
    console.log(k, 'groups:', tm.groups.length, '| using', g.label);
    const l = g.layers[0]; l.layer = { texture: { image: layerImg() }, dispose() {} }; l.on = true; l.mode = 'uv'; l.opacity = 1;
    for (const blend of ['normal', 'multiply']) {
      l.blend = blend;
      try { const { blob } = await exportVrm({ file, vrm, textures: tm, props, options: {} }); console.log('  blend', blend, '-> OK', (blob.size / 1e6).toFixed(1), 'MB'); }
      catch (e) { console.log('  blend', blend, '-> FAILED:', e.constructor.name + ':', e.message); }
    }
  }
}
