const { chromium } = require('playwright'); // node tests/layers-ext.cjs <model.vrm>: alpha lock, clipping, groups, direction brush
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
  await setColor('#ff0000');
  await stroke(0.3, 0.6, 0.5);
  const a0 = await read(); console.log('A red        ', JSON.stringify(a0));
  // alpha lock: a wide blue stroke must recolour A without growing it
  await T(() => { const s = window.studio; const t = s.activeTarget(); t.activeLayer.lockAlpha = true; });
  await setColor('#0000ff');
  await stroke(0.1, 0.9, 0.5); await stroke(0.1, 0.9, 0.55); await stroke(0.1, 0.9, 0.45);
  const a1 = await read(); console.log('A locked blue', JSON.stringify(a1), 'same extent:', Math.abs(a1.n - a0.n) / a0.n < 0.02);
  await T(() => { window.studio.activeTarget().activeLayer.lockAlpha = false; });
  // clipping: B painted wide, clipped to A
  await T(() => { const s = window.studio; const l = s.addPaintLayer(); l.clip = true; });
  await setColor('#00ff00');
  await stroke(0.1, 0.9, 0.5); await stroke(0.1, 0.9, 0.55); await stroke(0.1, 0.9, 0.45);
  const c1 = await read(); console.log('B clipped    ', JSON.stringify(c1), 'same extent:', Math.abs(c1.n - a0.n) / a0.n < 0.02);
  await T(() => { const t = window.studio.activeTarget(); t.layers.at(-1).clip = false; t.dirty = true; });
  const c2 = await read(); console.log('B unclipped  ', JSON.stringify(c2), 'bigger:', c2.n > a0.n * 1.5);
  // groups
  const g = await T(() => { const t = window.studio.activeTarget(); const grp = t.addGroup(t.layers[0].id); t.setLayerGroup(t.layers[1].id, grp.id); grp.opacity = 0.5; t.dirty = true; return t.layers.map((l) => `${l.name}:${l.groupId}`).join(','); });
  const g1 = await read(); console.log('group 50%    ', g, JSON.stringify(g1), 'alpha halved:', g1.maxA < 140 && g1.maxA > 110);
  await T(() => { const t = window.studio.activeTarget(); t.groups[0].opacity = 1; t.groups[0].visible = false; t.dirty = true; });
  console.log('group hidden ', JSON.stringify(await read()));
  await T(() => { const t = window.studio.activeTarget(); t.groups[0].visible = true; t.groups[0].collapsed = false; t.dirty = true; });
  await page.evaluate(() => document.getElementById('layers') && 0);
  await page.screenshot({ path: '/tmp/claude-0/layers-ext.png' });
  await browser.close();
})();
