const { chromium } = require('playwright'); // node tests/paint-host2.cjs <model.vrm>   (dev server: npx vite --port 5180)
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  page.on('console', (m) => { if (['error','warning'].includes(m.type()) && !/GL Driver/.test(m.text())) console.log('[c]', m.text().slice(0, 300)); });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(1200);
  await page.click('#btn-textures');
  await page.evaluate(() => { const c = window.__chameleon; const g = c.textures.groups.find((x) => x.label.startsWith('Unnamed')) ?? c.textures.groups[0]; g.open = true; c.textures.addLayer(g); c.textures.emit(); });
  await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(2000);
  console.log(await page.evaluate(() => ['main.centre','main.centre > section','.canvas-wrap','#viewSlot','#viewSlot canvas','#splitter','#uvPanel'].map((q) => { const e = document.querySelector('#paintui ' + q); const r = e.getBoundingClientRect(); return q + ' ' + Math.round(r.x) + ',' + Math.round(r.width); }).join('\n')));
  // header buttons
  await page.click('#pbPause'); const t1 = await page.textContent('#pbPause');
  await page.click('#pbPause'); const t2 = await page.textContent('#pbPause');
  await page.click('#pbTpose'); const tp = await page.evaluate(() => document.getElementById('pbTpose').classList.contains('on'));
  await page.waitForTimeout(800); await page.screenshot({ path: '/tmp/claude-0/t_tpose.png' });
  await page.click('#pbReset'); const tp2 = await page.evaluate(() => document.getElementById('pbTpose').classList.contains('on'));
  console.log({ t1, t2, tp, tp2 });
  // splitter drag
  const w0 = (await (await page.$('#viewSlot')).boundingBox()).width;
  const sp = await (await page.$('#splitter')).boundingBox();
  await page.mouse.move(sp.x + sp.width / 2, sp.y + 300); await page.mouse.down(); await page.mouse.move(sp.x + 250, sp.y + 300, { steps: 6 }); await page.mouse.up();
  await page.waitForTimeout(600);
  const w1 = (await (await page.$('#viewSlot')).boundingBox()).width;
  const cw = await page.evaluate(() => document.querySelector('#viewSlot canvas').clientWidth);
  console.log('splitter', { w0, w1, canvas: cw, uv: await page.evaluate(() => document.getElementById('paintui').style.getPropertyValue('--uv')), sp });
  // mask: draw on model
  const r = await page.evaluate(() => { const c = window.__chameleon; const g = c.textures.groups.find((x) => x.layers.length); return { n: g.layers.length, id: String(g.layers[0].id), key: g.key, hasLayer: !!g.layers[0].layer }; });
  console.log('layer', r);
  await page.evaluate(({ key, id }) => window.__paint.startMask(key, id), r);
  await page.waitForTimeout(800);
  console.log('mask bar visible', await page.evaluate(() => !document.getElementById('maskBar')?.hidden));
  const box = await (await page.$('#viewSlot canvas')).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 300); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 80, box.y + 320, { steps: 10 }); await page.mouse.up();
  await page.screenshot({ path: '/tmp/claude-0/t_mask.png' });
  await page.click('#maskDone'); await page.waitForTimeout(2500);
  console.log('mask committed', await page.evaluate(() => { const g = window.__chameleon.textures.groups.find((x) => x.layers.length); return !!g.layers[0].mask; }));
  console.log('done btn', await page.evaluate(() => { const b = document.getElementById('done'); const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return [b.textContent, r.x, r.y, top && (top.id || top.tagName), typeof b.onclick]; }));
  await page.click('#done'); await page.waitForTimeout(3000);
  console.log('closed', await page.evaluate(() => ({ hidden: document.getElementById('paintui').hidden, canvasParent: document.querySelector('canvas').parentElement.tagName, panelParent: document.getElementById('panel-textures').parentElement.id })));
  await page.screenshot({ path: '/tmp/claude-0/t_closed.png' });
  await browser.close();
})();
