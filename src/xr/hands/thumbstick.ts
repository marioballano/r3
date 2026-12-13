import * as THREE from 'three';
import { indexPinch, swimGrip } from './grasp';

type ThumbGesture = 'tap' | 'jump' | 'left' | 'right';

/** Read the thumb against the side of the index finger in wrist space. */
export class Thumbstick {
  contact = false;
  readonly origin = new THREE.Vector3();
  readonly move = new THREE.Vector3();
  walking = false;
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

  /** Cast over the knuckles. Bending the pointing finger must not deflect the arc. */
  cast(hand: THREE.XRHandSpace, ray: THREE.Ray) {
    const wrist = hand.joints.wrist;
    const middle = hand.joints['middle-finger-phalanx-proximal'];
    const index = hand.joints['index-finger-phalanx-proximal'];
    if (!hand.visible || !wrist?.visible || !middle?.visible || !index?.visible) return false;
    ray.origin.copy(middle.position).lerp(index.position, 0.5);
    ray.direction.subVectors(ray.origin, wrist.position);
    if (ray.direction.lengthSq() < 0.035 ** 2) return false;
    ray.direction.normalize();
    ray.origin.addScaledVector(ray.direction, 0.05);
    return true;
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
    return distance <= (this.contact ? 0.044 : 0.031) && distance + 0.009 < tipDistance;
  }

  reset() {
    this.contact = this.walking = false;
    this.move.set(0, 0, 0);
    this.held = 0;
    this.swiped = false;
    this.deflection = 0;
  }

  get releaseJump() { return this.showPad && !this.walking && this.held >= 0.45; }
  get showPad() { return this.contact && !this.swiped && this.held >= 0.18; }

  /** After the initial swipe, keep turning only while the thumb stays pushed to one side. */
  get turn() {
    return this.swiped ? Math.sign(this.deflection) * THREE.MathUtils.smoothstep(Math.abs(this.deflection), 0.007, 0.025) : 0;
  }

  update(hand: THREE.XRHandSpace, headRight: THREE.Vector3, dt: number, aiming = false): ThumbGesture | undefined {
    const joints = hand.joints;
    const thumb = joints['thumb-tip']!, index = joints['index-finger-tip']!, wrist = joints.wrist!;
    // Closing a fist, losing tracking or rolling onto the tip cancels a tap.
    if (!this.available(hand)) {
      this.reset();
      return;
    }
    if (!this.onSide(hand)) {
      const released = this.contact && !this.swiped && !this.walking && this.held >= 0.025 &&
        thumb.position.distanceToSquared(index.position) > 0.035 ** 2;
      const gesture = this.releaseJump || aiming ? 'jump' : 'tap';
      this.reset();
      return released ? gesture : undefined;
    }

    this.inverseWrist.copy(wrist.quaternion).invert();
    const travel = this.travel.subVectors(thumb.position, wrist.position).applyQuaternion(this.inverseWrist);
    if (!this.contact) {
      this.contact = true;
      this.origin.copy(wrist.position);
      this.start.copy(travel);
      this.right.copy(headRight).applyQuaternion(this.inverseWrist);
    }
    this.held += dt;
    travel.sub(this.start);
    const horizontal = this.deflection = travel.dot(this.right);
    // A held side contact makes the wrist a spring-centred stick. Lock the first
    // deliberate action through release so steering cannot also cast a teleport.
    if (this.showPad && !aiming) {
      this.move.subVectors(wrist.position, this.origin).setY(0);
      const distance = this.move.length();
      if (distance > 0.028) this.walking = true;
      this.move.setLength(this.walking ? THREE.MathUtils.smoothstep(distance, 0.021, 0.11) : 0);
    }
    if (!aiming && !this.walking && !this.swiped && Math.abs(horizontal) >= 0.013 && horizontal * horizontal > travel.lengthSq() * 0.45) {
      this.swiped = true;
      this.move.set(0, 0, 0);
      return horizontal < 0 ? 'left' : 'right';
    }
  }
}

/** In tracking space so the centre stays where contact started while the scene moves. */
export class ThumbPad extends THREE.Group {
  private readonly puck = new THREE.Mesh(new THREE.CircleGeometry(0.009, 20),
    new THREE.MeshBasicMaterial({ color: 0xff70de, side: THREE.DoubleSide, depthTest: false, toneMapped: false, transparent: true }));

  constructor() {
    super();
    this.name = 'xr-thumb-pad';
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.051, 0.054, 48),
      new THREE.MeshBasicMaterial({ color: 0x7afff4, side: THREE.DoubleSide, depthTest: false, toneMapped: false, transparent: true, opacity: 0.8 }));
    ring.rotation.x = this.puck.rotation.x = -Math.PI / 2;
    ring.renderOrder = 1700;
    this.puck.renderOrder = 1701;
    this.add(ring, this.puck);
    this.visible = false;
  }

  update(stick: Thumbstick) {
    this.visible = stick.showPad;
    if (!this.visible) return;
    this.position.copy(stick.origin).y -= 0.065;
    this.puck.position.copy(stick.move).multiplyScalar(0.045);
  }
}
