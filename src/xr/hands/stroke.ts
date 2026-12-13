import { MathUtils } from 'three';

// On foot a 20 cm pull covers about a metre, whether the hands alternate or move together.
export const STROKE_SPEED = 0.9;
export const WALK_DRAG_GAIN = 5;
export const WALK_HAND_SPEED = STROKE_SPEED * WALK_DRAG_GAIN;

/** Match travel to wrist displacement through the usual range of stroke speeds.
 * Ease in above tracking noise and limit how fast a sudden pull can move the viewer. */
export function strokePower(speed: number) {
  const magnitude = Math.abs(speed);
  return MathUtils.clamp(speed / STROKE_SPEED, -1, 1) * MathUtils.smoothstep(magnitude, 0.105, 0.2);
}
