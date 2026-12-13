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

/** Slide a shoulder brushing the trim into the opening, proportional to forward travel.
 * Once the viewer straddles the wall, a sideways step slides along the jamb. */
export function guideOpening(across: number, advance: number, width: number, radius: number, straddling = false) {
  if (width <= 0) return { across, clear: false };
  const limit = Math.max(0.06, width - radius);
  const offset = Math.abs(across);
  if (straddling) return { across: THREE.MathUtils.clamp(across, -limit, limit), clear: true };
  if (offset > width + 0.12) return { across, clear: false };
  const slide = Math.min(Math.max(0, offset - limit * 0.5), Math.max(0, advance) * 0.8);
  return { across: across - Math.sign(across) * slide, clear: offset - slide <= limit + 1e-5 };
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
