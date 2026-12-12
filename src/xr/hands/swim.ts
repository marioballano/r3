import * as THREE from 'three';

const MAX_DELTA = 0.13;
const DEADZONE = 0.13;
const FULL_STROKE_SPEED = 1.15;
const TURN_DEADZONE = 0.22;

/** A paired pull through reference space. Forward reach recovers the stroke. */
export class Swim {
  readonly velocity = new THREE.Vector3();
  turn = 0;
  private readonly lastLeft = new THREE.Vector3();
  private readonly lastRight = new THREE.Vector3();
  private readonly leftDelta = new THREE.Vector3();
  private readonly rightDelta = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  active = false;

  reset() {
    this.active = false;
    this.turn = 0;
    this.velocity.set(0, 0, 0);
  }

  update(dt: number, left: THREE.Vector3 | undefined, right: THREE.Vector3 | undefined,
    head: THREE.Quaternion, planar: boolean): THREE.Vector3 {
    this.velocity.set(0, 0, 0);
    if (!left || !right || dt <= 0) {
      this.reset();
      return this.velocity;
    }

    this.leftDelta.subVectors(this.lastLeft, left);
    this.rightDelta.subVectors(this.lastRight, right);
    this.lastLeft.copy(left);
    this.lastRight.copy(right);
    const wasActive = this.active;
    this.active = true;
    if (!wasActive || dt > 0.08 || this.leftDelta.lengthSq() > MAX_DELTA ** 2 || this.rightDelta.lengthSq() > MAX_DELTA ** 2) {
      this.turn = 0;
      return this.velocity;
    }

    this.forward.set(0, 0, -1).applyQuaternion(head);
    if (planar) {
      this.forward.setY(0).normalize();
      this.leftDelta.y = this.rightDelta.y = 0;
    }
    const l = this.leftDelta.dot(this.forward) / dt;
    const r = this.rightDelta.dot(this.forward) / dt;
    // Alternate arms to pivot. A paired pull turns only when the wrists move in opposite directions.
    const opposed = l * r < 0 ? Math.min(Math.abs(l), Math.abs(r)) : 0;
    const yaw = Math.sign(l - r) * THREE.MathUtils.clamp((opposed - TURN_DEADZONE) / (FULL_STROKE_SPEED - TURN_DEADZONE), 0, 1);
    this.turn = THREE.MathUtils.lerp(this.turn, yaw, 1 - Math.exp(-dt * 18));
    const strength = (l + r) * 0.5;
    if (Math.min(l, r) < -0.07 || strength <= DEADZONE) return this.velocity;

    const power = THREE.MathUtils.clamp((strength - DEADZONE) / (FULL_STROKE_SPEED - DEADZONE), 0, 1);
    this.velocity.addVectors(this.leftDelta, this.rightDelta).multiplyScalar(0.5 / dt);
    this.velocity.lerp(this.forward.multiplyScalar(strength), 0.35).setLength(power);
    return this.velocity;
  }
}
