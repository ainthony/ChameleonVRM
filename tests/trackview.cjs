const { chromium } = require('playwright'); // draws the tracking view from made-up landmarks
(async () => {
  const b = await chromium.launch(); const p = await (await b.newContext({ viewport: { width: 900, height: 600 } })).newPage();
  p.on('pageerror', (e) => console.log('[pageerror]', e.message)); p.on('console', (m) => m.type() === 'error' && console.log('[console]', m.text()));
  await p.goto('http://127.0.0.1:5180/#debug'); await p.waitForTimeout(1500);
  await p.evaluate(() => {
    const now = performance.now();
    const face = Array.from({ length: 478 }, (_, i) => { const a = (i / 478) * 6.283 * 7; const r = 0.05 + 0.1 * ((i * 37) % 100) / 100; return { x: 0.5 + Math.cos(a) * r, y: 0.35 + Math.sin(a) * r * 1.3, z: 0 }; });
    const lm = Array.from({ length: 33 }, (_, i) => ({ x: 0.5 + ((i % 11) - 5) * 0.03, y: 0.3 + Math.floor(i / 11) * 0.2, z: 0, visibility: 1 }));
    window.__chameleon.drawTrackView({ facePts: face, facePtsAt: now, pose: { lm, size: { w: 1280, h: 720 } }, poseAt: now, hands: {}, handsAt: now }, true, now);
  });
  await p.waitForTimeout(200);
  await p.locator('#track-view').screenshot({ path: '/tmp/claude-0/trackview.png' });
  await b.close();
})();
