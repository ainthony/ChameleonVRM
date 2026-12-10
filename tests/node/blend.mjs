import { mkCanvas } from './shim.mjs';
import { setup, layerImg, reload, exportVrm } from './export.mjs';
import { bakeLayered } from '../../src/recolor.js';
import { MODELS } from './shim.mjs';
const base = mkCanvas(); base.width = base.height = 8; const bx = base.getContext('2d'); bx.fillStyle = '#c86432'; bx.fillRect(0, 0, 8, 8);
const px = (c) => [...c.getContext('2d').getImageData(0, 0, 1, 1).data];
const lay = (blend) => [{ image: layerImg(), opacity: 1, blend }];
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const eq = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
ok(eq(px(bakeLayered({ base, hsl: null, layers: lay(0) })), [255, 0, 0, 255]), 'normal blend: red layer covers the base');
ok(eq(px(bakeLayered({ base, hsl: null, layers: lay(1) })), [200, 0, 0, 255]), 'multiply blend: red x orange = [200,0,0] (used to throw ReferenceError: blendChannel is not defined)');
ok(eq(px(bakeLayered({ base, hsl: null, layers: lay(2) })), [255, 100, 50, 255]), 'screen blend: red + orange = [255,100,50]');
for (const [k, f] of Object.entries(MODELS)) {
  const { file, vrm, tm, props } = await setup(f);
  const before = Object.keys(vrm.expressionManager.expressionMap).length;
  const g = tm.groups.find((x) => x.map && x.materials[0].userData.gltfMaterial !== undefined);
  const l = g.layers[0]; l.layer = { texture: { image: layerImg() }, dispose() {} }; l.on = true; l.mode = 'uv'; l.blend = 'multiply';
  const { blob } = await exportVrm({ file, vrm, textures: tm, props, options: {} });
  const out = await reload(blob);
  const after = Object.keys(out.expressionManager.expressionMap).length;
  ok(String(out.meta.metaVersion) === (k === 'v0' ? '0' : '1') && after === before, `${k}: export with a multiply layer succeeds and reloads as VRM ${out.meta.metaVersion}, ${after}/${before} expressions`);
}
