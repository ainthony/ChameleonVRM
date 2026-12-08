const { chromium } = require('playwright'); // node tests/paint-alpha.cjs <model.vrm>: a half-transparent stroke must look the same after a reload
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  const load = async () => {
    await page.goto('http://127.0.0.1:5180/#debug');
    await page.setInputFiles('#pick-vrm', process.argv[2]);
    await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
    await page.waitForFunction(() => window.__chameleon.active?.force === undefined || true);
    await page.waitForTimeout(9000);
  };
  const sample = () => page.evaluate(() => {
    const g = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key));
    const c = g?.paintCanvas; if (!c) return null;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let best = 0, n = 0, r = 0, gg = 0, b = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) { n++; if (d[i] > best) best = d[i]; }
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0 && d[i] < 200) { r += d[i - 3]; gg += d[i - 2]; b += d[i - 1]; n += 0; }
    const m = Math.max(1, [...d].filter((v, i) => i % 4 === 3 && v > 0 && v < 200).length);
    return { painted: n, maxAlpha: best, softMean: [Math.round(r / m), Math.round(gg / m), Math.round(b / m)], softCount: m };
  });
  await load();
  await page.evaluate(() => { const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; t.emit(); });
  await page.click('#btn-textures'); await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => { for (const [id, v] of [['opacity', 40], ['color', '#e0a0a0']]) { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); } });
  const b = await (await page.$('#board')).boundingBox();
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.5); await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.5, { steps: 12 }); await page.mouse.up();
  await page.waitForTimeout(1000);
  await page.click('#done'); await page.waitForTimeout(3500);
  console.log('painted :', JSON.stringify(await sample()));
  await load();
  console.log('reloaded:', JSON.stringify(await sample()));
  await page.evaluate(() => { const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; t.emit(); });
  if (await page.$eval('#panel-textures', (e) => e.hidden)) await page.click('#btn-textures');
  await page.click('button.paint-cta >> visible=true');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(3000);
  console.log('layer after reopening the painter:', JSON.stringify(await page.evaluate(() => {
    const id = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)).key;
    const r = window.__paint.readPaint(id); if (!r) return null;
    let n = 0, rr = 0, gg = 0, bb = 0, mx = 0;
    for (let i = 0; i < r.data.length; i += 4) { const a = r.data[i + 3]; if (a > 0) { n++; mx = Math.max(mx, a); rr += r.data[i]; gg += r.data[i + 1]; bb += r.data[i + 2]; } }
    return { painted: n, maxAlpha: mx, mean: [Math.round(rr / n), Math.round(gg / n), Math.round(bb / n)] };
  })));
  await browser.close();
})();
