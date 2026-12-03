import * as THREE from 'three';

export interface DoorOpening {
  halfWidth: number;
  height: number;
  arched: boolean;
}

export const STREET_ARCH: DoorOpening = { halfWidth: 0.67, height: 2.08, arched: true };
const ARCH_SEGMENTS = 32;

export function archHalfWidthAt(y: number, halfWidth: number, height: number) {
  if (y < 0 || y >= height) return 0;
  const rise = Math.max(0, y - (height - halfWidth));
  return Math.sqrt(halfWidth * halfWidth - rise * rise);
}

export function doorFrameGeometry({ halfWidth, height, arched }: DoorOpening) {
  const spring = height - halfWidth;
  const outer = halfWidth + 0.08;
  // Cover the wall's cut edge so the inner faces cannot occupy the same plane.
  const inner = halfWidth - 0.025;
  const shape = new THREE.Shape();
  shape.moveTo(-outer, 0);
  if (arched) {
    shape.lineTo(-outer, spring);
    shape.absarc(0, spring, outer, Math.PI, 0, true);
  } else {
    shape.lineTo(-outer, height + 0.08);
    shape.lineTo(outer, height + 0.08);
  }
  shape.lineTo(outer, 0);
  shape.lineTo(inner, 0);
  if (arched) {
    shape.lineTo(inner, spring);
    shape.absarc(0, spring, inner, 0, Math.PI, false);
  } else {
    shape.lineTo(inner, height - 0.025);
    shape.lineTo(-inner, height - 0.025);
  }
  shape.lineTo(-inner, 0);
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, { depth: 0.12, bevelEnabled: false, curveSegments: ARCH_SEGMENTS }).translate(0, 0, -0.06);
}

export function wallAboveArch(halfWidth: number, height: number, wallHeight: number) {
  const spring = height - halfWidth;
  const shape = new THREE.Shape();
  shape.moveTo(-halfWidth, spring);
  shape.absarc(0, spring, halfWidth, Math.PI, 0, true);
  shape.lineTo(halfWidth, wallHeight);
  shape.lineTo(-halfWidth, wallHeight);
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, { depth: 0.18, bevelEnabled: false, curveSegments: ARCH_SEGMENTS }).translate(0, 0, -0.09);
}
