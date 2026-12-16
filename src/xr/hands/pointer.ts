import * as THREE from 'three';

// Head model: the eyes sit in front of and above the neck pivot, so looking down does not move it.
const EYE_TO_NECK = new THREE.Vector3(0, -0.075, 0.0805);
// The shoulders below the neck pivot, in torso-yaw space (metres, -Z forward).
const SHOULDER_DROP = 0.15;
const SHOULDER_WIDTH = 0.18;
// The torso does not follow small head turns.
const TORSO_DEADZONE = THREE.MathUtils.degToRad(25);
const TORSO_FOLLOW = 3;
// The laser starts between the index knuckle and the base of the thumb, which barely move in a pinch.
const THUMB_SHARE = 0.4;
const MIN_REACH = 0.1;
// Palm toward the eyes: hide the ray, with hysteresis so it does not flicker.
const PALM_HIDE = 0.5;
const PALM_SHOW = 0.25;
// One Euro filter on the direction: steady at rest, little lag in a fast sweep. Joint noise over the
// length of the arm turns the ray by up to about 0.3 rad/s; only motion beyond that opens the filter.
const MIN_CUTOFF = 0.8;
const BETA = 4;
const DERIVATIVE_CUTOFF = 1;
const NOISE_RATE = 0.3;
// Lock the direction as soon as the thumb and index start closing, not when the runtime reports the pinch.
const HISTORY = 0.3;
const SPEED_WINDOW = 0.05;
const ARM_GAP = 0.075;
const CLOSING_SPEED = 0.12;
const REOPEN = 0.006;
const STALL = 0.3;
// Tracking noise in the gap, and the least closing that counts as the start of a pinch.
const PEAK_TOLERANCE = 0.003;
const MIN_CLOSING = 0.01;
const MAX_DRIFT = THREE.MathUtils.degToRad(8);

interface Sample { t: number; gap: number; direction: THREE.Vector3 }

const lowPass = (dt: number, cutoff: number) => {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
};

const RAW = new THREE.Vector3();
const NECK = new THREE.Vector3();
const OFFSET = new THREE.Vector3();
const FORWARD = new THREE.Vector3();
const ACROSS = new THREE.Vector3();
const PALM = new THREE.Vector3();
const TO_EYES = new THREE.Vector3();
const YAW = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * A pointing ray for a tracked hand, after Meta's system pointer: it runs from an estimated shoulder
 * through a point between the index knuckle and the base of the thumb. Curling the finger into a
 * pinch does not move that point, so it does not move the ray. All positions are in the XR
 * reference space.
 */
export class HandPointer {
  readonly origin = new THREE.Vector3();
  readonly direction = new THREE.Vector3(0, 0, -1);
  readonly shoulder = new THREE.Vector3();
  /** The joints the ray needs are tracked. */
  valid = false;
  /** The palm faces the eyes, so the hand is not pointing. */
  palmFacing = false;
  /** The direction is held from just before the pinch started. */
  locked = false;
  /** The runtime reported a pinch: stay locked until it ends. */
  private held = false;
  private time = 0;
  private torsoYaw: number | null = null;
  private readonly filtered = new THREE.Vector3();
  private speed = 0;
  private started = false;
  private readonly lockDirection = new THREE.Vector3();
  private lockGap = 0;
  private closingAt = 0;
  private samples: Sample[] = [];
  private readonly spare: Sample[] = [];

  /** A visible ray: tracked, and held in a pointing pose. */
  get pointing() { return this.valid && !this.palmFacing; }

  update(dt: number, hand: THREE.XRHandSpace, side: 'left' | 'right', eyes: THREE.Vector3, headQ: THREE.Quaternion) {
    this.time += Math.max(0, dt);
    const j = hand.joints;
    const knuckle = j['index-finger-phalanx-proximal'];
    if (!hand.visible || !knuckle?.visible) {
      this.valid = false;
      return false;
    }
    const thumb = j['thumb-phalanx-proximal'];
    this.origin.copy(knuckle.position);
    if (thumb?.visible) this.origin.lerp(thumb.position, THUMB_SHARE);

    this.trackTorso(dt, headQ);
    NECK.copy(EYE_TO_NECK).applyQuaternion(headQ).add(eyes);
    YAW.setFromAxisAngle(UP, this.torsoYaw!);
    OFFSET.set(side === 'left' ? -SHOULDER_WIDTH : SHOULDER_WIDTH, -SHOULDER_DROP, 0).applyQuaternion(YAW);
    this.shoulder.copy(NECK).add(OFFSET);
    RAW.subVectors(this.origin, this.shoulder);
    const reach = RAW.length();
    if (reach < MIN_REACH) {
      this.valid = false;
      return false;
    }
    RAW.divideScalar(reach);
    this.filter(dt, RAW);
    this.palmFacing = this.facesEyes(hand, side, eyes);

    const thumbTip = j['thumb-tip'], tip = j['index-finger-tip'];
    const gap = thumbTip?.visible && tip?.visible ? thumbTip.position.distanceTo(tip.position) : NaN;
    this.record(gap);
    this.updateLock(gap);

    this.direction.copy(this.locked ? this.lockDirection : this.filtered);
    this.valid = true;
    return true;
  }

  /** The palm normal from the wrist and the index and little-finger knuckles, against the line to the eyes. */
  private facesEyes(hand: THREE.XRHandSpace, side: 'left' | 'right', eyes: THREE.Vector3) {
    const { wrist, 'index-finger-phalanx-proximal': index, 'pinky-finger-phalanx-proximal': pinky } = hand.joints;
    if (!wrist?.visible || !index?.visible || !pinky?.visible) return false;
    FORWARD.subVectors(index.position, wrist.position);
    ACROSS.subVectors(pinky.position, wrist.position);
    PALM.crossVectors(FORWARD, ACROSS);
    if (side === 'left') PALM.negate();
    if (PALM.lengthSq() < 1e-8) return this.palmFacing;
    TO_EYES.subVectors(eyes, wrist.position);
    const facing = PALM.normalize().dot(TO_EYES.normalize());
    return facing > (this.palmFacing ? PALM_SHOW : PALM_HIDE);
  }

  private trackTorso(dt: number, headQ: THREE.Quaternion) {
    FORWARD.set(0, 0, -1).applyQuaternion(headQ);
    // Looking straight up or down leaves no useful heading.
    if (FORWARD.x * FORWARD.x + FORWARD.z * FORWARD.z < 0.04) {
      this.torsoYaw ??= 0;
      return;
    }
    const yaw = Math.atan2(-FORWARD.x, -FORWARD.z);
    if (this.torsoYaw === null) {
      this.torsoYaw = yaw;
      return;
    }
    const delta = Math.atan2(Math.sin(yaw - this.torsoYaw), Math.cos(yaw - this.torsoYaw));
    const excess = Math.sign(delta) * Math.max(0, Math.abs(delta) - TORSO_DEADZONE);
    this.torsoYaw += excess * Math.min(1, dt * TORSO_FOLLOW);
  }

  /** The runtime started a pinch: keep the direction from before the fingers began to close. */
  hold() {
    this.held = true;
    if (this.locked || !this.samples.length) return;
    this.lockTo(this.openest());
    if (this.valid) this.direction.copy(this.lockDirection);
  }

  release() {
    this.held = false;
    this.locked = false;
    if (this.valid) this.direction.copy(this.filtered);
  }

  reset() {
    this.valid = this.locked = this.held = this.started = this.palmFacing = false;
    this.torsoYaw = null;
    this.speed = 0;
    this.spare.push(...this.samples);
    this.samples = [];
  }

  private filter(dt: number, raw: THREE.Vector3) {
    if (!this.started || dt <= 0) {
      if (!this.started) {
        this.filtered.copy(raw);
        this.started = true;
      }
      return;
    }
    // Measure motion against the filtered direction, as the One Euro filter does, and ignore the
    // part of it that tracking noise alone produces.
    const rate = raw.angleTo(this.filtered) / dt;
    this.speed += (rate - this.speed) * lowPass(dt, DERIVATIVE_CUTOFF);
    const motion = Math.max(0, this.speed - NOISE_RATE);
    this.filtered.lerp(raw, lowPass(dt, MIN_CUTOFF + BETA * motion)).normalize();
  }

  private record(gap: number) {
    const sample = this.spare.pop() ?? { t: 0, gap: 0, direction: new THREE.Vector3() };
    sample.t = this.time;
    sample.gap = gap;
    sample.direction.copy(this.filtered);
    this.samples.push(sample);
    while (this.samples.length > 1 && this.time - this.samples[0].t > HISTORY) this.spare.push(this.samples.shift()!);
  }

  private updateLock(gap: number) {
    if (this.held) return;
    if (!this.locked) {
      if (!(gap < ARM_GAP) || this.closingSpeed(gap) < CLOSING_SPEED) return;
      this.lockTo(this.openest());
      return;
    }
    if (gap < this.lockGap - REOPEN && this.closingSpeed(gap) > 0) this.closingAt = this.time;
    // Opening the hand again, a thumb that stopped short of a pinch, or aiming elsewhere returns control to the hand.
    if (gap >= this.lockGap - REOPEN || this.time - this.closingAt > STALL ||
      this.filtered.angleTo(this.lockDirection) > MAX_DRIFT) this.locked = false;
  }

  private lockTo(sample: Sample) {
    this.locked = true;
    this.lockDirection.copy(sample.direction);
    this.lockGap = Number.isNaN(sample.gap) ? Infinity : sample.gap;
    this.closingAt = this.time;
  }

  /**
   * Where the current closing motion began: walk back while the gap keeps getting wider and the
   * hand keeps aiming the same way. Without a real closing motion, use the latest direction.
   */
  private openest() {
    const latest = this.samples[this.samples.length - 1];
    if (Number.isNaN(latest.gap)) return latest;
    let best = latest;
    for (let i = this.samples.length - 2; i >= 0; i--) {
      const sample = this.samples[i];
      if (Number.isNaN(sample.gap) || sample.gap < best.gap - PEAK_TOLERANCE) break;
      // A pinch nudges the hand a few degrees. A larger turn was the user aiming somewhere else.
      if (sample.direction.angleTo(latest.direction) > MAX_DRIFT) break;
      if (sample.gap > best.gap) best = sample;
    }
    return best.gap - latest.gap >= MIN_CLOSING ? best : latest;
  }

  private closingSpeed(gap: number) {
    if (Number.isNaN(gap)) return 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const sample = this.samples[i];
      const elapsed = this.time - sample.t;
      if (elapsed >= SPEED_WINDOW && !Number.isNaN(sample.gap)) return (sample.gap - gap) / elapsed;
    }
    return 0;
  }
}
