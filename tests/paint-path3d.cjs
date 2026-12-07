const { chromium } = require('playwright'); // node tests/paint-path3d.cjs <model.vrm>  (dev server on :5180)
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(1200);
  await page.click('#btn-textures');
  await page.evaluate(() => { const c = window.__chameleon; const g = c.textures.groups.find((x) => x.label.startsWith('Unnamed')) ?? c.textures.groups[0]; g.open = true; c.textures.emit(); });
  await page.click('button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(2000);
  // pen path with 3 clicks on the face
  await page.click('button:has-text("Pen")');
  const box = await (await page.$('#viewSlot canvas')).boundingBox();
  const pts = [[0.35, 0.40], [0.5, 0.33], [0.65, 0.42], [0.5, 0.5]];
  for (const [fx, fy] of pts) { await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy); await page.waitForTimeout(200); }
  await page.keyboard.press('Enter');
  await page.waitForTimeout(600);
  const info = await page.evaluate(() => { const s = window.studio; return { lines: s.pathLines.visible, n: s.pathLines.geometry.attributes.instanceStart?.count ?? 0 }; });
  console.log('path overlay', info);
  await page.screenshot({ path: '/tmp/claude-0/path1.png' });
  // the avatar moves: T-pose toggle + view change, overlay should follow
  await page.click('#pbTpose'); await page.waitForTimeout(800);
  // brush sweep across the whole head
  await page.click('button:has-text("Brush")');
  let breaks = 0;
  await page.exposeFunction('countBreak', () => breaks++);
  await page.evaluate(() => { const s = window.studio; const o = s.paintGap.bind(s); s.paintGap = (id) => { window.countBreak(); return o(id); }; });
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3); await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.3, { steps: 8 });
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.6, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(800);
  console.log('breaks', breaks);
  await page.screenshot({ path: '/tmp/claude-0/path2.png' });
  await browser.close();
})();
