import * as THREE from 'three';

const DEADZONE = 0.105;
const FULL_STROKE_SPEED = 1.15;
const MIN_HAND_SPAN = 0.18;

/** Velocities are measured in tracking space, before world scale or rig motion. */
export class Swim {
  readonly velocity = new THREE.Vector3();
  turn = 0;
  active = false;
  private readonly lastLeft = new THREE.Vector3();
  private readonly lastRight = new THREE.Vector3();
  private readonly lastHead = new THREE.Vector3();
  private readonly leftDelta = new THREE.Vector3();
  private readonly rightDelta = new THREE.Vector3();
  private readonly body = new THREE.Vector3();
  private readonly leftSpeed = new THREE.Vector3();
  private readonly rightSpeed = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  private mode: 'grip' | 'open' | null = null;
  private pull = 0;
  private leftPull = 0;
  private rightPull = 0;
  private leftRecent = 0;
  private rightRecent = 0;
  private crawl = 0;

  reset() {
    this.active = false;
    this.mode = null;
    this.turn = this.pull = this.crawl = 0;
    this.leftPull = this.rightPull = this.leftRecent = this.rightRecent = 0;
    this.leftSpeed.set(0, 0, 0);
    this.rightSpeed.set(0, 0, 0);
    this.velocity.set(0, 0, 0);
  }

  update(dt: number, left: THREE.Vector3 | undefined, right: THREE.Vector3 | undefined,
    planar: boolean, strokeDirection?: THREE.Vector3, head?: THREE.Vector3, walkHeading?: THREE.Vector3): THREE.Vector3 {
    this.velocity.set(0, 0, 0);
    if (!left || !right || dt <= 0) {
      this.reset();
      return this.velocity;
    }
    const a = this.leftDelta.subVectors(this.lastLeft, left);
    const b = this.rightDelta.subVectors(this.lastRight, right);
    this.lastLeft.copy(left);
    this.lastRight.copy(right);
    if (head) {
      this.body.subVectors(this.lastHead, head);
      this.lastHead.copy(head);
    }
    const mode = strokeDirection ? 'open' : 'grip';
    const limit = Math.max(0.055, 4 * dt);
    if (mode !== this.mode || dt > 0.1 || Math.max(a.lengthSq(), b.lengthSq()) > limit * limit) {
      this.reset();
      this.mode = mode;
      this.active = mode === 'grip';
      return this.velocity;
    }

    // Subtract only motion shared by both wrists and the headset. Looking or leaning
    // with still hands must not create a stroke in the opposite direction.
    if (head) {
      const distance = this.body.length();
      const direction = this.body.normalize();
      const common = Math.max(0, Math.min(distance, a.dot(direction), b.dot(direction)));
      a.addScaledVector(direction, -common);
      b.addScaledVector(direction, -common);
    }
    if (planar) a.y = b.y = 0;
    // Filter before applying thresholds so millimetres of tracking noise at 90 Hz
    // don't become full strokes. Dropping either hand clears the history immediately.
    const blend = 1 - Math.exp(-dt * 26);
    const l = this.leftSpeed.lerp(a.multiplyScalar(1 / dt), blend);
    const r = this.rightSpeed.lerp(b.multiplyScalar(1 / dt), blend);
    const direction = walkHeading ?? strokeDirection;
    if (direction) {
      const forward = this.axis.copy(direction).setY(0).normalize();
      const lp = l.dot(forward), rp = r.dot(forward);
      // A crawl can overlap the recovery arm or pause briefly between pulls.
      // Require evidence from both wrists so an isolated reach still does nothing.
      this.leftPull = lp > 0.11 ? this.leftPull + lp * dt : 0;
      this.rightPull = rp > 0.11 ? this.rightPull + rp * dt : 0;
      this.leftRecent = this.leftPull > 0.035 ? 0.65 : this.leftRecent - dt;
      this.rightRecent = this.rightPull > 0.035 ? 0.65 : this.rightRecent - dt;
      const alternating = (this.leftPull > 0.035 && (rp < -0.10 || this.rightRecent > 0)) ||
        (this.rightPull > 0.035 && (lp < -0.10 || this.leftRecent > 0));
      const paired = Math.min(lp, rp) > 0.045;
      if (alternating && !paired) this.crawl = 0.18;
      else this.crawl = Math.max(0, this.crawl - dt);
      const speed = paired ? (lp + rp) / 2 : Math.max(lp, rp);
      this.pull = paired && speed > 0.11 ? this.pull + speed * dt : 0;
      if (strokeDirection || (!paired && (this.crawl > 0 || lp * rp < -0.01))) {
        this.turn = 0;
        this.active = !strokeDirection || this.pull >= 0.022 || this.crawl > 0;
        if (!this.active || (!paired && !alternating)) return this.velocity;
        const power = THREE.MathUtils.clamp((speed - 0.11) / 0.78, 0, 1);
        return this.velocity.copy(planar || walkHeading ? forward : direction).multiplyScalar(power);
      }
    }

    // Steer only with opposing strokes, not when one arm leads a paired pull.
    const tangent = this.axis.set(right.z - left.z, 0, left.x - right.x);
    const span = tangent.length();
    tangent.normalize();
    const lt = l.dot(tangent), rt = r.dot(tangent);
    const yaw = span >= MIN_HAND_SPAN && lt * rt < 0 ? (lt - rt) / span : 0;
    this.turn = Math.sign(yaw) * THREE.MathUtils.clamp((Math.abs(yaw) - 0.32) / 1.88, 0, 1);
    this.velocity.addVectors(l, r).normalize();
    const lv = l.dot(this.velocity), rv = r.dot(this.velocity);
    const shared = Math.min(lv, rv) < 0.035 ? 0 : (lv + rv) / 2;
    const power = THREE.MathUtils.clamp((shared - DEADZONE) / (FULL_STROKE_SPEED - DEADZONE), 0, 1);
    return this.velocity.multiplyScalar(power);
  }
}
