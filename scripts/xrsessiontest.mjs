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
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const errors = [];
  page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
  await page.addInitScript({ content: readFileSync(new URL('./xrmock.js', import.meta.url), 'utf8') });
  await page.route('**/api/r2', route => route.fulfill({ json: { ok: true, home: '/home' } }));
  await page.route('**/api/ls?*', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    const names = path === '/usr/bin' ? ['tools', 'notes.txt', ...Array.from({ length: 10 }, (_, i) => 'app' + i)] : ['demo'];
    const entries = names.map(name => ({
      name, path: path + '/' + name, size: 64, type: name === 'tools' ? 'dir' : 'file',
      format: name === 'tools' || name.endsWith('.txt') ? null : 'elf',
    }));
    return route.fulfill({ json: { path, parent: path.slice(0, path.lastIndexOf('/')) || '/', entries } });
  });
  const opened = [];
  const changes = [];
  await page.routeWebSocket('**/ws', ws => {
    let cities = [];
    const info = ({ path, fd }) => ({ t: 'info', path, info: { core: { fd, file: path } },
      size: 64, hash: '', sections: [], imports: [], symbols: [], strings: [], entries: [] });
    const functions = { t: 'functions', functions: [], calls: [], strRefs: [], seek: null };
    const send = msg => ws.send(JSON.stringify(msg));
    ws.onMessage(raw => {
      const { t, path, id, selection, current } = JSON.parse(raw);
      if (t === 'open') {
        opened.push(path);
        cities = [{ path, fd: 3, functions: [], mapSizes: [] }];
        send(info(cities[0]));
        send(functions);
      } else if (t === 'city-list') send({ id, cities });
      else if (t === 'cities') {
        changes.push(selection);
        if (selection.add) cities.push({ path: selection.add, fd: 5, functions: [], mapSizes: [] });
        if (selection === 'close') cities = cities.filter(city => city.fd !== current.fd);
        const active = selection === 'close' ? cities[0] : cities.find(city => city.path === (selection.add ?? selection.path));
        send({ id, cities: active ? { fd: active.fd, previousFd: current.fd, info: info(active), functions,
          neighbors: cities.filter(city => city !== active) } : null });
      } else send({ id, text: '', seek: null });
    });
  });
  await page.goto(server.resolvedUrls.local[0]);
  const bar = page.locator('.xrbar');
  const enter = name => bar.locator('button', { hasText: name }).click();
  const ready = mode => page.waitForFunction(mode => __r3.world.engine.presenting && !__r3.xr.changingSession
    && __xr.session.mode === mode && !__r3.xr.needsPlace, mode);
  await page.evaluate(() => {
    const { xr } = __r3, { os } = xr;
    window.poke = id => {
      const screen = id.startsWith('term:') ? os.keyboard : os.screen;
      const { x0, x1, y0, y1 } = screen.regions.find(r => r.id === id);
      const { width, height } = screen.mesh.geometry.parameters;
      const at = z => screen.mesh.localToWorld(xr.headLocal.clone().set(
        ((x0 + x1) / (2 * screen.width) - 0.5) * width, (0.5 - (y0 + y1) / (2 * screen.height)) * height, z));
      os.touch(at(0.06), 1);
      os.touch(at(0.004), 1).use();
      os.touch(null, 1);
      os.update();
    };
  });
  const open = async () => page.evaluate(() => {
    const { xr } = __r3, { os } = xr;
    os.show(xr.headLocal, xr.headLocalQ);
    poke('tab:' + os.tabIndex('XR'));
    return os.items.map(i => i.text);
  });
  const poke = i => page.evaluate(i => window.poke('item:' + i), i);
  const files = text => page.waitForFunction(text => {
    const { os } = __r3.xr;
    return os.visible && os.inFilesTab && os.text.includes(text) && !document.querySelector('.picker');
  }, text);
  await enter('VR');
  await ready('immersive-vr');
  await files('app0');
  await page.evaluate(() => {
    poke('page:1');
    if (!__r3.xr.os.text.includes('app9')) throw new Error('Second page missing');
    poke('page:-1');
    poke('file:bins');
    if (!__r3.xr.os.text.includes('notes.txt')) throw new Error('All files missing');
    poke('item:0');
  });
  await files('demo');
  await poke(0);
  await page.waitForFunction(() => __r3.ready && !__r3.xr.os.visible);
  assert.deepEqual(opened, ['/usr/bin/tools/demo']);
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
  await page.evaluate(() => {
    const { xr } = __r3;
    xr.os.show(xr.headLocal, xr.headLocalQ);
    poke('tab:' + xr.os.tabIndex('TERM'));
    xr.terminal.insert(':open');
    poke('term:run');
  });
  await files('app0');
  await page.evaluate(() => { poke('file:filter'); poke('term:char:a'); });
  await page.keyboard.type('pp8');
  await files('Filter  app8');
  assert.deepEqual(await page.evaluate(() => __r3.xr.os.items.map(i => i.text)), ['app8']);
  assert.deepEqual(await open(), ['Enter VR', 'Exit XR']);
  await poke(0);
  await ready('immersive-vr');
  await files('Filter  app8');
  assert.equal(await page.evaluate(() => __r3.world.passthrough), false);
  await open();
  await page.evaluate(() => { window.deny = true; });
  await poke(1);
  await bar.locator('.requested').waitFor();
  assert.equal(await page.locator('.picker input').last().inputValue(), 'app8');
  await page.locator('.picker input').last().fill('app5');
  assert.match(await bar.locator('.requested').innerText(), /ENTER XR/);
  await page.evaluate(() => { window.deny = false; });
  await enter('XR');
  await ready('immersive-ar');
  await files('Filter  app5');
  // Point the right controller straight at the filtered row in tabletop mode.
  await page.evaluate(() => {
    const { screen } = __r3.xr.os;
    const { y0, y1 } = screen.regions.find(r => r.id === 'item:0');
    __xr.state.ctl = [0.12, (0.5 - (y0 + y1) / (2 * screen.height)) * screen.mesh.geometry.parameters.height, -0.15];
  });
  await page.waitForFunction(() => __r3.xr.os.pointedRegion === 'item:0');
  await page.evaluate(() => __xr.select('right'));
  await page.waitForFunction(() => __r3.ready && __r3.info.path === '/usr/bin/app5');
  await files('Close current file');
  assert.deepEqual(opened, ['/usr/bin/tools/demo']);
  assert.deepEqual(changes, [{ add: '/usr/bin/app5' }]);
  const fileAction = text => page.evaluate(text => {
    const { os } = __r3.xr;
    poke('item:' + os.items.findIndex(item => item.text === text));
  }, text);
  const currentFile = path => page.waitForFunction(path => __r3.ready && __r3.info.path === path &&
    __r3.xr.os.items.some(item => item.text === path && item.note === 'CURRENT'), path);
  await currentFile('/usr/bin/app5');
  await fileAction('/usr/bin/tools/demo');
  await currentFile('/usr/bin/tools/demo');
  await fileAction('Add file');
  await files('app0');
  await page.evaluate(() => poke('file:cancel'));
  await currentFile('/usr/bin/tools/demo');
  await fileAction('Close current file');
  await currentFile('/usr/bin/app5');
  assert.equal(await page.evaluate(() => __r3.world.nearbyCities.length), 0);
  await fileAction('Close current file');
  await files('SELECT TARGET');
  assert.ok(await page.evaluate(() => !__r3.sock && !__r3.ready && !__r3.world.model && __r3.world.isPlaceholder));
  assert.deepEqual(changes.slice(1), [{ path: '/usr/bin/tools/demo', fd: 3 }, 'close', 'close']);
  await files('app0');
  await fileAction('app0');
  await page.waitForFunction(() => __r3.ready && !__r3.xr.os.visible);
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
  await page.reload();
  await page.locator('.jack').click();
  // Skip the introductory flight on slower software renderers.
  await page.evaluate(() => __r3.world.rig.stop());
  await page.locator('.picker .row.bin').first().waitFor();
  await page.locator('.picker input').last().fill('app9');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => __r3.ready && __r3.info.path === '/usr/bin/app9');
  assert.deepEqual(opened, ['/usr/bin/tools/demo', '/usr/bin/app0', '/usr/bin/app9']);
  assert.deepEqual(errors, []);
  console.log('WristOS file selection, VR and XR switching, retry, unsupported mode and both exits passed');
} finally {
  await browser?.close();
  await server.close();
}
