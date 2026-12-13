// Run with node --import tsx --test scripts/xrgestures.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3, Quaternion } from 'three';
import { indexPinch, swimGrip } from '../src/xr/hands/grasp.ts';
import { Thumbstick } from '../src/xr/hands/thumbstick.ts';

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
