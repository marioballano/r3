// Run with node scripts/xrkeyboardtest.mjs. Uses only the frontend and the mock headset.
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
  await page.route('**/api/ls?*', route => route.fulfill({ json: { path: '/usr/bin', entries: [] } }));
  await page.goto(server.resolvedUrls.local[0]);
  await page.evaluate(() => __r3.xr.enter('vr'));
  await page.waitForFunction(() => __xr.frames > 4);
  const failures = await page.evaluate(async () => {
    const { xr, world } = __r3;
    const { os, terminal, rig } = xr;
    const keys = os.keyboard;
    const failures = [];
    const check = (ok, label) => { if (!ok) failures.push(label); };
    const frame = async () => {
      const start = __xr.frames;
      while (__xr.frames === start) await new Promise(requestAnimationFrame);
    };
    const status = xr.app.status;
    xr.app.status = () => ({ ...status(), ready: true });
    const commands = [];
    xr.app.command = async text => { commands.push(text); };
    xr.setScale('giant');
    xr.place(xr.headWorld(), 1.1);
    os.setTab(os.tabIndex('TERM'));
    os.show(xr.headLocal, xr.headLocalQ);
    const center = (panel, id, depth) => {
      const region = panel.regions.find(r => r.id === id);
      if (!region) throw new Error('Missing ' + id + ' after ' + failures.join(', '));
      const { x0, x1, y0, y1 } = region;
      const { width, height } = panel.mesh.geometry.parameters;
      const p = rig.position.clone().set(((x0 + x1) / (2 * panel.width) - 0.5) * width,
        (0.5 - (y0 + y1) / (2 * panel.height)) * height, depth);
      return rig.worldToLocal(panel.mesh.localToWorld(p));
    };
    const at = (key, z) => center(keys, 'term:' + key, z);
    // Keep the runtime ray aimed at a different key throughout direct typing.
    const from = at('char:p', 0.28);
    const up = rig.position.clone().set(0, 1, 0);
    const ray = rig.matrix.clone().lookAt(from, at('char:p', 0), up).setPosition(from);
    __xr.state.override = { right: ray.toArray() };
    await frame();
    check(os.pointedRegion === 'term:char:p', 'controller aim');
    __xr.select('right');
    check(terminal.draft === 'p', 'controller trigger');
    terminal.draft = '';
    const fingers = ['index-finger-tip', 'middle-finger-tip', 'ring-finger-tip', 'pinky-finger-tip', 'thumb-tip'];
    const rest = (side, i) => [(side === 'left' ? -1 : 1) * (i === 4 ? 0.32 : 0.36 + i * 0.02), 1.4, i === 4 ? -0.29 : -0.36];
    const joints = side => __xr.session.inputSources.find(s => s.handedness === side).hand;
    const hover = (side, finger, key, z, towards) => {
      const tip = key && at(key, z);
      if (towards) tip.lerp(at(towards, z), 0.49);
      joints(side).get(fingers[finger]).pose = tip ? tip.toArray() : null;
    };
    for (const side of ['left', 'right']) {
      const x = side === 'left' ? -0.36 : 0.36;
      __xr.track(side, { wrist: [x, 1.4, -0.2], 'index-finger-phalanx-proximal': [x, 1.4, -0.28],
        ...Object.fromEntries(fingers.map((name, i) => [name, rest(side, i)])) });
    }
    await frame();
    const quiet = () => !os.rayPoint && !os.hovering && !world.xrRay && xr.hands.every(h => !h.laser.visible && !h.dot.visible);
    hover('left', 1, 'char:a', 0.035);
    hover('right', 2, 'char:k', 0.035);
    await frame();
    check(quiet(), 'both pointers yield to fingertips');
    const fill = char => {
      const region = keys.regions.find(r => r.id === 'term:char:' + char);
      const scale = keys.canvas.width / keys.width;
      return keys.g.getImageData((region.x0 + 8) * scale, (region.y0 + 8) * scale, 1, 1).data.join();
    };
    check(fill('a') === fill('k') && fill('k') !== fill('g'), 'both keys highlighted');
    __xr.select('right', ['selectstart']);
    hover('left', 1, 'char:a', -0.03);
    hover('right', 2, 'char:k', -0.03);
    await frame();
    __xr.select('right', ['select', 'selectend']);
    check(terminal.draft === 'ak', 'two simultaneous taps without a stray ray click: ' + terminal.draft);
    check(keys.flashes.get('term:char:a') > 0 && keys.flashes.get('term:char:k') > 0, 'both keys flash immediately');
    check(os.text.includes('> ak'), 'the prompt updates on contact');
    hover('right', 2, 'char:j', -0.005);
    await frame();
    hover('right', 2, 'char:j', 0.003);
    await frame();
    hover('right', 2, 'char:j', -0.001);
    await frame();
    check(terminal.draft === 'ak', 'sliding and jitter do not repeat');
    hover('right', 2, 'char:k', 0.02);
    await frame();
    hover('right', 2, 'char:k', -0.001);
    await frame();
    check(terminal.draft === 'akk', 'lift and repeat');
    hover('left', 1, null);
    hover('right', 2, null);
    await frame();
    hover('left', 1, 'char:t', -0.01);
    await frame();
    check(terminal.draft === 'akk', 'tracking recovery below the plane is silent');
    const tap = async (finger, key, start = 0.035, towards) => {
      hover('right', finger, key, start, towards);
      await frame();
      hover('right', finger, key, -0.008, towards);
      await frame();
    };
    await tap(0, 'char:e', 0.004);
    check(terminal.draft === 'akke', 'short index tap through the plane');
    for (const z of [0.035, -0.008]) {
      hover('right', 0, 'space', z);
      hover('right', 4, 'space', z);
      await frame();
    }
    check(terminal.draft === 'akke ', 'overlapping pinched fingers press Space once');
    await tap(3, 'symbols');
    await tap(2, 'char:!');
    await tap(0, 'hex');
    await tap(1, 'char:0x');
    await tap(3, 'char:F', 0.025, 'char:6');
    await tap(0, 'text');
    check(terminal.draft === 'akke !0xF', 'thumb, symbols and HEX: ' + terminal.draft);
    check(!commands.length, 'no accidental Return');
    const withdraw = side => fingers.forEach((name, i) => { joints(side).get(name).pose = rest(side, i); });
    // A tracked hand ignores the runtime ray and points from its shoulder through the index knuckle.
    // Out of reach of the panel, which a hand closer than 15 cm works by touch instead.
    const aimHand = (side, key, target = at(key, 0)) => {
      const shoulder = xr.hands.find(h => h.source?.handedness === side).pointer.shoulder;
      const direction = target.clone().sub(shoulder).normalize();
      const knuckle = target.clone().addScaledVector(direction, -0.3);
      joints(side).get('index-finger-phalanx-proximal').pose = knuckle.toArray();
      joints(side).get('wrist').pose = knuckle.addScaledVector(direction, -0.09).toArray();
    };
    withdraw('left');
    withdraw('right');
    aimHand('right', 'char:p');
    // The pointer filter eases into a direction that jumped in one frame.
    for (let i = 0; i < 40 && os.pointedRegion !== 'term:char:p'; i++) await frame();
    check(os.pointedRegion === 'term:char:p' && xr.hands.some(h => h.laser.visible && h.dot.visible), 'distance aim returns');
    __xr.select('right');
    check(terminal.draft === 'akke !0xFp', 'distance pinch works once');
    __xr.select('right', ['selectstart']);
    hover('left', 2, 'char:d', 0.04);
    hover('left', 3, 'char:f', 0.04);
    await frame();
    hover('left', 2, 'char:d', -0.006);
    await frame();
    hover('left', 3, 'char:f', -0.006);
    await frame();
    check(terminal.draft === 'akke !0xFpdf', 'two fingers on one hand in consecutive frames');
    withdraw('left');
    await frame();
    __xr.select('right', ['select', 'selectend']);
    check(terminal.draft === 'akke !0xFpdf', 'returning to aim cancels the previous pinch target');
    await tap(1, 'run');
    check(commands.length === 1 && commands[0] === 'akke !0xFpdf', 'only an explicit Return submits');
    withdraw('right');
    const statusTab = os.tabIndex('STATUS');
    const right = joints('right');
    for (const z of [0.05, 0.004]) {
      right.get('index-finger-tip').pose = center(os.screen, 'tab:' + statusTab, z).toArray();
      await frame();
    }
    check(os.tab === statusTab && !keys.mesh.visible, 'index navigation still works after typing');
    // A hand within reach of the panel has no ray, and pinching on a control presses it.
    const termTab = os.tabIndex('TERM');
    const onTab = center(os.screen, 'tab:' + termTab, 0.03);
    const offset = (x, y, z) => onTab.clone().add(rig.position.clone().set(x, y, z));
    right.get('index-finger-phalanx-proximal').pose = offset(0, -0.02, 0.07).toArray();
    right.get('wrist').pose = offset(0, -0.02, 0.16).toArray();
    right.get('index-finger-tip').pose = onTab.toArray();
    right.get('thumb-tip').pose = offset(0.012, 0, 0).toArray();
    const rightHand = xr.hands.find(h => h.source?.handedness === 'right');
    for (let i = 0; i < 3; i++) await frame();
    check(rightHand.nearPanel && !rightHand.laser.visible && !rightHand.aiming, 'a hand within reach drops its ray');
    __xr.select('right');
    await frame();
    check(os.tab === termTab, 'pinching on a tab presses it: ' + os.tab);
    // Whichever hand points at the panel gets the pointer and its dot, not only the first one used.
    withdraw('right');
    joints('right').get('index-finger-phalanx-proximal').pose = [0.45, 1.4, -0.28];
    joints('right').get('wrist').pose = [0.36, 1.4, -0.28];
    const filesTab = 'tab:' + os.tabIndex('FILES');
    aimHand('left', null, center(os.screen, filesTab, 0));
    const leftHand = xr.hands.find(h => h.source?.handedness === 'left');
    for (let i = 0; i < 40 && os.pointedRegion !== filesTab; i++) await frame();
    check(xr.hands[xr.active] === leftHand && leftHand.dot.visible && os.pointedRegion === filesTab,
      'the left hand takes the WristOS pointer: ' + os.pointedRegion);
    os.hide();
    await frame();
    check(world.xrRay && xr.hands.every(h => h.laser.visible), 'closing WristOS restores scene pointing');
    return failures;
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
  console.log('WristOS controller, fingertip, layout and pointer checks passed');
} finally {
  await browser?.close();
  await server.close();
}
