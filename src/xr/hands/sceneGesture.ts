import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const MIN_SPAN = 0.12;
const ZOOM_GAIN = 2.2;
const TURN_RATE = THREE.MathUtils.degToRad(75);

/** Independent changes since the last frame. Track the hands in metres, never in the moving rig. */
export class SceneGesture {
  readonly pan = new THREE.Vector3();
  ratio = 1;
  turn = 0;
  private readonly midpoint = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  private readonly current = new THREE.Vector3();
  private logSpan = 0;
  private primed = false;

  update(left: THREE.Vector3, right: THREE.Vector3, dt: number) {
    this.pan.set(0, 0, 0);
    this.ratio = 1;
    this.turn = 0;
    const axis = this.current.subVectors(right, left);
    const span = axis.length();
    // Nearly crossed or vertically stacked hands have no reliable yaw.
    if (axis.setY(0).length() < MIN_SPAN || dt <= 0) {
      this.primed = false;
      return;
    }
    axis.normalize();
    const logSpan = Math.log(span);
    const mid = this.pan.addVectors(left, right).multiplyScalar(0.5);
    if (!this.primed || this.midpoint.distanceTo(mid) > 0.2 || this.axis.dot(axis) < 0.5) {
      this.midpoint.copy(mid);
      this.axis.copy(axis);
      this.logSpan = logSpan;
      this.primed = true;
      this.pan.set(0, 0, 0);
      return;
    }

    // Apply dead bands to accumulated displacement, so slow deliberate motion still registers.
    const blend = 1 - Math.exp(-dt * 24);
    const step = (delta: number, dead: number, rate: number) =>
      Math.sign(delta) * Math.min(rate * dt, Math.max(0, Math.abs(delta) - dead) * blend);
    mid.sub(this.midpoint);
    this.pan.setLength(step(mid.length(), 0.004, 1.4));
    this.midpoint.add(this.pan);
    const spread = step(logSpan - this.logSpan, 0.006 / span, 1.1);
    this.logSpan += spread;
    this.ratio = Math.exp(-spread * ZOOM_GAIN);
    const yaw = Math.atan2(this.axis.x * axis.z - this.axis.z * axis.x, this.axis.dot(axis));
    this.turn = step(yaw, 0.045, TURN_RATE);
    this.axis.applyAxisAngle(UP, -this.turn);
  }
}

/** World units per metre of hand movement. Near objects stay precise, distant ones keep up. */
export function panGain(distance: number, scale: number, tabletop: boolean, walking: boolean) {
  if (walking) return 4;
  if (tabletop) return scale;
  return THREE.MathUtils.clamp(distance / 0.55, scale, 180 * scale);
}

/** In life-size flight, slow down to walking pace at a facade and accelerate above the skyline. */
export function travelGain(clearance: number) {
  return 0.18 + 0.82 * THREE.MathUtils.smoothstep(clearance, 1, 15)
    + 1.5 * THREE.MathUtils.smoothstep(clearance, 20, 120);
}
