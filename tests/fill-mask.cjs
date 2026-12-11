const { chromium } = require('playwright'); // node tests/layers-ext.cjs <model.vrm>: fill, eyedropper, redo, layer mask, compare
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('console', (m) => m.type() === 'error' && console.log('[console]', m.text()));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(9000);
  await page.evaluate(() => { const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; t.emit(); });
  await page.click('#btn-textures'); await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => { const el = document.getElementById('clipIslands'); el.checked = false; el.dispatchEvent(new Event('change')); });
  const b = await (await page.$('#board')).boundingBox();
  const setColor = (c) => page.evaluate((c) => { const el = document.getElementById('color'); el.value = c; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); }, c);
  const stroke = async (x0, x1, y) => { await page.mouse.move(b.x + b.width * x0, b.y + b.height * y); await page.mouse.down(); await page.mouse.move(b.x + b.width * x1, b.y + b.height * y, { steps: 12 }); await page.mouse.up(); await page.waitForTimeout(500); };
  const read = () => page.evaluate(() => {
    const id = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)).key;
    const r = window.__paint.readPaint(id); let n = 0, rr = 0, gg = 0, bb = 0, mx = 0;
    for (let i = 0; i < r.data.length; i += 4) { const a = r.data[i + 3]; if (a > 8) { n++; mx = Math.max(mx, a); rr += r.data[i]; gg += r.data[i + 1]; bb += r.data[i + 2]; } }
    return { n, maxA: mx, rgb: n ? [rr / n, gg / n, bb / n].map(Math.round) : null };
  });
  const T = (fn) => page.evaluate(fn);
  const click = async (x, y) => { await page.mouse.click(b.x + b.width * x, b.y + b.height * y); await page.waitForTimeout(600); };
  await setColor('#ff0000');
  await stroke(0.3, 0.6, 0.5);
  const a0 = await read(); console.log('A red        ', JSON.stringify(a0));
  // fill: click the red stroke with blue -> the region turns blue, extent about the same
  await setColor('#0000ff');
  await page.click('#t-fill'); await click(0.45, 0.5);
  const f1 = await read(); console.log('fill blue    ', JSON.stringify(f1), 'blue:', f1.rgb && f1.rgb[2] > 200 && f1.rgb[0] < 60);
  // undo, redo
  await page.keyboard.press('Control+z'); await page.waitForTimeout(500);
  const u1 = await read(); console.log('undo         ', JSON.stringify(u1), 'red again:', u1.rgb && u1.rgb[0] > 200 && u1.rgb[2] < 60);
  await page.keyboard.press('Control+y'); await page.waitForTimeout(500);
  const r1 = await read(); console.log('redo         ', JSON.stringify(r1), 'blue again:', r1.rgb && r1.rgb[2] > 200);
  // eyedropper: pick the blue
  await setColor('#00ff00');
  await page.click('#t-pick'); await click(0.45, 0.5);
  console.log('picked       ', await T(() => document.getElementById('color').value), 'swatches:', await T(() => document.querySelectorAll('#swatches .swatch').length));
  // layer mask: erase half the stroke on the mask
  await page.click('#t-brush');
  const m0 = await T(() => { const s = window.studio; const t = s.activeTarget(); return s.addMask(s.focusId ?? Object.keys(Object.fromEntries(s.targets))[0], t.activeLayerId); });
  const m1 = await T(() => window.studio.activeTarget().isEditingMask(window.studio.activeTarget().activeLayerId));
  await T(() => window.studio.setMode('erase'));
  await stroke(0.3, 0.45, 0.5);
  const m2 = await read(); console.log('mask erased  ', m0, m1, JSON.stringify(m2), 'smaller:', m2.n < f1.n * 0.75);
  // compare hides all paint
  await T(() => window.studio.setCompare(true));
  const c1 = await read(); console.log('compare on   ', c1.n, 'empty:', c1.n === 0);
  await T(() => window.studio.setCompare(false));
  const c2 = await read(); console.log('compare off  ', c2.n, 'back:', c2.n === m2.n);
  // mask survives export / restore
  const ex = await T(async () => { const e = await window.studio.exportPaint(); const v = Object.values(e); return { mask: v.some((x) => x.layers.some((l) => l.mask)), blobs: v.reduce((n, x) => n + x.masks.filter(Boolean).length, 0) }; });
  console.log('export mask  ', JSON.stringify(ex));
  await T(async () => { const e = await window.studio.exportPaint(); await window.studio.restorePaint(e); });
  await page.waitForTimeout(800);
  const rs = await read(); console.log('restored     ', rs.n, 'same as masked:', Math.abs(rs.n - m2.n) < 50);
  // deep undo: many strokes keep more than 5 steps
  await T(() => window.studio.setMode('brush'));
  const t0 = await T(() => { const t = window.studio.activeTarget(); t.editingMask = false; return t.undoDepth; });
  for (let i = 0; i < 8; i++) await stroke(0.2, 0.3, 0.2 + i * 0.03);
  console.log('undo depth   ', t0, '->', await T(() => window.studio.activeTarget().undoDepth));
  await browser.close();
})();
