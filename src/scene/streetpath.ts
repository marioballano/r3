import { MathUtils, Vector3 } from 'three';
import type { Tower } from './city';

/** The buildings expand from overview spacing while the eye moves to the street.
 * Intersect in each tower's moving frame. Only roofs on this route can delay descent. */
export function streetPath(start: Vector3, end: Vector3, towers: readonly Tower[], spacing: number) {
  let roof = end.y;
  for (const tower of towers) {
    const half = tower.width / 2 + 0.32;
    let first = 0, last = 1;
    for (const axis of ['x', 'z'] as const) {
      const a = start[axis] - tower.pos[axis] * spacing;
      const b = end[axis] - tower.pos[axis];
      if (Math.abs(b - a) < 1e-8) {
        if (Math.abs(a) > half) first = 2;
        continue;
      }
      const t0 = (-half - a) / (b - a), t1 = (half - a) / (b - a);
      first = Math.max(first, Math.min(t0, t1));
      last = Math.min(last, Math.max(t0, t1));
    }
    if (first <= last) roof = Math.max(roof, tower.height + 0.5);
  }
  // Start and finish with zero velocity. A clear route needs just one straight glide.
  const rise = roof > start.y && roof > end.y ? 0.26 : 0;
  const cross = roof > end.y ? 0.68 : 1;
  return (t: number, eye: Vector3) => {
    const travel = MathUtils.smoothstep(t, rise, cross);
    eye.lerpVectors(start, end, travel);
    if (t < rise) eye.y = MathUtils.lerp(start.y, roof, MathUtils.smoothstep(t, 0, rise));
    else if (cross < 1) {
      eye.y = MathUtils.lerp(Math.max(start.y, roof), roof, MathUtils.smoothstep(t, 0, 1))
        - (roof - end.y) * MathUtils.smoothstep(t, cross, 1);
    }
    return MathUtils.lerp(spacing, 1, travel);
  };
}
