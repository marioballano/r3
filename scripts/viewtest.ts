// With npm run dev:
// cc -g -O0 r3c/tests/fixture.c -o /tmp/r3-navigation-fixture
// npx tsx scripts/viewtest.ts /tmp/r3-navigation-fixture
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const bin = process.argv[2] ?? '/tmp/r3-navigation-fixture';
const screenshot = process.argv[3];
const url = process.env.R3_URL ?? 'http://127.0.0.1:5173';
const browser = await chromium.launch({
  channel: process.env.R3_CHROME_CHANNEL,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.addInitScript({ path: new URL('./xrmock.js', import.meta.url).pathname });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error' && message.text().includes('THREE.WebGLProgram')) errors.push(message.text());
});

const app = 'window.__r3';
const world = `${app}.world`;
const waitFor = (expression: string) => page.waitForFunction(expression, undefined, { timeout: 20_000 });
const press = (key: string) => page.keyboard.press(key);
const view = (name: string, mode = 'orbit', map = false) => waitFor(
  `!${app}.busy && !${world}.rig.flying && ${world}.view === '${name}' && ${world}.rig.mode === '${mode}' && ${world}.roomMap === ${map}`,
);
// on foot, the first Esc frees a captured cursor; wait out the window in which a second Esc is ignored
const freeCursor = async () => {
  await waitFor(`!${world}.rig.lockingPointer`);
  if (!await page.evaluate(`${world}.rig.locked`)) return;
  await press('Escape');
  await waitFor('!document.pointerLockElement');
  await page.waitForTimeout(350);
};
const button = (label: string) => page.getByRole('group', { name: 'Switch view' }).getByRole('button', { name: label, exact: true });
const controller = async (hand: string, key: number, grip = false) => {
  const frame = await page.evaluate<number>(`(() => {
    __xr.button('${hand}', 1, ${grip});
    __xr.button('${hand}', ${key}, true);
    return __xr.frames;
  })()`);
  await waitFor(`__xr.frames >= ${frame + 3}`);
  await page.evaluate(`__xr.button('${hand}', ${key}, false); __xr.button('${hand}', 1, false)`);
  await waitFor(`__xr.frames >= ${frame + 6}`);
};

try {
  await page.goto(`${url}/?open=${encodeURIComponent(bin)}`);
  await page.getByRole('button', { name: 'JACK IN' }).click();
  await waitFor(`${app}.ready`);
  await view('city');
  assert.ok(await page.locator('.binary-keys').isVisible());

  // orbit: W glides the camera and the orbit target together, so the orbit itself is unchanged
  const frame = `(() => { const { camera, controls } = ${world}.engine; return { cam: camera.position.toArray(), target: controls.target.toArray() }; })()`;
  const before = await page.evaluate<{ cam: number[]; target: number[] }>(frame);
  await page.mouse.move(640, 360);
  await page.keyboard.down('w');
  try {
    const start = await page.evaluate<number>(`${world}.engine.time`);
    // Measure rendered simulation time so software rendering gets the same movement input.
    await waitFor(`${world}.engine.time >= ${start + 0.4}`);
  } finally {
    await page.keyboard.up('w');
  }
  const released = await page.evaluate<number>(`${world}.engine.time`);
  await waitFor(`${world}.engine.time >= ${released + 0.2}`);
  const after = await page.evaluate<{ cam: number[]; target: number[] }>(frame);
  const moved = after.cam.map((v, i) => v - before.cam[i]);
  const shifted = after.target.map((v, i) => v - before.target[i]);
  assert.ok(Math.hypot(moved[0], moved[2]) > 5, `W glides the city view: ${moved}`);
  assert.ok(moved.every((v, i) => Math.abs(v - shifted[i]) < 0.5), `camera and orbit target move together: ${moved} vs ${shifted}`);

  await press('Control+k');
  await page.locator('.pal-in').fill('f: decode');
  await press('Enter');
  await view('city');
  const fi = await page.evaluate<number>(`${app}.sel`);
  assert.match(await page.evaluate<string>(`${app}.model.fns[${fi}].name`), /decode/);

  const departure = await page.evaluate<{ height: number; tilt: number }>(`(() => {
    const { engine, rig } = ${world};
    const camera = engine.camera;
    const tilt = () => camera.getWorldDirection(camera.position.clone()).y;
    const samples = window.__streetFlight = [];
    const stop = engine.add(() => {
      if (rig.mode === 'walk' && rig.flying) samples.push({ height: camera.position.y, tilt: tilt() });
      else if (samples.length) stop();
    });
    return { height: camera.position.y, tilt: tilt() };
  })()`);
  await press('g');
  await view('city', 'walk');
  assert.ok(await page.locator('.binary-keys').isVisible());
  assert.equal(await button('Walk').getAttribute('aria-pressed'), 'true');
  const distance = await page.evaluate<number>(`(() => {
    const w = ${world}, tower = w.city.towerOfFn(${fi});
    return w.engine.camera.position.z - tower.pos.z - tower.width / 2;
  })()`);
  assert.ok(distance >= 2.8 && distance < 4, `street start: ${distance} from the doorway`);
  const flight = await page.evaluate<{ height: number; tilt: number }[]>('window.__streetFlight');
  assert.ok(flight.some(({ height }) => height > 2.55 && height < departure.height - 1), 'G descends through intermediate heights');
  assert.ok(flight.every(({ tilt }) => tilt >= Math.min(departure.tilt, 0) - 0.01 && tilt <= Math.max(departure.tilt, 0) + 0.01),
    'G levels its view without dipping toward the ground');
  assert.ok(await page.evaluate(`(() => {
    const { camera } = ${world}.engine;
    return Math.abs(camera.position.y - 1.55) < 0.001 && camera.getWorldDirection(camera.position.clone()).z < -0.999;
  })()`), 'G lands at walking height facing the doorway');

  // walk captures the cursor; the first Esc only frees it, and a free cursor doesn't turn the camera
  await waitFor(`!${world}.rig.lockingPointer`);
  if (!await page.evaluate(`${world}.rig.locked`)) await page.mouse.click(640, 360);
  await waitFor(`${world}.rig.locked`);
  await page.locator('.hud .crosshair').waitFor({ state: 'visible' });
  await press('Escape');
  await waitFor('!document.pointerLockElement');
  await view('city', 'walk');
  await page.locator('.look-hint').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.hud .crosshair').isVisible(), false);
  const heading = await page.evaluate<number>(`${world}.engine.camera.rotation.y`);
  await page.mouse.move(640, 360);
  await page.mouse.move(900, 300, { steps: 6 });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(`${world}.engine.camera.rotation.y`), heading, 'a free cursor does not turn the camera');
  await page.waitForTimeout(350);
  await press('d');
  await waitFor(`${world}.rig.locked`);
  await page.locator('.look-hint').waitFor({ state: 'hidden' });

  await page.evaluate(`(async () => {
    // Vite can stamp the loaded module after a hot update. Observe the same instance as the rig.
    const url = performance.getEntriesByType('resource').map(e => e.name)
      .filter(name => new URL(name).pathname === '/src/audio/audio.ts').at(-1);
    const { audio } = await import(url ?? '/src/audio/audio.ts');
    window.__steps = 0;
    const play = audio.footstep.bind(audio);
    audio.footstep = (sprinting) => { window.__steps++; play(sprinting); };
  })()`);
  await page.keyboard.down('d');
  await waitFor(`window.__steps > 0 && Math.abs(${world}.engine.camera.rotation.z) > 0.001`);
  await page.keyboard.up('d');
  await waitFor(`Math.abs(${world}.engine.camera.rotation.z) < 0.0001`);
  const stoppedSteps = await page.evaluate<number>('window.__steps');
  await page.waitForTimeout(550);
  assert.equal(await page.evaluate<number>('window.__steps'), stoppedSteps);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const steps = await page.evaluate<number>('window.__steps');
  await page.keyboard.down('a');
  await waitFor(`window.__steps > ${steps}`);
  assert.equal(await page.evaluate<number>(`${world}.engine.camera.rotation.z`), 0);
  await page.keyboard.up('a');

  await press('Control+k');
  await waitFor(`${app}.palette.isOpen && ${world}.rig.inputPaused && !document.pointerLockElement`);
  await press('Escape');
  await waitFor(`!${app}.palette.isOpen && !${world}.rig.inputPaused`);
  await press('c');
  await view('constellation');
  assert.equal(await page.locator('.binary-keys').isVisible(), false);
  await press('Alt+ArrowLeft');
  await view('city', 'walk');
  await press('Alt+ArrowRight');
  await view('constellation');
  await press('c');
  await view('constellation');
  await button('Core').click();
  await view('function');
  assert.equal(await button('Room map').isEnabled(), false);
  const entry = await page.evaluate<number>(`${app}.seek`);
  await press('ArrowDown');
  await view('function');
  const block = await page.evaluate<number>(`${app}.seek`);
  assert.notEqual(block, entry);
  await press('c');
  await view('constellation');
  await press('v');
  await view('function');
  assert.equal(await page.evaluate<number>(`${app}.seek`), block);

  await press('Enter');
  await view('interior', 'walk');
  assert.equal(await page.evaluate<number>(`${world}.room.block.addr`), block);
  await press('m');
  await view('function', 'orbit', true);
  assert.equal(await button('Room map').getAttribute('aria-pressed'), 'true');
  await press('Escape');
  await view('interior', 'walk');
  await press('m');
  await view('function', 'orbit', true);
  await press('v');
  await view('function');
  assert.equal(await page.evaluate<number>(`${app}.seek`), block);
  await press('Escape');
  await view('function', 'orbit', true);
  await press('Escape');
  await view('interior', 'walk');
  await freeCursor();
  await press('Escape');
  await view('function');
  assert.equal(await page.evaluate<number>(`${app}.seek`), block);
  await press('Escape');
  await view('constellation');
  await press('v');
  await view('function');
  await press('Enter');
  await view('interior', 'walk');
  await press('x');
  await view('city', 'walk');
  await press('f');
  await view('city', 'drone');
  // drone captures the cursor like walk, and the mouse looks around without a button held
  await waitFor(`${world}.rig.locked`);
  const droneHeading = await page.evaluate<number>(`${world}.engine.camera.rotation.y`);
  // headless Chromium reports no movement while the cursor is captured, so send the relative motion directly
  await page.evaluate(`window.dispatchEvent(new MouseEvent('mousemove', { movementX: 120 }))`);
  await waitFor(`${world}.engine.camera.rotation.y !== ${droneHeading}`);
  // the first Esc only frees the cursor, and a free cursor doesn't turn the camera
  await freeCursor();
  assert.equal(await page.evaluate(`${world}.rig.mode`), 'drone');
  const freeHeading = await page.evaluate<number>(`${world}.engine.camera.rotation.y`);
  await page.mouse.move(520, 360, { steps: 6 });
  assert.equal(await page.evaluate<number>(`${world}.engine.camera.rotation.y`), freeHeading, 'a free cursor does not turn the drone');
  // a click captures it again without picking
  await page.mouse.click(640, 360);
  await waitFor(`${world}.rig.locked`);
  await freeCursor();
  await press('Escape');
  await view('city', 'walk');
  await press('o');
  await view('city');

  await press('c');
  await waitFor(`${world}.transitioning`);
  await press('g');
  await press('v');
  await view('function');
  await press('g');
  await view('city', 'walk');
  // Take an automatic passage from the street using the real movement keys.
  await page.keyboard.down('w');
  await waitFor(`${world}.room !== null`);
  await page.keyboard.up('w');
  await view('interior', 'walk');
  console.log('Checking corridor continuity through a room doorway.');
  await page.evaluate(`(() => {
    const w = ${world};
    const exit = w.room.exits.find((candidate) => candidate.edge);
    const { route } = w.roomCorridors.get(exit);
    window.__corridor = route;
    window.__corridorSource = w.room.block.addr;
    window.__shell = route.group.getObjectByName('Corridor shell');
    window.__arrows = route.group.getObjectByName('Corridor direction chevrons');
    const { eye, outward } = route.start;
    w.rig.place(eye.clone().addScaledVector(outward, -2.7), eye);
  })()`);
  assert.ok(await page.evaluate(`__shell.geometry.index.count > 0 && __arrows.geometry.attributes.position.count > 0`));
  if (screenshot) await page.screenshot({ path: `${screenshot}-room.png` });
  await page.keyboard.down('w');
  await waitFor(`${world}.inCorridor && ${world}.passage.route.travelled > 0.9`);
  await page.keyboard.up('w');
  assert.ok(await page.evaluate(`(() => {
    const route = ${world}.passage.route;
    return route === __corridor && route.group.visible
      && route.group.getObjectByName('Corridor shell') === __shell
      && route.group.getObjectByName('Corridor direction chevrons') === __arrows;
  })()`));
  if (screenshot) await page.screenshot({ path: `${screenshot}-crossing.png` });
  await page.keyboard.down('s');
  await waitFor(`!${world}.inCorridor`);
  await page.keyboard.up('s');
  await view('interior', 'walk');
  assert.ok(await page.evaluate(`${world}.room.block.addr === __corridorSource && __corridor.group.visible`));

  await page.keyboard.down('w');
  await waitFor(`${world}.room.block.addr !== __corridorSource`);
  await page.keyboard.up('w');
  await view('interior', 'walk');
  assert.ok(await page.evaluate(`(() => {
    const w = ${world};
    const { route } = w.roomCorridors.get(w.room.exits.at(-1));
    const a = __shell.geometry.attributes.position.array;
    const b = route.group.getObjectByName('Corridor shell').geometry.attributes.position.array;
    return route.reverse && a.length === b.length && a.every((coordinate, i) => coordinate === b[i]);
  })()`));
  await press('o');
  await view('city');

  await page.getByRole('button', { name: 'ENTER VR' }).click();
  await waitFor(`${world}.engine.presenting && __xr.frames > 8`);
  await controller('right', 4, true);
  await view('city', 'walk');
  const headsetSteps = await page.evaluate<number>('window.__steps');
  await page.evaluate(`__xr.stick('left', 1, 0)`);
  await waitFor(`window.__steps > ${headsetSteps}`);
  await page.evaluate(`__xr.stick('left', 0, 0)`);
  await controller('left', 4);
  await view('constellation');
  await controller('right', 4);
  await view('function');
  await controller('right', 4);
  await view('interior', 'walk');
  await controller('right', 5);
  await view('function');
  await controller('right', 5);
  await view('constellation');
  await controller('right', 5);
  await view('city', 'walk');
  await controller('right', 5);
  await view('city');
  await page.evaluate('__xr.session.end()');

  assert.deepEqual(errors, []);
  console.log('Desktop and mocked WebXR view switching, room map, history, and walking checks passed.');
} finally {
  await browser.close();
}
