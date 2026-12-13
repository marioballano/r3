import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guideOpening, archHalfWidthAt, STREET_ARCH } from '../src/scene/doorway.ts';

test('a forward step at either jamb slides into the open space without snapping', () => {
  for (const width of [0.9, archHalfWidthAt(1.7, STREET_ARCH.halfWidth, STREET_ARCH.height)]) {
    for (const side of [-1, 1]) {
      let x = side * (width + 0.06);
      for (let i = 0; i < 30; i++) {
        const step = guideOpening(x, 0.025, width, 0.32);
        assert.ok(Math.abs(step.across - x) <= 0.02001);
        x = step.across;
        if (step.clear) break;
      }
      assert.ok(Math.abs(x) <= width - 0.32 + 1e-5);
    }
  }
});

test('walls stay solid, backing away is free and the jamb limits sideways motion', () => {
  assert.deepEqual(guideOpening(1.1, 0.1, 0.9, 0.32), { across: 1.1, clear: false });
  assert.deepEqual(guideOpening(0.7, -0.1, 0.9, 0.32), { across: 0.7, clear: false });
  assert.equal(guideOpening(0, 0.1, 0, 0.32).clear, false);
  assert.ok(Math.abs(guideOpening(0.48, 0, 0.67, 0.32, true).across - 0.35) < 1e-5);
});
