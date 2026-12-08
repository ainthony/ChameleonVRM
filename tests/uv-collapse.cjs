const { chromium } = require('playwright'); // node tests/seam-back.cjs <model.vrm>: path + brush across the seams on the back of the tops texture
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('cvrm.lang', 'ja'); localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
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
  const w = () => page.evaluate(() => Math.round(document.querySelector('#viewSlot').getBoundingClientRect().width));
  const w0 = await w();
  await page.click('#togUv'); await page.waitForTimeout(600);
  const w1 = await w();
  await page.click('#togUv'); await page.waitForTimeout(600);
  console.log('3D view width: with UV panel', w0, '| collapsed', w1, '| expanded again', await w());
  await page.click('#togUv'); await page.waitForTimeout(600);
  await page.screenshot({ path: '/tmp/claude-0/collapsed.png' });
  console.log('hint in 3D header:', await page.evaluate(() => document.querySelector('.pane .panel-head').textContent.trim()));
  await browser.close();
})();
