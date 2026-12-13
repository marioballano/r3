import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { streetExitPath, streetPath } from '../src/scene/streetpath.ts';

test('street shortcut rounds the pillar and lines up with the arch from both sides of the room', () => {
  const pillar = new Vector3(8, 0, -6.3);
  const door = new Vector3(8, 1.55, 0);
  const landing = new Vector3(8, 1.55, 3.4);
  for (const [x, z] of [[0, -12], [-0.95, -6.3], [3, -0.3], [-3, -0.3], [0.2, -0.07]]) {
    const start = new Vector3(8 + x, 1.6, z);
    const path = streetExitPath(start, door, landing, pillar);
    let eye = path.getPoint(0);
    assert.ok(eye.distanceTo(start) < 1e-6);
    for (let i = 1; i <= 500; i++) {
      const previous = eye;
      eye = path.getPoint(i / 500);
      assert.ok(eye.distanceTo(previous) < 0.05);
      assert.ok(Math.hypot(eye.x - pillar.x, eye.z - pillar.z) >= 0.92);
      if (Math.abs(eye.z) < 0.25) assert.ok(Math.abs(eye.x - door.x) < 0.36);
    }
    assert.ok(eye.distanceTo(landing) < 1e-6);
  }
});

const end = new Vector3(11, 1.55, 3.4);
const spacing = 7 / 11;
const tower = { pos: new Vector3(11, 0, 11), height: 12, width: 4 };

test('a clear approach descends directly, ignoring unrelated tall buildings', () => {
  const start = new Vector3(7, 4, 5);
  const path = streetPath(start, end, [{ ...tower, height: 800, pos: new Vector3(88, 0, 0) }], spacing);
  const p = new Vector3();
  assert.equal(path(0, p), spacing);
  assert.deepEqual(p, start);
  path(0.5, p);
  assert.ok(p.distanceTo(start.clone().lerp(end, 0.5)) < 1e-8);
  assert.equal(path(1, p), 1);
  assert.ok(p.distanceTo(end) < 1e-8);
});

test('street approach clears moving roofs with no extra climb from above', () => {
  for (const height of [2, 80]) {
    const start = new Vector3(7, height, 23);
    const path = streetPath(start, end, [tower], spacing);
    const p = new Vector3();
    let previous = start;
    for (let i = 0; i <= 1000; i++) {
      const scale = path(i / 1000, p);
      assert.ok(p.distanceTo(previous) < 0.2);
      if (height > tower.height) assert.ok(p.y <= previous.y + 1e-8);
      if (Math.abs(p.z - tower.pos.z * scale) < tower.width / 2 + 0.32) assert.ok(p.y >= tower.height + 0.49);
      previous = p.clone();
    }
    assert.ok(p.distanceTo(end) < 1e-8);
  }
});
