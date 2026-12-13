import { MathUtils, Vector3 } from 'three';

/** Track a pull separately for each arm. The recovering hand can curl, open or go out of view. */
class Arm {
  private last = new Vector3();
  private delta = new Vector3();
  private tracked = false;
  private speed = 0;
  private gripping = false;
  pull = 0;
  recent = 0;

  reset() {
    this.tracked = this.gripping = false;
    this.pull = this.speed = this.recent = 0;
  }

  update(dt: number, wrist: Vector3 | undefined, forward: Vector3, corridor: boolean, grabbing: boolean) {
    this.recent = Math.max(0, this.recent - dt);
    if (!wrist || !this.tracked || grabbing !== this.gripping) {
      this.gripping = grabbing;
      this.tracked = !!wrist;
      if (wrist) this.last.copy(wrist);
      return this.pull = this.speed = 0;
    }
    const delta = this.delta.subVectors(this.last, wrist);
    this.last.copy(wrist);
    if (delta.length() > Math.max(0.055, dt * 4)) return this.pull = this.speed = 0;
    // Pulling down a sloping passage also works when reaching over the next step.
    const velocity = (delta.dot(forward) + (corridor ? delta.y * 0.55 : 0)) / dt;
    this.speed = MathUtils.damp(this.speed, velocity, 23, dt);
    if (this.speed * this.pull < 0) this.pull = 0;
    if (Math.abs(this.speed) > 0.075) {
      this.pull += this.speed * dt;
      if (Math.abs(this.pull) >= 0.03) this.recent = 1.15;
    } else this.pull = Math.sign(this.pull) * Math.max(0, Math.abs(this.pull) - dt * 0.14);
    return this.speed;
  }
}

/** On foot, a deliberate grab or an alternating pair of relaxed wrists can move you in either direction. */
export class Crawl {
  private left = new Arm();
  private right = new Arm();
  private hold = 0;
  private reverse = 0;
  private releasing = 0;
  power = 0;

  get active() { return this.hold > 0; }

  reset() {
    this.left.reset();
    this.right.reset();
    this.reverse = this.releasing = this.hold = this.power = 0;
  }

  update(dt: number, forward: Vector3, left: Vector3 | undefined, right: Vector3 | undefined,
    leftGrab: boolean, rightGrab: boolean, corridor: boolean) {
    if (dt <= 0 || dt > 0.1 || (!left && !right)) return this.reset();
    const l = this.left.update(dt, left, forward, corridor, leftGrab);
    const r = this.right.update(dt, right, forward, corridor, rightGrab);
    this.reverse = Math.max(0, this.reverse - dt);
    this.releasing = Math.max(0, this.releasing - dt);
    const threshold = this.active ? 0.012 : 0.032;
    let speed = 0;
    if (leftGrab || rightGrab) {
      // Only a closed pinch drives this stroke. Opening to reach for the next grip is free.
      const a = leftGrab && Math.abs(this.left.pull) > threshold ? l : 0;
      const b = rightGrab && Math.abs(this.right.pull) > threshold ? r : 0;
      speed = Math.abs(a) > Math.abs(b) ? a : b;
      if (speed) this.releasing = 0.5;
    } else if (!this.releasing) {
      // Opposite arm movements alone are symmetric. Push both hands away once to
      // choose reverse, then keep alternating. Rest briefly to return to forward.
      if (Math.max(this.left.pull, this.right.pull) < -0.055) this.reverse = 1;
      const sign = this.reverse ? -1 : 1;
      const stroke = (arm: Arm, other: Arm, v: number, recovery: number) => {
        if (v < 0.075 || arm.pull * sign < threshold) return 0;
        if (corridor || this.reverse || recovery < -0.085 || (other.recent && recovery < 0.055)) return v;
        return 0;
      };
      speed = sign * Math.max(stroke(this.left, this.right, sign * l, sign * r), stroke(this.right, this.left, sign * r, sign * l));
      if (speed < 0) this.reverse = 1;
    }
    if (Math.abs(speed) > 0.075) this.hold = 0.24;
    else this.hold = Math.max(0, this.hold - dt);
    this.power = Math.sign(speed) * MathUtils.clamp((Math.abs(speed) - 0.055) / 0.67, 0, 1);
  }
}
