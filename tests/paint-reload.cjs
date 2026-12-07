const { chromium } = require('playwright'); // node tests/paint-reload.cjs <model.vrm>: paint a texture and a prop, close, reload, check both come back
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  const load = async () => {
    await page.goto('http://127.0.0.1:5180/#debug');
    await page.setInputFiles('#pick-vrm', process.argv[2]);
    await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
    await page.waitForTimeout(6000);
  };
  await load();
  await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 64; c.getContext('2d').fillRect(0, 0, 64, 64);
    await window.__chameleon.props.add(new File([await new Promise((r) => c.toBlob(r))], 'sq.png', { type: 'image/png' }));
    const t = window.__chameleon.textures; t.groups[0].open = true; t.emit();
  });
  await page.click('#btn-textures'); await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  for (const id of [null, 'prop:1:0']) {
    if (id) { await page.evaluate((x) => window.__paint.select(x), id); await page.waitForTimeout(600); }
    const b = await (await page.$('#board')).boundingBox();
    await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.5); await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.5, { steps: 10 }); await page.mouse.up();
    await page.waitForTimeout(400);
  }
  await page.click('#done'); await page.waitForTimeout(3500);
  console.log('before', await page.evaluate(() => window.__chameleon.textures.groups.filter((g) => g.paintCanvas).length));
  await page.waitForTimeout(1500);
  await load();
  console.log('after reload', await page.evaluate(() => ({ painted: window.__chameleon.textures.groups.filter((g) => g.paintCanvas).length, prop: window.__chameleon.props.props[0]?.materials[0].userData.fx.uPaintOn.value })));
  await browser.close();
})();
