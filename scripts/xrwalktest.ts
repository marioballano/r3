// Exercise both routes from the conditional in r3c/tests/fixture.c with the real rig and collisions.
// With npm run dev running, use tsx scripts/xrwalktest.ts /path/to/compiled/fixture
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const browser = await chromium.launch({ channel: process.env.R3_CHROME_CHANNEL,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 500 }, ignoreHTTPSErrors: true });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript({ content: readFileSync(new URL('./xrmock.js', import.meta.url), 'utf8') });
  const base = process.env.R3_URL ?? 'http://127.0.0.1:5173';
  const file = process.argv[2] ?? '/tmp/r3-navigation-fixture';
  await page.goto(base + '/?auto=1&open=' + encodeURIComponent(file));
  await page.waitForFunction('window.__r3?.ready && !__r3.busy && !__r3.world.rig.flying');
  await page.locator('.xrbar button', { hasText: 'VR' }).click();
  await page.waitForFunction('__xr.frames >= 5');
  await page.evaluate(`(async () => {
    const a = __r3;
    const fn = a.model.fns.findIndex(f => f.name.includes('decode') && !f.imp);
    if (fn < 0) throw new Error('fixture needs a decode function');
    const {world: w, xr} = a;
    xr.setScale('giant');
    xr.place(xr.headWorld(), 1.1);
    xr.before(1 / 60);
    const start = xr.headWorld(), yaw = xr.headYaw(), scale = xr.S;
    const samples = [];
    const stop = w.engine.add(() => samples.push([xr.S, xr.headYaw(), !!xr.blink]));
    a.select(fn, { fly: false, inspect: false, push: false });
    const approach = a.goStreet();
    if (xr.headWorld().distanceTo(start) > 0.001 || xr.S !== scale || xr.blink)
      throw new Error('instant street transition');
    await approach;
    stop();
    if (!samples.some(([s]) => s < scale && s > 1) || samples.some(([, y, blink]) => blink || Math.abs(y - yaw) > 0.001))
      throw new Error('street descent changed heading or skipped intermediate scales');
  })()`);
  await page.waitForFunction('!__r3.xr.follow && __r3.world.entranceVista?.room.wallBytes?.image.data.length');
  console.log('Falling hex pairs loaded while outside the building');
  await page.evaluate(`(async () => {
    const a = __r3, {xr} = a;
    const landed = xr.headWorld();
    xr.before(1 / 60);
    if (xr.S !== 1 || Math.abs(xr.rig.position.y) > 0.001 || landed.distanceTo(xr.headWorld()) > 0.001)
      throw new Error('street landing jumped on first step');
    const w = a.world, room = w.entranceVista.room, parent = room.group.parent;
    const bytes = room.wallBytes;
    const corridor = w.roomCorridors.get(room.exits[0])?.route;
    if (!corridor?.group.visible) throw new Error('missing corridor in street view');
    const door = room.doorwayPosition(room.exits.at(-1));
    const start = landed.clone().setX(door.x + 0.7);
    w.rig.place(start, door.clone().setX(start.x));
    const place = w.rig.place;
    let jumps = 0;
    w.rig.place = () => jumps++;
    for (const entering of [true, false, true]) {
      __xr.stick('left', 0, entering ? -1 : 1);
      let crossed = false;
      for (let i = 0; i < 165; i++) {
        const previous = xr.headWorld();
        xr.before(1 / 60);
        const eye = xr.headWorld();
        if (w.inPassage || jumps || xr.blink || previous.distanceTo(eye) > 0.085 || Math.abs(xr.headYaw()) > 0.001)
          throw new Error('street crossing jumped ' + JSON.stringify({i, entering, previous, eye, yaw: xr.headYaw(), jumps, blink: xr.blink, passage: w.inPassage}));
        await Promise.resolve();
        if (w.rig.walkBlocked || a.busy) await new Promise(resolve => setTimeout(resolve, 5));
        if ((w.room ?? w.entranceVista?.room) !== room || room.group.parent !== parent || room.wallBytes !== bytes ||
            w.roomCorridors.get(room.exits[0])?.route !== corridor) throw new Error('room or exit rebuilt');
        if (entering ? eye.z < door.z - 0.55 : eye.z > door.z + 0.55) {
          crossed = true;
          break;
        }
      }
      __xr.stick('left', 0, 0);
      if (!crossed || !!w.room !== entering || !!w.streetSightline !== entering)
        throw new Error('could not walk through arch, entering=' + entering + ', eye=' + xr.headWorld().toArray());
    }
    w.rig.place = place;
  })()`);
  console.log('Street descent and continuous entry, exit and re-entry passed');
  await page.evaluate(`(() => {
    const {xr, world: w} = __r3;
    __xr.button('right', 3, true);
    for (let i = 0; i < 10; i++) xr.before(1 / 60);
    if (!xr.teleport.valid || w.xrRay || !xr.thumbHint.mesh.visible) throw new Error('right stick did not cast');
    const target = xr.teleport.landing.clone();
    __xr.button('right', 3, false);
    for (let i = 0; i < 25; i++) xr.before(1 / 60);
    if (xr.headWorld().setY(target.y).distanceTo(target) > 0.01 || w.view !== 'interior')
      throw new Error('controller jump missed landing or changed views');
  })()`);
  console.log('Right stick press, aim and release passed');
  await page.evaluate(`(async () => {
    const a = __r3, {xr, world: w} = a, room = w.room;
    const eye = xr.headWorld(), yaw = xr.headYaw(), samples = [];
    const stop = w.engine.add(() => samples.push([xr.headWorld(), xr.headYaw(), !!xr.blink]));
    const glide = a.goStreet();
    if (w.room !== room || !w.rig.flying || xr.headWorld().distanceTo(eye) > 0.001)
      throw new Error('street shortcut skipped the glide');
    await glide;
    stop();
    if (w.room || w.entranceVista?.room !== room || samples.some(([, y, blink]) => blink || Math.abs(y - yaw) > 0.001)
        || !samples.some(([p]) => p.distanceTo(eye) > 0.1 && p.distanceTo(xr.headWorld()) > 0.1))
      throw new Error('street shortcut rebuilt the room or jumped');
    await a.openRoom(room.plan.fi, undefined, 'quick');
  })()`);
  console.log('Street shortcut kept the room and headset orientation through the arch');
  const walk = async (label: string, side: string, offset: number) => {
    const result = await page.evaluate<{ corridor: boolean; expected: number; actual: number; inPassage: boolean }>(`(async () => {
      const {world: w, xr} = __r3, room = w.room;
      const door = room.exits.find(d => d.label.startsWith('${label}'));
      if (!door) throw new Error('no ${label} exit');
      const target = room.doorwayPosition(door);
      const start = target.clone();
      start.x += ${offset};
      start.z -= door.nz * 2;
      const reverse = '${side}' === 'push';
      const grabbing = reverse || '${side}' === 'grab';
      if (grabbing) {
        const at = room.spawn().pos;
        w.rig.place(at, reverse ? at.clone().multiplyScalar(2).sub(target) : target);
      } else w.rig.place(start, target.clone().setX(start.x));
      const expected = door.destination?.block.addr;
      const input = y => {
        if ('${side}' === 'crawl' || grabbing) return;
        if ('${side}' !== 'hand') return __xr.stick('${side}', 0, y);
        const h = xr.hands.find(h => h.source.handedness === 'right');
        if (y) for (let i = 0; i < 15; i++) xr.before(1 / 60);
        for (const [name, space] of h.source.hand) {
          space.pose[2] += y ? -0.11 : 0.11;
          h.tracked.joints[name].position.fromArray(space.pose);
        }
      };
      let corridor = false;
      let corridorJump = false;
      input(-1);
      for (let i = 0; i < 1440 && w.room === room; i++) {
        if (grabbing || '${side}' === 'crawl') {
          for (const h of xr.hands) {
            const left = h.source.handedness === 'left';
            const phase = (i + (left ? 0 : 24)) % 48;
            const held = phase < 18;
            const z = grabbing ? (reverse ? -0.18 : -0.52) + Math.min(phase, 18, 48 - phase) * (reverse ? -0.018 : 0.018)
              : -0.32 + (left ? 1 : -1) * 0.13 * Math.sin(i * 0.15);
            if (grabbing) {
              const pinch = h.source.hand.get('thumb-tip').pose;
              const tip = h.source.hand.get(reverse && !left ? 'middle-finger-tip' : 'index-finger-tip').pose;
              pinch[0] = held ? tip[0] : tip[0] * 0.6;
              pinch[2] = held ? tip[2] : tip[2] + 0.08;
              h.tracked.joints.wrist.visible = phase < 27 || phase > 43;
            }
            const delta = z - h.source.hand.get('wrist').pose[2];
            for (const [name, space] of h.source.hand) {
              space.pose[2] += delta;
              h.tracked.joints[name].position.fromArray(space.pose);
            }
            if (grabbing && phase === 0) __xr.select(h.source.handedness, ['selectstart']);
            if (grabbing && phase === 18) __xr.select(h.source.handedness, ['select','selectend']);
          }
        }
        xr.before(1 / 60);
        corridor ||= w.inCorridor;
        if ('${side}' === 'hand' && !corridorJump && w.inCorridor && w.walkPassage.travelled > 0.6) {
          input(0);
          const h = xr.hands.find(h => h.source.handedness === 'right');
          const thumb = (x, frames) => {
            h.source.hand.get('thumb-tip').pose[0] = x;
            h.tracked.joints['thumb-tip'].position.x = x;
            for (let j = 0; j < frames; j++) xr.before(1 / 60);
          };
          thumb(0.1, 15);
          if (xr.teleportAiming || xr.blink) throw new Error('stick release jumped');
          thumb(0.18, 35);
          if (!xr.teleport.valid || !xr.thumbHint.mesh.visible || !xr.thumbstick.releaseJump)
            throw new Error('missing corridor jump or cue');
          const landing = xr.teleport.landing.clone();
          thumb(0.1, 25);
          if (xr.headWorld().setY(landing.y).distanceTo(landing) > 0.04)
            throw new Error('missed corridor landing ' + landing.toArray() + ' eye ' + xr.headWorld().toArray());
          corridorJump = true;
          thumb(0.18, 1);
          input(-1);
        }
        await Promise.resolve();
        if (w.rig.walkBlocked) await new Promise(resolve => setTimeout(resolve, 5));
      }
      input(0);
      if (grabbing) {
        for (const h of xr.hands) {
          __xr.select(h.source.handedness, ['selectend']);
          h.tracked.joints.wrist.visible = true;
          const thumb = h.source.hand.get('thumb-tip').pose;
          thumb[0] = h.source.handedness === 'left' ? -0.1 : 0.1;
          h.tracked.joints['thumb-tip'].position.fromArray(thumb);
        }
      }
      if ('${side}' === 'hand' && !corridorJump) throw new Error('did not jump in corridor');
      return { expected, actual: w.room.block.addr, corridor, eye: xr.headWorld().toArray(), target: target.toArray(), inPassage: w.inPassage };
    })()`);
    console.log(label, side, result);
    assert.ok(result.corridor, 'entered the corridor');
    assert.equal(result.actual, result.expected, 'reached the connected room');
    assert.ok(!result.inPassage);
    await page.waitForFunction('!__r3.busy');
  };
  await walk('TRUE', 'left', -0.94);
  await walk('BACK', 'left', 0);
  await walk('FALSE', 'right', 0.94);
  await walk('BACK', 'right', -0.88);
  const frame = await page.evaluate<number>(`(() => {
    for (const side of ['left', 'right']) {
      const x = side === 'left' ? -0.2 : 0.2;
      __xr.track(side, {
        wrist: [x, 1.3, -0.32], 'thumb-tip': [x * 0.6, 1.3, -0.4],
        'index-finger-phalanx-proximal': [x, 1.3, -0.40],
        'index-finger-tip': [x, 1.3, -0.48],
        'middle-finger-phalanx-proximal': [x, 1.3, -0.40],
        'middle-finger-tip': [x * 1.12, 1.3, -0.48], 'ring-finger-tip': [x * 1.23, 1.3, -0.48]
      });
    }
    return __xr.frames;
  })()`);
  await page.waitForFunction('__xr.frames > ' + (frame + 3));
  await page.evaluate(`(() => {
    const {xr, world} = __r3;
    const spawn = world.room.spawn();
    world.rig.place(spawn.pos, spawn.target);
    for (let i = 0; i < 30; i++) xr.before(1 / 90);
    const start = xr.headWorld(), yaw = xr.headYaw();
    const sweep = (dx) => {
      for (const h of xr.hands) for (const [name, space] of h.source.hand) {
        space.pose[0] += dx;
        h.tracked.joints[name].position.fromArray(space.pose);
      }
      xr.before(1 / 90);
    };
    for (let i = 0; i < 54; i++) sweep(0.3 / 54);
    for (let i = 0; i < 6; i++) sweep(0);
    const angle = xr.headYaw() - yaw;
    if (angle < 1.3 || angle > 1.6 || xr.headWorld().distanceTo(start) > 0.001)
      throw new Error('open-hand turn moved the eye or missed a quarter turn: ' + angle);
    for (let i = 0; i < 54; i++) sweep(-0.3 / 54);
    if (xr.headYaw() < yaw + 1.3) throw new Error('open-hand recovery undid the turn');
    for (let i = 0; i < 30; i++) sweep(0);
  })()`);
  console.log('Open-hand side sweep turned in place and held through recovery');
  await walk('TRUE', 'grab', 0);
  await walk('BACK', 'push', 0);
  await walk('FALSE', 'crawl', -0.89);
  await walk('BACK', 'crawl', 0.89);
  await page.evaluate(`__xr.track('right', {
    wrist: [0.2, 1.25, -0.3],
    'thumb-tip': [0.18, 1.25, -0.39],
    'index-finger-phalanx-proximal': [0.2, 1.25, -0.38],
    'index-finger-phalanx-distal': [0.2, 1.25, -0.43],
    'index-finger-tip': [0.2, 1.25, -0.46],
    'middle-finger-phalanx-proximal': [0.22, 1.25, -0.38],
    'middle-finger-tip': [0.22, 1.25, -0.46]
  })`);
  await page.waitForFunction('__r3.xr.thumbPad.visible');
  assert.ok(await page.evaluate(`(() => {
    const { xr, world } = __r3;
    return xr.teleport.root.visible && !world.xrRay && xr.hands.every(h => !h.laser.visible && !h.dot.visible);
  })()`), 'the curved cast replaces both selection lasers');
  await walk('TRUE', 'hand', 0.65);
  await walk('BACK', 'hand', 0);
  await page.evaluate(`(() => {
    const {xr, world} = __r3;
    const h = xr.hands.find(h => h.source.handedness === 'right');
    const pose = (joint, x) => {
      h.source.hand.get(joint).pose[0] = x;
      h.tracked.joints[joint].position.x = x;
      for (let i = 0; i < 5; i++) xr.before(1 / 60);
    };
    pose('thumb-tip', 0.1);
    if (xr.teleportAiming || xr.thumbPad.visible) throw new Error('releasing a walk cast a jump');
    pose('thumb-tip', 0.18);
    pose('thumb-tip', 0.1);
    if (!xr.teleportAiming || !xr.teleport.valid || world.xrRay) throw new Error('side tap did not aim');
    const landing = xr.teleport.landing.clone();
    pose('index-finger-tip', 0.25);
    if (xr.teleport.landing.distanceTo(landing) > 0.01) throw new Error('index curl changed the cast');
    pose('thumb-tip', 0.18);
    pose('thumb-tip', 0.1);
    for (let i = 0; i < 30; i++) xr.before(1 / 60);
    if (xr.teleport.root.visible || xr.headWorld().setY(landing.y).distanceTo(landing) > 0.01)
      throw new Error('second tap missed the marked landing');
  })()`);
  console.log('Walk release, palm aim and jump to the marked landing passed');
  // Native select can arrive after the joint that owned it has already opened.
  await page.evaluate(`(() => {
    const {xr, world} = __r3;
    let clicks = 0, talks = 0;
    world.xrSelect = () => clicks++;
    xr.app.clippy = () => ({ isSummoned: true, talk: () => talks++ });
    const avatar = xr.clippy;
    avatar.root.visible = true;
    avatar.arrival = 1;
    avatar.root.position.set(-0.2, 1.3, -0.5);
    for (const side of ['left', 'right']) {
      const x = side === 'left' ? -0.2 : 0.2;
      __xr.track(side, {
        wrist: [x, 1.3, -0.36], 'thumb-tip': [x - 0.01, 1.3, -0.5],
        'index-finger-phalanx-proximal': [x, 1.3, -0.44],
        'index-finger-phalanx-distal': [x, 1.3, -0.47],
        'index-finger-tip': [x, 1.3, -0.5], 'middle-finger-tip': [x, 1.25, -0.41]
      });
      __xr.select(side, ['selectstart']);
    }
    const tick = () => xr.before(1 / 90);
    tick();
    const left = xr.hands.find(h => h.source.handedness === 'left');
    if (xr.hands[avatar.grabbedBy] !== left || xr.scenePinch) throw new Error('near grab lost to scene pinch');
    const move = (h, name, x) => {
      h.source.hand.get(name).pose[0] = x;
      h.tracked.joints[name].position.x = x;
    };
    move(left, 'index-finger-tip', -0.12);
    move(left, 'thumb-tip', -0.13);
    tick();
    if (Math.abs(avatar.root.position.x + 0.12) > 0.001) throw new Error('grab did not follow hand');
    const release = () => {
      for (const h of xr.hands) move(h, 'thumb-tip', 0);
      tick();
      for (const h of xr.hands) __xr.select(h.source.handedness, ['select', 'selectend']);
    };
    release();
    if (xr.grabOwner !== null || talks || clicks) throw new Error('grab release leaked a click');
    avatar.hide();
    const spawn = world.room.spawn();
    world.rig.place(spawn.pos, spawn.target);
    for (const h of xr.hands) {
      move(h, 'index-finger-tip', h === left ? -0.195 : 0.205);
      move(h, 'thumb-tip', h.tracked.joints['index-finger-tip'].position.x - 0.01);
      __xr.select(h.source.handedness, ['selectstart']);
    }
    tick();
    if (!xr.scenePinch || xr.swim.active) throw new Error('two-hand pinch did not take ownership');
    const drag = (x, span, angle, z = 0.2) => {
      for (const h of xr.hands) {
        const half = (h === left ? -1 : 1) * span / 2;
        for (const name of ['thumb-tip', 'index-finger-tip']) {
          const pose = h.source.hand.get(name).pose;
          pose[0] = x + half * Math.cos(angle) + (name === 'thumb-tip' ? -0.005 : 0.005);
          pose[2] = -0.5 + z + half * Math.sin(angle);
          h.tracked.joints[name].position.fromArray(pose);
        }
      }
      tick();
    };
    const start = xr.headWorld(), yaw = xr.headYaw();
    for (let i = 1; i <= 90; i++) drag(0, 0.4, 0, 0.2 * Math.min(1, i / 45));
    const pan = xr.headWorld();
    if (Math.abs(start.z - pan.z - 1) > 0.04 || Math.abs(start.x - pan.x) > 0.001)
      throw new Error('ground drag missed the hand movement');
    for (let i = 1; i <= 90; i++) drag(0, 0.4 + 0.2 * Math.min(1, i / 45), 0);
    const zoom = xr.headWorld();
    if (Math.abs(pan.z - zoom.z - Math.log(1.5)) > 0.03 || Math.abs(xr.headYaw() - yaw) > 0.001)
      throw new Error('spread changed heading or lunged ahead');
    for (let i = 1; i <= 90; i++) drag(0, 0.6, 0.4 * Math.min(1, i / 45));
    if (xr.headWorld().distanceTo(zoom) > 0.001 || Math.abs(xr.headYaw() - yaw - 0.8) > 0.05)
      throw new Error('twist did not turn in place');
    const turned = xr.headYaw();
    for (let i = 1; i <= 90; i++) drag(-0.25 * Math.min(1, i / 45), 0.6, 0.4);
    if (xr.headWorld().distanceTo(zoom) > 0.001 || Math.abs(xr.headYaw() - turned + 1.28) > 0.05)
      throw new Error('side drag did not turn in place');
    release();
    if (xr.scenePinch || talks || clicks) throw new Error('scene release leaked a click');
  })()`);
  console.log('Near grab, ground drag, spread, twist and late select suppression passed');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
