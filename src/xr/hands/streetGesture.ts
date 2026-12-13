import * as THREE from 'three';
import { openWrist } from './grasp';

/** Lower two open hands together from a brief hold in front of the chest. */
export class StreetGesture {
  private readonly forward = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  private hold = 0;
  private time = 0;
  private readonly startLeft = new THREE.Vector3();
  private readonly startRight = new THREE.Vector3();

  reset() {
    this.hold = this.time = 0;
  }

  update(dt: number, left: THREE.XRHandSpace | undefined, right: THREE.XRHandSpace | undefined,
    eye: THREE.Vector3, head: THREE.Quaternion): boolean {
    const l = left && openWrist(left);
    const r = right && openWrist(right);
    this.forward.set(0, 0, -1).applyQuaternion(head).setY(0).normalize();
    const inFront = (p: THREE.Vector3) => this.offset.subVectors(p, eye).dot(this.forward) > 0.23;
    if (!l || !r || l.distanceToSquared(r) < 0.065 || !inFront(l) || !inFront(r) || Math.abs(l.y - r.y) > 0.15) {
      this.reset();
      return false;
    }

    const ly = l.y - eye.y;
    const ry = r.y - eye.y;
    const leftDrop = this.startLeft.y - ly;
    const rightDrop = this.startRight.y - ry;
    const drift = Math.max(
      this.offset.subVectors(l, eye).sub(this.startLeft).setY(0).length(),
      this.offset.subVectors(r, eye).sub(this.startRight).setY(0).length(),
    );
    if (this.hold < 0.32) {
      if (Math.max(ly, ry) > -0.07 || Math.min(ly, ry) < -0.46) this.reset();
      else {
        // Reaching forward to recover a swim stroke is not a stationary hold.
        if (!this.hold || Math.max(drift, Math.abs(leftDrop), Math.abs(rightDrop)) > 0.045) {
          this.startLeft.subVectors(l, eye);
          this.startRight.subVectors(r, eye);
          this.hold = 0;
        }
        this.hold += dt;
      }
      return false;
    }
    this.time += dt;
    const lowered = drift < 0.115 && leftDrop >= 0.16 && rightDrop >= 0.16 && this.time <= 0.85;
    if (lowered || drift >= 0.115 || this.time > 0.85) this.reset();
    return lowered;
  }
}
