import * as THREE from 'three';
import type { WristDevelopment } from './wrist/development';
import { WristTerminal } from './wrist/terminal';
import { WristFiles } from './wrist/files';
import type { FilePicker } from '../ui/picker';
import { HandTouch } from './touch';
import type { World, Pick } from '../scene/world';
import { globals } from '../shaders/common';
import { audio } from '../audio/audio';
import { hex } from '../types';
import { TextPanel } from './panel';
import { Gloves } from './hands/gloves';
import { StreetGesture } from './hands/streetGesture';
import { SceneGesture, panGain, travelGain } from './hands/sceneGesture';
import { Swim } from './hands/swim';
import { Crawl } from './hands/crawl';
import { WALK_DRAG_GAIN, WALK_HAND_SPEED, WALK_TURN_RATE } from './hands/stroke';
import { ThumbPad, Thumbstick } from './hands/thumbstick';
import { HandTeleport } from './hands/teleport';
import { HandPointer } from './hands/pointer';
import { FINGERTIPS, indexPinch, openWrist, swimGrip } from './hands/grasp';
import { WristOS } from './wrist/os';
import { XRClippy } from './clippy';
import type { ClippyVR } from '../ui/clippy';
import type { HeadsetMode as Mode, WristApp, WristCtx } from './wrist/tabs';
import { EYE_HEIGHT, WALK_RADIUS } from '../scene/interior';

/**
 * WebXR: fly through the binary in a headset (VR) or over a table in your room (MR passthrough).
 *
 * The desktop camera (`engine.camera`) stays the "virtual" viewpoint every view already drives:
 * flights, warps, focus framing. The headset camera sits in a scaled rig that follows it during
 * flights and drives it the rest of the time, so the app logic needs no XR special cases.
 */

type Scale = 'life' | 'giant' | 'table';
const SCALES: Scale[] = ['life', 'giant', 'table'];
/** stick speed in metres per second at each scale (multiplied by the rig scale into world units) */
const SPEED: Record<Scale, number> = { life: 25, giant: 4, table: 0.5 };
const GIANT = 12;
/** on foot (walk mode), metres per second: walking, and running with the left grip */
const WALK = 3.5;
const RUN = 9;
const SWIM_NEAR = 2.4;
const SWIM_SPEED: Record<Scale, number> = { life: 8, giant: 2, table: 0.25 };
const SWIM_LIFT_THRESHOLD = 0.65;
/** sub-step length for walk collisions (as on the desktop: arches and doorways are thin) */
const WALK_STEP = 0.13;
/** nominal eye-buffer size that screen-space line widths are measured against in the headset */
const EYE_PX = 1400;
/** display refresh rate to ask for (Quest 3 runs at 72 Hz unless a page asks otherwise) */
const TARGET_HZ = 90;
const TURN_RATE = THREE.MathUtils.degToRad(100);
const SWIM_TURN_RATE = THREE.MathUtils.degToRad(42);
const THUMB_TURN = THREE.MathUtils.degToRad(26);
const THUMB_TURN_TIME = 0.30;

export interface XRAppHooks extends WristApp {
  sessionChanged(): void;
  /** run a desktop shortcut (same path as the keyboard) */
  key(k: string): void;
  status(): { sel: number | null; seek: number | null; depth: number; ready: boolean };
  command(command: string, write: (text: string) => void, cols: number): Promise<void>;
  /** r2clippy, once the HUD is up */
  clippy(): ClippyVR | null;
  live?(): Omit<WristDevelopment, 'target'> | null;
}

interface Hand {
  ctl: THREE.Group;
  grip: THREE.Group;
  tracked: THREE.XRHandSpace;
  mount: THREE.Group;
  source: XRInputSource | null;
  laser: THREE.Mesh;
  dot: THREE.Mesh;
  aim: THREE.Ray;
  aiming: boolean;
  /** the pinch-stable pointing ray of a tracked hand, in the reference space */
  pointer: HandPointer;
  /** a tracked hand within reach of WristOS works it by touch and pinch, without a ray */
  nearPanel: boolean;
  pinchUntilFrame: number;
  selectDown: boolean;
  scenePinched: boolean;
  /** A gesture owns this native select through release, even if its pose ends first. */
  consumed: boolean;
  wristTarget: string | null;
  swimPinch: boolean;
  objectPinched: boolean;
  grabTrackedAt: number;
  clippyTouch: 'none' | 'tap' | 'grab';
  touch: HandTouch;
  pressed: boolean[];
  flickArmed: boolean;
}

type ScenePinch = { gesture: SceneGesture } & (
  | { walking: true; direction: THREE.Vector3 }
  | { walking: false; pivot: THREE.Vector3; maxDistance: number; maxScale: number }
);

// -------------------------------------------------------------------- tone mapping
// On the desktop, ACES + sRGB happen in the postprocessing chain. In a headset the scene renders
// straight into the XR framebuffer, so our own ShaderMaterials need the two chunks three adds to
// its built-in materials. Both are no-ops when rendering into a linear render target (the
// composer's input buffer, the ground reflection), so desktop output is unchanged.
const baseCompile = THREE.ShaderMaterial.prototype.onBeforeCompile;
THREE.ShaderMaterial.prototype.onBeforeCompile = function (this: THREE.ShaderMaterial, shader, renderer) {
  baseCompile.call(this, shader, renderer);
  // only plain ShaderMaterials: postprocessing's subclasses do their own output encoding
  if (this.constructor !== THREE.ShaderMaterial) return;
  const fs = shader.fragmentShader;
  const end = fs.lastIndexOf('}');
  if (end < 0 || !/gl_FragColor/.test(fs)) return;
  shader.fragmentShader = `${fs.slice(0, end)}\n  #include <tonemapping_fragment>\n  #include <colorspace_fragment>\n${fs.slice(end)}`;
};

// -------------------------------------------------------------------- helpers
const UP = new THREE.Vector3(0, 1, 0);
const FORWARD = new THREE.Vector3(0, 0, -1);
const TIP = new THREE.Vector3();
const REACH = new THREE.Vector3();
const GRAB_POINT = new THREE.Vector3();
const ARM_TOUCH_JOINTS = ['index-finger-tip', 'middle-finger-tip', 'wrist'] as const;
const yawOf = (q: THREE.Quaternion) => {
  const f = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
  return Math.atan2(-f.x, -f.z);
};
const yawToward = (d: THREE.Vector3) => Math.atan2(-d.x, -d.z);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

function comfortSphere() {
  // head-locked: a peripheral vignette during movement and a blink for automatic re-aims
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.BackSide,
    uniforms: { uVig: { value: 0 }, uBlink: { value: 0 } },
    vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform float uVig;
      uniform float uBlink;
      varying vec3 vP;
      void main() {
        float fwd = -normalize(vP).z;
        float a = max(uBlink, uVig * smoothstep(0.86, 0.45, fwd));
        gl_FragColor = vec4(0.0, 0.0, 0.0, a);
      }`,
  });
  const m = new THREE.Mesh(new THREE.SphereGeometry(0.25, 24, 16), mat);
  m.renderOrder = 2000;
  m.frustumCulled = false;
  return m;
}

function laserMesh() {
  const g = new THREE.CylinderGeometry(0.0012, 0.004, 1, 6, 1, true);
  g.rotateX(-Math.PI / 2);
  g.translate(0, 0, -0.5); // spans z ∈ [-1, 0]: scale.z is the length
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x00f0ff, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
  m.frustumCulled = false;
  return m;
}

function dotMesh() {
  const m = new THREE.Mesh(new THREE.RingGeometry(0.6, 1, 24), new THREE.MeshBasicMaterial({ color: 0xff2bd6, transparent: true, depthTest: false, side: THREE.DoubleSide, toneMapped: false }));
  m.renderOrder = 1700; // over the wrist screen (1600) too
  m.visible = false;
  return m;
}

// -------------------------------------------------------------------- XR mode
export class XRMode {
  readonly terminal = new WristTerminal((command, write, cols) => this.app.command(command, write, cols));
  private files?: WristFiles;
  private readonly streetGesture = new StreetGesture();
  private readonly swim = new Swim();
  private readonly crawl = new Crawl();
  private readonly thumbstick = new Thumbstick();
  private readonly thumbPad = new ThumbPad();
  private readonly thumbHint = new TextPanel(512, 122, 0.175);
  private thumbHintText = '';
  private readonly castRay = new THREE.Ray();
  private readonly castDirection = new THREE.Vector3();
  private readonly teleport = new HandTeleport();
  private readonly headRight = new THREE.Vector3();
  private teleportAiming = false;
  private thumbTurn: { elapsed: number; angle: number } | null = null;
  private readonly swimDirection = new THREE.Vector3();
  private readonly swimHeading = new THREE.Vector3();
  private readonly swimOffset = new THREE.Vector3();
  private readonly wristRay = new THREE.Ray();
  private typing = false;
  private scenePinch: ScenePinch | null = null;
  private readonly leftPinch = new THREE.Vector3();
  private readonly rightPinch = new THREE.Vector3();
  private readonly pinchMidpoint = new THREE.Vector3();
  private readonly pinchPosition = new THREE.Vector3();
  private engine;
  private renderer;
  private rig = new THREE.Group();
  private head = new THREE.PerspectiveCamera(70, 1, 0.05, 40000);
  private lodCam = new THREE.PerspectiveCamera(95, 1, 0.5, 9000);
  private comfort = comfortSphere();
  private hands: Hand[] = [];
  private active = 1; // index into hands: the pointing controller
  /** the wrist computer on the left glove's keypad */
  readonly os = new WristOS(() => this.wristCtx(), {
    pulse: (side, v, ms) => {
      const i = this.side(side);
      if (i >= 0) this.pulse(i, v, ms);
    },
  });
  private gloves = new Gloves();
  /** r2clippy beside you: point at him and pull the trigger to talk */
  private clippy: XRClippy;
  private tip = new TextPanel(640, 220, 1);
  private mode: Mode = 'vr';
  private scaleMode: Scale = 'life';
  private S = 1;
  private needsPlace = false;
  private lastView = '';
  // head pose in the rig's local (unscaled) space, refreshed each frame
  private headLocal = new THREE.Vector3(0, 1.6, 0);
  private headLocalQ = new THREE.Quaternion();
  // flight following
  private follow = false;
  private followHead = new THREE.Vector3();
  private streetScale: number | null = null;
  private blink: { t: number; turn: number; done: boolean; landing?: THREE.Vector3; passage?: World['walkPassage'] } | null = null;
  private vig = 0;
  private vel = new THREE.Vector3();
  /** fade back in after a teleport (uBlink) */
  private fade = 0;
  private turnRate = 0;
  /** walk mode: last frame's eye, so stick and physical head motion both go through the walk collisions */
  private lastEye: THREE.Vector3 | null = null;
  private swimLift = 0;
  private movingThroughDoor = 0;
  private corridorFacing = 0;
  private bar: HTMLElement | null = null;
  private readonly supportedModes = new Set<Mode>();
  private changingSession = false;
  private sessionMessage = '';
  private clippyHover: 'body' | 'bubble' | null = null;
  private readonly leftArm = new THREE.Line3();
  private readonly rightArm = new THREE.Line3();
  private readonly armClosest = new THREE.Vector3();
  private armContact = false;
  private tipKey = '';
  private designTarget: WristDevelopment['target'] = null;
  private frame = 0;

  constructor(
    private world: World,
    private app: XRAppHooks,
  ) {
    this.engine = world.engine;
    this.renderer = this.engine.renderer;
    const { rig, head } = this;
    rig.name = 'xr-rig';
    rig.visible = false;
    head.layers.mask = this.engine.camera.layers.mask;
    head.add(this.comfort);
    this.thumbHint.mesh.visible = false;
    rig.add(head, this.thumbPad, this.thumbHint.mesh);
    this.tip.mesh.visible = false;
    rig.add(this.tip.mesh);
    this.clippy = new XRClippy(this.renderer);
    rig.add(this.clippy.root, this.os.screen.mesh);
    this.engine.scene.add(rig, this.teleport.root);

    for (let i = 0; i < 2; i++) {
      const ctl = this.renderer.xr.getController(i);
      const grip = this.renderer.xr.getControllerGrip(i);
      const tracked = this.renderer.xr.getHand(i);
      const hand: Hand = { ctl, grip, tracked, mount: grip, source: null, laser: laserMesh(), dot: dotMesh(), aim: new THREE.Ray(), aiming: false, pointer: new HandPointer(), nearPanel: false, pinchUntilFrame: 0, swimPinch: false,
        selectDown: false, scenePinched: false, consumed: false, wristTarget: null,
        objectPinched: false, grabTrackedAt: 0, clippyTouch: 'none',
        touch: new HandTouch(this.engine.scene), pressed: [], flickArmed: true };
      // the laser lives in the rig: it starts at the glove's knuckle lens, not the controller
      hand.laser.visible = false;
      hand.laser.name = `xr-laser-${i}`;
      rig.add(ctl, grip, tracked, hand.dot, hand.laser);
      ctl.addEventListener('connected', (e) => {
        const src = (e as unknown as { data: XRInputSource }).data;
        hand.source = src;
        hand.pointer.reset();
        hand.mount = src.hand ? tracked : grip;
        hand.laser.visible = src.targetRayMode === 'tracked-pointer';
        if (src.handedness === 'left' || src.handedness === 'right') this.gloves.attach(hand.mount, src.handedness);
        if (src.handedness === 'right' || !this.hands[this.active]?.source) this.active = i;
      });
      ctl.addEventListener('disconnected', () => {
        if (hand.source?.handedness === 'left') this.os.setKeypad(null);
        if (hand.source?.handedness === 'right') this.cancelThumbstick();
        this.clippy.releaseGrab(i);
        this.os.releaseGrab(i);
        this.os.clearHand(i);
        hand.source = null;
        hand.laser.visible = false;
        hand.dot.visible = false;
        hand.aiming = false;
        hand.pointer.reset();
        hand.nearPanel = false;
        hand.pinchUntilFrame = 0;
        hand.selectDown = hand.scenePinched = hand.consumed = false;
        hand.wristTarget = null;
        this.scenePinch = null;
        hand.touch.clear();
        this.world.clearXrSelection();
        hand.swimPinch = false;
        hand.objectPinched = false;
        hand.grabTrackedAt = 0;
        hand.clippyTouch = 'none';
        this.crawl.reset();
        this.swim.reset();
        this.gloves.detach(hand.mount);
        hand.pressed.length = 0;
        if (i === this.active) this.active = this.hands.findIndex(candidate => candidate.source !== null);
      });
      ctl.addEventListener('selectstart', () => {
        if (!hand.source?.hand) return;
        // Point where the hand was aiming before the fingers began to close.
        hand.pointer.hold();
        hand.wristTarget = null;
        hand.consumed = this.gestureBusy || this.typing || this.handsAtKeyboard()
          || (this.canUseThumb(hand) && this.thumbstick.matches(hand.tracked))
          || (!this.os.visible && swimGrip(hand.tracked));
        if (hand.consumed) return;
        hand.selectDown = true;
        this.updateObjectGrab(hand, i);
        if (this.grabOwner !== null) return;
        if (this.os.visible && hand.nearPanel) {
          // Pinching on a control presses it. The title bar was already grabbed above.
          hand.wristTarget = this.pinchRegion(hand);
          return;
        }
        if (this.os.visible) {
          this.aim(hand);
          hand.wristTarget = this.pointWrist(hand);
          const wrist = hand.tracked.joints.wrist;
          if (hand.wristTarget === 'chrome:grab' && hand.tracked.visible && wrist?.visible &&
            this.os.tryGrab(i, wrist.position, null, true)) this.claimGrab(hand);
          else if (hand.wristTarget && hand.aiming) hand.pinchUntilFrame = Infinity;
          return;
        }
        // Keep this ray until the pinch ends.
        this.aim(hand);
        if (hand.aiming) hand.pinchUntilFrame = Infinity;
      });
      ctl.addEventListener('select', () => this.onSelect(i));
      ctl.addEventListener('selectend', () => {
        hand.selectDown = false;
        hand.pointer.release();
        if (hand.pinchUntilFrame) hand.pinchUntilFrame = this.frame;
      });
      this.hands.push(hand);
    }
    this.gloves.onAttach = (grip, side) => {
      if (side !== 'left') return;
      this.os.setKeypad(this.gloves.root(grip));
    };

    this.engine.xr = { camera: head, before: (dt) => this.before(dt), after: (dt) => this.after(dt) };
    // we update the XR cameras ourselves (see cullingFrustum)
    this.renderer.xr.cameraAutoUpdate = false;
    world.rig.onFlight = (pos, target) => this.onFlight(pos, target);
    world.rig.onPlace = (pos, target) => this.onPlace(pos, target);
    this.renderer.xr.addEventListener('sessionstart', () => this.onStart());
    this.renderer.xr.addEventListener('sessionend', () => this.onEnd());
    void this.mountButtons();
  }

  // ------------------------------------------------------------------ session
  private async mountButtons() {
    const xr = navigator.xr;
    if (!xr) return;
    const [vr, ar] = await Promise.all([xr.isSessionSupported('immersive-vr').catch(() => false), xr.isSessionSupported('immersive-ar').catch(() => false)]);
    if (!vr && !ar) return;
    const bar = (this.bar = document.createElement('div'));
    bar.className = 'xrbar';
    bar.classList.toggle('hidden', this.renderer.xr.isPresenting);
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    bar.append(status);
    const btn = (label: string, title: string, mode: Mode) => {
      this.supportedModes.add(mode);
      const b = document.createElement('button');
      b.dataset.mode = mode;
      b.textContent = label;
      b.title = title;
      b.onclick = () => void this.enter(mode);
      bar.append(b);
    };
    if (vr) btn('◢ ENTER VR', 'fly through the binary in your headset', 'vr');
    if (ar) btn('◢ ENTER XR (MR)', 'Show the scene in your room with passthrough', 'mr');
    document.getElementById('ui')!.append(bar);
  }

  enter(mode: Mode) {
    if (!this.renderer.xr.isPresenting) return this.changeSession(mode);
  }

  private async changeSession(mode: Mode | null) {
    const current = this.renderer.xr.getSession();
    if (this.changingSession || (current && mode === this.mode) || (!current && !mode)) return;
    if (mode && this.world.roomMap) {
      this.world.ev.caption?.('CLOSE THE BUILDING MAP FOR XR', 'M or Esc to resume walking');
      return;
    }
    if (current && mode && !this.supportedModes.has(mode)) return;
    this.changingSession = true;
    this.sessionMessage = mode ? 'Starting headset mode…' : 'Returning to browser…';
    const status = this.bar?.querySelector('span');
    const buttons = this.bar?.querySelectorAll('button') ?? [];
    if (status) status.textContent = '';
    buttons.forEach(b => { b.disabled = true; b.classList.remove('requested'); });
    let session: XRSession | undefined;
    try {
      // Only one immersive session can own the headset. Some browsers require
      // another user activation once end() has returned to the page.
      if (current) await current.end();
      if (!mode) return;
      const type = mode === 'mr' ? 'immersive-ar' : 'immersive-vr';
      session = await navigator.xr!.requestSession(type, { optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'] });
      this.mode = mode;
      await this.renderer.xr.setSession(session);
      void this.setFrameRate(session, TARGET_HZ);
    } catch (e) {
      if (session) await session.end().catch(() => {});
      if (this.renderer.xr.isPresenting) this.sessionMessage = 'Could not exit. Tap Exit to try again.';
      else if (mode) {
        const label = mode === 'mr' ? 'XR' : 'VR';
        if (status) status.textContent = current ? `Tap Enter ${label} to continue` : `Could not start ${label}. Tap to retry.`;
        buttons.forEach(b => b.classList.toggle('requested', b.dataset.mode === mode));
      }
      console.warn('[r3] WebXR session failed', e);
      return;
    } finally {
      this.changingSession = false;
      buttons.forEach(b => { b.disabled = false; });
      if (!this.renderer.xr.isPresenting) this.sessionMessage = '';
    }
    this.sessionMessage = '';
  }

  /** ask for `hz` if the headset offers it, else the highest rate below it; stay on the default otherwise */
  private async setFrameRate(session: XRSession, hz: number) {
    const rates = session.supportedFrameRates;
    if (!rates?.length || typeof session.updateTargetFrameRate !== 'function') return;
    const pick = Array.from(rates).filter((r) => r <= hz).sort((a, b) => b - a)[0];
    if (!pick || pick === session.frameRate) return;
    try {
      await session.updateTargetFrameRate(pick);
    } catch (e) {
      console.warn('[r3] could not set XR frame rate', pick, e);
    }
  }

  private onStart() {
    const { world, engine } = this;
    if (world.rig.mode === 'drone') world.rig.setMode('orbit');
    engine.controls.enabled = false;
    engine.controls.autoRotate = false;
    engine.touch();
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    globals.uRes.value.set(EYE_PX, EYE_PX);
    const mr = this.mode === 'mr';
    world.setPassthrough(mr);
    world.setFogOn(!mr);
    if (mr) this.renderer.setClearAlpha(0);
    world.lod = { camera: this.lodCam, viewH: 1800 };
    this.setScale(mr && world.rig.mode !== 'walk' ? 'table' : 'life', false);
    this.rig.visible = true;
    this.needsPlace = true;
    this.lastView = world.view;
    this.follow = false;
    this.bar?.classList.add('hidden');
    audio.blip(880, 0.12, 'triangle', 0.05);
  }

  private onEnd() {
    const { world, engine } = this;
    world.rig.unlock();
    this.sessionMessage = '';
    this.rig.visible = false;
    this.tip.mesh.visible = false;
    this.clippy.hide();
    this.os.hide();
    this.files = undefined;
    this.app.sessionChanged();
    this.typing = false;
    this.os.setKeypad(null);
    this.armContact = false;
    this.vel.set(0, 0, 0);
    this.blink = null;
    this.streetGesture.reset();
    this.crawl.reset();
    this.swim.reset();
    this.cancelThumbstick();
    this.scenePinch = null;
    this.swimLift = 0;
    for (const hand of this.hands) {
      hand.touch.clear();
      hand.pinchUntilFrame = 0;
      hand.selectDown = hand.scenePinched = hand.consumed = false;
      hand.wristTarget = null;
      hand.swimPinch = hand.objectPinched = false;
      hand.grabTrackedAt = 0;
      hand.clippyTouch = 'none';
    }
    const live = this.app.live?.();
    if (live) live.source.editing = false;
    world.setXrPointer(null);
    world.lod = null;
    world.setPassthrough(false);
    world.setFogOn(true);
    world.ev.hover?.(null, { x: 0, y: 0 });
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.setClearAlpha(1);
    this.lastEye = null;
    this.fade = 0;
    this.turnRate = 0;
    this.comfort.material.uniforms.uBlink.value = 0;
    const cam = engine.camera;
    const fwd = cam.getWorldDirection(new THREE.Vector3());
    if (world.rig.mode === 'walk') {
      // still on foot: hand the head's position and heading back to the desktop walk rig, levelled
      const eye = cam.position.clone().setY(world.rig.walkFloor);
      const level = fwd.setY(0).lengthSq() > 1e-6 ? fwd.normalize() : new THREE.Vector3(0, 0, -1);
      cam.up.set(0, 1, 0);
      cam.fov = 55;
      world.rig.place(eye, eye.clone().addScaledVector(level, 40));
      engine.resize();
      this.bar?.classList.remove('hidden');
      return;
    }
    // hand the head's viewpoint back to the orbit controls, levelled
    engine.controls.target.copy(cam.position).addScaledVector(fwd, 40);
    cam.up.set(0, 1, 0);
    cam.lookAt(engine.controls.target);
    cam.fov = 55;
    engine.controls.enabled = true;
    engine.resize();
    this.bar?.classList.remove('hidden');
  }

  // ------------------------------------------------------------------ rig placement
  private headWorld(out = new THREE.Vector3()) {
    return out.copy(this.headLocal).multiplyScalar(this.S).applyQuaternion(this.rig.quaternion).add(this.rig.position);
  }

  /**
   * The direction the left stick moves you along (world): the right controller's pointing ray,
   * or the head while that controller is missing or has lost tracking.
   */
  private steerQ() {
    const r = this.hands.find((h) => h.source?.handedness === 'right' && h.source.targetRayMode === 'tracked-pointer');
    const local = r && r.ctl.visible ? r.ctl.quaternion : this.headLocalQ;
    return this.rig.quaternion.clone().multiply(local);
  }

  private headYaw() {
    return yawOf(this.rig.quaternion.clone().multiply(this.headLocalQ));
  }

  /** Put the user's eyes at `eye` (world), looking along `yaw`. */
  private place(eye: THREE.Vector3, yaw: number) {
    const rigYaw = yaw - yawOf(this.headLocalQ);
    this.rig.quaternion.setFromAxisAngle(UP, rigYaw);
    this.rig.position.copy(eye).sub(this.headLocal.clone().multiplyScalar(this.S).applyQuaternion(this.rig.quaternion));
    this.rig.updateMatrixWorld(true);
  }

  private setScale(s: Scale, keepEye = true) {
    this.scenePinch = null;
    this.cancelThumbstick();
    const eye = this.headWorld();
    const yaw = this.headYaw();
    this.vel.set(0, 0, 0);
    this.crawl.reset();
    this.swim.reset();
    this.scaleMode = s;
    this.S = s === 'life' ? 1 : s === 'giant' ? GIANT : this.tableAnchor().S;
    this.rig.scale.setScalar(this.S);
    if (s === 'table') this.placeTable();
    else if (keepEye) this.place(eye, yaw);
  }

  /** Where the miniature sits for the current view: its centre, viewing direction and the rig scale that makes it ~1 m across. */
  private tableAnchor() {
    const w = this.world;
    let target = new THREE.Vector3(0, 0, 0);
    let dir = new THREE.Vector3(0.55, 0.62, 0.56).normalize();
    let radius = (w.halo?.radius ?? w.city?.radius ?? 150) * 1.05;
    const o = w.view === 'function' ? w.func?.overview(1, 70) : w.view === 'constellation' ? w.constel?.overview(70, 1) : null;
    if (o) {
      target = o.target.clone();
      dir = o.pos.clone().sub(o.target).normalize();
      radius = o.pos.distanceTo(o.target) * 0.55;
    }
    return { target, dir, S: Math.max(4, radius / 0.5) };
  }

  private placeTable() {
    const a = this.tableAnchor();
    this.S = a.S;
    this.rig.scale.setScalar(this.S);
    // the miniature ~0.85 m away, the eyes a little above its centre for the city (a table), level for the core
    const dir = a.dir.clone();
    if (this.world.view === 'city') dir.setY(0).normalize().multiplyScalar(0.85).add(new THREE.Vector3(0, 0.55, 0));
    else dir.multiplyScalar(0.9);
    const eye = a.target.clone().addScaledVector(dir, this.S);
    this.place(eye, yawToward(a.target.clone().sub(eye)));
  }

  private onFlight(pos: THREE.Vector3, target: THREE.Vector3) {
    if (!this.renderer.xr.isPresenting) return;
    this.streetScale = null;
    if (this.world.rig.streetProgress !== null) {
      // Keep tracking the real head through the descent, including from tabletop.
      this.streetScale = this.S;
      this.scaleMode = 'life';
      this.follow = true;
      this.followHead.copy(this.headLocal);
      this.blink = null;
      this.cancelThumbstick();
      this.scenePinch = null;
      this.lastEye = null;
      this.swimLift = 0;
      return;
    }
    if (this.world.rig.mode === 'walk' && this.scaleMode !== 'life') this.setScale('life');
    if (this.scaleMode === 'table') return;
    this.follow = true;
    this.followHead.copy(this.headLocal);
    const d = target.clone().sub(pos);
    if (Math.hypot(d.x, d.z) < 1e-3) return;
    const turn = wrap(yawToward(d) - this.headYaw());
    // re-aim behind a blink when the subject would end up well off to the side
    if (Math.abs(turn) > 0.6) this.blink = { t: 0, turn, done: false };
  }

  /** The app teleported the camera (rig.place): the head drives the camera in XR, so move the headset there. */
  private onPlace(pos: THREE.Vector3, target: THREE.Vector3) {
    if (!this.renderer.xr.isPresenting || this.scaleMode === 'table') return;
    this.follow = false;
    this.scenePinch = null;
    this.crawl.reset();
    this.swim.reset();
    this.cancelThumbstick();
    this.vel.set(0, 0, 0);
    this.lastEye = null;
    this.swimLift = 0;
    const d = target.clone().sub(pos);
    this.place(pos.clone(), Math.hypot(d.x, d.z) > 1e-3 ? yawToward(d) : this.headYaw());
    if (!this.blink) this.fade = 1;
  }

  // ------------------------------------------------------------------ frame
  private before(dt: number) {
    this.frame++;
    this.movingThroughDoor = Math.max(0, this.movingThroughDoor - dt);
    this.readHead();
    this.poseHands(dt);
    if (this.needsPlace) {
      this.needsPlace = false;
      if (this.scaleMode === 'table') this.placeTable();
      else {
        const cam = this.engine.camera;
        this.place(cam.position.clone(), yawOf(cam.quaternion));
      }
      // Place any pending picker relative to the first tracked head pose.
      this.app.sessionChanged();
    }
    if (this.world.view !== this.lastView) {
      const crossing = this.world.rig.mode === 'walk' &&
        ((this.lastView === 'city' && this.world.view === 'interior') || (this.lastView === 'interior' && this.world.view === 'city'));
      this.lastView = this.world.view;
      if (!crossing) this.scenePinch = null;
      if (this.world.rig.mode !== 'walk' || !this.thumbstick.contact) this.cancelThumbstick();
      if (this.scaleMode === 'table') this.placeTable();
    }
    // walk mode re-enables the orbit controls when it ends; in a headset they stay off
    if (this.engine.controls.enabled) this.engine.controls.enabled = false;
    this.updateBlink(dt);
    const right = this.hands.find(hand => hand.source?.handedness === 'right');
    this.updateThumbstick(right, dt);
    // Resolve near grabs before global gestures. A held scene cannot pick up an object it passes through.
    if (!this.scenePinch && !this.thumbBusy) {
      this.hands.forEach((hand, i) => this.updateObjectGrab(hand, i));
    }
    this.updateCrawl(dt);
    if (this.os.visible || this.grabOwner !== null) {
      this.corridorFacing = 0;
      this.scenePinch = null;
      for (const hand of this.hands) hand.scenePinched = hand.swimPinch = false;
      this.swim.reset();
      this.vel.set(0, 0, 0);
      this.turnRate = 0;
      this.lastEye = null;
    } else if (this.crawl.active || !this.updateScenePinch(dt)) {
      this.smoothTurn(dt);
      this.locomotion(dt);
    }
    this.rig.updateMatrixWorld(true);
    this.thumbPad.update(this.thumbstick);
    if (right && (this.teleportAiming || this.thumbstick.contact)) this.updateTeleportPreview(right, dt);
    else this.teleport.hide();
    this.updateThumbHint(right);
    // the virtual camera follows the head, except while a flight is driving it
    const cam = this.engine.camera;
    const eye = this.headWorld();
    const q = this.rig.quaternion.clone().multiply(this.headLocalQ);
    if (!this.follow) {
      cam.position.copy(eye);
      this.engine.controls.target.copy(eye).addScaledVector(new THREE.Vector3(0, 0, -1).applyQuaternion(q), 40);
    }
    cam.quaternion.copy(q);
    cam.updateMatrixWorld(true);
    this.lodCam.position.copy(eye);
    this.lodCam.quaternion.copy(q);
    this.lodCam.updateMatrixWorld(true);
    this.input(dt);
  }

  private after(dt: number) {
    if (this.follow) {
      // keep the head's offset from the start of the flight: physical head motion still counts.
      // Applied before checking for the end: the tween's last tick lands the camera and ends it at once.
      const t = this.world.rig.streetProgress ?? 1;
      if (this.streetScale !== null) {
        this.S = this.streetScale ** (1 - t);
        this.rig.scale.setScalar(this.S);
      }
      const off = this.followHead.clone().multiplyScalar(this.S).applyQuaternion(this.rig.quaternion);
      this.rig.position.copy(this.engine.camera.position).sub(off);
      if (this.streetScale !== null) {
        // The last frame already has the tracked eye height of the first walking step.
        this.rig.position.y += (this.followHead.y - EYE_HEIGHT) * t;
        if (!this.world.rig.flying) this.streetScale = null;
      }
      this.rig.updateMatrixWorld(true);
      if (!this.world.rig.flying) this.follow = false;
    }
    const moving = this.vel.length() > 0.5 * (this.world.rig.mode === 'walk' ? WALK : SPEED[this.scaleMode] * this.S);
    const turn = Math.min(1, Math.max(Math.abs(this.turnRate), Math.abs(this.swim.turn) * this.swimTurnRate) / TURN_RATE);
    const vignette = this.follow || this.world.transitioning ? 1 : Math.max(moving ? 0.6 : 0, turn * 0.65);
    this.vig += (vignette - this.vig) * Math.min(1, dt * 6);
    this.comfort.material.uniforms.uVig.value = this.vig * 0.85;
    const touchEnabled = !this.gestureBusy && (this.os.visible || (!this.follow && !this.world.transitioning));
    const toggled = this.touchForearm(touchEnabled);
    this.clippy.update(dt, this.engine.time, this.headLocal, this.headLocalQ, this.headWorld(), this.app.clippy());
    this.touchHands(dt, touchEnabled && !toggled);
    // Draw the new prompt, highlights and flashes in the frame that registered the touch.
    this.os.update();
    this.gloves.setPanelOrder(this.os.visible ? this.os.screen.mesh.renderOrder + 1 : 0);
    this.updatePointers();
    this.renderer.xr.updateCamera(this.head);
    this.cullingFrustum();
  }

  private poseHands(dt: number) {
    this.hands.forEach((h, i) => {
      if (!h.source) return;
      const side = h.source.handedness;
      if (h.source.hand && side !== 'none') h.pointer.update(dt, h.tracked, side, this.headLocal, this.headLocalQ);
      const hover = i === this.active && (!!this.world.hovered || this.os.hovering || this.clippy.hovering);
      if (h.source.hand) this.gloves.track(dt, h.tracked, hover);
      else this.gloves.update(dt, h.mount, h.source.gamepad, hover);
      this.gloves.aimForearm(dt, h.mount, this.headLocal, this.headLocalQ);
    });
  }

  private get grabOwner() { return this.os.grabbedBy ?? this.clippy.grabbedBy; }

  private touchForearm(enabled: boolean) {
    const left = this.hands.find(h => h.source?.handedness === 'left');
    const right = this.hands.find(h => h.source?.handedness === 'right');
    if (!left || !right || !this.gloves.forearmSegment(left.mount, this.leftArm.start, this.leftArm.end)) return false;
    let distance = Infinity;
    const sample = (point: THREE.Vector3) => {
      this.leftArm.closestPointToPoint(point, true, this.armClosest);
      distance = Math.min(distance, this.armClosest.distanceToSquared(point));
    };
    for (const joint of ARM_TOUCH_JOINTS) {
      if (this.gloves.jointWorld(right.mount, joint, TIP)) sample(TIP);
    }
    if (right.source?.hand && this.gloves.forearmSegment(right.mount, this.rightArm.start, this.rightArm.end)) {
      sample(TIP.copy(this.rightArm.start).lerp(this.rightArm.end, 0.5));
      sample(this.rightArm.end);
    }
    // Keep contact latched while tracking is occluded by an overlapping hand.
    if (distance === Infinity) return false;
    if (distance > (this.S * 0.078) ** 2) this.armContact = false;
    if (this.armContact || distance > (this.S * 0.055) ** 2) return false;
    this.armContact = true;
    if (!enabled || this.typing || right.objectPinched || right.selectDown) return false;
    const tip = this.os.visible ? this.wristFingertip(right) : null;
    if (tip && this.os.nearControl(tip)) return false;
    this.toggleWrist();
    this.pulse(this.hands.indexOf(right), 0.25, 16);
    return true;
  }

  showFiles(picker: FilePicker) {
    this.files = new WristFiles(picker);
    this.os.setTab(this.os.tabIndex('FILES'));
    if (!this.os.visible && !this.needsPlace) this.toggleWrist();
  }

  closeFiles(keepPanel = false) {
    this.files = undefined;
    if (!keepPanel) this.os.hide();
    this.os.setTab(keepPanel ? this.os.tabIndex('FILES') : 0);
  }

  private toggleWrist() {
    this.os.toggle(this.headLocal, this.headLocalQ);
    this.cancelThumbstick();
    this.consumeSelects();
    for (const hand of this.hands) hand.wristTarget = null;
    audio.blip(this.os.visible ? 810 : 440, 0.07, 'triangle', 0.065);
  }

  private updateObjectGrab(hand: Hand, i: number) {
    if (!hand.source?.hand) return;
    const { 'thumb-tip': thumb, 'index-finger-tip': index } = hand.tracked.joints;
    const wrist = hand.tracked.joints.wrist;
    const tracked = hand.tracked.visible && !!thumb?.visible && !!index?.visible;
    const holding = this.os.grabbedBy === i ? this.os : this.clippy.grabbedBy === i ? this.clippy : null;
    const summoned = !!this.app.clippy()?.isSummoned;
    const now = performance.now();
    // Keep the last grip point through a brief occlusion between the fingers.
    const available = !!holding && (holding === this.os || summoned);
    if (available && !tracked && now - hand.grabTrackedAt < 120) return;
    const wasPinched = hand.objectPinched;
    const pinched = (holding === this.os && hand.selectDown && hand.tracked.visible && !!wrist?.visible) ||
      (tracked && indexPinch(hand.tracked, wasPinched));
    hand.objectPinched = pinched;
    if (!pinched || (holding && !available)) {
      holding?.releaseGrab(i);
      return;
    }

    // Both joint positions and grab targets use the rig's unscaled reference space.
    if (holding === this.os) {
      if (wrist?.visible) {
        hand.grabTrackedAt = now;
        this.os.moveGrab(wrist.position, this.headLocal);
      }
      return;
    }
    if (!thumb || !index) return;
    GRAB_POINT.copy(thumb.position).lerp(index.position, 0.5);
    if (holding === this.clippy) {
      hand.grabTrackedAt = now;
      this.clippy.moveGrab(GRAB_POINT);
    }
    else if (!wasPinched && this.grabOwner === null && !this.swim.active && !this.follow && !this.world.transitioning &&
      (this.os.visible ? !!wrist?.visible && this.os.tryGrab(i, wrist.position, GRAB_POINT)
        : summoned && this.clippy.tryGrab(i, GRAB_POINT))) {
      if (this.clippy.grabbedBy === i) hand.clippyTouch = 'grab';
      this.claimGrab(hand);
    }
  }

  private claimGrab(hand: Hand) {
    this.consumeSelects();
    hand.grabTrackedAt = performance.now();
    this.gloves.select(hand.mount);
    audio.blip(615, 0.045, 'triangle', 0.065);
  }

  private wristFingertip(hand: Hand, finger = 0) {
    if (hand.source?.hand) {
      const tip = hand.tracked.joints[FINGERTIPS[finger]];
      return hand.tracked.visible && tip?.visible ? tip.getWorldPosition(TIP) : null;
    }
    return hand.source && finger === 0 && this.gloves.jointWorld(hand.mount, 'index-finger-tip', TIP) ? TIP : null;
  }

  private handsAtKeyboard() {
    if (!this.os.keyboardVisible) return false;
    for (const hand of this.hands) {
      if (!hand.source?.hand) continue;
      for (let finger = 0; finger < FINGERTIPS.length; finger++) {
        const tip = this.wristFingertip(hand, finger);
        if (tip && this.os.nearKeyboard(tip, this.typing)) return true;
      }
    }
    return false;
  }

  private touchWrist(hand: Hand, i: number, enabled: boolean) {
    if (!enabled) {
      this.os.clearHand(i);
      return null;
    }
    const count = hand.source?.hand && this.os.keyboardVisible ? FINGERTIPS.length : 1;
    let feedback = null;
    for (let finger = 0; finger < count; finger++) {
      const tap = this.os.touch(this.wristFingertip(hand, finger), i, finger);
      if (!tap) continue;
      // Each downstroke is already latched per finger. Share only the hand's feedback ring.
      tap.use?.();
      feedback ??= tap;
    }
    return feedback;
  }

  private touchHands(dt: number, enabled: boolean) {
    const clippy = this.app.clippy();
    const radius = Math.min(1.8, this.S * 0.014);
    const wrist = this.os.visible;
    for (const [i, hand] of this.hands.entries()) {
      if (this.grabOwner === i) {
        hand.touch.update(dt, null, this.S);
        continue;
      }
      const tracked = !!hand.source?.hand;
      const touching = enabled && (!tracked || (wrist && this.typing) || (!hand.selectDown && !hand.objectPinched && !hand.scenePinched));
      let hit = wrist ? this.touchWrist(hand, i, touching) : null;
      if (!wrist && hand.source && touching) {
        // A controller grip is already a closed hand. Use the pointing finger to poke with it.
        const tips = tracked ? FINGERTIPS : FINGERTIPS.slice(0, 1);
        for (const finger of tips) {
          if (!this.gloves.jointWorld(hand.mount, finger, TIP)) continue;
          hit = this.clippy.touch(TIP, this.S * 0.014, clippy, !tracked);
          if (!hit) {
            hit = this.world.xrTouch(TIP, radius);
            // Keep the touch latched until withdrawal, without shortcutting a walk through the door.
            if (hit?.use && this.world.rig.mode === 'walk' && this.movingThroughDoor > 0) hit.use = undefined;
          }
          if (hit) break;
        }
      }
      if (tracked) {
        // A bare-finger tap talks on withdrawal. The same contact can become a grab while held.
        if (wrist || !touching || !hand.tracked.visible) {
          if (hand.clippyTouch === 'tap') hand.clippyTouch = 'none';
        } else if (hit?.key === this.clippy.root) {
          if (hand.objectPinched || this.grabOwner !== null) hand.clippyTouch = 'grab';
          if (hand.clippyTouch === 'grab') hit = null;
          else hand.clippyTouch = 'tap';
        } else {
          if (hand.clippyTouch === 'tap' && !hand.objectPinched && clippy?.isSummoned) this.clippy.finishTap(clippy);
          hand.clippyTouch = 'none';
        }
      }
      if (hand.touch.update(dt, hit, this.S)) {
        this.gloves.select(hand.mount);
        this.pulse(i, 0.23, 16);
        if (!wrist) {
          audio.blip(615, 0.045, 'triangle', 0.065);
          hit?.use?.();
        }
      }
    }
  }

  /**
   * three culls with one frustum around both eyes, but it adds the eye separation (world units) to
   * the near plane (view units): under a scaled rig that pushes the near plane out by the scale
   * and culls everything in front of you. Swap in a conservative wide frustum from the mid-eye.
   */
  private cullingFrustum() {
    const xrCam = this.renderer.xr.getCamera();
    const views: THREE.PerspectiveCamera[] = xrCam.cameras;
    if (!views.length) return;
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const sc = new THREE.Vector3();
    views[0].matrixWorld.decompose(p, q, sc);
    if (views.length > 1) p.lerp(new THREE.Vector3().setFromMatrixPosition(views[1].matrixWorld), 0.5);
    xrCam.matrixWorld.compose(p, q, sc);
    xrCam.matrixWorldInverse.copy(xrCam.matrixWorld).invert();
    const n = this.head.near;
    const w = n * Math.tan(THREE.MathUtils.degToRad(70)); // 140° wide covers both eyes' asymmetric FOVs
    xrCam.projectionMatrix.makePerspective(-w, w, w, -w, n, this.head.far);
    xrCam.projectionMatrixInverse.copy(xrCam.projectionMatrix).invert();
  }

  private readHead() {
    const xrCam = this.renderer.xr.getCamera();
    // typed as a stereo pair, but a handheld/passthrough session can have a single view
    const views: THREE.Camera[] = xrCam.cameras;
    if (views.length >= 2) this.headLocal.copy(views[0].position).add(views[1].position).multiplyScalar(0.5);
    else if (views.length === 1) this.headLocal.copy(views[0].position);
    else return;
    this.headLocalQ.copy(views[0].quaternion);
  }

  private updateBlink(dt: number) {
    const b = this.blink;
    const u = this.comfort.material.uniforms.uBlink;
    if (!b) {
      if (this.fade > 0) {
        u.value = this.fade;
        this.fade = Math.max(0, this.fade - dt / 0.25);
      } else u.value = 0;
      return;
    }
    this.fade = 0;
    b.t += dt;
    const OUT = 0.1;
    const IN = 0.18;
    if (b.t < OUT) u.value = b.t / OUT;
    else {
      if (!b.done) {
        b.done = true;
        const eye = this.headWorld();
        const w = this.world;
        if (b.landing && !w.transitioning && !w.rig.walkBlocked && b.passage === w.walkPassage) {
          const destination = b.landing.clone();
          destination.y += this.headLocal.y * this.S;
          if (b.passage || (!w.xrTeleportBlocked(destination) && !w.xrTeleportBlocked(b.landing))) {
            if (b.passage) {
              w.rig.walkCollision(destination, eye);
              destination.y = w.rig.walkFloor - EYE_HEIGHT + this.headLocal.y;
            }
            eye.copy(destination);
            this.lastEye = null;
            this.swimLift = 0;
            this.vel.set(0, 0, 0);
          }
        }
        this.place(eye, this.headYaw() + b.turn);
      }
      u.value = Math.max(0, 1 - (b.t - OUT) / IN);
      if (b.t > OUT + IN) this.blink = null;
    }
  }

  // ------------------------------------------------------------------ input
  private gamepad(i: number) {
    return this.hands[i]?.source?.gamepad ?? null;
  }

  private stick(gp: Gamepad) {
    const a = gp.axes;
    return a.length >= 4 ? { x: a[2], y: a[3] } : { x: a[0] ?? 0, y: a[1] ?? 0 };
  }

  private side(hand: 'left' | 'right') {
    return this.hands.findIndex((h) => h.source?.handedness === hand && h.source.gamepad);
  }

  private get thumbBusy() {
    return this.teleportAiming || this.thumbstick.contact || !!this.thumbTurn || !!this.blink?.landing;
  }

  private get gestureBusy() {
    return this.crawl.active || this.thumbBusy || this.grabOwner !== null || !!this.scenePinch || this.swim.active;
  }

  private consumeSelects() {
    for (const h of this.hands) {
      if (h.selectDown) h.consumed = true;
      h.pinchUntilFrame = 0;
    }
    this.world.clearXrSelection();
  }

  private canUseThumb(hand: Hand) {
    const w = this.world;
    return !!hand.source?.hand && hand.source.handedness === 'right' && hand.tracked.visible && !hand.selectDown &&
      !this.os.visible && this.grabOwner === null && !this.scenePinch && !this.swim.active && !this.crawl.active &&
      !this.follow && !w.rig.flying && !w.transitioning && !w.roomMap;
  }

  private cancelThumbstick() {
    this.thumbstick.reset();
    this.thumbPad.visible = false;
    this.teleport.hide();
    this.teleportAiming = false;
    this.thumbTurn = null;
    if (this.blink?.landing) this.blink = null;
  }

  private updateThumbstick(hand: Hand | undefined, dt: number) {
    if (this.blink?.landing) return;
    const w = this.world;
    if (hand?.source?.gamepad && !hand.source.hand && w.rig.mode === 'walk') {
      if (!hand.ctl.visible || this.os.visible || this.follow || w.transitioning || w.rig.flying || w.rig.walkBlocked ||
          w.roomMap || this.grabOwner !== null) return this.cancelThumbstick();
      if (hand.source.gamepad.buttons[3]?.pressed) {
        this.teleportAiming = true;
        this.vel.set(0, 0, 0);
        this.consumeSelects();
      } else if (this.teleportAiming) this.confirmJump();
      return;
    }
    if (!hand || !this.canUseThumb(hand) || !this.thumbstick.available(hand.tracked)) return this.cancelThumbstick();
    const held = this.thumbstick.contact;
    this.headRight.set(1, 0, 0).applyQuaternion(this.headLocalQ).setY(0).normalize();
    const gesture = this.thumbstick.update(hand.tracked, this.headRight, dt, this.teleportAiming);
    if (!held && this.thumbstick.contact) {
      this.consumeSelects();
      this.vel.set(0, 0, 0);
      hand.objectPinched = false;
    }
    if (this.thumbstick.move.lengthSq() || this.world.rig.walkBlocked) this.teleportAiming = false;
    if (!gesture) return;
    if (gesture === 'left' || gesture === 'right') {
      this.thumbTurn = { elapsed: 0, angle: gesture === 'left' ? THUMB_TURN : -THUMB_TURN };
      return;
    }

    if (this.world.rig.walkBlocked) return;
    if (gesture === 'tap') {
      this.teleportAiming = true;
      this.vel.set(0, 0, 0);
      audio.blip(740, 0.06, 'triangle', 0.07);
      return;
    }
    this.confirmJump();
  }

  private confirmJump() {
    if (this.teleport.valid) {
      this.blink = { t: 0, turn: 0, done: false, landing: this.teleport.landing.clone(), passage: this.world.walkPassage };
      this.thumbTurn = null;
      audio.blip(940, 0.07, 'triangle', 0.07);
    }
    this.teleportAiming = false;
    this.teleport.hide();
  }

  private updateThumbHint(hand?: Hand) {
    const hint = this.thumbHint.mesh;
    const controller = hand?.source?.gamepad && !hand.source.hand;
    const wrist = controller ? hand.ctl : hand?.tracked.joints.wrist;
    const stick = this.thumbstick;
    hint.visible = !!wrist?.visible && this.teleport.root.visible && (this.teleportAiming || stick.showPad);
    if (!hint.visible || !wrist) return;
    const lines = stick.walking ? ['#MOVE HAND TO STEER', 'Lift thumb to stop']
      : this.teleportAiming || stick.releaseJump
        ? this.teleport.valid ? [controller ? '~AIM CONTROLLER' : '~AIM WITH WRIST', controller || stick.contact ? '#Release to jump' : '#Tap side again to jump']
          : ['@NO LANDING', 'Aim along clear floor']
        : ['~PUSH HAND TO WALK', 'Hold still to aim a jump'];
    const key = lines.join(' ');
    if (key !== this.thumbHintText) {
      this.thumbHint.draw(lines);
      this.thumbHintText = key;
    }
    hint.position.copy(wrist.position);
    hint.position.y += 0.085;
    hint.lookAt(this.headWorld());
  }

  private updateTeleportPreview(hand: Hand, dt: number) {
    const w = this.world;
    if (!hand.source?.hand) {
      this.castRay.origin.copy(hand.ctl.position);
      this.castRay.direction.copy(FORWARD).applyQuaternion(hand.ctl.quaternion);
    } else if (!this.thumbstick.cast(hand.tracked, this.castRay)) return this.teleport.hide();
    if (!this.teleport.root.visible) this.castDirection.copy(this.castRay.direction);
    else this.castDirection.lerp(this.castRay.direction, 1 - Math.exp(-dt * 22)).normalize();
    this.castRay.direction.copy(this.castDirection);
    this.castRay.applyMatrix4(this.rig.matrixWorld);
    const floor = w.rig.mode === 'walk' && !w.rig.zeroGravity ? w.rig.walkFloor - EYE_HEIGHT
      : w.view === 'city' ? Math.max(0, this.rig.position.y) : this.rig.position.y;
    this.teleport.update(this.castRay, w, floor, this.headLocal.y * this.S, this.S, this.scaleMode === 'table');
  }

  private smoothTurn(dt: number) {
    const turn = this.thumbTurn;
    if (turn && dt > 0) {
      const before = THREE.MathUtils.smoothstep(turn.elapsed, 0, THUMB_TURN_TIME);
      turn.elapsed += dt;
      const angle = turn.angle * (THREE.MathUtils.smoothstep(turn.elapsed, 0, THUMB_TURN_TIME) - before);
      this.place(this.headWorld(), this.headYaw() + angle);
      this.turnRate = angle / dt;
      if (turn.elapsed >= THUMB_TURN_TIME) this.thumbTurn = null;
      return;
    }
    if (this.thumbstick.contact) {
      this.turnRate = -this.thumbstick.turn * TURN_RATE * 0.7;
      if (this.turnRate) this.place(this.headWorld(), this.headYaw() + this.turnRate * dt);
      return;
    }
    const gp = this.gamepad(this.side('right'));
    const flow = this.world.view === 'function' && gp?.buttons[1]?.pressed;
    if (!gp || flow || this.teleportAiming || this.blink || this.follow || this.world.transitioning || this.world.rig.walkBlocked) {
      this.turnRate = 0;
      return;
    }
    const x = this.stick(gp).x;
    const input = Math.max(0, Math.abs(x) - 0.2) / 0.8;
    const target = -Math.sign(x) * TURN_RATE * input ** 1.4;
    this.turnRate = THREE.MathUtils.lerp(this.turnRate, target, 1 - Math.exp(-dt * 16));
    if (Math.abs(this.turnRate) > 0.002) this.place(this.headWorld(), this.headYaw() + this.turnRate * dt);
  }

  private updateCrawl(dt: number) {
    const w = this.world;
    if (w.rig.mode !== 'walk' || w.roomMap || w.rig.flying || this.follow || w.transitioning || this.blink ||
        this.os.visible || this.grabOwner !== null || this.scenePinch || this.thumbBusy || w.rig.walkBlocked) {
      this.crawl.reset();
      return;
    }
    const left = this.hands.find(h => h.source?.handedness === 'left' && h.source.hand);
    const right = this.hands.find(h => h.source?.handedness === 'right' && h.source.hand);
    const wrist = (h?: Hand) => {
      const joint = h?.tracked.joints.wrist;
      if (!h?.tracked.visible || !joint?.visible) return;
      const offset = this.swimOffset.subVectors(joint.position, this.headLocal);
      if (offset.y < -1.1 || offset.y > 0.4) return;
      return joint.position;
    };
    const grasp = (h?: Hand) => !!h && (h.objectPinched || h.selectDown || swimGrip(h.tracked));
    const grabL = grasp(left), grabR = grasp(right);
    const forward = this.swimHeading.copy(FORWARD).applyQuaternion(this.headLocalQ).setY(0).normalize();
    this.crawl.update(dt, forward, wrist(left), wrist(right), grabL, grabR, w.inCorridor, this.headLocal);
    if (this.crawl.active) {
      this.consumeSelects();
      this.swim.reset();
    }
  }

  private swimWrist(side: 'left' | 'right'): THREE.Vector3 | undefined {
    const hand = this.hands.find(h => h.source?.handedness === side);
    if (!hand?.source) return;
    if (!hand.source.hand) return hand.grip.visible && hand.source.gamepad?.buttons[1]?.pressed ? hand.grip.position : undefined;
    const { wrist } = hand.tracked.joints;
    hand.swimPinch = !!wrist?.visible &&
      !hand.scenePinched && swimGrip(hand.tracked, hand.swimPinch);
    if (hand.swimPinch) return wrist?.position;
  }

  private openSwimWrist(side: 'left' | 'right') {
    const hand = this.hands.find(h => h.source?.hand && h.source.handedness === side && !h.selectDown && !h.scenePinched);
    const wrist = hand && openWrist(hand.tracked, this.swim.active ? 1.32 : 1.45);
    if (!wrist) return;
    const offset = this.swimOffset.subVectors(wrist, this.headLocal);
    if (offset.y > 0.12 || offset.y < -0.92 || offset.dot(this.swimHeading) < 0.025) return;
    return wrist;
  }

  private sceneGrip(side: 'left' | 'right', out: THREE.Vector3) {
    const h = this.hands.find(hand => hand.source?.hand && hand.source.handedness === side);
    if (!h) return false;
    const thumb = h.tracked.joints['thumb-tip'], index = h.tracked.joints['index-finger-tip'];
    h.scenePinched = !this.thumbBusy && indexPinch(h.tracked, h.scenePinched);
    if (!h.scenePinched || !thumb || !index) return false;
    out.copy(thumb.position).lerp(index.position, 0.5);
    return true;
  }

  private updateScenePinch(dt: number) {
    const w = this.world;
    const walking = w.rig.mode === 'walk';
    const left = this.sceneGrip('left', this.leftPinch);
    const right = this.sceneGrip('right', this.rightPinch);
    if (!left || !right || (walking && (w.rig.flying || this.follow)) || w.roomMap || w.transitioning || w.rig.walkBlocked ||
      this.grabOwner !== null || !this.app.status().ready) {
      this.scenePinch = null;
      return false;
    }

    const mid = this.pinchMidpoint.copy(this.leftPinch).lerp(this.rightPinch, 0.5);
    const grip = this.scenePinch;
    if (!grip || grip.walking !== walking) {
      if (this.leftPinch.distanceTo(this.rightPinch) < 0.13) return false;
      const direction = mid.clone().sub(this.headLocal);
      if (direction.lengthSq() < 0.01) direction.copy(FORWARD).applyQuaternion(this.headLocalQ);
      if (walking && !w.rig.zeroGravity) {
        direction.y = 0;
        if (direction.lengthSq() < 0.01) direction.copy(FORWARD).applyQuaternion(this.headLocalQ).setY(0);
      }
      direction.normalize();
      const rightAxis = walking && !w.rig.zeroGravity
        ? new THREE.Vector3(1, 0, 0).applyAxisAngle(UP, yawOf(this.headLocalQ)) : undefined;
      const gesture = new SceneGesture(rightAxis);
      gesture.update(this.leftPinch, this.rightPinch, dt, this.headLocal);
      if (walking) {
        this.scenePinch = { gesture, walking, direction };
      } else {
        direction.applyQuaternion(this.rig.quaternion);
        const eye = this.headWorld();
        const overview = this.tableAnchor();
        const depth = Math.max(2 * this.S, overview.target.clone().sub(eye).dot(direction));
        const pivot = w.xrNavigationAnchor(new THREE.Ray(eye, direction), depth, this.S * 0.35);
        // A ray grazing the horizon can otherwise swing the viewer around a point miles away.
        const reach = this.scaleMode === 'table' ? 2 * this.S : THREE.MathUtils.clamp(2 * w.xrClearance(eye), 3 * this.S, 80 * this.S);
        pivot.sub(eye).clampLength(0, reach).add(eye);
        this.scenePinch = {
          gesture, walking, pivot,
          maxDistance: Math.max(eye.distanceTo(pivot), overview.S * 4),
          maxScale: Math.max(this.S, overview.S * 4),
        };
      }
      this.consumeSelects();
      w.rig.stop();
      this.follow = false;
      this.blink = null;
      this.turnRate = 0;
      this.vel.set(0, 0, 0);
      this.swim.reset();
      audio.blip(730, 0.06, 'triangle', 0.07);
      return true;
    }

    const { gesture } = grip;
    gesture.update(this.leftPinch, this.rightPinch, dt, this.headLocal);
    const eye = this.headWorld();
    this.turnRate = dt > 0 ? gesture.turn / dt : 0;
    const yaw = this.headYaw() + gesture.turn;
    if (grip.walking) {
      // Use the same hand-to-floor gain as a crawl. Keep spread independent of drag.
      if (gesture.turn) this.place(eye, yaw);
      const step = gesture.pan.multiplyScalar(w.rig.zeroGravity ? -1 : -WALK_DRAG_GAIN)
        .addScaledVector(grip.direction, -Math.log(gesture.ratio));
      this.walkLocomotion(dt, step.applyQuaternion(this.rig.quaternion));
      this.engine.touch();
      return true;
    }
    const { pivot } = grip;
    const offset = this.pinchPosition.subVectors(eye, pivot);
    const distance = offset.length();
    const table = this.scaleMode === 'table';
    let ratio = gesture.ratio;
    if (table) {
      const scale = THREE.MathUtils.clamp(this.S * ratio, 1, grip.maxScale);
      ratio = scale / this.S;
      this.S = scale;
      this.rig.scale.setScalar(scale);
    } else if (distance > 0) {
      // Evaluate from the actual eye every frame, so pushing into a wall cannot build up movement.
      const min = Math.min(distance, this.S * 0.45);
      ratio = THREE.MathUtils.clamp(distance * ratio, min, Math.max(distance, grip.maxDistance)) / distance;
    }
    const drag = gesture.pan.applyQuaternion(this.rig.quaternion).multiplyScalar(-panGain(distance, this.S, table));
    pivot.add(drag);
    const position = offset.multiplyScalar(ratio).applyAxisAngle(UP, gesture.turn).add(pivot);
    if (!table && w.view === 'city') w.collidePoint(position, eye);
    this.place(position, yaw);
    this.engine.touch();
    return true;
  }

  private get swimTurnRate() {
    const rig = this.world.rig;
    return rig.mode === 'walk' && !rig.zeroGravity ? WALK_TURN_RATE : SWIM_TURN_RATE;
  }

  private swimTarget(dt: number, speed: number, planar: boolean) {
    const w = this.world;
    const blocked = this.grabOwner !== null || this.thumbBusy ||
      w.transitioning || w.rig.walkBlocked || w.roomMap
      || (w.rig.mode === 'walk' && (this.blink || this.follow || w.rig.flying));
    if (blocked) {
      this.swim.reset();
      return this.swim.velocity;
    }
    const wasActive = this.swim.active;
    let left = this.swimWrist('left'), right = this.swimWrist('right');
    let stroke: THREE.Vector3 | undefined;
    this.swimDirection.copy(FORWARD).applyQuaternion(this.headLocalQ);
    this.swimHeading.copy(this.swimDirection).setY(0).normalize();
    if (!left || !right) {
      left ??= this.openSwimWrist('left');
      right ??= this.openSwimWrist('right');
      if (left && right && left.distanceToSquared(right) > 0.14 ** 2) {
        const pitch = THREE.MathUtils.clamp(this.swimDirection.y, -0.43, 0.43);
        stroke = this.swimDirection.copy(this.swimHeading).multiplyScalar(Math.sqrt(1 - pitch * pitch)).setY(pitch);
      } else left = right = undefined;
    }
    const walking = w.rig.mode === 'walk' && !w.rig.zeroGravity;
    const velocity = this.swim.update(dt, left, right, planar, stroke, this.headLocal, walking ? this.swimHeading : undefined);
    if (this.swim.active && !wasActive) {
      this.consumeSelects();
      if (!stroke) audio.blip(510, 0.055, 'triangle', 0.07);
    }
    if (this.swim.active && (velocity.lengthSq() > 0 || Math.abs(this.swim.turn) > 0.005) && (this.follow || w.rig.flying)) {
      w.rig.stop();
      this.follow = false;
      this.blink = null;
    }
    if (Math.abs(this.turnRate) <= 0.002 && Math.abs(this.swim.turn) > 0.005) {
      this.place(this.headWorld(), this.headYaw() + this.swim.turn * this.swimTurnRate * dt);
    }
    return velocity.applyQuaternion(this.rig.quaternion).multiplyScalar(speed);
  }

  private locomotion(dt: number) {
    if (this.world.rig.mode === 'walk') return this.walkLocomotion(dt);
    this.lastEye = null;
    this.swimLift = 0;
    const want = new THREE.Vector3();
    const L = this.side('left');
    const R = this.side('right');
    const eye = this.headWorld();
    const gain = this.scaleMode === 'life' ? travelGain(this.world.xrClearance(eye)) : 1;
    const speed = SPEED[this.scaleMode] * this.S * gain;
    const q = this.steerQ();
    let boost = 1;
    if (L >= 0) {
      const gp = this.gamepad(L)!;
      const s = this.stick(gp);
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
      const right = new THREE.Vector3().crossVectors(fwd, UP).normalize();
      const radius = Math.hypot(s.x, s.y);
      if (radius > 0.12) {
        const power = ((Math.min(1, radius) - 0.12) / 0.88) ** 2;
        want.addScaledVector(fwd, -s.y).addScaledVector(right, s.x).setLength(power);
      }
      if (gp.buttons[1]?.pressed) boost = 4;
    }
    const gripR = R >= 0 && !!this.gamepad(R)!.buttons[1]?.pressed;
    if (R >= 0 && !(gripR && this.world.view === 'function')) {
      const s = this.stick(this.gamepad(R)!);
      if (Math.abs(s.y) > 0.25) want.y += -Math.sign(s.y) * (Math.abs(s.y) - 0.25) * 1.3;
    }
    if (this.thumbBusy) {
      want.copy(this.thumbstick.move).applyQuaternion(this.rig.quaternion);
      boost = 1;
    }
    want.clampLength(0, 1).multiplyScalar(speed * boost);
    if (want.lengthSq() > 0 || Math.abs(this.turnRate) > 0.002) this.swim.reset();
    else {
      const swimSpeed = SWIM_SPEED[this.scaleMode] * this.S * gain;
      want.copy(this.swimTarget(dt, this.scaleMode === 'life' ? Math.max(SWIM_NEAR, swimSpeed) : swimSpeed, false));
    }
    if ((this.follow || this.world.transitioning) && want.lengthSq() < 1e-6) {
      this.vel.set(0, 0, 0);
      return;
    }
    this.vel.lerp(want, 1 - Math.exp(-dt * (want.lengthSq() ? 10 : 16)));
    if (this.vel.lengthSq() < 1e-6 * speed * speed) return;
    if (this.follow) {
      // the stick takes over from a flight
      this.world.rig.stop();
      this.follow = false;
    }
    const destination = eye.clone().addScaledVector(this.vel, dt);
    if (this.scaleMode !== 'table' && this.world.view === 'city') this.world.collidePoint(destination, eye);
    this.rig.position.add(destination.sub(eye));
    this.engine.touch();
  }

  /** Follow bends with the travel input, never rotate the headset for the user. */
  private guideCorridor(motion: THREE.Vector3, handMotion: boolean) {
    const speed = motion.length();
    // A recovery between hand pulls must keep the same direction through a bend.
    if (speed < 1e-5) return;
    const wr = this.world.rig;
    const eye = this.headWorld();
    const forward = wr.walkHeading(eye, 1)?.setY(0).normalize();
    if (!forward) return;
    const heading = new THREE.Vector3(0, 0, -1).applyAxisAngle(UP, this.headYaw());
    const longitudinal = motion.dot(heading);
    // Leave strafing alone. Keep the direction of a held stick through a bend,
    // even if the path doubles back while the viewer keeps looking straight ahead.
    if (Math.abs(longitudinal) < speed * 0.5) return;
    if (!this.corridorFacing) this.corridorFacing = heading.dot(forward) < 0 ? -1 : 1;
    const tangent = longitudinal * this.corridorFacing < 0 ? wr.walkHeading(eye, -1)?.setY(0).normalize() : forward;
    if (tangent) motion.copy(tangent).multiplyScalar(speed * (handMotion ? 1 : Math.min(1.7, wr.corridorSpeed() ?? 1)));
  }

  /** Stick, swim, pinch and real headset movement all cross the same door thresholds. */
  private walkLocomotion(dt: number, pinch?: THREE.Vector3) {
    const w = this.world;
    const wr = w.rig;
    if (this.scaleMode !== 'life') this.setScale('life');
    const busy = this.follow || wr.flying || wr.walkBlocked || w.transitioning || w.roomMap;
    const canLift = !busy && !wr.zeroGravity && !w.inPassage && (w.view === 'city' || !!w.room);
    const eyeFloor = wr.walkFloor - EYE_HEIGHT + this.headLocal.y;
    const liftLimit = w.room ? Math.max(0, w.room.ceilingY - WALK_RADIUS - eyeFloor) : Infinity;
    const previousLift = canLift ? this.swimLift : 0;
    const want = new THREE.Vector3();
    const L = this.side('left');
    const R = this.side('right');
    const sprint = L >= 0 && !!this.gamepad(L)!.buttons[1]?.pressed;
    const speed = sprint ? RUN : WALK;
    const handSpeed = wr.zeroGravity ? SWIM_NEAR : WALK_HAND_SPEED;
    let crawling = false;
    if (!busy && !pinch && !this.thumbBusy) {
      const left = L >= 0 ? this.stick(this.gamepad(L)!) : { x: 0, y: 0 };
      const right = R >= 0 ? this.stick(this.gamepad(R)!) : { x: 0, y: 0 };
      // The left stick strafes. The right stick alone can drive and steer on a floor.
      const radius = Math.hypot(left.x, left.y);
      if (radius > 0.14) {
        want.set(left.x, 0, left.y).setLength((Math.min(1, radius) - 0.14) / 0.86);
        if (wr.zeroGravity) want.applyQuaternion(this.headLocalQ).applyQuaternion(this.rig.quaternion);
        else want.applyAxisAngle(UP, this.headYaw());
        want.multiplyScalar(speed);
      }
      if (Math.abs(right.y) > 0.23) {
        const amount = Math.sign(right.y) * (Math.abs(right.y) - 0.23) / 0.77;
        if (wr.zeroGravity) want.y -= amount * WALK;
        else if (radius <= 0.14) want.set(0, 0, amount * WALK).applyAxisAngle(UP, this.headYaw());
      }
      if (want.lengthSq() > 0 || Math.abs(this.turnRate) > 0.002) this.swim.reset();
      else if (this.crawl.active) {
        crawling = true;
        want.copy(this.swimHeading).applyQuaternion(this.rig.quaternion).multiplyScalar(handSpeed * this.crawl.power);
      } else {
        want.copy(this.swimTarget(dt, handSpeed, !wr.zeroGravity && !canLift));
        if (!wr.zeroGravity) want.y *= SWIM_NEAR / handSpeed;
      }
    } else if (this.thumbBusy) {
      this.swim.reset();
      if (!busy) want.copy(this.thumbstick.move).applyQuaternion(this.rig.quaternion).multiplyScalar(WALK);
    }
    if (pinch && !wr.zeroGravity) pinch.y = 0;
    if (!busy && w.inCorridor) this.guideCorridor(pinch ?? want, !!pinch || this.crawl.active || this.swim.active);
    else this.corridorFacing = 0;
    if (busy) this.swim.reset();
    if (pinch) pinch.clampLength(0, handSpeed * dt);
    // Only a deliberate downward stroke lifts you off the floor. A horizontal stroke can still walk into a door.
    if (canLift && previousLift === 0 && want.y < Math.max(SWIM_LIFT_THRESHOLD, Math.hypot(want.x, want.z) * 0.55)) {
      want.y = this.vel.y = 0;
    }
    if (busy || pinch) this.vel.set(0, 0, 0);
    // Crawl already filters wrist velocity. A second easing pass eats short pulls and coasts on release.
    else if (crawling) this.vel.copy(want);
    else this.vel.lerp(want, 1 - Math.exp(-dt * (want.lengthSq() ? 13 : 20)));
    const lift = previousLift + this.vel.y * dt;
    this.swimLift = canLift ? THREE.MathUtils.clamp(lift, 0, liftLimit) : 0;
    if (canLift && this.swimLift !== lift) this.vel.y = 0;
    const airborne = previousLift > 0 || this.swimLift > 0;
    const aboveStreet = airborne && w.view === 'city';
    const startX = this.rig.position.x;
    const startZ = this.rig.position.z;
    if (!busy && !this.lastEye) this.lastEye = this.headWorld();
    if (pinch && !busy) this.rig.position.add(pinch);
    else this.rig.position.addScaledVector(this.vel, dt);
    // Floors carry the rig except during a camera flight. Swim lift is relative to that floor.
    if (!this.follow && !wr.zeroGravity) this.rig.position.y = wr.walkFloor - EYE_HEIGHT + this.swimLift;
    this.rig.updateMatrixWorld(true);
    const eye = this.headWorld();
    if (this.lastEye && !busy) {
      const d = eye.clone().sub(this.lastEye);
      if (Math.hypot(d.x, d.z) > dt * 0.12) this.movingThroughDoor = 0.22;
      const steps = Math.ceil(d.length() / WALK_STEP);
      // more than a few metres in a frame is a teleport, not a step
      if (steps > 0 && steps <= 40) {
        d.divideScalar(steps);
        const p = this.lastEye.clone();
        const from = new THREE.Vector3();
        for (let i = 0; i < steps && !wr.walkBlocked; i++) {
          from.copy(p);
          p.add(d);
          if (aboveStreet) w.collideStreetSwim(p, from, eyeFloor);
          else wr.walkCollision(p, from);
        }
        this.rig.position.x += p.x - eye.x;
        this.rig.position.z += p.z - eye.z;
        // a corridor ramp or the room just entered changes the floor under the feet
        if (aboveStreet) {
          this.swimLift = Math.max(0, p.y - eyeFloor);
          if (p.y > eye.y && this.vel.y < 0) this.vel.y = 0;
        }
        if (wr.zeroGravity) this.rig.position.y += p.y - eye.y;
        else if (!this.follow) this.rig.position.y = wr.walkFloor - EYE_HEIGHT + this.swimLift;
        this.rig.updateMatrixWorld(true);
      }
    }
    this.lastEye = busy || wr.mode !== 'walk' ? null : this.headWorld();
    const moved = !busy && !airborne && !wr.zeroGravity && !wr.walkBlocked && (pinch ?? want).lengthSq() > 0;
    wr.walkStride(moved ? Math.hypot(this.rig.position.x - startX, this.rig.position.z - startZ) : 0, dt, speed, sprint);
    if (this.vel.lengthSq() > 1e-4) this.engine.touch();
  }

  private edge(i: number, b: number) {
    const gp = this.gamepad(i);
    if (!gp) return false;
    const now = !!gp.buttons[b]?.pressed;
    const was = !!this.hands[i].pressed[b];
    this.hands[i].pressed[b] = now;
    return now && !was;
  }

  private input(dt: number) {
    const L = this.side('left');
    const R = this.side('right');
    const st = this.app.status();
    const walking = this.world.rig.mode === 'walk';
    const inside = walking && this.world.view === 'interior';
    if (!st.ready || walking || this.os.visible || this.gestureBusy ||
      this.hands.some(h => h.scenePinched || h.selectDown) || this.follow || this.world.transitioning || this.clippy.hovering) this.streetGesture.reset();
    else {
      const tracked = (side: 'left' | 'right') => this.hands.find(h => h.source?.hand && h.source.handedness === side)?.tracked;
      if (this.streetGesture.update(dt, tracked('left'), tracked('right'), this.headLocal, this.headLocalQ)) this.app.street();
    }
    if (R >= 0) {
      const grip = !!this.gamepad(R)!.buttons[1]?.pressed;
      // A uses the current door or opens the core / selected block.
      // Right grip + A switches between the streets and City orbit.
      if (this.edge(R, 4)) this.app.key(grip ? walking && !inside ? 'o' : 'g' : 'Enter');
      if (this.edge(R, 5)) this.app.key('Escape');
      if (this.edge(R, 3) && !walking) this.app.key('h'); // stick click: overview
      const hand = this.hands[R];
      const s = this.stick(this.gamepad(R)!);
      if (grip && this.world.view === 'function') {
        // grip + flick: walk the control flow (↓ fall-through, → taken, ↑ predecessor, ← back)
        const m = Math.max(Math.abs(s.x), Math.abs(s.y));
        if (m < 0.3) hand.flickArmed = true;
        else if (m > 0.75 && hand.flickArmed) {
          hand.flickArmed = false;
          this.app.key(Math.abs(s.x) > Math.abs(s.y) ? (s.x > 0 ? 'ArrowRight' : 'ArrowLeft') : s.y > 0 ? 'ArrowDown' : 'ArrowUp');
        }
      } else hand.flickArmed = true;
    }
    if (L >= 0) {
      const grip = this.gamepad(L)!.buttons[1]?.pressed;
      if (this.edge(L, 4)) { if (grip) this.os.press('left'); else this.app.key('c'); }
      if (this.edge(L, 5)) { if (grip) this.os.press('right'); else if (!walking) this.cycleScale(); }
      if (this.edge(L, 3)) {
        if (grip) this.toggleWrist();
        else if (!walking && st.sel !== null && this.world.view === 'city') this.app.key(String((st.depth % 3) + 1));
      }
    }
    this.typing = this.handsAtKeyboard();
    if (this.typing) {
      // A pinch that entered the keyboard must not release onto an old laser target.
      for (const hand of this.hands) {
        if (hand.selectDown || hand.wristTarget) hand.consumed = true;
        hand.wristTarget = null;
        hand.pinchUntilFrame = 0;
        hand.aiming = false;
      }
      this.routePointer(undefined);
      return;
    }
    this.updateReach();
    this.hands.forEach(h => this.aim(h));
    this.pointAtWrist();
    this.pointAtScene();
    this.routePointer(this.hands[this.active]);
  }

  /** Hands and controllers near the panel use it directly. Check the fingertip, and a hand's pointer base. */
  private updateReach() {
    for (const hand of this.hands) {
      const tracked = !!hand.source?.hand;
      if (!this.os.visible || !hand.source || (tracked ? !hand.tracked.visible : !hand.mount.visible)) {
        hand.nearPanel = false;
        continue;
      }
      const tip = this.wristFingertip(hand);
      let near = !!tip && this.os.withinReach(tip, hand.nearPanel);
      if (!near && tracked && hand.pointer.valid) {
        REACH.copy(hand.pointer.origin).applyMatrix4(this.rig.matrixWorld);
        near = this.os.withinReach(REACH, hand.nearPanel);
      }
      hand.nearPanel = near;
    }
  }

  /** The control under a controller glove's index fingertip: the one its touch highlights. */
  private fingerRegion(hand: Hand, i: number) {
    const tip = this.wristFingertip(hand);
    return this.os.touchedRegion(i) ?? (tip ? this.os.regionAt(tip) : null);
  }

  private pinchRegion(hand: Hand) {
    const thumb = hand.tracked.joints['thumb-tip'], index = hand.tracked.joints['index-finger-tip'];
    if (!thumb?.visible || !index?.visible) return null;
    thumb.getWorldPosition(REACH);
    return this.os.regionAt(index.getWorldPosition(TIP).lerp(REACH, 0.5));
  }

  /**
   * With controllers, the one aimed at a door or at something to select takes the pointer when the
   * active one is aimed at nothing. If both are on something, the active one keeps it.
   */
  private pointAtScene() {
    if (this.os.visible || this.gestureBusy || this.follow || this.world.transitioning) return;
    const current = this.hands[this.active];
    if (current?.aiming && (this.world.hovered || this.clippyHover || this.world.xrDoor(current.aim))) return;
    const other = this.hands.findIndex(h => h !== current && h.source && !h.source.hand && h.aiming && this.world.xrAims(h.aim));
    if (other >= 0) this.active = other;
  }

  /** Either hand can work WristOS: the one pointing at the panel takes the pointer and its dot. */
  private pointAtWrist() {
    if (!this.os.visible || this.gestureBusy) return;
    const current = this.hands[this.active];
    if (current?.selectDown || (current?.aiming && this.os.hits(current.aim))) return;
    const other = this.hands.findIndex(h => h !== current && h.aiming && !h.selectDown && this.os.hits(h.aim));
    if (other >= 0) this.active = other;
  }

  private aim(hand: Hand) {
    if (this.thumbBusy || (this.grabOwner !== null && this.hands[this.grabOwner] === hand)) {
      hand.aiming = false;
      return;
    }
    if (hand.pinchUntilFrame >= this.frame && hand.tracked.visible && hand.aiming) return;
    hand.pinchUntilFrame = 0;
    hand.aiming = false;
    if (!hand.source || hand.source.targetRayMode === 'gaze') return;
    const ray = hand.aim;
    if (hand.source.hand && hand.tracked.visible && hand.pointer.valid) {
      // Palm toward the eyes, or working WristOS by hand: no ray, and no fallback to the runtime's.
      if (!hand.pointer.pointing || hand.nearPanel) return;
      // The pointer is in the reference space, which is the rig's local space.
      this.rig.updateWorldMatrix(true, false);
      ray.origin.copy(hand.pointer.origin).applyMatrix4(this.rig.matrixWorld);
      ray.direction.copy(hand.pointer.direction).transformDirection(this.rig.matrixWorld);
      hand.aiming = true;
      return;
    }
    if (!hand.ctl.visible) return;
    // A controller near WristOS works it with the glove's fingertip, like a hand.
    if (!hand.source.hand && hand.nearPanel) return;
    hand.ctl.updateWorldMatrix(true, false);
    ray.origin.setFromMatrixPosition(hand.ctl.matrixWorld);
    ray.direction.copy(FORWARD).transformDirection(hand.ctl.matrixWorld);
    // Keep the runtime's pointing ray, as on the Quest, but start it level with the glove's knuckle lens.
    if (!hand.source.hand && hand.mount.visible && this.gloves.emitter(hand.mount, REACH)) {
      ray.origin.addScaledVector(ray.direction, REACH.sub(ray.origin).dot(ray.direction));
    }
    hand.aiming = true;
  }

  private routePointer(hand: Hand | undefined) {
    const ray = hand?.aiming && !this.gestureBusy ? hand.aim : null;
    if (this.os.visible && hand) this.pointWrist(hand);
    else this.os.ray(null);
    const onClippy = this.clippy.ray(this.os.visible ? null : ray);
    if (onClippy && onClippy !== this.clippyHover) this.pulse(this.active, 0.1, 10);
    this.clippyHover = onClippy;
    this.world.setXrPointer(ray, this.os.visible || !!onClippy);
  }

  private pointWrist(hand: Hand) {
    // Controllers and tracked hands point with the same ray at the wrist and at the scene.
    if ((hand.selectDown && hand.wristTarget && hand.aiming) || !hand.source?.hand || hand.pointer.valid) {
      this.os.ray(hand.aiming ? hand.aim : null);
      return this.os.pointedRegion;
    }
    if (hand.ctl.visible) {
      hand.ctl.updateWorldMatrix(true, false);
      const ray = this.wristRay;
      ray.origin.setFromMatrixPosition(hand.ctl.matrixWorld);
      ray.direction.copy(FORWARD).transformDirection(hand.ctl.matrixWorld);
      this.os.ray(ray);
      if (this.os.pointedRegion) {
        hand.aim.copy(ray);
        hand.aiming = true;
        return this.os.pointedRegion;
      }
    }
    this.os.ray(hand.aiming ? hand.aim : null);
    return this.os.pointedRegion;
  }

  private cycleScale() {
    const next = SCALES[(SCALES.indexOf(this.scaleMode) + 1) % SCALES.length];
    this.world.rig.stop();
    this.follow = false;
    this.setScale(next);
    audio.blip(next === 'life' ? 440 : next === 'giant' ? 660 : 880, 0.1, 'triangle', 0.05);
  }

  private onSelect(i: number) {
    const hand = this.hands[i];
    if (!hand?.source || hand.consumed || this.gestureBusy) return;
    if (this.os.visible) {
      if (this.typing || this.handsAtKeyboard()) return;
      const target = hand.wristTarget ?? (!hand.source.hand && hand.nearPanel ? this.fingerRegion(hand, i) : this.pointWrist(hand));
      hand.wristTarget = null;
      this.active = i;
      if (this.os.click(i, target)) this.pulse(i, 0.25, 15);
      this.world.clearXrSelection();
      return;
    }
    if (hand.wristTarget || this.os.recentTap(i)) {
      hand.wristTarget = null;
      return;
    }
    this.aim(hand);
    if (!hand.aiming) return;
    this.active = i;
    this.routePointer(hand);
    if (this.clippy.click(this.app.clippy())) {
      this.world.clearXrSelection();
      return this.pulse(i, 0.3, 20);
    }
    this.pulse(i, 0.4, 25);
    this.gloves.select(hand.mount);
    const pointing = hand.aim.direction.clone().applyQuaternion(this.rig.quaternion.clone().invert());
    this.world.xrSelect(i, pointing);
  }

  private pulse(i: number, v: number, ms: number) {
    const gp = this.gamepad(i) as (Gamepad & { hapticActuators?: { pulse(v: number, ms: number): Promise<boolean> }[] }) | null;
    gp?.hapticActuators?.[0]?.pulse(v, ms).catch(() => {});
  }

  // ------------------------------------------------------------------ visuals
  private updatePointers() {
    const eye = this.headWorld();
    // the ray on the wrist screen ends there
    const active = this.hands[this.active];
    const ray = active?.aiming && !this.gestureBusy ? active.aim : null;
    const door = ray && !this.world.xrPickOff ? this.world.xrDoor(ray) : null;
    const pick = this.world.hovered;
    const floor = ray && !pick && !this.world.xrPickOff ? this.world.xrGroundPoint(ray) : null;
    const hit = this.os.rayPoint ?? this.clippy.rayPoint ?? door?.point ?? this.world.hitPoint ?? floor;
    this.hands.forEach((h, i) => {
      h.laser.visible = h.aiming && !this.follow && !this.gestureBusy;
      h.dot.visible = false;
      if (!h.laser.visible) return;
      const on = i === this.active;
      const mat = h.laser.material as THREE.MeshBasicMaterial;
      mat.opacity = on ? 0.8 : 0.22;
      mat.color.set(on && (door || floor || pick || this.os.hovering || this.clippy.hovering) ? 0xff2bd6 : 0x00f0ff);
      const distance = on && hit ? hit.clone().sub(h.aim.origin).dot(h.aim.direction) : 6 * this.S;
      const end = h.aim.at(Math.max(0, distance), new THREE.Vector3());
      // Neither the controller's ray nor the shoulder ray of a hand starts on the glove. Draw the laser
      // from the knuckle lens to where the ray lands, while selection keeps the ray itself.
      const start = new THREE.Vector3();
      if (!this.gloves.emitter(h.mount, start)) start.copy(h.aim.origin);
      this.rig.worldToLocal(start);
      const localHit = this.rig.worldToLocal(end);
      const dir = localHit.clone().sub(start);
      h.laser.position.copy(start);
      h.laser.scale.z = Math.max(1e-4, dir.length());
      h.laser.quaternion.setFromUnitVectors(FORWARD, dir.normalize());
      h.dot.visible = on && !!hit && distance > 0;
      if (on && hit) {
        h.dot.position.copy(localHit);
        const d = hit.distanceTo(eye) / this.S;
        h.dot.scale.setScalar(Math.max(0.004, d * 0.008));
        h.dot.lookAt(eye);
      }
    });
    // hover card, at a constant angular size beside the hit
    const lines = this.os.visible || this.clippy.rayPoint || this.gestureBusy
      ? null : pick ? this.describe(pick) : floor ? ['Walk here', 'Pinch or pull the trigger'] : null;
    const k = lines ? lines.join('\n') : '';
    if (k !== this.tipKey) {
      this.tipKey = k;
      if (lines) {
        if (this.app.live?.()) {
          const entry = this.world.view === 'interior' ? 'rooms' : pick?.kind === 'tower' ? 'facade'
            : pick?.kind === 'node' ? 'constellation' : pick?.kind === 'op' ? 'control-flow' : null;
          if (entry) this.designTarget = { file: `${entry}.world.ts`, label: lines[0].replace(/^#/, '') };
        }
        this.tip.draw(lines);
        this.pulse(this.active, 0.12, 12);
      }
    }
    this.tip.mesh.visible = !!(lines && hit);
    if (lines && hit) {
      const local = this.rig.worldToLocal(hit.clone());
      const head = this.headLocal;
      const d = local.distanceTo(head);
      const s = d * 0.2;
      this.tip.mesh.scale.setScalar(s);
      const toHead = head.clone().sub(local).normalize();
      this.tip.mesh.position.copy(local).addScaledVector(toHead, d * 0.08).add(new THREE.Vector3(0, s * this.tip.aspect * 0.7, 0));
      this.tip.mesh.lookAt(eye);
    }
  }

  private describe(p: Pick): string[] | null {
    const m = this.world.model;
    if (!m) return null;
    if (p.kind === 'tower' || p.kind === 'node') {
      const f = m.fns[p.fi];
      return [`#${f.name}`, `@${hex(f.min)} – ${hex(f.max)}`, `size ${f.size} · blocks ${f.nbbs} · cc ${f.cc}`, `▲ ${m.callers(p.fi).length} callers   ▼ ${m.callees(p.fi).length} callees`];
    }
    if (p.kind === 'sat') return ['~IMPORT RELAY', `#${p.name}`, p.fi !== null ? `called from ${m.in[p.fi].length} sites` : ''];
    if (p.kind === 'op') {
      const panel = this.world.func?.panelAt(p.addr);
      const op = panel?.block.ops.find((o) => o.addr === p.addr);
      return [`@${hex(p.addr)}`, `#${op?.disasm ?? op?.opcode ?? ''}`];
    }
    return null;
  }

  /** What WristOS shows: the app's state, plus the actions it can take. */
  private wristCtx(): WristCtx {
    const st = this.app.status();
    const w = this.world;
    const walking = w.rig.mode === 'walk';
    const inside = walking && w.view === 'interior';
    const room = w.room;
    const live = this.app.live?.();
    return {
      view: w.view,
      headset: {
        active: this.renderer.xr.isPresenting ? this.mode : null,
        supported: this.supportedModes,
        busy: this.changingSession,
        message: this.sessionMessage,
        change: mode => void this.changeSession(mode),
      },
      scale: { life: 'LIFE SIZE', giant: `GIANT ×${GIANT}`, table: 'TABLETOP' }[this.scaleMode],
      motion: this.crawl.active ? 'CRAWL ACTIVE' : this.scenePinch ? 'PAN, TURN AND ZOOM ACTIVE' : this.swim.active ? 'SWIM ACTIVE' : undefined,
      walking,
      inside,
      roomMap: w.roomMap,
      room: room ? { fi: room.plan.fi, floor: room.floor, entry: room.block === room.plan.entry, addr: room.block.addr, zeroGravity: !!room.zeroGravity } : null,
      model: w.model,
      ready: st.ready,
      terminal: this.terminal,
      files: this.files,
      file: w.info?.path?.split('/').pop() ?? '',
      sel: st.sel,
      seek: st.seek,
      app: this.app,
      clippy: this.app.clippy(),
      live: live ? { ...live, target: room ? { file: 'rooms.world.ts', label: 'current room' } : this.designTarget } : undefined,
    };
  }
}
