const { chromium } = require('playwright'); // node tests/seam-back.cjs <model.vrm>: path + brush across the seams on the back of the tops texture
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  console.log(await page.evaluate(() => window.__chameleon.textures.groups.map((g) => g.key).filter((k) => /Tops/.test(k))));
  await page.click('#btn-textures');
  await page.evaluate(() => { const c = window.__chameleon; const g = c.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; c.textures.emit(); window.__g = g.key; });
  await page.click('#tx-list button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(2000);
  await page.evaluate(() => { const C = window.__chameleon; C.view.yaw = Math.PI; C.applyView(); });
  await page.evaluate(() => { const C = window.__chameleon; C.view.yaw = Math.PI; C.view.zoom = 0.85; C.view.y = 0.2; C.applyView(); for (const g of C.textures.groups) if (!/Tops_01_CLOTH/.test(g.key)) C.textures.setHidden(g, true); });
  await page.click('#guide');
  await page.waitForTimeout(1500);
  const box = await (await page.$('#viewSlot canvas')).boundingBox();
  const X = (f) => box.x + box.width * f, Y = (f) => box.y + box.height * f;
  await page.screenshot({ path: '/tmp/claude-0/back0.png' });
  // log every surface hit the painter receives
  await page.evaluate(() => {
    window.__hits = [];
    const s = window.studio; const o = s.onSurface;
    s.onSurface = (kind, hit, e) => { window.__hits.push([kind, hit ? +hit.u.toFixed(4) : null, hit ? +hit.v.toFixed(4) : null, Math.round(e.clientX), Math.round(e.clientY)]); return o(kind, hit, e); };
  });
  // a small pen path at the middle of the back, then its centre-most anchor dragged to the left, across the seam
  const anchors = () => page.evaluate(() => JSON.stringify(window.board.doc.layers.flatMap((l) => l.objects).map((o) => (o.anchors ?? []).map((a) => [+a.p.x.toFixed(3), +a.p.y.toFixed(3)]))));
  await page.click('#t-pen');
  await page.mouse.click(X(0.58), Y(0.62)); await page.waitForTimeout(250);
  await page.mouse.click(X(0.7), Y(0.62)); await page.waitForTimeout(250);
  await page.keyboard.press('Enter'); await page.waitForTimeout(600);
  console.log('before:', await anchors());
  await page.click('#t-direct');
  console.log('snap', await page.evaluate(([x, y]) => { const h = window.studio.snapToHandle(x, y); return h && [h.u, h.v]; }, [X(0.58), Y(0.62)]), 'sel', await page.evaluate(() => window.board.selection));
  console.log('scan', await page.evaluate(([bx, by, bw, bh]) => { const o = []; for (let f = 0.45; f <= 0.7; f += 0.01) { const h = window.studio.pick(bx + bw * f, by + bh * 0.62); o.push(h ? +h.u.toFixed(2) : '-'); } return o.join(' '); }, [box.x, box.y, box.width, box.height]));
  console.log('picks', await page.evaluate(([bx, by, bw, bh]) => [0.3, 0.5, 0.55, 0.6, 0.7].map((f) => { const h = window.studio.pick(bx + bw * f, by + bh * 0.62); return h ? +h.u.toFixed(3) : null; }), [box.x, box.y, box.width, box.height]));
  console.log('pick', await page.evaluate(([x, y]) => { const h = window.studio.pick(x, y); return h && [h.u, h.v, h.materialId, window.studio.acceptHit(h, true), window.studio.active, window.studio.host && 1]; }, [X(0.58), Y(0.62)]), JSON.stringify(box));
  await page.screenshot({ path: '/tmp/claude-0/drag-pre.png' });
  await page.evaluate(() => { window.__pd = []; document.addEventListener('pointerdown', (e) => window.__pd.push([e.target.tagName + '.' + e.target.className, e.clientX, e.clientY, e.button]), true); });
  await page.mouse.move(X(0.58), Y(0.62));
  console.log('p58', await page.evaluate(([x, y]) => { const h = window.studio.pick(x, y); return h && [h.u, h.materialId, window.board.materialId, window.studio.acceptHit(h, true)]; }, [X(0.58), Y(0.62)]));
  await page.mouse.down();
  console.log('pd', JSON.stringify(await page.evaluate(() => [window.__pd, window.studio.active, window.studio.editing])));
  console.log('down hits', JSON.stringify(await page.evaluate(() => window.__hits.slice(-4))), 'drag?', await page.evaluate(() => window.board.hasDrag()));
  const t0 = Date.now();
  for (let i = 1; i <= 120; i++) {
    await page.mouse.move(X(0.58 - 0.56 * i / 120), Y(0.62));
    if (i % 10 === 0) console.log('x', (0.58 - 0.56 * i / 120).toFixed(2), await anchors(), await page.evaluate(() => { const h = window.__hits[window.__hits.length - 1]; return JSON.stringify(h); }));
  }
  console.log('timing', await page.evaluate(([x0, y0, x1, y1, id]) => { const st = window.studio; const t = (f, n = 10) => { const a = performance.now(); for (let i = 0; i < n; i++) f(); return +((performance.now() - a) / n).toFixed(2); }; return { seam: t(() => st.seamBetween(x0, y0, x1, y1, id)), pickOne: t(() => st.pick(x0, y0)), line: t(() => st.pickLine(x0, y0, x1, y1, 80)) }; }, [X(0.58), Y(0.62), X(0.1), Y(0.62), await page.evaluate(() => window.board.materialId)]));
  console.log('near()', await page.evaluate((id) => { const sf = window.studio.surfaceFor(id); const t = (u, v) => { const a = performance.now(); for (let i = 0; i < 200; i++) sf.near(u, v); return +((performance.now() - a) / 200).toFixed(3); }; return { inside: t(0.3, 0.45), edgeOut: t(0.3, 0.3), farBlank: t(0.5, 0.97), corner: t(0.01, 0.99) }; }, await page.evaluate(() => window.board.materialId)));
  console.log('overlay', await page.evaluate(() => { const st = window.studio; const a = performance.now(); for (let i = 0; i < 20; i++) st.showHandles(window.board.materialId, window.board.selection, true, window.board.penAnchors(), window.board.penHover()); return +((performance.now() - a) / 20).toFixed(2); }));
  console.log('ms per move', ((Date.now() - t0) / 120).toFixed(1));
  await page.waitForTimeout(500);
  await page.screenshot({ path: '/tmp/claude-0/drag-mid.png' });
  await page.mouse.up(); await page.waitForTimeout(800);
  console.log('after :', await anchors());
  await page.screenshot({ path: '/tmp/claude-0/drag-end.png' });
  const full = () => page.evaluate(() => JSON.stringify(window.board.doc.layers.flatMap((l) => l.objects).map((o) => o.anchors.map((a) => [!!a.in, !!a.out]))));
  console.log('handles before dbl:', await full());
  await page.mouse.dblclick(X(0.7), Y(0.62)); await page.waitForTimeout(500);
  console.log('handles after dbl :', await full());
  await page.screenshot({ path: '/tmp/claude-0/curve.png' });
  await page.mouse.dblclick(X(0.7), Y(0.62)); await page.waitForTimeout(500);
  console.log('handles after 2nd :', await full());
  await browser.close();
})();
