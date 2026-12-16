// Run with node --import tsx --test scripts/pointer.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3, Quaternion, MathUtils } from 'three';
import { HandPointer } from '../src/xr/hands/pointer.ts';

const HZ = 72, DT = 1 / HZ;
const EYES = new Vector3(0, 1.6, 0);
const AHEAD = new Quaternion();
const KNUCKLE = new Vector3(0.2, 1.3, -0.45);
const UP = new Vector3(0, 1, 0);
const deg = (a, b) => MathUtils.radToDeg(a.angleTo(b));
const turn = (yaw, pitch = 0) => new Quaternion().setFromAxisAngle(UP, MathUtils.degToRad(yaw))
  .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), MathUtils.degToRad(pitch)));

/**
 * A hand with its index knuckle at `knuckle`, the fingers along `forward` and the palm facing `palm`.
 * `curl` bends the index toward the palm, and `gap` is the thumb-to-index distance.
 */
function hand({ side = 'right', knuckle = KNUCKLE, forward = new Vector3(0, 0, -1), palm = new Vector3(0, -1, 0), curl = 0, gap = 0.08, jitter = () => 0 } = {}) {
  const f = forward.clone().normalize();
  const n = palm.clone().addScaledVector(f, -palm.dot(f)).normalize();
  const s = new Vector3().crossVectors(n, f).normalize();
  const sign = side === 'right' ? 1 : -1;
  const joints = {};
  const set = (name, p) => {
    joints[name] = { visible: true, position: p.clone().add(new Vector3(jitter(), jitter(), jitter())) };
  };
  set('wrist', knuckle.clone().addScaledVector(f, -0.09).addScaledVector(s, sign * 0.03));
  set('index-finger-phalanx-proximal', knuckle);
  set('pinky-finger-phalanx-proximal', knuckle.clone().addScaledVector(s, sign * 0.06).addScaledVector(f, -0.01));
  set('thumb-phalanx-proximal', knuckle.clone().addScaledVector(s, -sign * 0.03).addScaledVector(f, -0.04).addScaledVector(n, 0.02));
  const bend = curl * Math.PI / 2;
  const along = f.clone().multiplyScalar(Math.cos(bend)).addScaledVector(n, Math.sin(bend));
  const tip = knuckle.clone().addScaledVector(along, 0.09);
  set('index-finger-tip', tip);
  set('thumb-tip', tip.clone().addScaledVector(s, -sign * gap));
  return { visible: true, joints };
}

const update = (pointer, h, { side = 'right', eyes = EYES, q = AHEAD } = {}) => pointer.update(DT, h, side, eyes, q);
function settle(pointer, h, frames = HZ, options) {
  for (let i = 0; i < frames; i++) update(pointer, h, options);
  return pointer.direction.clone();
}
/** A head turned by `q` around a neck pivot that stays put, as a real head turns. */
const NECK = new Vector3(0, 1.6 - 0.075, 0.0805);
const head = (q) => ({ q, eyes: new Vector3(0, 0.075, -0.0805).applyQuaternion(q).add(NECK) });
/** Where the ray should point: from the shoulder through the pinch base. */
const expected = (pointer) => pointer.origin.clone().sub(pointer.shoulder).normalize();

test('the ray runs from the shoulder through a point between the index knuckle and the thumb base', () => {
  for (const side of ['right', 'left']) {
    const pointer = new HandPointer();
    const knuckle = KNUCKLE.clone().setX(side === 'right' ? 0.2 : -0.2);
    const direction = settle(pointer, hand({ side, knuckle }), HZ, { side });
    assert.ok(pointer.pointing);
    assert.ok(Math.sign(pointer.shoulder.x) === (side === 'right' ? 1 : -1) && pointer.shoulder.y < 1.4 && pointer.shoulder.y > 1.3);
    assert.ok(deg(direction, expected(pointer)) < 0.1);
    assert.ok(pointer.origin.distanceTo(knuckle) > 0.01 && pointer.origin.distanceTo(knuckle) < 0.03);
    assert.ok(direction.z < -0.85, 'points ahead');
  }
});

test('a raised hand with the fingers up still points ahead, not out of the palm', () => {
  const pointer = new HandPointer();
  const direction = settle(pointer, hand({ knuckle: new Vector3(0.2, 1.72, -0.38), forward: UP, palm: new Vector3(0, 0, -1) }));
  assert.ok(pointer.pointing, 'the palm faces away');
  assert.ok(direction.z < -0.7 && direction.y < 0.7, direction.toArray().join());
});

test('looking down at a panel barely moves the shoulder or the ray', () => {
  const pointer = new HandPointer();
  const level = settle(pointer, hand());
  const shoulder = pointer.shoulder.clone();
  // Tipping the head 45° down moves the eyes forward and down around the neck.
  const down = settle(pointer, hand(), HZ, head(turn(0, -45)));
  assert.ok(pointer.shoulder.distanceTo(shoulder) < 0.005, pointer.shoulder.distanceTo(shoulder));
  assert.ok(deg(level, down) < 0.5);
});

test('turning the palm toward the eyes hides the ray, turning it back shows it', () => {
  const pointer = new HandPointer();
  settle(pointer, hand());
  assert.ok(pointer.pointing);
  const towardEyes = EYES.clone().sub(KNUCKLE).normalize();
  settle(pointer, hand({ forward: UP, palm: towardEyes }), 4);
  assert.equal(pointer.pointing, false);
  assert.ok(pointer.valid, 'still tracked');
  // Halfway back is not enough to flicker it on again.
  const sideways = new Vector3(-1, 0, 0);
  settle(pointer, hand({ forward: UP, palm: towardEyes.clone().add(sideways.clone().multiplyScalar(0.9)) }), 4);
  assert.equal(pointer.pointing, false);
  settle(pointer, hand(), 4);
  assert.ok(pointer.pointing);
});

test('curling the index finger into a pinch does not turn the ray', () => {
  const pointer = new HandPointer();
  const before = settle(pointer, hand());
  // Slowly enough that the pinch lock is not what keeps it still.
  for (let curl = 0; curl <= 0.6; curl += 0.005) update(pointer, hand({ curl }));
  assert.equal(pointer.locked, false);
  assert.ok(deg(before, pointer.direction) < 0.2, deg(before, pointer.direction));
});

test('a quick pinch keeps the direction from before the fingers closed, even if the hand twitches', () => {
  const pointer = new HandPointer();
  const before = settle(pointer, hand());
  // 120 ms to close, while the hand dips 2 cm.
  const frames = Math.round(0.12 * HZ);
  for (let i = 1; i <= frames; i++) {
    const t = i / frames;
    update(pointer, hand({ knuckle: KNUCKLE.clone().add(new Vector3(0, -0.02 * t, 0)), gap: 0.08 * (1 - t) + 0.01 * t, curl: 0.3 * t }));
  }
  assert.ok(pointer.locked, 'locked before the runtime reports the pinch');
  pointer.hold();
  const drifted = KNUCKLE.clone().add(new Vector3(0.01, -0.03, 0));
  for (let i = 0; i < HZ / 2; i++) update(pointer, hand({ knuckle: drifted, gap: 0.01, curl: 0.3 }));
  assert.ok(deg(before, pointer.direction) < 0.3, deg(before, pointer.direction));
  pointer.release();
  const after = settle(pointer, hand({ knuckle: drifted }));
  assert.ok(deg(after, expected(pointer)) < 0.5 && deg(before, after) > 2, 'follows the hand again after the pinch');
});

test('a slow pinch still selects where the hand aimed when the fingers were open', () => {
  const pointer = new HandPointer();
  const before = settle(pointer, hand({ gap: 0.03 }));
  // 4 cm/s is below the lock speed. The hand sinks 1.5 cm on the way.
  const frames = Math.round(0.25 * HZ);
  for (let i = 1; i <= frames; i++) {
    const t = i / frames;
    update(pointer, hand({ knuckle: KNUCKLE.clone().add(new Vector3(0, -0.015 * t, 0)), gap: 0.03 - 0.01 * t }));
  }
  assert.equal(pointer.locked, false);
  const drifted = pointer.direction.clone();
  pointer.hold();
  assert.ok(deg(before, pointer.direction) < deg(before, drifted) / 2, `${deg(before, pointer.direction)} vs ${deg(before, drifted)}`);
});

test('resting the thumb near the index does not freeze the ray', () => {
  const pointer = new HandPointer();
  settle(pointer, hand({ gap: 0.025 }));
  let previous = pointer.direction.clone(), moved = 0;
  for (let i = 0; i < HZ; i++) {
    update(pointer, hand({ knuckle: new Vector3(0.2 - 0.3 * i / HZ, 1.3, -0.45), gap: 0.025 + 0.002 * Math.sin(i) }));
    assert.equal(pointer.locked, false);
    moved += deg(previous, pointer.direction);
    previous = pointer.direction.clone();
  }
  assert.ok(moved > 20, moved);
});

test('a thumb that stops short of a pinch hands control back to the hand', () => {
  const pointer = new HandPointer();
  settle(pointer, hand());
  for (let i = 1; i <= 6; i++) update(pointer, hand({ gap: 0.08 - 0.008 * i }));
  assert.ok(pointer.locked);
  for (let i = 0; i < HZ / 2; i++) update(pointer, hand({ gap: 0.032 }));
  assert.equal(pointer.locked, false);
});

test('a pinch right after aiming somewhere else does not reach back to the old target', () => {
  const pointer = new HandPointer();
  settle(pointer, hand({ knuckle: new Vector3(-0.1, 1.3, -0.45), gap: 0.12 }));
  // Swing across while the thumb relaxes, then pinch where the hand ended up.
  for (let i = 1; i <= 8; i++) update(pointer, hand({ knuckle: new Vector3(-0.1 + 0.3 * i / 8, 1.3, -0.45), gap: 0.12 - 0.05 * i / 8 }));
  settle(pointer, hand({ gap: 0.07 }), 6);
  pointer.hold();
  assert.ok(deg(expected(pointer), pointer.direction) < 2, deg(expected(pointer), pointer.direction));
});

test('sweeping the arm while the thumb drifts toward the index keeps the ray moving', () => {
  const pointer = new HandPointer();
  settle(pointer, hand({ knuckle: new Vector3(0.3, 1.3, -0.45) }));
  let frozen = 0;
  for (let i = 1; i <= HZ / 2; i++) {
    update(pointer, hand({ knuckle: new Vector3(0.3 - 0.6 * i / HZ, 1.3, -0.45), gap: Math.max(0.035, 0.08 - 0.3 * i / HZ) }));
    if (deg(expected(pointer), pointer.direction) > 10) frozen++;
  }
  assert.equal(frozen, 0);
});

test('glancing aside does not swing the ray, turning around does', () => {
  const pointer = new HandPointer();
  const before = settle(pointer, hand());
  settle(pointer, hand(), HZ, head(turn(20)));
  assert.ok(deg(before, pointer.direction) < 0.01, deg(before, pointer.direction));
  settle(pointer, hand(), HZ * 2, head(turn(90)));
  assert.ok(deg(before, pointer.direction) > 5);
});

test('tracking noise is smoothed at rest without lagging a fast sweep', () => {
  const pointer = new HandPointer();
  const target = settle(pointer, hand());
  let random = 7;
  const jitter = () => ((random = (random * 16807) % 2147483647) / 2147483647 - 0.5) * 0.004;
  let worst = 0, rawWorst = 0;
  for (let i = 0; i < HZ * 2; i++) {
    update(pointer, hand({ jitter }));
    worst = Math.max(worst, deg(target, pointer.direction));
    rawWorst = Math.max(rawWorst, deg(target, expected(pointer)));
  }
  assert.ok(worst < rawWorst / 2, `jitter ${worst}° from ${rawWorst}°`);
  // About 60°/s.
  for (let i = 0; i < HZ / 2; i++) update(pointer, hand({ knuckle: new Vector3(0.2 - 0.9 * i / HZ, 1.3, -0.45) }));
  assert.ok(deg(expected(pointer), pointer.direction) < 3, `lag ${deg(expected(pointer), pointer.direction)}°`);
});

test('lost tracking invalidates the ray and a reset forgets the pinch', () => {
  const pointer = new HandPointer();
  settle(pointer, hand());
  pointer.hold();
  assert.equal(update(pointer, { visible: false, joints: {} }), false);
  assert.equal(pointer.valid, false);
  pointer.reset();
  assert.equal(pointer.locked, false);
  assert.ok(update(pointer, hand()));
});
