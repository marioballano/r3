import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { streetPath } from '../src/scene/streetpath.ts';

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
