import * as THREE from 'three';
import { STROKE_SPEED, walkTurn } from './stroke';

const UP = new THREE.Vector3(0, 1, 0);
const MIN_SPAN = 0.12;
const TURN_RATE = THREE.MathUtils.degToRad(50);
const PAN_RATE = 0.75;
const ZOOM_RATE = 1.1;

/** Independent changes since the last frame. Track the hands in metres, never in the moving rig. */
export class SceneGesture {
  readonly pan = new THREE.Vector3();
  ratio = 1;
  turn = 0;
  private readonly midpoint = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  private readonly current = new THREE.Vector3();
  private readonly lastLeft = new THREE.Vector3();
  private readonly lastRight = new THREE.Vector3();
  private readonly lastHead = new THREE.Vector3();
  private readonly body = new THREE.Vector3();
  private logSpan = 0;
  private primed = false;

  // Freeze the horizontal axis when the pinch begins so a turn cannot steer its own input.
  constructor(private readonly walkingRight?: THREE.Vector3) {}

  update(left: THREE.Vector3, right: THREE.Vector3, dt: number, head?: THREE.Vector3) {
    this.pan.set(0, 0, 0);
    this.ratio = 1;
    this.turn = 0;
    // Measure both twist and spread in the same horizontal plane. Lifting
    // one hand during a pan shouldn't make the scene grow.
    const axis = this.current.subVectors(right, left).setY(0);
    const span = axis.length();
    // Nearly crossed or vertically stacked hands have no reliable yaw.
    if (span < MIN_SPAN || dt <= 0) {
      this.primed = false;
      return;
    }
    axis.normalize();
    const logSpan = Math.log(span);
    this.pan.addVectors(left, right).multiplyScalar(0.5);
    const limit = Math.max(0.055, 4 * dt);
    const jump = this.lastLeft.distanceToSquared(left) > limit ** 2 || this.lastRight.distanceToSquared(right) > limit ** 2;
    if (this.walkingRight && head) {
      // Physical steps with the hands held still relative to the head are already tracked by XR.
      const body = this.body.subVectors(head, this.lastHead);
      const distance = body.length();
      body.normalize();
      const shared = Math.min(distance, left.dot(body) - this.lastLeft.dot(body), right.dot(body) - this.lastRight.dot(body));
      this.midpoint.addScaledVector(body, Math.max(0, shared));
      this.lastHead.copy(head);
    }
    this.lastLeft.copy(left);
    this.lastRight.copy(right);
    if (!this.primed || dt > 0.1 || jump || this.axis.dot(axis) < 0.5) {
      this.midpoint.copy(this.pan);
      this.axis.copy(axis);
      this.logSpan = logSpan;
      this.primed = true;
      this.pan.set(0, 0, 0);
      return;
    }

    // Filter accumulated travel before limiting the output. Discard excess
    // speed so a fast flick can't queue motion after the hands have stopped.
    const blend = 1 - Math.exp(-dt * 30);
    const step = (delta: number, dead: number) => Math.sign(delta) * Math.max(0, Math.abs(delta) - dead) * blend;
    this.pan.sub(this.midpoint);
    const spread = step(logSpan - this.logSpan, 0.014 / span);
    this.logSpan += spread;
    // A 50% wider grip magnifies the target by about 50%.
    this.ratio = Math.exp(-THREE.MathUtils.clamp(spread, -ZOOM_RATE * dt, ZOOM_RATE * dt));
    const yaw = Math.atan2(this.axis.x * axis.z - this.axis.z * axis.x, this.axis.dot(axis));
    const turn = step(yaw, 0.045);
    this.axis.applyAxisAngle(UP, -turn);
    if (this.walkingRight) {
      // Separate dead bands keep leftover depth from a pull out of the next side sweep.
      const { x, z } = this.walkingRight;
      const side = step(this.pan.dot(this.walkingRight), 0.006);
      const depth = step(this.pan.z * x - this.pan.x * z, 0.006);
      this.pan.set(-z * depth, 0, x * depth);
      this.midpoint.add(this.pan).addScaledVector(this.walkingRight, side);
      if (Math.abs(side) > 2 * Math.abs(depth)) this.pan.set(0, 0, 0);
      this.pan.clampLength(0, STROKE_SPEED * dt);
      this.turn = walkTurn(Math.abs(side) > 0.5 * Math.abs(depth) ? side : 0, turn, dt);
      return;
    }
    this.pan.setLength(step(this.pan.length(), 0.006));
    this.midpoint.add(this.pan);
    this.pan.clampLength(0, PAN_RATE * dt);
    this.turn = THREE.MathUtils.clamp(turn, -TURN_RATE * dt, TURN_RATE * dt);
  }
}

/** World units per metre of hand movement. Near objects stay precise, distant ones keep up. */
export function panGain(distance: number, scale: number, tabletop: boolean) {
  if (tabletop) return scale;
  return THREE.MathUtils.clamp(distance / 0.75, scale, 80 * scale);
}

/** In life-size flight, slow down to walking pace at a facade and accelerate above the skyline. */
export function travelGain(clearance: number) {
  return 0.18 + 0.82 * THREE.MathUtils.smoothstep(clearance, 1, 15)
    + 1.5 * THREE.MathUtils.smoothstep(clearance, 20, 120);
}
