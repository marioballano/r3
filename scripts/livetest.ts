// Builds run against a temporary copy of the world. The working tree can be edited independently.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser } from 'playwright';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'r3-live-test-'));
const directory = path.join(temp, 'world');
const shell = path.join(temp, 'shell');
const facade = path.join(directory, 'facade.world.ts');
const texture = path.join(directory, 'facade.png');
const binary = process.argv[2] ?? path.join(temp, 'fixture');
let browser: Browser | undefined;
let server: ReturnType<typeof spawn> | undefined;

async function until<T>(check: () => T, description: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = check();
    if (result) return result;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

try {
  await build({ root, mode: 'live', logLevel: 'error', build: { outDir: shell } });
  if (!process.argv[2]) execFileSync('cc', ['-g', '-O0', 'r3c/tests/fixture.c', '-o', binary], { cwd: root });
  await cp(path.join(root, 'src/world'), directory, { recursive: true });
  await mkdir(path.join(temp, 'shaders'));
  await cp(path.join(root, 'src/shaders/glsl.ts'), path.join(temp, 'shaders/glsl.ts'));
  const source = await readFile(facade, 'utf8');
  server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: root, env: { ...process.env, R3_LIVE: '1', R3_LAN: '', R3_HOST: '127.0.0.1', R3_PORT: '0', R3_WORLD_DIR: directory, R3_LIVE_SHELL: shell },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout?.on('data', data => { log += data; });
  server.stderr?.on('data', data => { log += data; });
  const base = await until(() => /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1], 'server');
  const compiler = () => [...log.matchAll(/compiler (\d+) watching/g)].at(-1)?.[1];
  const r2Process = () => execFileSync('ps', ['-axo', 'pid,ppid,comm'], { encoding: 'utf8' }).split('\n').map(line => line.trim().split(/\s+/))
    .find(([, parent, command]) => Number(parent) === server?.pid && ['r2', 'radare2'].includes(path.basename(command ?? '')))?.[0];

  browser = await chromium.launch({
    channel: process.env.R3_CHROME_CHANNEL,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 900, height: 560 } });
  await page.addInitScript({ path: new URL('./xrmock.js', import.meta.url).pathname });
  const errors: string[] = [];
  const timings: { buildMs: number; prepareMs: number; waitMs: number; commitMs: number }[] = [];
  let openMessages = 0;
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname === '/ws') socket.on('framesent', frame => {
      if (JSON.parse(frame.payload.toString()).t === 'open') openMessages++;
    });
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.text().includes('THREE.WebGLProgram: Shader Error')) errors.push(message.text()); });
  const app = 'window.__r3';
  const wait = (script: string) => page.waitForFunction(script, null, { timeout: 45_000 });
  const active = () => page.evaluate<string>(`${app}.live.active.id`);
  const next = async (after: string) => {
    await wait(`${app}.live.active?.id && ${app}.live.active.id !== ${JSON.stringify(after)} && ${app}.live.active.id === ${app}.live.latest?.id`);
    const result = await page.evaluate<{ active: string; timing: typeof timings[number] }>(`({ active: ${app}.live.active.id, timing: ${app}.live.timing })`);
    timings.push(result.timing);
    return result.active;
  };

  try {
    await page.goto(`${base}/?open=${encodeURIComponent(binary)}`);
    await page.getByRole('button', { name: 'JACK IN' }).click();
    await wait(`${app}.ready && ${app}.live.active`);
    await page.evaluate(`${app}.world.rig.stop()`);
    const pid = await until(r2Process, 'radare2 process');
    await page.getByRole('button', { name: 'ENTER VR' }).click();
    await wait(`${app}.world.engine.presenting && __xr.frames > 8`);
    await page.evaluate(`(async () => {
      const { world, sock, model, info, nav } = ${app};
      const fn = model.fns.find(f => !f.imp);
      await sock.cmd('f r3_live_fixture @ ' + fn.addr);
      await sock.cmd('s ' + fn.addr);
      window.__liveBefore = {
        world, sock, model, info, nav, seek: fn.addr, session: __xr.session, frames: __xr.frames,
        renderer: world.engine.renderer, mesh: world.city.mesh, material: world.city.material,
        texture: world.city.material.uniforms.uFacadeMap.value, canvas: document.getElementById('gl'),
        descriptors: await sock.query('oj'),
      };
      // Hold one real reply in the browser so it spans the next visual commit.
      const ws = sock.ws;
      const handler = ws.onmessage;
      const id = sock.nextId;
      ws.onmessage = event => {
        if (JSON.parse(event.data).id === id) {
          window.__resumeR2 = () => handler.call(ws, event);
          ws.onmessage = handler;
        } else handler.call(ws, event);
      };
      window.__liveBefore.request = sock.query('ij');
    })()`);

    const initial = await active();
    const valid = source.replace('col = applyFog(col, vDist);', 'col = applyFog(col * vec3(1.0, 0.75, 0.8), vDist);');
    assert.notEqual(source, valid);
    await writeFile(facade, valid);
    const shaderRevision = await next(initial);
    assert.ok(await page.evaluate(`${app}.world.city.material !== __liveBefore.material && ${app}.world.city.material.uniforms.uFacadeMap.value === __liveBefore.texture`));
    await wait('!!window.__resumeR2');
    assert.ok(await page.evaluate(`(async () => { __resumeR2(); return !!(await __liveBefore.request)?.bin; })()`));
    await page.evaluate(`__liveBefore.material = ${app}.world.city.material`);

    await writeFile(texture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==', 'base64'));
    const textureRevision = await next(shaderRevision);
    assert.ok(await page.evaluate(`${app}.world.city.material === __liveBefore.material && ${app}.world.city.material.uniforms.uFacadeMap.value.image.width === 1`));

    await writeFile(facade, valid.replace('col = applyFog', 'invalid_identifier = applyFog'));
    await wait(`${app}.live.diagnostic.includes('invalid_identifier')`);
    assert.equal(await active(), textureRevision);
    await writeFile(facade, 'this is a syntax error');
    await wait(`${app}.live.diagnostic && !${app}.live.diagnostic.includes('invalid_identifier')`);
    assert.equal(await active(), textureRevision);

    const compilerPid = await until(compiler, 'world compiler');
    process.kill(Number(compilerPid), 'SIGTERM');
    await until(() => compiler() !== compilerPid && compiler(), 'restarted world compiler');
    await writeFile(facade, source);
    let revision = await next(textureRevision);

    const sky = path.join(directory, 'sky.world.ts');
    const skySource = await readFile(sky, 'utf8');
    const greenSky = skySource.replace('col * uIntensity', 'col * vec3(0.7, 1.0, 0.8) * uIntensity');
    await page.evaluate(`Object.assign(__liveBefore, { sky: ${app}.world.sky.mesh, ground: ${app}.world.ground.mesh })`);
    await writeFile(sky, greenSky);
    revision = await next(revision);
    assert.ok(await page.evaluate(`${app}.world.sky.mesh !== __liveBefore.sky && ${app}.world.ground.mesh === __liveBefore.ground`));
    await page.evaluate(`__liveBefore.sky = ${app}.world.sky.mesh`);

    const rain = path.join(directory, 'rain.world.ts');
    const rainSource = await readFile(rain, 'utf8');
    const alteredRain = rainSource.replace('columns: 70', 'columns: 24');
    await writeFile(rain, alteredRain);
    revision = await next(revision);
    await page.evaluate(`window.__steady = { ...${app}.world.engine.renderer.info.memory };`);

    const props = path.join(directory, 'beacon.world.ts');
    await writeFile(props, `const texture = new URL('./facade.png', import.meta.url).href;
      export default () => ({ kind: 'props', batches: [
      { name: 'beacon', shape: { positions: new Float32Array([-1, 0, 0, 1, 0, 0, 0, 2, 0]), uv: new Float32Array([0, 0, 1, 0, 1, 1]) },
        texture, instances: [{ position: [0, 35, 0], scale: [2, 2, 2], color: 0xffaa44 }] },
      { name: 'animated-top', shape: 'box', texture, shader: {
          vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }',
          fragmentShader: 'varying vec2 vUv; uniform sampler2D uMap; uniform float uTime; void main() { gl_FragColor = texture2D(uMap, vUv) * (0.75 + 0.25 * sin(uTime)); }',
        }, instances: [{ position: [0, 37, 0], scale: [1, 1, 1] }] }
    ] });`);
    revision = await next(revision);
    assert.ok(await page.evaluate(`(() => {
      const { children: [beacon, top] } = ${app}.world.engine.scene.getObjectByName('world-props:beacon');
      return beacon.isInstancedMesh && top.isInstancedMesh && beacon.material.map === top.material.uniforms.uMap.value;
    })()`));
    assert.ok(await page.evaluate(`${app}.world.sky.mesh === __liveBefore.sky`));

    const textureBytes = await readFile(texture);
    await writeFile(texture, 'not a supported image');
    await wait(`${app}.live.latest.id !== ${JSON.stringify(revision)} && /image|bitmap|texture/i.test(${app}.live.diagnostic)`);
    assert.equal(await active(), revision);
    await writeFile(texture, textureBytes);
    await wait(`${app}.live.latest.id === ${JSON.stringify(revision)} && !/image|bitmap|texture/i.test(${app}.live.diagnostic)`);

    const renamed = path.join(directory, 'lookout.world.ts');
    await rename(props, renamed);
    revision = await next(revision);
    assert.equal(await page.evaluate(`!!${app}.world.engine.scene.getObjectByName('world-props:beacon')`), false);
    assert.equal(await page.evaluate(`!!${app}.world.engine.scene.getObjectByName('world-props:lookout')`), true);
    await unlink(renamed);
    revision = await next(revision);
    assert.equal(await page.evaluate(`!!${app}.world.engine.scene.getObjectByName('world-props:lookout')`), false);

    const cycles = Number(process.env.R3_LIVE_STRESS ?? 6);
    for (let i = 0; i < cycles; i++) {
      await writeFile(rain, i % 2 ? alteredRain : rainSource);
      revision = await next(revision);
    }
    assert.ok(await page.evaluate(`(() => {
      const { geometries, textures } = ${app}.world.engine.renderer.info.memory;
      return geometries <= __steady.geometries + 2 && textures <= __steady.textures + 2;
    })()`), `GPU resource counts grew after ${cycles} scene swaps`);

    const city = path.join(directory, 'city.world.ts');
    const citySource = await readFile(city, 'utf8');
    const cityEdit = citySource.replace("layout: 'hilbert', spacing: 1, width: 1, height: 1, taper: 1", "layout: 'rows', spacing: 1.45, width: 1.3, height: 1.4, taper: 0.65");
    assert.notEqual(cityEdit, citySource);
    await page.evaluate(`(async () => {
      const a = ${app}, w = a.world;
      const tower = [...w.city.towers].sort((a, b) => b.pos.lengthSq() - a.pos.lengthSq())[0];
      w.startStreet(tower);
      await a.exclusive(() => a.openRoom(tower.fnIndex, undefined, 'quick'));
    })()`);
    await wait(`${app}.world.view === 'interior' && ${app}.world.rig.mode === 'walk'`);
    await page.evaluate(`(() => {
      const w = ${app}.world, r = w.room;
      Object.assign(__liveBefore, { room: r, roomOrigin: r.group.position.clone(), eye: w.engine.camera.position.clone().sub(r.group.position),
        layout: w.city.layoutRevision, streetMesh: w.city.mesh.geometry, arcMesh: w.arcs.mesh,
        streetAtlas: w.doorNames.group.children[0].material.uniforms.uText.value });
      const frame = w.cameraFrame();
      void w.rig.flyTo(frame.pos, frame.target, 60);
    })()`);
    await writeFile(city, cityEdit);
    await wait(`${app}.live.diagnostic.includes('waiting for movement')`);
    assert.equal(await active(), revision);
    await page.evaluate(`${app}.world.rig.stop()`);
    revision = await next(revision);
    assert.ok(await page.evaluate(`(() => {
      const w = ${app}.world, b = __liveBefore, r = w.room;
      const eye = w.engine.camera.position.clone().sub(r.group.position);
      return r === b.room && r.group.position.distanceTo(b.roomOrigin) > 0.05 && eye.distanceTo(b.eye) < 0.08 &&
        w.city.layoutRevision === b.layout + 1 && w.city.mesh.geometry !== b.streetMesh && w.arcs.mesh === b.arcMesh &&
        w.doorNames.group.children[0].material.uniforms.uText.value === b.streetAtlas;
    })()`), 'City layout moved the room and preserved the local viewpoint');
    await writeFile(city, citySource);
    revision = await next(revision);

    const rooms = path.join(directory, 'rooms.world.ts');
    const roomsSource = await readFile(rooms, 'utf8');
    await page.evaluate(`Object.assign(__liveBefore, { room: ${app}.world.room, eye: ${app}.world.engine.camera.position.clone() })`);
    await writeFile(rooms, roomsSource.replace('height: 4.7', 'height: 5.2').replace('wall: 0x252d45', 'wall: 0x905060').replace('corridorWidth: 1.8', 'corridorWidth: 2.4'));
    revision = await next(revision);
    assert.ok(await page.evaluate(`(() => {
      const w = ${app}.world, r = w.room, b = __liveBefore;
      return r !== b.room && r.plan === b.room.plan && r.block === b.room.block && r.wall.color.getHex() === 0x905060 &&
        w.engine.camera.position.distanceTo(b.eye) < 0.1 && w.roomDesign.corridorWidth === 2.4;
    })()`), 'Room styling preserved its block, floor, and viewpoint');

    await page.evaluate(`${app}.world.openRoomMap()`);
    const graph = path.join(directory, 'control-flow.world.ts');
    const graphSource = await readFile(graph, 'utf8');
    await page.evaluate(`Object.assign(__liveBefore, { map: ${app}.world.func, panelMaterial: ${app}.world.func.panels[0].mat })`);
    const graphEdit = graphSource.replace('bg + text + uAccent', 'bg + text * vec3(0.8, 1.0, 0.8) + uAccent');
    assert.notEqual(graphEdit, graphSource);
    await writeFile(graph, graphEdit);
    revision = await next(revision);
    assert.ok(await page.evaluate(`(() => {
      const w = ${app}.world, b = __liveBefore, panel = w.func.panels[0];
      return w.roomMap && w.func === b.map && panel.mat !== b.panelMaterial && panel.mat.uniforms === b.panelMaterial.uniforms;
    })()`), 'The building map reused its graph and navigation state');
    await page.evaluate(`${app}.world.closeRoomMap()`);
    await page.evaluate(`(async () => { const a = ${app}; await a.sock.cmd('s ' + __liveBefore.seek); })()`);
    assert.equal(r2Process(), pid);
    assert.equal(await page.evaluate(`(async () => {
      const { world, sock, model, info, nav } = ${app}, b = __liveBefore;
      const flag = await sock.cmd('f~r3_live_fixture');
      const descriptors = await sock.query('oj');
      return world === b.world && sock === b.sock && model === b.model && info === b.info && nav === b.nav
        && document.getElementById('gl') === b.canvas && world.engine.renderer === b.renderer && world.city.mesh === b.mesh
        && __xr.session === b.session && __xr.frames > b.frames && !__xr.session.ended
        && flag.seek === b.seek && flag.text.includes('r3_live_fixture') && JSON.stringify(descriptors) === JSON.stringify(b.descriptors);
    })()`), true);
    assert.equal(openMessages, 1);

    console.log(`Facade, scenery, props, city, rooms and graph edits preserved WebXR and radare2. Resource counts settled after ${cycles} swaps.`);
    assert.equal((await fetch(`${base}/__r3/live/source`)).status, 401);
    const wrist = `${app}.xr.os`;
    await page.evaluate(`(() => { const xr = ${app}.xr, os = ${wrist}; os.setTab(os.tabCount - 1); os.show(xr.headLocal, xr.headLocalQ); })()`);
    const wristAction = (text: string) => page.evaluate(`(() => {
      const os = ${wrist}; os.refresh();
      const i = os.items.findIndex(item => item.text === ${JSON.stringify(text)});
      if (i < 0) throw new Error('Missing wrist action ' + ${JSON.stringify(text)});
      os.activate(i);
    })()`);
    await wristAction('Pause auto apply');
    await wristAction('Open world source');
    await wait(`${app}.liveSource.paired && !${app}.liveSource.busy`);
    await wristAction('New prop file');
    await wristAction('Type');
    await page.evaluate(`(() => { const s = ${app}.liveSource; s.cursor = s.text.indexOf('[]') + 1; })()`);
    await page.keyboard.type("{name:'wrist',shape:'box',instances:[{position:[0,10,0],scale:[2,2,2]}]}");
    await page.keyboard.press('Escape');
    const prior = await active();
    await wristAction('Save source');
    await wait(`${app}.liveSource.message.startsWith('Saved') && ${app}.live.latest?.id !== ${JSON.stringify(prior)}`);
    assert.equal(await active(), prior);
    assert.match(await readFile(path.join(directory, 'props-1.world.ts'), 'utf8'), /name:'wrist'/);
    await wristAction('Back to world builds');
    await wristAction('Apply latest build');
    // Applying a retained build reads a fresh manifest so compare ids instead of object identity.
    await wait(`${app}.live.active.id === ${app}.live.latest.id && !!${app}.world.engine.scene.getObjectByName('world-props:props-1')`);
    assert.ok(await page.evaluate('__xr.session === __liveBefore.session'));
    await wristAction('Roll back world');
    await wait(`${app}.live.active.id === ${JSON.stringify(prior)} && !${app}.world.engine.scene.getObjectByName('world-props:props-1')`);

    await page.evaluate(`${app}.liveSource.open('rooms.world.ts')`);
    await writeFile(rooms, (await readFile(rooms, 'utf8')) + '\n// saved by the host editor\n');
    await page.evaluate(`(async () => { const s = ${app}.liveSource; s.insert('// wrist edit\\n'); await s.save(); })()`);
    assert.match(await page.evaluate<string>(`${app}.liveSource.message`), /changed on the host/);
    assert.match(await readFile(rooms, 'utf8'), /saved by the host editor/);
    const rejected = await page.evaluate<number>(`fetch('/__r3/live/source?file=..%2Fshaders%2Fglsl.ts', {
      headers: { Authorization: 'Bearer ' + ${app}.liveSource.token },
    }).then(response => response.status)`);
    assert.equal(rejected, 400);

    await page.evaluate(`(async () => {
      const w = ${app}.world;
      await __xr.session.end();
      w.clearRoom(); w.showOnly('city'); w.stopWalking(); w.rig.stop();
      ${app}.live.setPaused(false);
    })()`);
    await page.getByRole('button', { name: /MR/ }).click();
    await wait(`${app}.world.engine.presenting && __xr.session.mode === 'immersive-ar' && ${app}.live.active?.id === ${app}.live.latest?.id`);
    await page.evaluate('window.__mr = __xr.session');
    const mrRevision = await active();
    await writeFile(sky, skySource);
    await next(mrRevision);
    assert.ok(await page.evaluate(`__xr.session === __mr && !${app}.world.sky.mesh.visible && ${app}.world.engine.scene.background === null`));
    assert.equal(openMessages, 1);
    assert.equal(page.workers().length, 0);
    assert.deepEqual(errors, []);
    console.log('WristOS saved and applied a prop, rolled it back, rejected a stale source edit, and preserved passthrough during a live sky edit.');
    const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1].toFixed(1);
    console.log(`Mock XR p95 save-to-swap ${p95(timings.map(t => t.buildMs + t.prepareMs + t.waitMs + t.commitMs))} ms, commit ${p95(timings.map(t => t.commitMs))} ms.`);
  } catch (error) {
    console.error(log);
    console.error(await page.evaluate(`(() => {
      const a = ${app};
      return { diagnostic: a?.live?.diagnostic, ready: a?.ready, active: a?.live?.active?.id,
        latest: a?.live?.latest?.id, view: a?.world?.view, flying: a?.world?.rig?.flying, frames: __xr.frames };
    })()`));
    console.error(errors);
    throw error;
  }
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.signalCode === null) {
    await new Promise<void>(resolve => { server!.once('exit', () => resolve()); server!.kill(); });
  }
  await rm(temp, { recursive: true, force: true });
}
