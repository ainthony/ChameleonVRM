const { chromium } = require('playwright'); // run: node tests/paint-host.cjs <path to a .vrm>  (dev server on 127.0.0.1:5180: npx vite --port 5180)
const VRM = process.argv[2];
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => { errs.push(e.message); console.log('[pageerror]', e.message); });
  page.on('console', (m) => { if (m.type() === 'error') console.log('[err]', m.text().slice(0, 200)); });
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', VRM);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  await page.click('#btn-textures');
  await page.evaluate(() => { const c = window.__chameleon; c.textures.groups[0].open = true; c.textures.emit(); });
  await page.screenshot({ path: '/tmp/claude-0/s0.png' });
  await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: '/tmp/claude-0/s1.png' });
  const info = await page.evaluate(() => ({
    canvasParent: document.querySelector('canvas#view, #viewSlot canvas')?.parentElement?.id,
    panelParent: document.getElementById('panel-textures').parentElement.id,
    thumbs: document.querySelectorAll('#brushGrid img, #brushGrid canvas').length,
    groups: window.studio.materialList().length,
  }));
  console.log(info);
  // paint a stroke on the model via mouse
  const box = await (await page.$('#viewSlot canvas')).boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height * 0.45;
  await page.mouse.move(cx - 60, cy); await page.mouse.down();
  for (let i = 0; i <= 20; i++) await page.mouse.move(cx - 60 + i * 6, cy + Math.sin(i / 3) * 20);
  await page.mouse.up();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: '/tmp/claude-0/s2.png' });
  const painted = await page.evaluate(() => {
    const out = {};
    for (const id of window.studio.targets.keys()) {
      const t = window.studio.targets.get(id); const d = t.readbackPaint(); let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i]) n++; out[id.slice(0, 12)] = n;
    }
    return out;
  });
  console.log('painted px', painted);
  await page.click('#done');
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => window.__chameleon.textures.groups.map((g) => [g.key.slice(0, 12), !!g.paintCanvas]));
  console.log('persisted', after.filter((x) => x[1]));
  console.log('errors', errs.length);
  await browser.close();
})();
