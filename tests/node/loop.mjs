// three.js requests the next frame only after the loop callback returns (checked against the installed three), so the
// app's callback must not throw. This shows both behaviours with three's own WebGLAnimation.
import { WebGLAnimation } from 'three/src/renderers/webgl/WebGLAnimation.js';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
function run(wrap) {
  const queue = []; let frames = 0;
  const a = WebGLAnimation(); a.setContext({ requestAnimationFrame: (cb) => queue.push(cb), cancelAnimationFrame() {} });
  const body = () => { if (++frames === 3) throw new Error('boom'); };
  a.setAnimationLoop(wrap ? () => { try { body(); } catch {} } : body);
  a.start();
  for (let i = 0; i < 10 && queue.length; i++) { try { queue.shift()(i); } catch {} }
  return frames;
}
ok(run(false) === 3, 'an unguarded loop callback that throws stops rendering for good (the old behaviour)');
ok(run(true) === 10, 'a guarded callback keeps rendering (what main.js does now)');
