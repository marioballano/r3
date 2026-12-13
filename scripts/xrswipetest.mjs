// Run with node scripts/xrswipetest.mjs. No backend or open binary required.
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
  const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
  const errors = [];
  page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
  await page.addInitScript({ content: readFileSync(new URL('./xrmock.js', import.meta.url), 'utf8') });
  await page.route('**/api/r2', route => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/ls?*', route => route.fulfill({ json: { path: '/usr/bin', entries: [] } }));
  await page.goto(server.resolvedUrls.local[0]);
  await page.evaluate(() => __r3.xr.enter('vr'));
  await page.waitForFunction(() => __xr.frames > 4);
  const result = await page.evaluate(async () => {
    const { xr } = __r3;
    const { os, terminal, rig } = xr;
    const status = xr.app.status;
    xr.app.status = () => ({ ...status(), ready: true });
    const frame = async () => {
      const start = __xr.frames;
      const until = performance.now() + 5000;
      while (__xr.frames === start && performance.now() < until) await new Promise(requestAnimationFrame);
      if (start === __xr.frames) throw new Error('XR frame stalled');
    };
    terminal.write(Array.from({ length: 85 }, (_, i) => 'row ' + i).join('\n'));
    terminal.draft = 'keep this';
    xr.setScale('giant');
    xr.place(xr.headWorld(), 1.1);
    os.setTab(os.tabIndex('TERM'));
    os.show(xr.headLocal, xr.headLocalQ);
    const panel = os.screen, mesh = panel.mesh;
    const rows = panel.regions.filter(r => r.id === 'output');
    const height = mesh.geometry.parameters.height;
    const first = (0.5 - (rows[0].y0 + rows[0].y1) / (2 * panel.height)) * height;
    const line = height * (rows[0].y1 - rows[0].y0) / panel.height;
    const at = (row, z) => rig.worldToLocal(mesh.localToWorld(rig.position.clone().set(0, first - line * row, z))).toArray();
    __xr.track('right', { wrist: [0.2, 1.3, -0.3], 'index-finger-tip': at(0, 0.06),
      'index-finger-phalanx-proximal': [0.2, 1.3, -0.38], 'thumb-tip': [0.1, 1.3, -0.33] });
    await frame();
    const finger = __xr.session.inputSources.find(s => s.handedness === 'right').hand.get('index-finger-tip');
    const move = async (row, z = 0.004) => { finger.pose = at(row, z); await frame(); };
    await move(0);
    await move(0.13);
    const jitter = terminal.scroll;
    await move(1.2);
    await move(2.4);
    const older = terminal.scroll;
    await move(2.4, 0.05);
    const still = terminal.scroll;
    terminal.write('more');
    const anchored = terminal.scroll;
    await move(2.5);
    await move(1.2);
    await move(0.1);
    const newer = terminal.scroll;
    finger.pose = null;
    await frame();
    return { jitter, older, still, anchored, newer, owner: os.scrollHand, draft: terminal.draft,
      tab: os.inTerminalTab, grabbed: os.grabbedBy, rows: rows.length };
  });
  assert.deepEqual(errors, []);
  const { rows, ...state } = result;
  assert.ok(rows >= 4);
  assert.deepEqual(state, { jitter: 0, older: 2, still: 2, anchored: 3, newer: 1,
    owner: null, draft: 'keep this', tab: true, grabbed: null });
  console.log('WristOS output swipes, lift, tracking loss, jitter and new lines passed', rows);
} finally {
  await browser?.close();
  await server.close();
}
