import { CurvePath, LineCurve3, MathUtils, QuadraticBezierCurve3, Vector3 } from 'three';
import type { Tower } from './city';

/** The Street shortcut leaves the entry room through the same arch as a walking user. */
export function streetExitPath(start: Vector3, door: Vector3, end: Vector3, pillar?: Vector3) {
  const corners: Vector3[] = [];
  if (pillar && start.z < pillar.z + 1.4) {
    const side = pillar.x + (start.x < pillar.x ? -1.4 : 1.4);
    corners.push(new Vector3(side, door.y, Math.max(start.z, pillar.z - 1.4)));
    corners.push(new Vector3(side, door.y, pillar.z + 1.4));
  }
  // Align before the jamb, unless already standing in the opening.
  if (start.z < door.z - 0.9 || Math.abs(start.x - door.x) > 0.36 || Math.abs(start.y - door.y) > 0.3)
    corners.push(door.clone().setZ(door.z - 0.9));
  const path = new CurvePath<Vector3>();
  let from = start;
  for (const [i, corner] of corners.entries()) {
    const next = corners[i + 1] ?? end;
    const radius = Math.min(0.55, from.distanceTo(corner) / 2, next.distanceTo(corner) / 2);
    if (!radius) continue;
    const before = corner.clone().add(from.clone().sub(corner).setLength(radius));
    const after = corner.clone().add(next.clone().sub(corner).setLength(radius));
    path.add(new LineCurve3(from, before));
    path.add(new QuadraticBezierCurve3(before, corner, after));
    from = after;
  }
  path.add(new LineCurve3(from, end));
  return path;
}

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
