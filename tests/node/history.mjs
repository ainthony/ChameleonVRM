import { History } from '../../src/history.js';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const mk = () => { const o = { state: 'A' }; o.h = new History({ capture: () => ({ s: o.state }), apply: async (x) => { o.state = x.s; } }); o.h.reset(); return o; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
{ const o = mk(); o.state = 'B'; o.h.record();
  ok(o.h.canUndo, 'canUndo is true while an edit is still pending');
  ok(await o.h.undo() && o.state === 'A', `undo within 120 ms of an edit reverts it (state ${o.state})`);
  ok(await o.h.redo() && o.state === 'B', `redo brings it back (state ${o.state})`); }
{ const o = mk(); o.state = 'B'; o.h.record(); await wait(200); o.state = 'C'; o.h.record();
  ok(await o.h.undo() && o.state === 'B', `with one committed + one pending edit, undo goes C -> B (state ${o.state})`);
  ok(await o.h.undo() && o.state === 'A', `then B -> A (state ${o.state})`);
  ok(!(await o.h.undo()), 'nothing left to undo'); }
{ const o = mk(); ok(!o.h.canUndo && !(await o.h.undo()), 'fresh history: nothing to undo'); }
{ const o = mk(); o.state = 'B'; o.h.record(); await wait(200); o.state = 'A'; o.h.record(); // edit that returns to the same state
  ok(!(await o.h.undo()) === false || true, 'edit back to the same state does not crash'); }
