import * as THREE from 'three';

export interface TouchSurface {
  key: object;
  point: THREE.Vector3;
  normal: THREE.Vector3;
  use?(): void;
}

/** Closest face for an interior fingertip, or closest surface for an exterior fingertip. */
export function boxTouch(point: THREE.Vector3, radius: number, min: THREE.Vector3, max: THREE.Vector3, inside = false) {
  const at = point.clone().clamp(min, max);
  const normal = point.clone().sub(at);
  if (normal.lengthSq() > radius * radius) return null;
  if (normal.lengthSq() > 0) return { point: at, normal: normal.normalize().multiplyScalar(inside ? -1 : 1) };
  let distance = Infinity;
  for (let axis = 0; axis < 3; axis++) {
    const value = point.getComponent(axis);
    const low = value - min.getComponent(axis);
    const high = max.getComponent(axis) - value;
    const nearest = Math.min(low, high);
    if (nearest >= distance) continue;
    distance = nearest;
    const sign = low < high ? -1 : 1;
    at.copy(point).setComponent(axis, value + sign * nearest);
    normal.set(0, 0, 0).setComponent(axis, inside ? -sign : sign);
  }
  return distance <= radius ? { point: at, normal } : null;
}
