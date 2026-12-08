const { chromium } = require('playwright'); // node tests/i18n.cjs <model.vrm> [lang]: panels and the painter in another language
(async () => {
  const lang = process.argv[3] || 'ja';
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(([l]) => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); localStorage.setItem('cvrm.lang', l); } catch {} }, [lang]);
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  console.log('lang', await page.evaluate(() => document.documentElement.lang + ' ' + document.title));
  for (const id of ['settings', 'info']) { await page.click('#btn-' + id); await page.waitForTimeout(500); await page.screenshot({ path: `/tmp/claude-0/i18n-${id}.png` }); }
  await page.click('#btn-textures'); await page.waitForTimeout(400);
  await page.evaluate(() => { const c = window.__chameleon; const g = c.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; c.textures.emit(); });
  await page.click('#tx-list button.paint-cta');
  await page.waitForFunction(() => window.__paint && document.querySelector('#paintui:not([hidden])'), null, { timeout: 120000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: '/tmp/claude-0/i18n-paint.png' });
  // visible text that still has Latin letters and no translation
  const left = await page.evaluate(() => {
    const out = new Set();
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) { const el = n.parentElement; if (!el || el.closest('script,style,[data-i18n-skip]')) continue; const r = el.getBoundingClientRect(); if (!r.width) continue; const t = n.data.trim(); if (/[A-Za-z]{3}/.test(t)) out.add(t); }
    return [...out];
  });
  console.log('still English:', JSON.stringify(left));
  await browser.close();
})();
