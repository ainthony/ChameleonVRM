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
  // 1. a path across the back with the pen: clicks all the way from one side of the torso to the other
  await page.click('#t-pen');
  const ys = 0.72;
  for (const fx of [0.12, 0.28, 0.45, 0.62, 0.8, 0.92]) { await page.mouse.click(X(fx), Y(ys)); await page.waitForTimeout(250); }
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  await page.screenshot({ path: '/tmp/claude-0/back1.png' });
  const doc = await page.evaluate(() => { const d = window.board.doc; return JSON.stringify(d.objects?.map((o) => (o.anchors ?? o.paths?.[0]?.anchors ?? []).map((a) => [+a.p.x.toFixed(3), +a.p.y.toFixed(3)])) ?? d); });
  console.log('anchors (uv):', doc);
  // 2. a brush stroke along the same line
  await page.click('#t-brush');
  await page.mouse.move(X(0.08), Y(0.62)); await page.mouse.down();
  await page.mouse.move(X(0.95), Y(0.62), { steps: 40 });
  await page.mouse.up();
  await page.waitForTimeout(1000);
  await page.screenshot({ path: '/tmp/claude-0/back2.png' });
  const hits = await page.evaluate(() => window.__hits);
  let breaks = 0, maxJump = 0, jumps = [];
  let prev = null;
  for (const [k, u, v] of hits) {
    if (k === 'break') { breaks++; prev = null; continue; }
    if (k === 'down') { prev = u == null ? null : [u, v]; continue; }
    if (k !== 'move' || u == null) { prev = null; continue; }
    if (prev) { const d = Math.hypot(u - prev[0], v - prev[1]); if (d > maxJump) maxJump = d; if (d > 0.05) jumps.push([prev, [u, v], +d.toFixed(3)]); }
    prev = [u, v];
  }
  console.log({ events: hits.length, breaks, maxContinuousJump: +maxJump.toFixed(4), jumpsOver005: jumps.length });
  await browser.close();
})();
