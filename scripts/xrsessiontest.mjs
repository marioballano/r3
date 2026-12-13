// Run with node scripts/xrsessiontest.mjs. No hardware or open binary required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({ server: { host: '127.0.0.1', port: 0, https: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.R3_CHROME_CHANNEL,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript({ content: readFileSync(new URL('./xrmock.js', import.meta.url), 'utf8') });
  await page.route('**/api/r2', route => route.fulfill({ json: { ok: true } }));
  await page.goto(server.resolvedUrls.local[0]);
  const bar = page.locator('.xrbar');
  const enter = name => bar.locator('button', { hasText: name }).click();
  const ready = mode => page.waitForFunction(mode => __r3.world.engine.presenting && !__r3.xr.changingSession
    && __xr.session.mode === mode && !__r3.xr.needsPlace, mode);
  const open = async () => page.evaluate(() => {
    const { xr } = __r3, { os } = xr;
    os.show(xr.headLocal, xr.headLocalQ);
    window.poke = id => {
      const { screen } = os;
      const { x0, x1, y0, y1 } = screen.regions.find(r => r.id === id);
      const { width, height } = screen.mesh.geometry.parameters;
      const at = z => screen.mesh.localToWorld(xr.headLocal.clone().set(
        ((x0 + x1) / (2 * screen.width) - 0.5) * width, (0.5 - (y0 + y1) / (2 * screen.height)) * height, z));
      os.touch(at(0.06), 1);
      os.touch(at(0.004), 1).use();
      os.touch(null, 1);
      os.update();
    };
    poke('tab:' + os.tabIndex('XR'));
    return os.items.map(i => i.text);
  });
  const poke = i => page.evaluate(i => window.poke('item:' + i), i);
  await enter('VR');
  await ready('immersive-vr');
  assert.deepEqual(await open(), ['Exit VR', 'Enter XR']);
  await page.evaluate(() => {
    window.first = __xr.session;
    const request = navigator.xr.requestSession;
    navigator.xr.requestSession = (...args) => {
      if (!__xr.session.ended) throw new Error('sessions overlapped');
      if (window.deny) throw new DOMException('Tap again', 'SecurityError');
      return request(...args);
    };
  });
  await poke(1);
  await ready('immersive-ar');
  assert.ok(await page.evaluate(() => first.ended && __r3.world.passthrough && !__r3.xr.os.visible));
  assert.deepEqual(await open(), ['Enter VR', 'Exit XR']);
  await poke(0);
  await ready('immersive-vr');
  assert.equal(await page.evaluate(() => __r3.world.passthrough), false);
  await open();
  await page.evaluate(() => { window.deny = true; });
  await poke(1);
  await bar.locator('.requested').waitFor();
  assert.match(await bar.locator('.requested').innerText(), /ENTER XR/);
  await page.evaluate(() => { window.deny = false; });
  await enter('XR');
  await ready('immersive-ar');
  await open();
  await poke(1);
  await bar.waitFor();
  assert.ok(await page.evaluate(() => !__r3.world.engine.presenting && !__r3.world.passthrough));
  await enter('VR');
  await ready('immersive-vr');
  await page.evaluate(() => __r3.xr.supportedModes.delete('mr'));
  assert.deepEqual(await open(), ['Exit VR', 'XR unavailable']);
  assert.ok(await page.evaluate(() => !__r3.xr.os.screen.regions.some(r => r.id === 'item:1')));
  await poke(0);
  await bar.waitFor();
  assert.ok(await page.evaluate(() => !__r3.world.engine.presenting && __xr.session.ended));
  assert.deepEqual(errors, []);
  console.log('WristOS VR and XR switching, retry, unsupported mode and both exits passed');
} finally {
  await browser?.close();
  await server.close();
}
