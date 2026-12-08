const { chromium } = require('playwright'); // node tests/dropzone.cjs bundle.zip model.vrm image.png
const fs = require('fs');
(async () => {
  const [zipPath, vrmPath, imgPath] = process.argv.slice(2);
  const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await (await b.newContext({ viewport: { width: 1300, height: 800 } })).newPage();
  page.on('pageerror', (e) => console.log('[pageerror]', e.message)); page.on('console', (m) => /bundle|textures\]|preset|zip|error/i.test(m.text()) && console.log('[console]', m.text().slice(0, 200)));
  await page.goto('http://127.0.0.1:5180/#debug'); await page.waitForTimeout(2000);
  const drop = (path, name, type) => page.evaluate(async ([b64, name, type]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer(); dt.items.add(new File([bytes], name, { type }));
    const t = document.querySelector('canvas#view, canvas') ;
    for (const k of ['dragenter', 'dragover']) window.dispatchEvent(new DragEvent(k, { dataTransfer: dt, bubbles: true, cancelable: true }));
    window.__overlay = !document.getElementById('drop-overlay').hidden;
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, [fs.readFileSync(path).toString('base64'), name, type]);
  await drop(zipPath, 'bundle.zip', 'application/zip');
  console.log('overlay shown while dragging:', await page.evaluate(() => window.__overlay));
  await page.waitForFunction(() => window.__chameleon?.vrm && window.__chameleon.textures.groups.length, null, { timeout: 120000 });
  await page.waitForFunction(() => window.__chameleon.active && window.__chameleon.active.force === false, null, { timeout: 180000 });
  await page.waitForTimeout(1500);
  console.log('active:', await page.evaluate(() => { const a = window.__chameleon.active; return JSON.stringify({ kind: a?.kind, preset: !!a?.preset, assets: a?.assets && [...a.assets.keys()], force: a?.force, groups: window.__chameleon.textures.groups.map((g) => g.key).filter((k) => /Tops/.test(k)) }); }));
  console.log('zip ->', await page.evaluate(() => { const g = window.__chameleon.textures.groups.find((x) => /Tops_01_CLOTH/.test(x.key)); return JSON.stringify({ hsl: g.hsl, layers: g.layers.map((l) => [!!l.layer, l.mode, l.opacity]) }); }));
  await drop(imgPath, 'red.png', 'image/png');
  await page.waitForTimeout(2500);
  console.log('image ->', await page.evaluate(() => JSON.stringify([window.__chameleon.props.props.map((p) => p.name), !document.getElementById('panel-props').hidden])));
  await drop(vrmPath, 'again.vrm', '');
  await page.waitForTimeout(6000);
  console.log('vrm  ->', await page.evaluate(() => window.__chameleon.vrm?.scene ? 'loaded, props kept: ' + window.__chameleon.props.props.length : 'none'));
  await page.screenshot({ path: '/tmp/claude-0/drop.png' });
  await b.close();
})();
