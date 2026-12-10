import { parseGlb, buildGlb } from '../../src/glb.js';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const glb = buildGlb({ asset: { version: '2.0' } }, new Uint8Array(16));
ok(!!parseGlb(glb.buffer.slice(0)).json.asset, 'valid glb parses');
try { parseGlb(glb.slice(0, glb.length - 8).buffer); ok(false, 'truncated glb should throw'); } catch (e) { ok(/cut short/.test(e.message), 'truncated glb -> readable error: ' + e.message); }
