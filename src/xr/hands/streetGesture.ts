import * as THREE from 'three';

function openHand(hand: THREE.XRHandSpace): THREE.Vector3 | undefined {
  const { wrist, 'index-finger-tip': index, 'middle-finger-tip': middle, 'ring-finger-tip': ring,
    'middle-finger-phalanx-proximal': base } = hand.joints;
  if (!hand.visible || !wrist?.visible || !base?.visible || !index?.visible || !middle?.visible || !ring?.visible) return;
  const radius = wrist.position.distanceTo(base.position);
  if (radius < 0.04 || [index, middle, ring].some(joint => joint.position.distanceTo(wrist.position) < 1.65 * radius)) return;
  return wrist.position;
}

/** Lower two open hands together from a brief hold in front of the chest. */
export class StreetGesture {
  private readonly forward = new THREE.Vector3();
  private readonly offset = new THREE.Vector3();
  private hold = 0;
  private time = 0;
  private startLeft = 0;
  private startRight = 0;

  reset() {
    this.hold = this.time = 0;
  }

  update(dt: number, left: THREE.XRHandSpace | undefined, right: THREE.XRHandSpace | undefined,
    eye: THREE.Vector3, head: THREE.Quaternion): boolean {
    const l = left && openHand(left);
    const r = right && openHand(right);
    this.forward.set(0, 0, -1).applyQuaternion(head).setY(0).normalize();
    const inFront = (p: THREE.Vector3) => this.offset.subVectors(p, eye).dot(this.forward) > 0.23;
    if (!l || !r || l.distanceToSquared(r) < 0.065 || !inFront(l) || !inFront(r) || Math.abs(l.y - r.y) > 0.15) {
      this.reset();
      return false;
    }

    const ly = l.y - eye.y;
    const ry = r.y - eye.y;
    if (this.hold < 0.32) {
      if (Math.max(ly, ry) > -0.07 || Math.min(ly, ry) < -0.46) this.reset();
      else {
        this.hold += dt;
        this.startLeft = ly;
        this.startRight = ry;
      }
      return false;
    }
    this.time += dt;
    const lowered = this.startLeft - ly >= 0.16 && this.startRight - ry >= 0.16;
    if (lowered || this.time > 0.85) this.reset();
    return lowered;
  }
}
