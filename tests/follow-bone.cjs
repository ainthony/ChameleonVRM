const { chromium } = require('playwright'); // node tests/follow-bone.cjs <model.vrm>: Chowder layer that follows a bone
(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('console', (m) => m.type() === 'error' && console.log('[console]', m.text()));
  await page.addInitScript(() => { try { localStorage.setItem('chameleon-prefs', JSON.stringify({ skipExportNote: true })); } catch {} });
  await page.goto('http://127.0.0.1:5180/#debug');
  await page.setInputFiles('#pick-vrm', process.argv[2]);
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForTimeout(9000);
  await page.evaluate(async () => {
    const t = window.__chameleon.textures;
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'); x.fillStyle = '#ff00ff'; x.fillRect(0, 0, 64, 64);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    for (const g of t.groups) {
      if (g.prop || !g.meshes?.length) continue;
      await t.setFile(g, 'layer', new File([blob], 'm.png', { type: 'image/png' }));
      t.setEffectOn(g, true);
    }
  });
  await page.waitForTimeout(800);
  const measure = async (name) => {
    await page.waitForTimeout(500);
    const buf = await page.screenshot();
    require('fs').writeFileSync(`/tmp/follow-${name}.png`, buf);
    return require('child_process').execSync(`python3 -c "
from PIL import Image
im=Image.open('/tmp/follow-${name}.png').convert('RGB'); w,h=im.size; px=im.load()
n=sx=sy=0
for y in range(0,h,2):
  for x in range(0,w,2):
    r,g,b=px[x,y]
    if r>200 and b>200 and g<80: n+=1; sx+=x; sy+=y
print(n, round(sx/n) if n else -1, round(sy/n) if n else -1)"`).toString().trim();
  };
  console.log('chowder (off)   ', await measure('off'));
  const set = (p) => page.evaluate((p) => { const t = window.__chameleon.textures; for (const g of t.groups) for (const l of g.layers) if (l.layer) t.setFollow(g, p, true, l); }, p);
  await set({ on: true, bone: 'head', size: 0.15 });
  console.log('follow head 15% ', await measure('head'));
  await page.evaluate(() => { const a = window.__chameleon.avatarRoot; a.position.x += 0.25; });
  console.log('avatar moved +x ', await measure('moved'));
  await set({ size: 0.3 });
  console.log('size 30%        ', await measure('big'));
  await set({ on: false });
  console.log('follow off again', await measure('off2'));
  await page.evaluate(() => { const t = window.__chameleon.textures; const g = t.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); g.open = true; t.emit(); });
  await page.click('#btn-textures'); await page.waitForTimeout(500);
  const ui = await page.evaluate(() => { const lab = [...document.querySelectorAll('label.sw')].find((l) => /Follow a bone/.test(l.textContent)); if (!lab) return 'no follow row'; lab.querySelector('input').click(); return 'row found'; });
  await page.waitForTimeout(600);
  console.log('panel           ', ui, await page.evaluate(() => [...document.querySelectorAll('.follow .fl')].map((e) => e.textContent).join('|')));
  const ov = await page.evaluate(() => [...document.querySelectorAll('.ly, .tx-body, #texDock, .follow')].map((e) => e.scrollWidth - e.clientWidth).filter((n) => n > 1));
  const wide = await page.evaluate(() => { const f = document.querySelector('.follow'); let e = f, out = []; while (e && e !== document.body) { if (e.scrollWidth - e.clientWidth > 1) out.push(e.className || e.id || e.tagName); e = e.parentElement; } return out; });
  console.log('overflowing ancestors:', JSON.stringify(wide));
  await (await page.$('.follow'))?.screenshot({ path: '/tmp/follow-ui.png' });
  await page.evaluate(() => { const t = window.__chameleon.textures; for (const g of t.groups) for (const l of g.layers) if (l.layer) t.setFollow(g, { on: true, bone: 'head', size: 0.3, ry: 0, rz: 0 }, true, l); });
  console.log('turn 0          ', await measure('t0'));
  await page.evaluate(() => { const t = window.__chameleon.textures; for (const g of t.groups) for (const l of g.layers) if (l.layer) t.setFollow(g, { ry: 60 }, true, l); });
  console.log('turn 60 (narrower)', await measure('t60'));
  await page.evaluate(() => { const t = window.__chameleon.textures; for (const g of t.groups) for (const l of g.layers) if (l.layer) t.setFollow(g, { ry: 0, rz: 45 }, true, l); });
  console.log('roll 45         ', await measure('r45'));
  console.log('horizontal overflow px:', JSON.stringify(ov));
  // the picture rolls with the bone: head leaning to screen right -> top half of the picture leans right
  await page.evaluate(async () => {
    const t = window.__chameleon.textures;
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'); x.fillStyle = '#ff00ff'; x.fillRect(0, 0, 64, 32);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    for (const g of t.groups) for (const l of g.layers) if (l.layer) { await t.setFile(g, 'layer', new File([blob], 'h.png', { type: 'image/png' }), l); t.setFollow(g, { on: true, bone: 'head', size: 0.3, rx: 0, ry: 0, rz: 0 }, true, l); t.setEffectOn(g, true, l); }
  });
  console.log('top-half, upright   ', await measure('hu'));
  await page.evaluate(() => { const n = window.__chameleon.vrm.humanoid.getNormalizedBoneNode('head'); n.rotation.z = -0.5; });
  console.log('head leaning right  ', await measure('hr'));
  await page.evaluate(() => { const n = window.__chameleon.vrm.humanoid.getNormalizedBoneNode('head'); n.rotation.set(0, 0.8, 0); });
  console.log('head turned (no roll)', await measure('ht'));
  await page.evaluate(() => { const n = window.__chameleon.vrm.humanoid.getNormalizedBoneNode('head'); n.rotation.set(0, 0, 0); });
  // the same bone choices as props: pick a non-standard skeleton bone from the search list
  const other = await page.evaluate(() => { const t = window.__chameleon.textures; const m = [...t.skeletonBones()].find(([id]) => /hair|tail|skirt/i.test(id)) ?? [...t.skeletonBones()][0]; return m ? m[0] : null; });
  await page.evaluate((id) => { const t = window.__chameleon.textures; for (const g of t.groups) for (const l of g.layers) if (l.layer) t.setFollow(g, { on: true, bone: id, size: 0.2 }, true, l); }, other);
  console.log('other bone      ', other, await measure('other'));
  console.log('options         ', await page.evaluate(() => [...document.querySelectorAll('.follow select option')].map((o) => o.textContent).slice(0, 4).join('|')));
  await browser.close();
})();
