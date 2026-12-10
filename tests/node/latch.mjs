import { vrmUrl, MODELS } from './shim.mjs';
import { loadVRM } from '../../src/avatar.js';
import * as T from '../../src/tracking.js';
for (const [k, f] of Object.entries(MODELS)) {
  const vrm = await loadVRM(vrmUrl(f));
  const em = vrm.expressionManager;
  T.settings.reactions = [{ id: 'r1', expr: 'relaxed', vec: { mouthSmileLeft: 0.8 }, sens: 0.5 }];
  let n = 0;
  const frame = (smile) => { T.applyExpressions(vrm, { blend: { mouthSmileLeft: smile }, blendAt: ++n }, true); vrm.update(0.016); return +em.getValue('relaxed').toFixed(3); };
  for (let i = 0; i < 40; i++) frame(0.8);
  const peak = frame(0.8);
  for (let i = 0; i < 200; i++) frame(0);
  const after = frame(0);
  console.log(k, 'relaxed peak =', peak, '| after 200 neutral frames =', after, '| reaction level =', +T.reactionLevel('r1').toFixed(3));
}

// --- regression cases
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
for (const [k, f] of Object.entries(MODELS)) {
  const vrm = await loadVRM(vrmUrl(f)); const em = vrm.expressionManager; let n = 1000;
  const frame = (blend) => { T.applyExpressions(vrm, { blend, blendAt: ++n }, true); vrm.update(0.016); };
  // 1. reaction on an automatically driven emotion: auto emotion alone still works, and decays
  T.settings.reactions = [{ id: 'a', expr: 'happy', vec: { jawOpen: 0.7 }, sens: 0.5 }];
  for (let i = 0; i < 60; i++) frame({ mouthSmileLeft: 0.9, mouthSmileRight: 0.9 });
  ok(em.getValue('happy') > 0.5, `${k}: auto emotion 'happy' still driven with a reaction on it (${em.getValue('happy').toFixed(2)})`);
  for (let i = 0; i < 60; i++) frame({ jawOpen: 0.7 });
  ok(em.getValue('happy') > 0.9, `${k}: reaction raises 'happy' to ${em.getValue('happy').toFixed(2)}`);
  for (let i = 0; i < 200; i++) frame({});
  ok(em.getValue('happy') < 0.01, `${k}: 'happy' falls back to 0 (${em.getValue('happy').toFixed(3)})`);
  // 2. two reactions, same expression: strongest wins, both released
  T.settings.reactions = [{ id: 'b1', expr: 'relaxed', vec: { jawOpen: 0.7 }, sens: 0.5 }, { id: 'b2', expr: 'relaxed', vec: { jawOpen: 0.7 }, sens: 1 }];
  for (let i = 0; i < 60; i++) frame({ jawOpen: 0.7 });
  const hi = em.getValue('relaxed');
  for (let i = 0; i < 200; i++) frame({});
  ok(hi > 0.9 && em.getValue('relaxed') < 0.01, `${k}: two reactions on one expression: ${hi.toFixed(2)} -> ${em.getValue('relaxed').toFixed(3)}`);
  // 3. delete the row while it is lit: value is released
  T.settings.reactions = [{ id: 'c', expr: 'relaxed', vec: { jawOpen: 0.7 }, sens: 0.5 }];
  for (let i = 0; i < 60; i++) frame({ jawOpen: 0.7 });
  T.settings.reactions = [];
  frame({ jawOpen: 0.7 });
  ok(em.getValue('relaxed') < 0.01, `${k}: removing the reaction releases the expression (${em.getValue('relaxed').toFixed(3)})`);
}
