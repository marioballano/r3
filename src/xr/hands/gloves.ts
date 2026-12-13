import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { PALETTE } from '../../shaders/common';
import leftUrl from './glove-left.glb?url';
import rightUrl from './glove-right.glb?url';
import poseData from './handPoses.json';
import { FOREARM, isJointName, rigidSkin } from './rigidSkin';
import type { XRHandSpace } from 'three';

/**
 * Data gloves for the controllers: a late-80s VPL-style glove (perforated back shell, segmented
 * finger plates, neon fibre-optic strips) with a Power Glove keypad on the left forearm, built by
 * scripts/blender/hands/build.py. Each glove sits on its controller's grip space and is posed
 * from the buttons: the index finger curls with the trigger and points when lifted off it, the
 * other fingers close with the grip, the thumb lifts off the face buttons.
 *
 * Poses come from Meta's IWER hand library (MIT), baked by taylorslair's gnvr-hand-poses.mjs into
 * handPoses.json as parent-relative joint transforms; they are blended finger by finger so bones
 * never change length.
 *
 * The fibres, perforations and keypad glow per joint (one draw call: a skinned MeshBasicMaterial
 * that reads its brightness by bone index): brighter as a finger curls, magenta while the ray
 * hovers something, and a pulse runs from the wrist to the fingertips on select.
 */

export type Side = 'left' | 'right';
type Packed = number[];
type PoseName = 'relaxed' | 'point' | 'grip' | 'fist' | 'thumbsUp';
type Finger = 'thumb' | 'index' | 'middle' | 'ring' | 'pinky';
const DATA = poseData as unknown as { fingers: Record<Finger, string[]>; poses: Record<PoseName, Record<string, Packed>> };
const CHAINS = Object.entries(DATA.fingers) as [Finger, string[]][];

interface Local {
  p: THREE.Vector3;
  q: THREE.Quaternion;
}

/** Unpacked poses for one handedness (right = mirror of the left data). */
function unpackPoses(mirror: boolean): Record<PoseName, Record<string, Local>> {
  const out = {} as Record<PoseName, Record<string, Local>>;
  for (const [name, joints] of Object.entries(DATA.poses) as [PoseName, Record<string, Packed>][]) {
    out[name] = {};
    for (const [j, a] of Object.entries(joints)) {
      // reflection across the YZ plane: S·M·S
      out[name][j] = mirror
        ? { p: new THREE.Vector3(-a[0], a[1], a[2]), q: new THREE.Quaternion(a[3], -a[4], -a[5], a[6]) }
        : { p: new THREE.Vector3(a[0], a[1], a[2]), q: new THREE.Quaternion(a[3], a[4], a[5], a[6]) };
    }
  }
  return out;
}

const POSES = { left: unpackPoses(false), right: unpackPoses(true) };
const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);

// -------------------------------------------------------------------- materials
// r3 has no lights, so the glove is shaded with matcaps: glossy, self-lit, and cheap.

function matcap(center: string, mid: string, edge: string, rim: number, hi: number): THREE.CanvasTexture {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d')!;
  const h = S / 2;
  const base = g.createRadialGradient(h * 0.86, h * 0.8, 0, h, h, h);
  base.addColorStop(0, center);
  base.addColorStop(0.6, mid);
  base.addColorStop(1, edge);
  g.fillStyle = base;
  g.fillRect(0, 0, S, S);
  // neon rim: cyan from above, magenta from below (the city's light)
  for (const [col, y0, y1] of [
    ['0, 240, 255', 0, h * 1.1],
    ['255, 43, 214', h * 0.9, S],
  ] as const) {
    g.save();
    g.beginPath();
    g.rect(0, y0, S, y1 - y0);
    g.clip();
    const r = g.createRadialGradient(h, h, h * 0.74, h, h, h);
    r.addColorStop(0, `rgba(${col}, 0)`);
    r.addColorStop(1, `rgba(${col}, ${rim})`);
    g.fillStyle = r;
    g.fillRect(0, 0, S, S);
    g.restore();
  }
  // soft key highlight, up and to the left
  const k = g.createRadialGradient(h * 0.56, h * 0.44, 0, h * 0.56, h * 0.44, h * 0.34);
  k.addColorStop(0, `rgba(255, 255, 255, ${hi})`);
  k.addColorStop(1, 'rgba(255, 255, 255, 0)');
  g.fillStyle = k;
  g.fillRect(0, 0, S, S);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const BLACK = () => matcap('#1c1a24', '#121019', '#0a0810', 0.38, 0.2);

function surfaces(black: THREE.Texture): Record<string, THREE.Material> {
  const mk = (tex: THREE.Texture) => new THREE.MeshMatcapMaterial({ matcap: tex, fog: false, toneMapped: false });
  return {
    glove_black: mk(black),
    glove_seam: mk(matcap('#e4e6ee', '#a9acb8', '#5d5f6e', 0.4, 0.5)),
    glove_plastic: mk(matcap('#b3b6bf', '#878a94', '#4a4c55', 0.4, 0.45)),
  };
}

/**
 * The sleeve out of the cuff: black, fading out towards the elbow. The fade runs along the wrist's
 * rest +Z (in the mesh's bind space) over `range` metres from the wrist, as exported by build.py.
 */
function sleeveMaterial(black: THREE.Texture, wrist: THREE.Object3D, range: [number, number]): THREE.MeshMatcapMaterial {
  const m = new THREE.MeshMatcapMaterial({ matcap: black, fog: false, toneMapped: false, transparent: true, depthWrite: false, side: THREE.DoubleSide });
  const from = wrist.position.clone();
  const axis = new THREE.Vector3(0, 0, 1).applyQuaternion(wrist.quaternion);
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { uFrom: { value: from }, uAxis: { value: axis }, uRange: { value: new THREE.Vector2(...range) } });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uFrom;\nuniform vec3 uAxis;\nvarying float vAlong;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vAlong = dot(position - uFrom, uAxis);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec2 uRange;\nvarying float vAlong;')
      .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( diffuse, opacity * (1.0 - smoothstep(uRange.x, uRange.y, vAlong)) );');
  };
  m.customProgramCacheKey = () => 'r3-glove-sleeve';
  return m;
}

/** The glow material: a MeshBasicMaterial whose brightness is looked up per bone (uGlow[skinIndex]). */
function glowMaterial(levels: Float32Array): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({ color: PALETTE.cyan, fog: false, toneMapped: false });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uGlow = { value: levels };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nuniform float uGlow[${levels.length}];\nvarying float vGlow;`)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vGlow = uGlow[int(skinIndex.x + 0.5)];');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlow;')
      .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( diffuse * vGlow, opacity );');
  };
  m.customProgramCacheKey = () => `r3-glove-glow-${levels.length}`;
  return m;
}

// -------------------------------------------------------------------- one glove
const tmpL = new THREE.Matrix4();
const tmpP = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();
const ONE = new THREE.Vector3(1, 1, 1);
const BACK = new THREE.Vector3(0, 0, 1);
const mountInverse = new THREE.Matrix4();
const shoulder = new THREE.Vector3();
const along = new THREE.Vector3();
const bend = new THREE.Vector3();
const wristLocal = new THREE.Vector3();
const elbow = new THREE.Vector3();
const wristAxis = new THREE.Vector3();
const armAxis = new THREE.Vector3();
const headRight = new THREE.Vector3();
const headBack = new THREE.Vector3();
const armTurn = new THREE.Quaternion();
const CUFF = 0.027;

class Glove {
  private readonly bones = new Map<string, THREE.Object3D>();
  private readonly poses: Record<PoseName, Record<string, Local>>;
  private readonly world = new Map<string, THREE.Matrix4>();
  /** damped finger controls (0..1) */
  private trigger = 0;
  private triggerTouch = 1;
  private squeeze = 0;
  private thumbTouch = 1;
  private hover = 0;
  /** seconds since the last select (the glow pulse), or -1 */
  private pulseT = -1;
  /** per-bone glow brightness, read by the glow material */
  private readonly levels: Float32Array;
  private readonly boneIndex = new Map<string, number>();
  readonly glow: THREE.MeshBasicMaterial;
  private readonly mesh: THREE.SkinnedMesh<THREE.BufferGeometry, THREE.Material[]>;
  private readonly skeleton: THREE.Skeleton;
  private readonly forearm: THREE.Object3D;
  private hasArmPose = false;

  constructor(
    readonly root: THREE.Object3D,
    private side: Side,
  ) {
    this.poses = POSES[side];
    let mesh: THREE.SkinnedMesh | null = null;
    root.traverse((o) => {
      if ((o as THREE.Bone).isBone && isJointName(o.name)) this.bones.set(o.name, o);
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) mesh = o as THREE.SkinnedMesh;
    });
    const skinned = mesh as THREE.SkinnedMesh<THREE.BufferGeometry, THREE.Material[]> | null;
    if (!skinned) throw new Error('glove: no skinned mesh');
    skinned.frustumCulled = false;
    this.mesh = skinned;
    this.skeleton = skinned.skeleton;
    this.forearm = root.getObjectByName(FOREARM)!;
    skinned.skeleton.bones.forEach((b, i) => this.boneIndex.set(b.name, i));
    this.levels = new Float32Array(skinned.skeleton.bones.length).fill(0.6);
    this.glow = glowMaterial(this.levels);
    // each glove gets its own glow material (its own levels); the matcap surfaces are shared
    skinned.material = skinned.material.map((m) => (m.name === 'glove_glow' ? this.glow : m));
    for (const j of ['wrist', ...CHAINS.flatMap(([, c]) => c)]) this.world.set(j, new THREE.Matrix4());
  }

  setPanelOrder(order: number) {
    this.mesh.renderOrder = order;
    // Solid glove surfaces need the same render queue as the panel while it is open.
    const foreground = order > 0;
    for (const material of this.mesh.material) {
      if (!material.depthWrite || material.transparent === foreground) continue;
      material.transparent = foreground;
      material.needsUpdate = true;
    }
  }

  /** Blends `a` toward `b` (and optionally `c`) for one joint. */
  private blend(joint: string, a: PoseName, b: PoseName, wb: number, c?: PoseName, wc = 0): THREE.Matrix4 {
    const A = this.poses[a][joint];
    const B = this.poses[b][joint];
    tmpP.copy(A.p).lerp(B.p, wb);
    tmpQ.copy(A.q).slerp(B.q, wb);
    if (c && wc > 0) {
      const C = this.poses[c][joint];
      tmpP.lerp(C.p, wc);
      tmpQ.slerp(C.q, wc);
    }
    return tmpL.compose(tmpP, tmpQ, ONE);
  }

  update(dt: number, gp: Gamepad | null | undefined, hover: boolean): void {
    this.root.visible = true;
    const b = gp?.buttons ?? [];
    const k = damp(18, dt);
    const trig = b[0]?.value ?? 0;
    const trigTouched = Boolean(b[0]?.touched) || trig > 0.02;
    const thumbTouched = [3, 4, 5, 6].some((i) => b[i]?.touched || b[i]?.pressed);
    this.trigger += (trig - this.trigger) * k;
    this.triggerTouch += ((trigTouched ? 1 : 0) - this.triggerTouch) * k;
    this.squeeze += ((b[1]?.value ?? 0) - this.squeeze) * k;
    this.thumbTouch += ((thumbTouched ? 1 : 0) - this.thumbTouch) * k;
    this.hover += ((hover ? 1 : 0) - this.hover) * damp(hover ? 22 : 10, dt);

    // pose: base 'grip', then per finger
    const wrist = this.world.get('wrist')!;
    wrist.copy(this.blend('wrist', 'grip', 'grip', 0));
    for (const [finger, chain] of CHAINS) {
      let parent = wrist;
      for (const j of chain) {
        let local: THREE.Matrix4;
        if (finger === 'index') local = this.blend(j, 'grip', 'point', 1 - this.triggerTouch, 'fist', this.trigger);
        else if (finger === 'thumb') local = this.blend(j, 'grip', 'thumbsUp', (1 - this.thumbTouch) * 0.75);
        else local = this.blend(j, 'grip', 'fist', this.squeeze * 0.9);
        const w = this.world.get(j)!;
        w.multiplyMatrices(parent, local);
        parent = w;
      }
    }
    for (const [j, m] of this.world) {
      const bone = this.bones.get(j);
      if (bone) m.decompose(bone.position, bone.quaternion, tmpP);
    }

    this.light(dt, hover);
  }

  track(dt: number, hand: XRHandSpace, hover: boolean) {
    this.root.visible = hand.visible;
    if (!this.root.visible) return;
    for (const [name, bone] of this.bones) {
      const joint = hand.joints[name as XRHandJoint];
      if (!joint?.visible) { this.root.visible = false; return; }
      bone.position.copy(joint.position);
      bone.quaternion.copy(joint.quaternion);
    }
    this.light(dt, hover, hand);
  }

  private light(dt: number, hover: boolean, tracked?: XRHandSpace) {
    if (tracked) this.hover += ((hover ? 1 : 0) - this.hover) * damp(hover ? 22 : 10, dt);
    // Glow follows each finger's curl and pulses out from the wrist on select.
    if (this.pulseT >= 0) {
      this.pulseT += dt;
      if (this.pulseT > 0.7) this.pulseT = -1;
    }
    const wave = (depth: number) => (this.pulseT < 0 ? 0 : Math.exp(-((this.pulseT * 16 - depth) ** 2) * 0.8));
    const set = (j: string, v: number) => {
      const i = this.boneIndex.get(j);
      if (i !== undefined) this.levels[i] = v;
    };
    set('wrist', 0.62 + 0.2 * this.hover + wave(0));
    for (const [finger, chain] of CHAINS) {
      let curl = finger === 'index' ? this.trigger : finger === 'thumb' ? this.thumbTouch * 0.5 : this.squeeze;
      if (tracked) {
        const base = tracked.joints[chain[0] as XRHandJoint];
        const tip = tracked.joints[chain.at(-1)! as XRHandJoint];
        if (base && tip) curl = Math.min(1, base.quaternion.angleTo(tip.quaternion) / 2.4);
      }
      const base = 0.5 + 0.5 * curl + 0.15 * this.hover;
      chain.forEach((j, d) => set(j, base + wave(d + 1)));
    }
    this.glow.color.copy(PALETTE.cyan).lerp(PALETTE.magenta, this.hover);
  }

  /** Position the sleeve from the wrist toward an estimated elbow in WebXR reference space. */
  aimForearm(dt: number, mount: THREE.Object3D, head: THREE.Vector3, rotation: THREE.Quaternion) {
    if (!this.root.visible || !mount.visible) { this.hasArmPose = false; return; }
    const wrist = this.bones.get('wrist')!;
    const side = this.side === 'left' ? -1 : 1;
    wristLocal.copy(wrist.position).applyMatrix4(mount.matrix);
    headRight.set(1, 0, 0).applyQuaternion(rotation).setY(0).normalize();
    headBack.set(-headRight.z, 0, headRight.x);
    shoulder.copy(head).addScaledVector(headRight, side * 0.19).addScaledVector(headBack, 0.065);
    shoulder.y -= 0.24;
    along.subVectors(wristLocal, shoulder);
    const distance = along.length();
    if (distance < 0.01) return;
    along.multiplyScalar(1 / distance);
    const reach = Math.min(0.549, distance);
    const shoulderToBend = (reach * reach + 0.29 ** 2 - 0.26 ** 2) / (2 * reach);
    bend.set(0, -1, 0).addScaledVector(headRight, side * 0.45);
    bend.addScaledVector(along, -bend.dot(along)).normalize();
    elbow.copy(shoulder).addScaledVector(along, shoulderToBend)
      .addScaledVector(bend, Math.sqrt(Math.max(0, 0.29 ** 2 - shoulderToBend ** 2)));
    mountInverse.copy(mount.matrix).invert();
    armAxis.copy(elbow).applyMatrix4(mountInverse).sub(wrist.position).normalize();
    if (armAxis.lengthSq() < 1e-6) return;
    wristAxis.copy(BACK).applyQuaternion(wrist.quaternion);
    armTurn.setFromUnitVectors(wristAxis, armAxis).multiply(wrist.quaternion);
    if (this.hasArmPose) this.forearm.quaternion.slerp(armTurn, damp(24, dt));
    else this.forearm.quaternion.copy(armTurn);
    this.hasArmPose = true;
    armAxis.copy(BACK).applyQuaternion(this.forearm.quaternion);
    this.forearm.position.copy(wrist.position).addScaledVector(wristAxis, CUFF).addScaledVector(armAxis, -CUFF);
  }

  select(): void {
    this.pulseT = 0;
  }

  marker(name: string): THREE.Object3D | null {
    return this.root.getObjectByName(name) ?? null;
  }

  dispose(): void {
    this.glow.dispose();
    this.skeleton.dispose();
  }
}

// -------------------------------------------------------------------- the pair
/** Loads the glove models once and puts an animated glove on each controller grip. */
export class Gloves {
  /** a glove went onto a grip (after loading, if it was still loading at attach time) */
  onAttach: ((grip: THREE.Object3D, side: Side) => void) | null = null;
  private templates: Partial<Record<Side, THREE.Object3D>> = {};
  private readonly gloves = new Map<THREE.Object3D, Glove>();
  private readonly pending = new Map<THREE.Object3D, Side>();
  private readonly black = BLACK();
  private readonly mats = surfaces(this.black);
  private panelOrder = 0;

  constructor() {
    const loader = new GLTFLoader();
    for (const [side, url] of [
      ['left', leftUrl],
      ['right', rightUrl],
    ] as const) {
      loader
        .loadAsync(url)
        .then((gltf) => {
          const src = gltf.scene.getObjectByName(`glove-${side}`) ?? gltf.scene.children[0];
          const glove = rigidSkin(src);
          const range = (src.userData.sleeve as [number, number] | undefined) ?? [0.04, 0.16];
          const wrist = glove.getObjectByName('wrist')!;
          glove.traverse((o) => {
            const mesh = o as THREE.SkinnedMesh;
            if (!mesh.isSkinnedMesh) return;
            mesh.material = (mesh.material as THREE.Material[]).map((m) => {
              const mine = m.name === 'glove_sleeve' ? sleeveMaterial(this.black, wrist, range) : this.mats[m.name];
              if (!mine) return m; // glove_glow: replaced per glove
              m.dispose();
              return mine;
            });
          });
          this.templates[side] = glove;
          for (const [grip, s] of [...this.pending]) if (s === side) this.attach(grip, side);
        })
        .catch((err) => console.warn('[r3] glove model failed to load', err));
    }
  }

  /** Shows a glove on this controller grip (as soon as its model has loaded). */
  attach(grip: THREE.Object3D, side: Side): void {
    this.detach(grip);
    const tpl = this.templates[side];
    if (!tpl) {
      this.pending.set(grip, side);
      return;
    }
    this.pending.delete(grip);
    const root = cloneSkinned(tpl);
    grip.add(root);
    const glove = new Glove(root, side);
    glove.setPanelOrder(this.panelOrder);
    this.gloves.set(grip, glove);
    this.onAttach?.(grip, side);
  }

  detach(grip: THREE.Object3D): void {
    this.pending.delete(grip);
    const g = this.gloves.get(grip);
    if (!g) return;
    grip.remove(g.root);
    g.dispose();
    this.gloves.delete(grip);
  }

  update(dt: number, grip: THREE.Object3D, gp: Gamepad | null | undefined, hover: boolean): void {
    this.gloves.get(grip)?.update(dt, gp, hover);
  }

  track(dt: number, hand: XRHandSpace, hover: boolean) {
    this.gloves.get(hand)?.track(dt, hand, hover);
  }

  aimForearm(dt: number, mount: THREE.Object3D, head: THREE.Vector3, rotation: THREE.Quaternion) {
    this.gloves.get(mount)?.aimForearm(dt, mount, head, rotation);
  }

  setPanelOrder(order: number) {
    if (this.panelOrder === order) return;
    this.panelOrder = order;
    for (const glove of this.gloves.values()) glove.setPanelOrder(order);
  }

  select(grip: THREE.Object3D): void {
    this.gloves.get(grip)?.select();
  }

  /** A marker node of the glove on this grip ('laser-emitter', 'wrist-screen'), if shown. */
  marker(grip: THREE.Object3D, name: string): THREE.Object3D | null {
    return this.gloves.get(grip)?.marker(name) ?? null;
  }

  /** The glove shown on this grip (its root: userData carries the keypad layout), if any. */
  root(grip: THREE.Object3D): THREE.Object3D | null {
    return this.gloves.get(grip)?.root ?? null;
  }

  /** World position of a joint (e.g. 'index-finger-tip') of the glove on this grip, if shown. */
  jointWorld(grip: THREE.Object3D, name: string, out: THREE.Vector3): boolean {
    const root = this.gloves.get(grip)?.root;
    const j = grip.visible && root?.visible && root.getObjectByName(name);
    if (!j) return false;
    j.updateWorldMatrix(true, false);
    out.setFromMatrixPosition(j.matrixWorld);
    return true;
  }

  /** Bounds of the visible sleeve in world space, from the wrist toward the elbow. */
  forearmSegment(grip: THREE.Object3D, start: THREE.Vector3, end: THREE.Vector3) {
    const root = this.root(grip);
    const arm = root?.getObjectByName(FOREARM);
    if (!grip.visible || !root?.visible || !arm || !this.jointWorld(grip, 'wrist', start)) return false;
    arm.updateWorldMatrix(true, false);
    end.set(0, 0, 0.19).applyMatrix4(arm.matrixWorld);
    return true;
  }

  /** World position of the laser lens on the index knuckle, if a glove is shown. */
  emitter(grip: THREE.Object3D, out: THREE.Vector3): boolean {
    const e = this.marker(grip, 'laser-emitter');
    if (!e) return false;
    e.updateWorldMatrix(true, false);
    out.setFromMatrixPosition(e.matrixWorld);
    return true;
  }
}
