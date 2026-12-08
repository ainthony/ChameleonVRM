const { chromium } = require('playwright'); // node tests/island-clip.cjs <model.vrm>: with "keep paint inside the island" no paint lands outside the UV islands
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(9000);
  await page.evaluate(() => { const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; t.emit(); });
  await page.click('#btn-textures'); await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => { for (const [id, v] of [['size', 120], ['color', '#00ff00']]) { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); } });
  const b = await (await page.$('#board')).boundingBox();
  const outside = () => page.evaluate(() => {
    const id = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)).key;
    const r = window.__paint.readPaint(id); const im = window.studio.islandMaps.get(id);
    if (!im) return 'no island map';
    const S = 1024; let inside = 0, out = 0;
    for (let y = 0; y < r.height; y++) for (let x = 0; x < r.width; x++) {
      if (r.data[(y * r.width + x) * 4 + 3] < 8) continue;
      im.data[Math.floor(y / r.height * S) * S + Math.floor(x / r.width * S)] ? inside++ : out++;
    }
    return { inside, out };
  });
  const scribble = async () => { for (let k = 1; k < 10; k++) { await page.mouse.move(b.x + b.width * 0.05, b.y + b.height * k / 10); await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.95, b.y + b.height * k / 10, { steps: 20 }); await page.mouse.up(); } await page.waitForTimeout(800); };
  const on = process.argv[3] !== 'off';
  await page.evaluate((on) => { const c = document.getElementById('clipIslands'); c.checked = on; c.dispatchEvent(new Event('change')); }, on);
  await scribble();
  console.log('clip', on ? 'on' : 'off', JSON.stringify(await outside()));
  await browser.close();
})();
