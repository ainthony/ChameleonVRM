const { chromium } = require('playwright'); // node tests/prop-edits.cjs <model.vrm>: props take every texture edit, categories filter, export bakes them
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 900 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(1500);
  await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 128, 128); g.fillStyle = '#fff'; g.fillRect(30, 30, 68, 68);
    await window.__chameleon.props.add(new File([await new Promise((r) => c.toBlob(r))], 'sq.png', { type: 'image/png' }));
  });
  const r = await page.evaluate(async () => {
    const C = window.__chameleon; const t = C.textures; const g = t.groups.find((x) => x.prop); const m = g.materials[0];
    const out = {};
    t.setHsl(g, { h: 120 }); out.hue = +m.userData.fx.uHsl.value.x.toFixed(2);
    t.setOpacity(g, 0.5); out.opacity = m.opacity; out.transparent = m.transparent;
    t.setTint(g, { on: true, color: '#00ff00', amount: 1 }); out.tint = m.userData.fx.uTint.value.z;
    C.props.update(C.props.props[0].id, { opacity: 0.8 }); out.afterPropOpacity = +m.opacity.toFixed(2); // prop 0.8 x texture 0.5
    t.setHidden(g, true); out.hiddenVisible = m.visible; t.setHidden(g, false); out.shownVisible = m.visible;
    out.pHsl = C.props.props[0].hsl;
    // categories
    out.edited = t.groups.filter((x) => x.prop).length;
    // export with edits
    const { exportVrm } = await import('/src/exportVrm.js'); const { parseGlb } = await import('/src/glb.js');
    const run = async () => { const { blob } = await exportVrm({ file: C.active.file, vrm: C.vrm, textures: t, props: C.props }); const { json } = parseGlb(await blob.arrayBuffer()); return { images: json.images.length, nodes: json.nodes.length, mats: json.materials.length }; };
    out.exportEdited = await run();
    t.setHidden(g, true);
    out.exportHidden = await run();
    return out;
  });
  console.log(JSON.stringify(r, null, 1));
  // panel categories
  await page.click('#btn-textures');
  await page.click('.tx-cat:has-text("Edited")');
  console.log('edited rows', await page.$$eval('#tx-list .tx-row, #tx-list > div', (n) => n.length));
  await page.click('.tx-cat:has-text("Hidden")');
  console.log('hidden rows', await page.$$eval('#tx-list .tx-row, #tx-list > div', (n) => n.length));
  await page.screenshot({ path: '/tmp/claude-0/p_cats.png' });
  await browser.close();
})();
