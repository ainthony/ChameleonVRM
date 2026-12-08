const { chromium } = require('playwright'); // node tests/blend.cjs <model.vrm>: a multiply paint layer must differ from a normal one; layout screenshot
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
  await page.evaluate(() => { const el = document.getElementById('color'); el.value = '#ff8040'; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); });
  const b = await (await page.$('#board')).boundingBox();
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.5); await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.5, { steps: 12 }); await page.mouse.up();
  await page.waitForTimeout(800);
  const mean = () => page.evaluate(() => {
    const id = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)).key;
    const r = window.__paint.readPaint(id); let n = 0, rr = 0, gg = 0, bb = 0, a = 0;
    for (let i = 0; i < r.data.length; i += 4) if (r.data[i + 3] > 200) { n++; rr += r.data[i]; gg += r.data[i + 1]; bb += r.data[i + 2]; a += r.data[i + 3]; }
    return { n, rgb: [rr / n, gg / n, bb / n].map(Math.round) };
  });
  console.log('normal  :', JSON.stringify(await mean()));
  for (const m of ['multiply', 'screen', 'difference']) {
    await page.selectOption('#layers .layer.active .layer-mix select, #layers .layer .layer-mix select', m);
    await page.waitForTimeout(600);
    console.log(m.padEnd(9), JSON.stringify(await mean()));
  }
  await page.selectOption('#layers .layer .layer-mix select', 'multiply');
  await page.waitForTimeout(500);
  await page.screenshot({ path: '/tmp/claude-0/blend-ui.png' });
  // effect layer blend in the app
  console.log('effect:', await page.evaluate(() => {
    const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key));
    t.setBlend(g, 'multiply', g.layers[0]); return g.layers[0].blend + ' ' + JSON.stringify(g.materials[0].userData.fx.uBlend0.value);
  }));
  await browser.close();
})();
