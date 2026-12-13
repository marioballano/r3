import { MathUtils, Vector3 } from 'three';

/** Track a pull separately for each arm. The recovering hand can curl, open or go out of view. */
class Arm {
  private last = new Vector3();
  private delta = new Vector3();
  private tracked = false;
  private speed = 0;
  pull = 0;
  recent = 0;

  reset() {
    this.tracked = false;
    this.pull = this.speed = this.recent = 0;
  }

  update(dt: number, wrist: Vector3 | undefined, forward: Vector3, corridor: boolean) {
    this.recent = Math.max(0, this.recent - dt);
    if (!wrist || !this.tracked) {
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
    if (this.speed > 0.075) this.pull += this.speed * dt;
    else if (this.speed < -0.035) this.pull = 0;
    else this.pull = Math.max(0, this.pull - dt * 0.14);
    if (this.pull >= 0.03 && this.speed > 0.075) this.recent = 1.15;
    return this.speed;
  }
}

/** On foot, a deliberate grab or an alternating pair of relaxed wrists can pull you forward. */
export class Crawl {
  private left = new Arm();
  private right = new Arm();
  private hold = 0;
  power = 0;

  get active() { return this.hold > 0; }

  reset() {
    this.left.reset();
    this.right.reset();
    this.hold = this.power = 0;
  }

  update(dt: number, forward: Vector3, left: Vector3 | undefined, right: Vector3 | undefined,
    leftGrab: boolean, rightGrab: boolean, corridor: boolean) {
    if (dt <= 0 || dt > 0.1 || (!left && !right)) return this.reset();
    const l = this.left.update(dt, left, forward, corridor);
    const r = this.right.update(dt, right, forward, corridor);
    const pull = (arm: Arm, other: Arm, speed: number, recovery: number, grab: boolean) => {
      if (speed < 0.075 || arm.pull < (this.active ? 0.012 : 0.032)) return 0;
      if (corridor || grab || recovery < -0.085 || (other.recent && recovery < 0.055)) return speed;
      return 0;
    };
    const speed = Math.max(pull(this.left, this.right, l, r, leftGrab), pull(this.right, this.left, r, l, rightGrab));
    if (speed > 0) this.hold = 0.24;
    else this.hold = Math.max(0, this.hold - dt);
    this.power = MathUtils.clamp((speed - 0.055) / 0.67, 0, 1);
  }
}
