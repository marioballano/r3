import * as THREE from 'three';
import { indexPinch, swimGrip } from './grasp';

type ThumbGesture = 'tap' | 'left' | 'right';

/** Read the thumb against the side of the index finger in wrist space. */
export class Thumbstick {
  contact = false;
  private held = 0;
  private swiped = false;
  private deflection = 0;
  private readonly inverseWrist = new THREE.Quaternion();
  private readonly start = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly travel = new THREE.Vector3();
  private readonly segment = new THREE.Line3();
  private readonly closest = new THREE.Vector3();

  available(hand: THREE.XRHandSpace) {
    const j = hand.joints;
    return hand.visible && j.wrist?.visible && j['thumb-tip']?.visible && j['index-finger-tip']?.visible &&
      j['index-finger-phalanx-proximal']?.visible && j['index-finger-phalanx-distal']?.visible &&
      !indexPinch(hand) && !swimGrip(hand);
  }

  matches(hand: THREE.XRHandSpace) {
    if (!this.available(hand)) return false;
    return this.onSide(hand);
  }

  private onSide(hand: THREE.XRHandSpace) {
    const joints = hand.joints;
    const thumb = joints['thumb-tip']!, tip = joints['index-finger-tip']!;
    const base = joints['index-finger-phalanx-proximal']!;
    const end = joints['index-finger-phalanx-distal']!;
    const tipDistance = thumb.position.distanceTo(tip.position);
    if (tipDistance < (this.contact ? 0.028 : 0.035)) return false;
    // Include the bend of the index finger so a tap works with it straight or curved.
    const middle = joints['index-finger-phalanx-intermediate'];
    this.segment.set(base.position, middle?.visible ? middle.position : end.position);
    let distance = this.segment.closestPointToPoint(thumb.position, true, this.closest).distanceTo(thumb.position);
    if (middle?.visible) {
      this.segment.set(middle.position, end.position);
      distance = Math.min(distance, this.segment.closestPointToPoint(thumb.position, true, this.closest).distanceTo(thumb.position));
    }
    return distance <= (this.contact ? 0.038 : 0.025) && distance + 0.009 < tipDistance;
  }

  reset() {
    this.contact = false;
    this.held = 0;
    this.swiped = false;
    this.deflection = 0;
  }

  /** After the initial swipe, keep turning only while the thumb stays pushed to one side. */
  get turn() {
    return this.swiped ? Math.sign(this.deflection) * THREE.MathUtils.smoothstep(Math.abs(this.deflection), 0.007, 0.025) : 0;
  }

  update(hand: THREE.XRHandSpace, headRight: THREE.Vector3, dt: number): ThumbGesture | undefined {
    const joints = hand.joints;
    const thumb = joints['thumb-tip']!, index = joints['index-finger-tip']!, wrist = joints.wrist!;
    // Closing a fist, losing tracking or rolling onto the tip cancels a tap.
    if (!this.available(hand)) {
      this.reset();
      return;
    }
    if (!this.onSide(hand)) {
      const tap = this.contact && !this.swiped && this.held >= 0.025 && this.held <= 0.42 &&
        thumb.position.distanceToSquared(index.position) > 0.035 ** 2;
      this.reset();
      return tap ? 'tap' : undefined;
    }

    this.inverseWrist.copy(wrist.quaternion).invert();
    const travel = this.travel.subVectors(thumb.position, wrist.position).applyQuaternion(this.inverseWrist);
    if (!this.contact) {
      this.contact = true;
      this.start.copy(travel);
      this.right.copy(headRight).applyQuaternion(this.inverseWrist);
    }
    this.held += dt;
    travel.sub(this.start);
    const horizontal = this.deflection = travel.dot(this.right);
    if (!this.swiped && Math.abs(horizontal) >= 0.013 && horizontal * horizontal > travel.lengthSq() * 0.45) {
      this.swiped = true;
      return horizontal < 0 ? 'left' : 'right';
    }
  }
}
