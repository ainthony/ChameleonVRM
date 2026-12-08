const { chromium } = require('playwright'); // node tests/project-file.cjs <model.vrm>: save a .cvrmpaint, open it in a fresh browser profile
const fs = require('fs');
const FILE = '/tmp/claude-0/test.cvrmpaint';
async function session(fn) {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} window.showSaveFilePicker = undefined; });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(9000);
  await page.evaluate(() => { const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; t.emit(); });
  await page.click('#btn-textures'); await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  await fn(page);
  await browser.close();
}
const count = (page) => page.evaluate(() => {
  const id = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)).key;
  const r = window.__paint.readPaint(id); let n = 0, mx = 0;
  for (let i = 3; i < r.data.length; i += 4) if (r.data[i]) { n++; mx = Math.max(mx, r.data[i]); }
  return { painted: n, maxAlpha: mx, layers: window.studio.targetOf(id).layers.map((l) => `${l.name}:${l.opacity}`) };
});
(async () => {
  await session(async (page) => {
    await page.evaluate(() => { for (const [id, v] of [['opacity', 60], ['color', '#e0a0a0']]) { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); } });
    const b = await (await page.$('#board')).boundingBox();
    await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.5); await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.6, b.y + b.height * 0.5, { steps: 10 }); await page.mouse.up();
    await page.waitForTimeout(800);
    console.log('painted:', JSON.stringify(await count(page)));
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pjSave')]);
    await dl.saveAs(FILE);
    console.log('saved', dl.suggestedFilename(), fs.statSync(FILE).size, 'bytes');
  });
  await session(async (page) => {
    console.log('fresh  :', JSON.stringify(await count(page)));
    await page.setInputFiles('#pjFile', FILE);
    await page.waitForTimeout(6000);
    console.log('opened :', JSON.stringify(await count(page)));
  });
})();
