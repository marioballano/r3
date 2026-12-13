// Run with node --import tsx --test scripts/xrgestures.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3, Quaternion, Ray } from 'three';
import { indexPinch, swimGrip } from '../src/xr/hands/grasp.ts';
import { Thumbstick } from '../src/xr/hands/thumbstick.ts';
import { Crawl } from '../src/xr/hands/crawl.ts';
import { WALK_DRAG_GAIN, WALK_HAND_SPEED, WALK_TURN_RATE } from '../src/xr/hands/stroke.ts';
import { Swim } from '../src/xr/hands/swim.ts';
import { StreetGesture } from '../src/xr/hands/streetGesture.ts';
import { SceneGesture, panGain, travelGain } from '../src/xr/hands/sceneGesture.ts';

const right = new Vector3(1, 0, 0);
function handAt(x = 0, y = 0, z = 0) {
  const joints = {};
  const add = (name, dx, dz) => {
    joints[name] = { visible: true, position: new Vector3(x + dx, y, z + dz), quaternion: new Quaternion() };
  };
  add('wrist', 0, 0);
  add('thumb-tip', -0.02, -0.085);
  for (const [i, finger] of ['index', 'middle', 'ring', 'pinky'].entries()) {
    add(finger + '-finger-phalanx-proximal', i * 0.02, -0.075);
    add(finger + '-finger-phalanx-distal', i * 0.02, -0.13);
    add(finger + '-finger-tip', i * 0.02, -0.16);
  }
  return { visible: true, joints };
}

test('rolling a side tap into an index or middle pinch never teleports', () => {
  for (const finger of ['index', 'middle']) {
    const hand = handAt(), stick = new Thumbstick();
    stick.update(hand, right, 0.05);
    assert.ok(stick.contact);
    hand.joints['thumb-tip'].position.copy(hand.joints[finger + '-finger-tip'].position);
    assert.equal(stick.update(hand, right, 0.05), undefined);
    assert.equal(stick.contact, false);
    assert.equal(indexPinch(hand), finger === 'index');
    assert.equal(swimGrip(hand), finger === 'middle');
  }
});

test('a moving wrist still taps, a swipe turns until centered and never taps on release', () => {
  const hand = handAt(), stick = new Thumbstick();
  stick.update(hand, right, 0.05);
  for (const joint of Object.values(hand.joints)) joint.position.x += 0.04;
  assert.equal(stick.update(hand, right, 0.05), undefined);
  const thumb = hand.joints['thumb-tip'].position;
  thumb.x -= 0.06;
  assert.equal(stick.update(hand, right, 0.05), 'tap');
  thumb.x += 0.06;
  stick.update(hand, right, 0.05);
  thumb.x += 0.017;
  assert.equal(stick.update(hand, right, 0.05), 'right');
  assert.ok(stick.turn > 0);
  thumb.x -= 0.017;
  stick.update(hand, right, 0.05);
  assert.equal(stick.turn, 0);
  thumb.x -= 0.06;
  assert.equal(stick.update(hand, right, 0.05), undefined);
});

test('curling lower fingers while pointing is distinct from closing a fist', () => {
  const hand = handAt(), stick = new Thumbstick();
  for (const finger of ['middle', 'ring', 'pinky']) hand.joints[finger + '-finger-tip'].position.z = -0.06;
  assert.ok(stick.matches(hand));
  assert.equal(swimGrip(hand), false);
  hand.joints['index-finger-tip'].position.set(0.01, 0, -0.055);
  assert.equal(swimGrip(hand), true);
  assert.equal(stick.matches(hand), false);
});


function stroke(hz, open, pull, otherPull = pull, headSpeed = 0) {
  const swim = new Swim(), direction = open ? new Vector3(0, 0, -1) : undefined;
  const left = new Vector3(-0.2, 0, -0.5), right = new Vector3(0.2, 0, -0.5), head = new Vector3();
  const dt = 1 / hz;
  let distance = 0;
  for (let i = 0; i <= hz / 2; i++) {
    distance -= swim.update(dt, left, right, false, direction, head).z * dt;
    left.z += dt * pull;
    right.z += dt * otherPull;
    head.z += dt * headSpeed;
  }
  return { swim, distance };
}

test('open pulls and closed strokes have consistent travel at 60, 72, 90 and 120 Hz', () => {
  for (const open of [true, false]) {
    const runs = [60, 72, 90, 120].map(hz => stroke(hz, open, 0.6).distance);
    assert.ok(Math.min(...runs) > 0.2);
    assert.ok(Math.max(...runs) - Math.min(...runs) < 0.01);
  }
  assert.equal(stroke(90, true, -0.6).distance, 0);
  assert.ok(stroke(90, false, -0.6).distance < -0.2);
});

test('one-handed reaches, tracking noise and physical walking do not propel the rig', () => {
  for (const open of [true, false]) {
    assert.equal(stroke(90, open, 0.6, 0).distance, 0);
    assert.equal(stroke(90, open, 0.6, 0.6, 0.6).distance, 0);
    assert.equal(stroke(90, open, 0, 0, -0.6).distance, 0);
    const swim = new Swim();
    for (let i = 0; i < 90; i++) {
      const z = i % 2 ? -0.002 : 0.002;
      swim.update(1 / 90, new Vector3(-0.2, 0, z), new Vector3(0.2, 0, z), false, open ? new Vector3(0, 0, -1) : undefined);
      assert.equal(swim.velocity.length(), 0);
    }
  }
});

test('only opposing strokes turn and tracking loss resets all movement', () => {
  const { swim, distance } = stroke(90, false, 0.45, -0.45);
  assert.ok(swim.turn > 0);
  assert.equal(distance, 0);
  assert.equal(stroke(90, false, 0.6, 0.32).swim.turn, 0);
  swim.update(0.01, undefined, undefined, false);
  assert.equal(swim.turn, 0);
  assert.equal(swim.active, false);
  assert.equal(swim.update(0.01, new Vector3(-1, 0, 0), new Vector3(1, 0, 0), false).length(), 0);
});

test('lowering hands switches to street only after a stable hold', () => {
  for (const stationary of [true, false]) {
    const gesture = new StreetGesture();
    const update = (y, z) => gesture.update(0.02, handAt(-0.2, y, z), handAt(0.2, y, z), new Vector3(), new Quaternion());
    for (let i = 0; i < 20; i++) assert.equal(update(-0.22, stationary ? -0.5 : -0.3 - i * 0.01), false);
    assert.equal(update(-0.4, -0.5), stationary);
  }
});


function drag({ x = 0, span = 0.4, angle = 0, hz = 90 }) {
  const grip = new SceneGesture();
  const pan = new Vector3();
  let ratio = 1, turn = 0;
  for (let i = 0; i <= hz; i++) {
    const t = Math.min(1, 2 * i / hz);
    const mid = new Vector3(x * t, 0, 0);
    const arm = new Vector3(Math.cos(angle * t), 0, Math.sin(angle * t)).multiplyScalar((0.4 + (span - 0.4) * t) / 2);
    grip.update(mid.clone().sub(arm), mid.add(arm), 1 / hz);
    ratio *= grip.ratio;
    turn += grip.turn;
    pan.add(grip.pan);
    assert.ok(Math.abs(Math.log(grip.ratio)) <= 1.101 / hz);
    assert.ok(Math.abs(grip.turn) <= (50 * Math.PI / 180) / hz + 1e-12);
    assert.ok(grip.pan.length() <= 0.751 / hz);
  }
  return { pan, ratio, turn };
}

test('translation, twist and zoom do not move the other axes', () => {
  const pan = drag({ x: 0.14 });
  assert.ok(pan.pan.x > 0.13 && pan.pan.x < 0.14);
  assert.equal(pan.turn, 0);
  assert.equal(pan.ratio, 1);
  const twist = drag({ angle: 0.4 });
  assert.ok(twist.turn > 0.35 && twist.turn < 0.4);
  assert.equal(twist.ratio, 1);
  assert.equal(twist.pan.length(), 0);
  const zoom = drag({ span: 0.6 });
  // Grip width increases by 50%. Allow a little slack for the initial dead band.
  assert.ok(Math.abs(1 / zoom.ratio - 1.5) < 0.04);
  assert.equal(zoom.turn, 0);
  assert.equal(zoom.pan.length(), 0);
  assert.ok(Math.abs(zoom.ratio - drag({ span: 0.6, hz: 60 }).ratio) < 0.001);
  assert.ok(Math.abs(zoom.ratio * drag({ span: 0.4 / 1.5 }).ratio - 1) < 0.04);
});

test('pinch jitter and crossed hands do not jerk the rig', () => {
  const small = drag({ x: 0.003, span: 0.405, angle: 0.02 });
  assert.deepEqual([small.pan.length(), small.ratio, small.turn], [0, 1, 0]);
  const grip = new SceneGesture();
  for (const x of [0.2, 0.01, -0.2]) {
    grip.update(new Vector3(-x, 0, 0), new Vector3(x, 0, 0), 1 / 90);
    assert.deepEqual([grip.pan.length(), grip.ratio, grip.turn], [0, 1, 0]);
  }
});

test('nearby targets move more precisely, with constant angular pan and one-to-one tabletop drag', () => {
  assert.equal(panGain(10, 1, false) * 2, panGain(20, 1, false));
  assert.equal(panGain(100, 25, true), 25);
  assert.equal(panGain(1000, 1, false), panGain(100, 1, false));
  assert.ok(travelGain(1) < travelGain(5) && travelGain(5) < travelGain(15));
  assert.equal(travelGain(15), 1);
  assert.equal(travelGain(120), travelGain(500));
});

test('a tilted grip, a tracking jump and a missed frame cannot add zoom or yaw', () => {
  const grip = new SceneGesture();
  for (let i = 0; i < 90; i++) {
    const gap = i >= 60 ? 0.12 : 0;
    const left = new Vector3(-0.2 - gap, i / 600, 0);
    const right = new Vector3(0.2, -i / 600, i === 30 ? 0.12 : 0);
    grip.update(left, right, i === 60 ? 0.2 : 1 / 90);
    assert.deepEqual([grip.pan.length(), grip.turn, grip.ratio], [0, 0, 1]);
  }
});

test('quick combined gestures are capped and settle without queued motion', () => {
  for (const hz of [60, 72, 90, 120]) {
    const grip = new SceneGesture();
    for (let i = 0; i < hz / 2; i++) {
      const t = Math.min(1, i / hz * 5);
      const mid = new Vector3(0.25 * t, 0, 0);
      const arm = new Vector3(Math.cos(t), 0, Math.sin(t)).multiplyScalar(0.15 + 0.15 * t);
      grip.update(mid.clone().sub(arm), mid.add(arm), 1 / hz);
      assert.ok(Math.abs(grip.turn) <= (50 * Math.PI / 180) / hz + 1e-12);
      assert.ok(Math.abs(Math.log(grip.ratio)) <= 1.101 / hz);
      assert.ok(grip.pan.length() <= 0.751 / hz);
    }
    assert.ok(Math.abs(grip.turn) < 0.0001 && Math.abs(1 - grip.ratio) < 0.0001 && grip.pan.length() < 0.0001);
  }
});

test('thumbstick walking has a neutral centre, variable speed and no jump on release', () => {
  const hand = handAt(), stick = new Thumbstick();
  const move = z => {
    for (const joint of Object.values(hand.joints)) joint.position.z += z;
    assert.equal(stick.update(hand, right, 0.05), undefined);
  };
  for (let i = 0; i < 4; i++) move(0);
  assert.ok(stick.showPad);
  move(0.01);
  assert.equal(stick.move.length(), 0);
  move(-0.07);
  assert.ok(stick.move.z < 0 && stick.move.z > -1);
  move(-0.07);
  assert.equal(stick.move.z, -1);
  hand.joints['thumb-tip'].position.x -= 0.06;
  move(0);
  assert.equal(stick.move.length(), 0);
  assert.ok(!stick.showPad && !stick.contact);
});

test('cast follows the palm, ignores index tip curling and rejects an untracked hand', () => {
  const hand = handAt(), stick = new Thumbstick(), ray = new Ray();
  assert.ok(stick.cast(hand, ray));
  const initial = ray.clone();
  hand.joints['index-finger-tip'].position.set(0.03, -0.07, -0.11);
  assert.ok(stick.cast(hand, ray));
  assert.ok(ray.equals(initial));
  hand.joints.wrist.position.y += 0.025;
  assert.ok(stick.cast(hand, ray));
  assert.ok(ray.direction.y < -0.2);
  hand.joints.wrist.visible = false;
  assert.equal(stick.cast(hand, ray), false);
});

test('alternate left and right pulls to crawl without turning or backing up', () => {
  const forward = new Vector3(0, 0, -1);
  for (const hz of [60, 90, 120]) {
    for (const open of [true, false]) {
      const swim = new Swim();
      let travel = 0;
      for (let i = 0; i <= 2 * hz; i++) {
        const offset = 0.13 * Math.sin(i / hz * Math.PI * 2);
        const l = new Vector3(-0.2, 0, -0.32 + offset);
        const r = new Vector3(0.2, 0, -0.32 - offset);
        const v = swim.update(1 / hz, l, r, false, open ? forward : undefined, undefined, forward);
        assert.equal(swim.turn, 0);
        assert.ok(v.z <= 0);
        travel -= v.z / hz;
      }
      assert.ok(travel > 0.65 && travel < 1.25, String(travel));
    }
  }
});

test('a 30 cm parallel sweep turns in place relative to the starting heading', () => {
  for (const hz of [60, 72, 90, 120]) for (const sign of [-1, 1]) {
    const dir = new Vector3(-1, 0, 0), side = new Vector3(0, 0, -1);
    const drag = new SceneGesture(side), open = new Swim(), grip = new Swim();
    let pinched = 0, relaxed = 0, closed = 0;
    for (let i = 0; i <= hz; i++) {
      const shift = sign * 0.3 * Math.min(1, i / hz * 2);
      const l = side.clone().multiplyScalar(shift - 0.2), r = side.clone().multiplyScalar(shift + 0.2);
      drag.update(l, r, 1 / hz);
      assert.ok(Math.abs(drag.turn) <= Math.PI / hz + 1e-10);
      assert.equal(drag.pan.length(), 0);
      assert.equal(drag.ratio, 1);
      assert.equal(open.update(1 / hz, l, r, true, dir, undefined, dir).length(), 0);
      assert.equal(grip.update(1 / hz, l, r, true, undefined, undefined, dir).length(), 0);
      pinched += drag.turn;
      relaxed += open.turn * WALK_TURN_RATE / hz;
      closed += grip.turn * WALK_TURN_RATE / hz;
    }
    for (const angle of [pinched, relaxed, closed]) assert.ok(Math.abs(angle - sign * Math.PI / 2) < 0.18);
    assert.ok(Math.abs(drag.turn) < 0.0001 && !open.turn && !grip.turn);
  }
});

test('sidesteps, a single moving wrist and spreading the hands do not rotate the street', () => {
  const forward = new Vector3(0, 0, -1);
  for (const motion of ['step', 'reach', 'spread']) {
    const swim = new Swim(), drag = new SceneGesture(right);
    for (let i = 0; i < 80; i++) {
      const x = i / 200;
      const head = new Vector3(motion === 'step' ? x : 0, 1.6, 0);
      const l = new Vector3(-0.2 + (motion === 'spread' ? -x : x), 1.3, -0.5);
      const r = new Vector3(0.2 + (motion === 'reach' ? 0 : x), 1.3, -0.5);
      swim.update(1 / 90, l, r, true, forward, head, forward);
      assert.equal(swim.turn, 0);
      if (motion !== 'reach') {
        drag.update(l, r, 1 / 90, head);
        assert.ok(Math.abs(drag.turn) < 1e-10);
        assert.ok(drag.pan.length() < 1e-10);
      }
    }
  }
});

test('staggered open pulls work even without overlapping recovery, then stop', () => {
  const swim = new Swim(), dir = new Vector3(0, 0, -1);
  const a = new Vector3(-0.2, 0, -0.45), b = new Vector3(0.2, 0, -0.45);
  const step = () => swim.update(0.01, a, b, true, dir);
  for (let i = 0; i < 22; i++) {
    a.z += 0.006;
    assert.equal(step().length(), 0);
  }
  for (let i = 0; i < 15; i++) step();
  for (let i = 0; i < 22; i++) { b.z += 0.006; step(); }
  assert.ok(swim.velocity.z < -0.4);
  for (let i = 0; i < 45; i++) step();
  assert.ok(!swim.active);
  assert.equal(swim.velocity.length(), 0);
});

test('hand-over-hand walking accepts a single pinch and intermittent recovery tracking', () => {
  const aim = new Vector3(0, 0, -1);
  for (const hz of [60, 72, 90, 120]) {
    const crawl = new Crawl();
    const l = new Vector3(-0.2, 1, -0.5), r = new Vector3(0.2, 1, -0.5);
    const step = (left, right, pinch, corridor) => crawl.update(1 / hz, aim, left, right, pinch, false, corridor);
    for (let i = 0; i < hz / 3; i++) {
      l.z += 0.6 / hz;
      step(l, undefined, true, false);
    }
    assert.ok(crawl.active && crawl.power > 0.6);
    for (let i = 0; i < hz / 2; i++) step(undefined, r, false, false);
    assert.ok(!crawl.active);
    for (let i = 0; i < hz / 3; i++) {
      r.z += 0.5 / hz;
      step(undefined, r, false, false);
    }
    assert.ok(crawl.power > 0.5);
    step(undefined, undefined, false, true);
    assert.ok(!crawl.active);
    for (let i = 0; i < hz / 3; i++) {
      l.y -= 0.6 / hz;
      step(l, undefined, false, true);
    }
    assert.ok(crawl.power > 0.25);
  }
});

test('a lone reach or wrist reacquisition cannot start walking in a room', () => {
  const crawl = new Crawl(), aim = new Vector3(0, 0, -1), l = new Vector3(-0.2, 1, -0.4);
  for (let i = 0; i < 50; i++) {
    l.z += 0.005;
    crawl.update(0.01, aim, l, undefined, false, false, false);
    assert.equal(crawl.power, 0);
  }
  l.z += 0.3;
  crawl.update(0.01, aim, l, undefined, true, false, true);
  assert.equal(crawl.power, 0);
});

test('equal wrist speeds give a consistent pace across crawls and paired strokes', () => {
  for (const hz of [60, 72, 90, 120]) {
    const crawl = new Crawl(), aim = new Vector3(0, 0, -1);
    const wrist = new Vector3();
    for (let i = 0; i < hz / 2; i++) {
      wrist.z += 0.6 / hz;
      crawl.update(1 / hz, aim, wrist, undefined, true, false, false);
    }
    for (const open of [false, true]) {
      const { swim } = stroke(hz, open, 0.6);
      assert.ok(Math.abs(crawl.power + swim.velocity.z) < 0.01);
    }
    assert.ok(crawl.power > 0.6 && crawl.power < 0.7);
    for (let i = 0; i < hz / 6; i++) crawl.update(1 / hz, aim, wrist, wrist, true, true, false);
    assert.ok(!crawl.active, 'holding two grips takes over from a crawl');
  }
});

test('a crawl and a two-hand ground drag cover the same distance at the same pace', () => {
  for (const hz of [60, 72, 90, 120]) for (const speed of [0.35, 0.6, 0.9, 1.4, -0.6]) {
    const crawl = new Crawl(), drag = new SceneGesture(right);
    const aim = new Vector3(0, 0, -1), l = new Vector3(-0.2, 1, -0.5), r = l.clone().setX(0.2);
    let pulled = 0, panned = 0;
    for (let i = 0; i <= hz / 2; i++) {
      l.z = r.z = -0.5 + speed * i / hz;
      crawl.update(1 / hz, aim, l, undefined, true, false, false);
      drag.update(l, r, 1 / hz);
      const step = WALK_HAND_SPEED * crawl.power / hz;
      const pan = WALK_DRAG_GAIN * drag.pan.z;
      if (i > hz * 0.2) assert.ok(Math.abs(step - pan) * hz < 0.025);
      pulled += step;
      panned += pan;
    }
    assert.ok(Math.abs(pulled - panned) < 0.1, JSON.stringify({ hz, speed, pulled, panned }));
    if (speed === 0.6) assert.ok(pulled > 1.3 && pulled < 1.51);
    crawl.update(1 / hz, aim, l, undefined, false, false, false);
    assert.equal(crawl.power, 0);
  }
});

test('physical movement adds no crawl, even with one tracked wrist or a sloping corridor', () => {
  const dir = new Vector3(0, 0, -1);
  for (const pinched of [false, true]) {
    const crawl = new Crawl();
    for (let i = 0; i < 100; i++) {
      const head = new Vector3(0, 1.6 - i / 300, i / 150);
      const wrist = head.clone().add(new Vector3(0.2, -0.3, -0.4));
      crawl.update(0.01, dir, wrist, pinched ? undefined : wrist, pinched, false, true, head);
      assert.equal(crawl.power, 0);
    }
  }
});

test('reaching forward after a paired pull never switches the next stroke to reverse', () => {
  const dir = new Vector3(0, 0, -1);
  for (const hz of [60, 72, 90, 120]) {
    const crawl = new Crawl();
    const wrist = new Vector3();
    for (const speed of [0.6, -0.6, 0.3, -0.3]) {
      for (let i = 0; i < hz * 0.3 / Math.abs(speed); i++) {
        wrist.z += speed / hz;
        crawl.update(1 / hz, dir, wrist, wrist, false, false, false);
        assert.ok(crawl.power >= 0);
      }
    }
  }
});

test('a steady side hold jumps on release and aiming survives a moving wrist', () => {
  const stick = new Thumbstick(), hand = handAt();
  for (let i = 0; i < 36; i++) stick.update(hand, right, 1 / 60);
  assert.ok(stick.releaseJump);
  const thumb = hand.joints['thumb-tip'].position;
  thumb.x -= 0.06;
  assert.equal(stick.update(hand, right, 1 / 60), 'jump');
  thumb.x += 0.06;
  for (let i = 0; i < 24; i++) {
    for (const joint of Object.values(hand.joints)) joint.position.z -= 0.005;
    stick.update(hand, right, 1 / 60, true);
    assert.ok(!stick.walking);
  }
  thumb.x -= 0.06;
  assert.equal(stick.update(hand, right, 1 / 60, true), 'jump');
});

test('pushing a pinch backs up, and the open return stroke cannot undo it', () => {
  const crawl = new Crawl(), dir = new Vector3(0, 0, -1), l = new Vector3(-0.2, 1, -0.2);
  for (let i = 0; i < 30; i++) {
    l.z -= 0.009;
    crawl.update(1 / 90, dir, l, undefined, true, false, true);
    assert.ok(crawl.power <= 0);
  }
  assert.ok(crawl.power < -0.8);
  for (let i = 0; i < 22; i++) {
    l.z += 0.012;
    crawl.update(1 / 90, dir, l, undefined, false, false, true);
    assert.equal(crawl.power, 0);
  }
});

test('both hands push to reverse the alternating crawl, resting restores forward', () => {
  const crawl = new Crawl(), dir = new Vector3(0, 0, -1);
  const a = new Vector3(-0.2, 1, -0.2), b = new Vector3(0.2, 1, -0.2);
  const step = () => crawl.update(1 / 72, dir, a, b, false, false, true);
  for (let i = 0; i < 18; i++) { a.z -= 0.01; b.z -= 0.01; step(); }
  assert.ok(crawl.power < -0.6);
  for (const sign of [-1, 1]) {
    let travel = 0;
    for (let i = 0; i < 144; i++) {
      a.z = -0.38 + Math.sin(i * 0.1) * 0.12;
      b.z = -0.38 - Math.sin(i * 0.1) * 0.12;
      step();
      assert.ok(crawl.power * sign >= 0);
      travel += crawl.power;
    }
    assert.ok(sign * travel > 50);
    a.z = b.z = -0.38;
    for (let i = 0; i < 100; i++) step();
  }
});
