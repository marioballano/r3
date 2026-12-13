import { MathUtils } from 'three';

/** Match travel to wrist displacement through the usual range of stroke speeds.
 * Ease in above tracking noise and limit how fast a sudden pull can move the viewer. */
export function strokePower(speed: number) {
  const magnitude = Math.abs(speed);
  return MathUtils.clamp(speed / 0.9, -1, 1) * MathUtils.smoothstep(magnitude, 0.105, 0.2);
}
