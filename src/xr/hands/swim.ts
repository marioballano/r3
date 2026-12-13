import * as THREE from 'three';

const MAX_HAND_SPEED = 4;
const DEADZONE = 0.075;
const FULL_STROKE_SPEED = 1.15;
const TURN_DEADZONE = 0.18;
const FULL_TURN_SPEED = 2.2;
const MIN_HAND_SPAN = 0.18;

/** Push through the water with both wrists. Rotate their shared axis to steer. */
export class Swim {
  readonly velocity = new THREE.Vector3();
  turn = 0;
  private readonly lastLeft = new THREE.Vector3();
  private readonly lastRight = new THREE.Vector3();
  private readonly leftDelta = new THREE.Vector3();
  private readonly rightDelta = new THREE.Vector3();
  private readonly previousSpan = new THREE.Vector3();
  private readonly span = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private mode: 'grip' | 'open' | null = null;
  active = false;

  reset() {
    this.active = false;
    this.mode = null;
    this.turn = 0;
    this.velocity.set(0, 0, 0);
  }

  update(dt: number, left: THREE.Vector3 | undefined, right: THREE.Vector3 | undefined,
    planar: boolean, strokeDirection?: THREE.Vector3): THREE.Vector3 {
    this.velocity.set(0, 0, 0);
    if (!left || !right || dt <= 0) {
      this.reset();
      return this.velocity;
    }

    this.leftDelta.subVectors(this.lastLeft, left);
    this.rightDelta.subVectors(this.lastRight, right);
    this.previousSpan.subVectors(this.lastRight, this.lastLeft).setY(0);
    this.span.subVectors(right, left).setY(0);
    this.lastLeft.copy(left);
    this.lastRight.copy(right);
    const mode = strokeDirection ? 'open' : 'grip';
    const continuous = mode === this.mode;
    this.mode = mode;
    this.active = mode === 'grip';
    const maxDeltaSq = Math.max(0.09, MAX_HAND_SPEED * dt) ** 2;
    if (!continuous || this.leftDelta.lengthSq() > maxDeltaSq || this.rightDelta.lengthSq() > maxDeltaSq) {
      this.turn = 0;
      return this.velocity;
    }

    if (strokeDirection) {
      this.turn = 0;
      this.forward.copy(strokeDirection).setY(0).normalize();
      const left = this.leftDelta.dot(this.forward) / dt;
      const right = this.rightDelta.dot(this.forward) / dt;
      // Only the pull propels you. Let the hands sweep out and return forward freely.
      if (Math.min(left, right) < 0.045) return this.velocity;
      const power = THREE.MathUtils.clamp(((left + right) * 0.5 - 0.11) / 0.78, 0, 1);
      this.active = power > 0;
      this.velocity.copy(planar ? this.forward : strokeDirection).multiplyScalar(power);
      return this.velocity;
    }

    let targetTurn = 0;
    if (Math.min(this.span.lengthSq(), this.previousSpan.lengthSq()) >= MIN_HAND_SPAN ** 2) {
      const cross = this.previousSpan.z * this.span.x - this.previousSpan.x * this.span.z;
      const yawSpeed = Math.atan2(cross, this.previousSpan.dot(this.span)) / dt;
      const power = THREE.MathUtils.clamp((Math.abs(yawSpeed) - TURN_DEADZONE) / (FULL_TURN_SPEED - TURN_DEADZONE), 0, 1);
      targetTurn = Math.sign(yawSpeed) * power;
    }
    this.turn = THREE.MathUtils.lerp(this.turn, targetTurn, 1 - Math.exp(-dt * 18));

    if (planar) this.leftDelta.y = this.rightDelta.y = 0;
    this.velocity.addVectors(this.leftDelta, this.rightDelta).normalize();
    // Let one arm lead slightly. A deliberate opposed stroke can turn without propelling the rig.
    const leftSpeed = this.leftDelta.dot(this.velocity) / dt;
    const rightSpeed = this.rightDelta.dot(this.velocity) / dt;
    const sharedSpeed = Math.min(leftSpeed, rightSpeed) < -DEADZONE ? 0 : (leftSpeed + rightSpeed) * 0.5;
    const power = THREE.MathUtils.clamp((sharedSpeed - DEADZONE) / (FULL_STROKE_SPEED - DEADZONE), 0, 1);
    return this.velocity.multiplyScalar(power);
  }
}
