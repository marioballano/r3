import * as THREE from 'three';
import gsap from 'gsap';
import { audio } from '../audio/audio';
import type { Engine } from './engine';

export type CamMode = 'orbit' | 'drone' | 'walk';

const WALK_LOOK_SPEED = 0.0028;
const DRONE_LOOK_SPEED = 0.0022;
/** some Chrome/Windows setups report one huge movement right after the pointer is captured */
const MAX_LOOK_DELTA = 500;
/** a left-button press in drone turns into a look-around drag once it moves this far (a click still picks) */
const DRAG_LOOK_THRESHOLD = 5;
/** how long after the browser frees the cursor an Esc still counts as the one that freed it */
const ESC_RELEASE_MS = 300;
const WALK_SPEED = 6;
const SPRINT_SPEED = 16;
const JUMP_SPEED = 8.9;
const JUMP_GRAVITY = 29;
/** orbit's WASD speed, per unit of distance to the orbit target: fast far out, gentle up close */
const ORBIT_MOVE_RATE = 0.7;
const ORBIT_MOVE_MIN = 6;
const ORBIT_MOVE_MAX = 900;

/**
 * Camera rig:
 *  - orbit: OrbitControls + authored flights that arc over the skyline; WASD / QE glide the view
 *  - drone: free flight (WASD / QE / Shift, mouse-look via pointer lock or drag)
 *  - walk: first-person ground movement and wall collisions
 */
export class CameraRig {
  mode: CamMode = 'orbit';
  private yaw = 0;
  private pitch = 0;
  private vel = new THREE.Vector3();
  private keys = new Set<string>();
  private jumpSpeed = 0;
  private jump = 0;
  private jumpQueued = false;
  private stepPhase = 0;
  private headSway = 0;
  private reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  walkFloor = 1.55;
  walkBlocked = false;
  private floating = false;

  get zeroGravity() { return this.floating; }

  set zeroGravity(active: boolean) {
    if (active === this.floating) return;
    this.floating = active;
    this.jump = this.jumpSpeed = 0;
    this.jumpQueued = false;
    this.vel.y = 0;
  }
  walkCollision: (p: THREE.Vector3, from: THREE.Vector3) => void = () => {};
  walkHeading: (eye: THREE.Vector3, direction: 1 | -1) => THREE.Vector3 | undefined = () => undefined;
  corridorSpeed: () => number | undefined = () => undefined;
  speed = 40;
  /** world hook: resolve collisions (push out of buildings, keep above ground) */
  collide: (p: THREE.Vector3) => void = (p) => {
    p.y = Math.max(p.y, 1.5);
  };
  onMode: (m: CamMode) => void = () => {};
  /** a flight is starting (the WebXR layer re-aims the headset towards `target`) */
  onFlight: (pos: THREE.Vector3, target: THREE.Vector3) => void = () => {};
  /** the camera was teleported (the WebXR layer moves the headset there, since the head drives the camera) */
  onPlace: (pos: THREE.Vector3, target: THREE.Vector3) => void = () => {};
  private tween: gsap.core.Tween | null = null;
  private inFlight = false;
  private flight: object | null = null;
  private dragging = false;
  /** where a left-button press in drone started, until it moves far enough to be a drag */
  private dragStart: { x: number; y: number } | null = null;
  private lastMouse: { x: number; y: number } | null = null;
  private lastMouseLook = -Infinity;
  private lockingPointer = false;
  /** the pointer was captured only for a right-button drag in drone, and is freed when it ends */
  private dragLock = false;
  private hadLock = false;
  private selfRelease = false;
  private releasedAt = -Infinity;
  private inputPaused = false;
  private corridorActive = false;
  private corridorFacing: 1 | -1 = 1;
  private corridorYawOffset = 0;
  minY = 1.5;
  /** direction long flights arc towards: up in the city, out of the graph plane in the core */
  liftAxis = new THREE.Vector3(0, 1, 0);

  constructor(
    private engine: Engine,
    private canvas: HTMLCanvasElement,
  ) {
    window.addEventListener('keydown', (e) => {
      if (this.inputPaused || this.typing(e) || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if (this.mode === 'orbit') {
        if (this.engine.controls.enabled && ['w', 'a', 's', 'd', 'q', 'e', 'shift'].includes(k)) {
          this.keys.add(k);
          e.preventDefault();
        }
        return;
      }
      if (this.mode === 'walk' && k === ' ') {
        if (this.corridorSpeed() === undefined) {
          if (this.floating) this.keys.add(' ');
          else if (!e.repeat && !this.walkBlocked) this.jumpQueued = true;
        }
        e.preventDefault();
        return;
      }
      if (this.mode === 'walk' && !this.walkBlocked && !e.repeat && ['w', 'a', 's', 'd', 'arrowup', 'arrowdown'].includes(k)) this.lock();
      if (this.mode === 'walk' && (k === 'arrowup' || k === 'arrowdown' || (e.shiftKey && (k === 'arrowleft' || k === 'arrowright')))) {
        this.keys.add(k);
        e.preventDefault();
        return;
      }
      if (this.mode === 'walk' && !['w', 'a', 's', 'd', 'shift'].includes(k) && !(this.floating && k === 'q')) return;
      if (['w', 'a', 's', 'd', 'q', 'e', 'shift', ' '].includes(k)) {
        this.keys.add(k);
        e.preventDefault();
      }
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.key.toLowerCase()));
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.lastMouse = null;
      this.dragging = false;
      this.dragStart = null;
    });
    window.addEventListener('mouseout', (e) => {
      if (!e.relatedTarget) this.lastMouse = null;
    });
    window.addEventListener('mousemove', (e) => {
      if (this.inputPaused || this.mode === 'orbit' || (this.mode === 'walk' && this.walkBlocked) || this.flying) return;
      let dx = e.movementX;
      let dy = e.movementY;
      if (this.locked) {
        if (Math.abs(dx) > MAX_LOOK_DELTA || Math.abs(dy) > MAX_LOOK_DELTA) return;
      } else {
        // a free cursor only turns the camera while dragging
        if (!this.dragging) {
          this.lastMouse = null;
          return;
        }
        if (this.dragStart) {
          if (Math.hypot(e.clientX - this.dragStart.x, e.clientY - this.dragStart.y) < DRAG_LOOK_THRESHOLD) return;
          this.dragStart = null;
          this.lastMouse = { x: e.clientX, y: e.clientY };
          return;
        }
        dx = this.lastMouse ? e.clientX - this.lastMouse.x : e.movementX;
        dy = this.lastMouse ? e.clientY - this.lastMouse.y : e.movementY;
        this.lastMouse = { x: e.clientX, y: e.clientY };
      }
      if (dx || dy) this.lastMouseLook = performance.now();
      const sensitivity = this.mode === 'walk' ? WALK_LOOK_SPEED : DRONE_LOOK_SPEED;
      const turn = -dx * sensitivity;
      this.yaw += turn;
      if (this.corridorActive) {
        this.corridorYawOffset += turn;
        if (Math.abs(this.corridorYawOffset) > Math.PI * 0.63) {
          this.corridorYawOffset -= Math.sign(this.corridorYawOffset) * Math.PI;
          this.corridorFacing = this.corridorFacing === 1 ? -1 : 1;
        }
      }
      this.pitch = THREE.MathUtils.clamp(this.pitch - dy * sensitivity, -1.45, 1.45);
      this.engine.touch();
    }, true);
    document.addEventListener('pointerlockchange', () => {
      this.lockingPointer = false;
      this.lastMouse = null;
      if (this.locked) {
        this.hadLock = true;
        // a drag capture that arrives after the button was released, or a capture where none belongs
        const stray = this.dragLock ? !this.dragging : this.mode !== 'walk';
        if (stray || this.inputPaused) this.unlock();
      } else {
        // freed by the browser (Esc, focus loss) rather than by us
        if (this.hadLock && !this.selfRelease) this.releasedAt = performance.now();
        this.hadLock = this.selfRelease = this.dragLock = false;
      }
      this.canvas.classList.toggle('walk-pointer', this.mode === 'walk' && this.locked);
    });
    document.addEventListener('pointerlockerror', () => {
      this.lockingPointer = false;
      this.dragLock = false;
    });
    canvas.addEventListener('pointerdown', (e) => {
      if (this.inputPaused) return;
      if (this.mode === 'walk' && !this.walkBlocked && e.button === 0) this.lock();
      // drone: a left drag looks around (a click without moving still picks)
      if (this.mode === 'drone' && e.button === 0) {
        this.dragging = true;
        this.dragStart = { x: e.clientX, y: e.clientY };
        this.lastMouse = null;
      }
      if (e.button === 2 && (this.mode === 'drone' || (this.mode === 'walk' && !this.locked))) {
        this.dragging = true;
        this.dragStart = null;
        this.lastMouse = { x: e.clientX, y: e.clientY };
        // drone keeps a free cursor: capture it only while the right button is held, so turning
        // never stops at the screen edge. If the capture is refused, the drag above still turns.
        if (this.mode === 'drone') {
          this.dragLock = true;
          this.lock();
        }
      }
    });
    window.addEventListener('pointerup', () => {
      this.dragging = false;
      this.dragStart = null;
      if (this.dragLock && this.locked) this.unlock();
    });
    canvas.addEventListener('contextmenu', (e) => this.mode !== 'orbit' && e.preventDefault());
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (this.inputPaused || this.mode !== 'drone') return;
        this.speed = THREE.MathUtils.clamp(this.speed * (e.deltaY > 0 ? 0.85 : 1.18), 4, 600);
        e.preventDefault();
      },
      { passive: false },
    );
  }

  private typing(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    return t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable
      || (e.key === ' ' && t instanceof Element && !!t.closest('button, a[href], summary'))
      || e.ctrlKey || e.metaKey || e.altKey;
  }

  get locked() {
    return document.pointerLockElement === this.canvas;
  }

  /** free the cursor ourselves (not an Esc the browser handled) */
  unlock() {
    if (!this.locked) return;
    this.selfRelease = true;
    document.exitPointerLock();
  }

  /**
   * An Esc that frees the captured cursor should do only that. Browsers differ on whether
   * that Esc reaches the page and on whether it arrives before or after the pointer is freed,
   * so this is true while captured and briefly after the browser freed it. While still
   * captured, it frees the cursor itself (synthetic keys and some webviews don't).
   */
  takeEscape() {
    if (this.locked) {
      document.exitPointerLock();
      return true;
    }
    return performance.now() - this.releasedAt < ESC_RELEASE_MS;
  }

  /** on foot with a free cursor: a click captures it to look around */
  get needsClick() {
    return this.mode === 'walk' && !this.locked && !this.lockingPointer && !this.walkBlocked
      && !this.flying && !this.inputPaused && !this.engine.presenting;
  }

  setInputPaused(paused: boolean) {
    this.inputPaused = paused;
    if (!paused) return;
    this.keys.clear();
    this.dragging = false;
    this.lastMouse = null;
    this.jumpQueued = false;
    this.unlock();
  }

  get walkDirection() {
    const forward = this.keys.has('w') || this.keys.has('arrowup');
    const backward = this.keys.has('s') || this.keys.has('arrowdown');
    return (Number(forward) - Number(backward)) * this.corridorFacing;
  }

  setMode(m: CamMode) {
    if (m === this.mode) return;
    this.stop();
    const cam = this.engine.camera;
    const ctl = this.engine.controls;
    if (m !== 'orbit') {
      const dir = new THREE.Vector3();
      cam.getWorldDirection(dir);
      this.yaw = Math.atan2(-dir.x, -dir.z);
      this.pitch = Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1));
      ctl.enabled = false;
      this.engine.idleOrbit = false;
      ctl.autoRotate = false;
      this.resetMotion();
      // only walk keeps the cursor captured; drone captures it during a right-button drag
      if (m === 'walk') this.lock();
      else this.unlock();
    } else {
      this.unlock();
      this.vel.set(0, 0, 0);
      const dir = new THREE.Vector3();
      cam.getWorldDirection(dir);
      ctl.target.copy(cam.position).addScaledVector(dir, 40);
      ctl.enabled = true;
      this.engine.idleOrbit = true;
    }
    this.mode = m;
    this.canvas.classList.toggle('walk-pointer', m === 'walk' && this.locked);
    cam.near = m === 'walk' ? 0.08 : 0.5;
    cam.updateProjectionMatrix();
    this.keys.clear();
    this.onMode(m);
  }

  resetMotion() {
    this.keys.clear();
    this.vel.set(0, 0, 0);
    this.jump = this.jumpSpeed = 0;
    this.jumpQueued = false;
    this.stepPhase = this.headSway = 0;
    this.lastMouse = null;
  }

  place(pos: THREE.Vector3, target: THREE.Vector3) {
    this.stop();
    this.resetMotion();
    const cam = this.engine.camera;
    cam.position.copy(pos);
    cam.lookAt(target);
    const dir = cam.getWorldDirection(new THREE.Vector3());
    this.yaw = Math.atan2(-dir.x, -dir.z);
    this.pitch = Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1));
    if (this.mode === 'orbit') this.engine.controls.target.copy(target);
    this.onPlace(pos, target);
  }

  translate(offset: THREE.Vector3) {
    const camera = this.engine.camera;
    camera.position.add(offset);
    this.engine.controls.target.add(offset);
    const target = camera.getWorldDirection(new THREE.Vector3()).add(camera.position);
    this.onPlace(camera.position, target);
  }

  lock() {
    if (this.engine.presenting || this.inputPaused || !this.canvas.requestPointerLock || this.locked || this.lockingPointer) return;
    // ask for raw mouse input (no OS acceleration) and fall back where it isn't supported
    const request = (raw: boolean) => {
      this.lockingPointer = true;
      const retry = (err: unknown) => {
        if (raw && err instanceof DOMException && err.name === 'NotSupportedError') request(false);
        else {
          this.lockingPointer = false;
          this.dragLock = false;
        }
      };
      try {
        const r = (raw ? this.canvas.requestPointerLock({ unadjustedMovement: true }) : this.canvas.requestPointerLock()) as unknown as Promise<void> | undefined;
        r?.catch?.(retry);
      } catch (err) {
        retry(err);
      }
    };
    request(true);
  }

  walkStride(distance: number, dt: number, speed: number, sprint: boolean) {
    const pace = dt > 0 ? Math.min(1, distance / (dt * speed)) : 0;
    const moving = pace > 0.08;
    if (moving) {
      const step = Math.floor(this.stepPhase);
      this.stepPhase = (this.stepPhase + dt * pace / (sprint ? 0.32 : 0.48)) % 2;
      if (Math.floor(this.stepPhase) !== step) audio.footstep(sprint);
    }
    this.headSway = THREE.MathUtils.damp(this.headSway, moving ? Math.sqrt(pace) : 0, 14, dt);
  }

  update(dt: number) {
    const cam = this.engine.camera;
    if (this.mode === 'orbit') {
      this.orbitGlide(dt);
      this.engine.controls.update(dt);
      if (cam.position.y < this.minY) cam.position.y = this.minY;
      return;
    }
    if (this.flying) return;
    if (this.mode === 'walk' && this.walkBlocked) return;
    const k = this.keys;
    const walking = this.mode === 'walk';
    const sprint = k.has('shift');
    const corridorSpeed = walking ? this.corridorSpeed() : undefined;
    const corridor = corridorSpeed !== undefined;
    const startX = cam.position.x;
    const startZ = cam.position.z;
    if (corridor && !this.corridorActive) {
      const heading = this.walkHeading(cam.position, 1);
      const alignment = heading ? -Math.sin(this.yaw) * heading.x - Math.cos(this.yaw) * heading.z : 0;
      this.corridorFacing = alignment < 0 ? -1 : 1;
      this.corridorYawOffset = 0;
    }
    this.corridorActive = corridor;
    const forward = k.has('w') || (walking && k.has('arrowup'));
    const backward = k.has('s') || (walking && k.has('arrowdown'));
    const input = forward ? 1 : -1;
    const direction = input === this.corridorFacing ? 1 : -1;
    const heading = corridor && forward !== backward ? this.walkHeading(cam.position, direction) : undefined;
    if (heading && performance.now() - this.lastMouseLook > 380) {
      const yaw = Math.atan2(-heading.x * input, -heading.z * input);
      const turn = Math.atan2(Math.sin(yaw - this.yaw), Math.cos(yaw - this.yaw));
      const damping = Math.exp(-dt * (sprint ? 13 : 8));
      this.yaw += turn * (1 - damping);
      this.corridorYawOffset *= damping;
      const pitch = Math.asin(THREE.MathUtils.clamp(heading.y * input, -0.36, 0.36));
      this.pitch = THREE.MathUtils.damp(this.pitch, pitch, 4, dt);
    }
    const tilt = walking && !this.floating ? 0 : this.pitch;
    const fwd = heading ? heading.setY(0).normalize().multiplyScalar(input)
      : new THREE.Vector3(-Math.sin(this.yaw) * Math.cos(tilt), Math.sin(tilt), -Math.cos(this.yaw) * Math.cos(tilt));
    const right = heading ? new THREE.Vector3(-fwd.z, 0, fwd.x) : new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const want = new THREE.Vector3();
    if (forward) want.add(fwd);
    if (backward) want.sub(fwd);
    if (k.has('d') || (walking && sprint && k.has('arrowright'))) want.add(right);
    if (k.has('a') || (walking && sprint && k.has('arrowleft'))) want.sub(right);
    if (!walking) {
      if (k.has('e') || k.has(' ')) want.y += 1;
      if (k.has('q')) want.y -= 1;
    } else if (this.floating) {
      if (k.has(' ')) want.y += 1;
      if (k.has('q')) want.y -= 1;
    }
    const speed = walking ? (sprint ? SPRINT_SPEED : WALK_SPEED) * (corridorSpeed ?? 1) : this.speed * (sprint ? 4 : 1);
    if (want.lengthSq() > 0) {
      want.normalize().multiplyScalar(speed);
    }
    this.vel.lerp(want, 1 - Math.exp(-dt * (walking ? 17 : 6)));
    if (walking) {
      if (corridor) {
        this.jump = this.jumpSpeed = 0;
        this.jumpQueued = false;
        cam.position.y = this.walkFloor;
      } else if (!this.floating) {
        if (this.jumpQueued && this.jump === 0) this.jumpSpeed = JUMP_SPEED;
        this.jumpQueued = false;
        this.jump = Math.max(0, this.jump + (this.jumpSpeed - JUMP_GRAVITY * dt / 2) * dt);
        this.jumpSpeed = this.jump > 0 ? this.jumpSpeed - JUMP_GRAVITY * dt : 0;
        cam.position.y = this.walkFloor + this.jump;
      }
      const steps = Math.max(1, Math.ceil(this.vel.length() * dt / 0.13));
      const from = new THREE.Vector3();
      const velocity = this.vel.clone();
      const longitudinal = velocity.dot(fwd) * input;
      const lateral = velocity.dot(right) * input;
      for (let i = 0; i < steps && !this.walkBlocked; i++) {
        from.copy(cam.position);
        if (heading) {
          const tangent = this.walkHeading(from, direction)?.setY(0).normalize();
          if (tangent) velocity.set(tangent.x * longitudinal - tangent.z * lateral, 0, tangent.z * longitudinal + tangent.x * lateral);
        }
        cam.position.addScaledVector(velocity, dt / steps);
        this.walkCollision(cam.position, from);
      }
      this.vel.copy(velocity);
      const grounded = !this.floating && !this.jump && !this.walkBlocked && !this.inputPaused;
      this.walkStride(grounded ? Math.hypot(cam.position.x - startX, cam.position.z - startZ) : 0, dt, speed, sprint);
    } else {
      cam.position.addScaledVector(this.vel, dt);
      this.collide(cam.position);
    }
    const sway = walking && !this.reducedMotion.matches ? this.headSway : 0;
    const cycle = this.stepPhase * Math.PI;
    cam.rotation.set(this.pitch - Math.cos(cycle * 2) * 0.009 * sway, this.yaw, Math.sin(cycle) * 0.007 * sway, 'YXZ');
    if (this.vel.lengthSq() > 1) this.engine.touch();
  }

  /**
   * WASD / QE in orbit: slide the camera and the orbit target together, so letting go
   * leaves you orbiting whatever is now in front of you.
   */
  private orbitGlide(dt: number) {
    const ctl = this.engine.controls;
    const cam = this.engine.camera;
    const k = this.keys;
    if (this.flying || this.inputPaused || !ctl.enabled) {
      this.vel.set(0, 0, 0);
      return;
    }
    const want = new THREE.Vector3();
    if (k.size) {
      const fwd = cam.getWorldDirection(new THREE.Vector3()).setY(0);
      // looking straight down: "forward" is the top of the screen
      if (fwd.lengthSq() < 1e-6) fwd.set(0, 1, 0).applyQuaternion(cam.quaternion).setY(0);
      fwd.normalize();
      const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
      if (k.has('w')) want.add(fwd);
      if (k.has('s')) want.sub(fwd);
      if (k.has('d')) want.add(right);
      if (k.has('a')) want.sub(right);
      if (k.has('e')) want.y += 1;
      if (k.has('q')) want.y -= 1;
      if (want.lengthSq() > 0) {
        const speed = THREE.MathUtils.clamp(cam.position.distanceTo(ctl.target) * ORBIT_MOVE_RATE, ORBIT_MOVE_MIN, ORBIT_MOVE_MAX);
        want.normalize().multiplyScalar(speed * (k.has('shift') ? 3 : 1));
      }
    }
    this.vel.lerp(want, 1 - Math.exp(-dt * 8));
    if (this.vel.lengthSq() < 1e-4) {
      this.vel.set(0, 0, 0);
      return;
    }
    const before = cam.position.clone();
    cam.position.addScaledVector(this.vel, dt);
    this.collide(cam.position);
    ctl.target.add(cam.position.clone().sub(before));
    this.engine.touch();
  }

  /** Smooth flight; long hops arc up over the skyline instead of cutting through it. */
  flyTo(pos: THREE.Vector3, target: THREE.Vector3, duration = 2.2, ease = 'power3.inOut', approach?: THREE.CurvePath<THREE.Vector3>): Promise<void> {
    const cam = this.engine.camera;
    const ctl = this.engine.controls;
    this.tween?.kill();
    gsap.killTweensOf(cam.position);
    gsap.killTweensOf(ctl.target);
    const p0 = cam.position.clone();
    const t0 = this.mode === 'orbit' ? ctl.target.clone() : p0.clone().add(cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(30));
    const dist = p0.distanceTo(pos);
    const mid = p0.clone().lerp(pos, 0.5);
    const lift = Math.min(dist * 0.22, 160) * (dist > 60 ? 1 : 0);
    if (this.liftAxis.y > 0.9) mid.y = Math.max(p0.y, pos.y) + lift;
    else {
      // keep at least the endpoints' standoff from the subject plane, then bow outwards
      const along = Math.max(p0.dot(this.liftAxis), pos.dot(this.liftAxis));
      mid.addScaledVector(this.liftAxis, along - mid.dot(this.liftAxis) + lift * 0.6);
    }
    const curve = approach ?? new THREE.QuadraticBezierCurve3(p0, mid, pos.clone());
    const arrival = target.clone().sub(pos);
    const yaw = this.yaw;
    const pitch = this.pitch;
    const turn = Math.atan2(-arrival.x, -arrival.z) - yaw;
    const yawDelta = Math.atan2(Math.sin(turn), Math.cos(turn));
    const endPitch = Math.atan2(arrival.y, Math.hypot(arrival.x, arrival.z));
    this.onFlight(pos, target);
    const look = new THREE.Vector3();
    const o = { t: 0 };
    const token = {};
    this.flight = token;
    this.inFlight = true;
    return new Promise((res) => {
      this.tween = gsap.to(o, {
        t: 1,
        duration,
        ease,
        onUpdate: () => {
          cam.position.copy(curve.getPoint(o.t, cam.position));
          if (this.mode === 'orbit') ctl.target.copy(t0).lerp(target, o.t);
          else if (approach) {
            this.yaw = yaw + yawDelta * o.t;
            this.pitch = THREE.MathUtils.lerp(pitch, endPitch, o.t);
            cam.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
          } else {
            cam.lookAt(look.copy(t0).lerp(target, o.t));
            const d = look.clone().sub(cam.position).normalize();
            this.yaw = Math.atan2(-d.x, -d.z);
            this.pitch = Math.asin(THREE.MathUtils.clamp(d.y, -1, 1));
          }
        },
        onComplete: () => {
          if (this.flight === token) this.inFlight = false;
          res();
        },
        // superseded by a newer flight: settle anyway so awaiting callers never hang
        onInterrupt: () => {
          if (this.flight === token) this.inFlight = false;
          res();
        },
      });
    });
  }

  stop() {
    this.tween?.kill();
    this.tween = null;
    this.flight = null;
    this.inFlight = false;
  }

  /** true from flyTo() on, not just once the tween has ticked (it may be started mid-frame) */
  get flying() {
    return this.inFlight;
  }
}
