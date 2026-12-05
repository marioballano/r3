import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Engine } from './engine';

const FACES = {
  curious:    { lids: [1.02, 0.89], brows: [-0.14, -0.28], lift: [0.02, 0.05], gaze: [0.04, 0] },
  surprised:  { lids: [1.18, 1.15], brows: [0.11, -0.08], lift: [0.14, 0.16], gaze: [0, 0.05] },
  thinking:   { lids: [0.74, 0.98], brows: [0.25, -0.24], lift: [-0.04, 0.06], gaze: [-0.09, 0.09] },
  sad:        { lids: [0.83, 0.8], brows: [0.37, -0.36], lift: [0.01, 0.01], gaze: [-0.015, -0.08] },
  bored:      { lids: [0.58, 0.54], brows: [-0.08, 0.08], lift: [-0.1, -0.12], gaze: [0.08, -0.04] },
  interested: { lids: [1.02, 1.08], brows: [0.08, -0.22], lift: [0.04, 0.1], gaze: [0.07, 0.02] },
  speaking:   { lids: [1.12, 1.02], brows: [-0.11, -0.25], lift: [0.12, 0.06], gaze: [0, 0.04] },
};
export type Face = keyof typeof FACES;
const IDLE_FACES: Face[] = ['curious', 'thinking', 'bored', 'surprised', 'interested', 'sad'];
const CORNERS = [[-0.69, -0.55], [-0.69, 0.52], [0.69, 0.52], [0.69, -0.55]];
const CORNER_INTERVAL = 7;
const CORNER_FLIGHT = 2.1;

function tube(points: number[][], radius: number, material: THREE.Material, segments: number) {
  const curve = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
  return new THREE.Mesh(new THREE.TubeGeometry(curve, segments, radius, 12), material);
}

/** The paperclip itself: its wire, eyes and brows, and the face animation (HUD and headset). */
export class ClippyFigure {
  readonly body = new THREE.Group();
  private eyes: { eye: THREE.Group; pupil: THREE.Group; brow: THREE.Mesh; browY: number }[] = [];
  private blinkAt = 0;
  private reaction: Face = 'curious';
  private reactUntil = 0;

  /** `envMap` lights the metal when the scene has no environment of its own */
  constructor(envMap: THREE.Texture | null = null) {
    const steel = new THREE.MeshStandardMaterial({ color: 0x9caac2, metalness: 0.87, roughness: 0.26, envMapIntensity: 1.25 });
    const tip = new THREE.MeshStandardMaterial({ color: 0x66d8de, metalness: 0.64, roughness: 0.23, emissive: 0x0a2834 });
    const wire = [
      [-0.23, 0.09, 0.03], [-0.25, -0.46, 0.03], [-0.13, -0.70, 0.03], [0.11, -0.74, 0.03],
      [0.31, -0.59, 0.02], [0.34, -0.21, 0], [0.33, 0.63, -0.04], [0.27, 0.96, -0.07],
      [0.04, 1.10, -0.09], [-0.26, 1.08, -0.08], [-0.49, 0.90, -0.06], [-0.56, 0.56, -0.02],
      [-0.56, -0.49, 0], [-0.43, -0.91, 0.04], [-0.17, -1.09, 0.07], [0.19, -1.08, 0.10],
      [0.49, -0.87, 0.14], [0.56, -0.54, 0.20], [0.53, -0.15, 0.25],
    ];
    this.body.add(tube(wire, 0.076, steel, 96));
    const sphere = new THREE.SphereGeometry(1, 24, 16);
    for (const p of [wire[0], wire[wire.length - 1]]) {
      const cap = new THREE.Mesh(sphere, tip);
      cap.position.set(p[0], p[1], p[2]);
      cap.scale.setScalar(0.077);
      this.body.add(cap);
    }

    const white = new THREE.MeshStandardMaterial({ color: 0xf0f6ff, roughness: 0.35 });
    const iris = new THREE.MeshStandardMaterial({ color: 0x375d66, roughness: 0.3 });
    const black = new THREE.MeshStandardMaterial({ color: 0x090c17, roughness: 0.28 });
    const glint = new THREE.MeshBasicMaterial({ color: 0xf3fdff });
    for (const [x, y] of [[-0.48, 0.42], [0.32, 0.33]]) {
      const eye = new THREE.Group();
      eye.position.set(x, y, 0.12);
      const pupil = new THREE.Group();
      pupil.position.z = 0.184;
      const sclera = new THREE.Mesh(sphere, white);
      sclera.scale.set(0.331, 0.276, 0.205);
      const ring = new THREE.Mesh(sphere, iris);
      ring.scale.set(0.17, 0.17, 0.058);
      const center = new THREE.Mesh(sphere, black);
      center.position.z = 0.032;
      center.scale.set(0.133, 0.142, 0.044);
      const gleam = new THREE.Mesh(sphere, glint);
      gleam.position.set(-0.046, 0.056, 0.068);
      gleam.scale.set(0.038, 0.03, 0.011);
      pupil.add(ring, center, gleam);
      eye.add(sclera, pupil);
      const brow = tube([[-0.22, -0.03, 0], [-0.11, 0.041, 0.013], [0.02, 0.056, 0.018], [0.15, 0.028, 0.012], [0.22, -0.027, 0]], 0.043, black, 20);
      const browY = y + 0.35;
      brow.position.set(x, browY, 0.34);
      this.body.add(eye, brow);
      this.eyes.push({ eye, pupil, brow, browY });
    }
    if (envMap) {
      this.body.traverse((o) => {
        const m = (o as THREE.Mesh).material;
        if (m instanceof THREE.MeshStandardMaterial) m.envMap = envMap;
      });
    }
  }

  /** show `face` until time `until` (engine time) */
  react(face: Face, until: number) {
    this.reaction = face;
    this.reactUntil = until;
  }

  /** blink, look around and pull the face of the moment; `emphasis` (0-1) is how much it is talking to you */
  animate(dt: number, t: number, { still, addressing, emphasis, face: forced }: { still: boolean; addressing: boolean; emphasis: number; face?: Face }) {
    const { damp } = THREE.MathUtils;
    const motion = still ? 0 : 1;
    const face = FACES[forced ?? (addressing ? 'speaking' : t < this.reactUntil ? this.reaction : IDLE_FACES[Math.floor(t / 5.7) % IDLE_FACES.length])];
    if (t > this.blinkAt + 0.16) this.blinkAt = t + 2.7 + Math.random() * 3.4;
    const blink = still || t < this.blinkAt ? 1 : Math.max(0.09, 1 - Math.sin((t - this.blinkAt) * Math.PI / 0.16));
    this.eyes.forEach(({ eye, pupil, brow, browY }, i) => {
      eye.scale.y = damp(eye.scale.y, face.lids[i] * blink, 23, dt);
      pupil.position.x = damp(pupil.position.x, face.gaze[0] + motion * 0.034 * Math.sin(t * 2.4 + i * 0.7), 9, dt);
      pupil.position.y = damp(pupil.position.y, face.gaze[1] + motion * 0.028 * Math.sin(t * 1.8 + i * 0.6), 9, dt);
      brow.rotation.z = damp(brow.rotation.z, face.brows[i], 9, dt);
      brow.position.y = damp(brow.position.y, browY + face.lift[i] + emphasis * 0.055 * Math.sin(t * 8 + i * 0.9), 9, dt);
    });
  }
}

/** Fly in a camera fixed to the HUD and render only the tile around Clippy. */
export class ClippyModel {
  private scene = new THREE.Scene();
  private hudCamera = new THREE.PerspectiveCamera(55, 1, 0.1, 50);
  private tileCamera = new THREE.PerspectiveCamera();
  private renderer: THREE.WebGLRenderer;
  private figure = new ClippyFigure();
  private body = this.figure.body;
  private crop = new THREE.Matrix4();
  private look = new THREE.Matrix4();
  private facing = new THREE.Quaternion();
  private tilt = new THREE.Quaternion();
  private angles = new THREE.Euler();
  private ray = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private tile = 0;
  private corner = 0;
  private cornerTime = 0;
  private flightPhase = 0;
  private arrival = 0;
  private approach = 0;
  readonly head = new THREE.Vector3();
  readonly feet = new THREE.Vector3();

  constructor(root: HTMLElement, private engine: Engine) {
    this.renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0, 0);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    const canvas = this.renderer.domElement;
    canvas.className = 'r2clippy-model';
    canvas.style.removeProperty('display');
    canvas.hidden = true;
    root.append(canvas);

    const studio = new RoomEnvironment();
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(studio).texture;
    pmrem.dispose();
    studio.dispose();
    this.scene.add(new THREE.HemisphereLight(0xe9faff, 0x725a9a, 1.6), this.body);
    this.body.visible = false;
  }

  react(face: Face, duration: number) {
    this.figure.react(face, this.engine.time + duration);
  }

  hide() {
    this.body.visible = false;
    this.arrival = 0;
    this.approach = 0;
    this.renderer.domElement.hidden = true;
  }

  hit(clientX: number, clientY: number) {
    if (this.renderer.domElement.hidden || this.arrival < 0.35) return false;
    this.pointer.set(clientX / window.innerWidth * 2 - 1, 1 - clientY / window.innerHeight * 2);
    this.ray.setFromCamera(this.pointer, this.hudCamera);
    return this.ray.intersectObject(this.body, true).length > 0;
  }

  render(dt: number, t: number, { summoned, still, reading, addressing, patrol }: {
    summoned: boolean; still: boolean; reading: boolean; addressing: boolean; patrol: boolean;
  }): boolean {
    const { damp, clamp, lerp, smootherstep } = THREE.MathUtils;
    this.arrival = still ? Number(summoned) : damp(this.arrival, Number(summoned), 6, dt);
    if (!summoned && this.arrival < 0.01) {
      if (this.body.visible) this.hide();
      return false;
    }

    if (!this.body.visible) {
      this.corner = 0;
      this.cornerTime = 0;
      this.flightPhase = 0;
    } else if (summoned && !still && (patrol || this.cornerTime >= CORNER_INTERVAL)) {
      // A glide already underway can finish when the user starts navigating.
      this.cornerTime += dt;
      if (this.cornerTime >= CORNER_INTERVAL + CORNER_FLIGHT) {
        this.cornerTime -= CORNER_INTERVAL + CORNER_FLIGHT;
        this.corner = (this.corner + 1) % CORNERS.length;
      }
    }
    if (!reading) this.flightPhase += dt;
    const phase = this.flightPhase;
    const progress = smootherstep(this.cornerTime, CORNER_INTERVAL, CORNER_INTERVAL + CORNER_FLIGHT);
    const [fromX, fromY] = CORNERS[this.corner];
    const [toX, toY] = CORNERS[(this.corner + 1) % CORNERS.length];
    const cornerX = lerp(fromX, toX, progress);
    const cornerY = lerp(fromY, toY, progress);
    this.approach = still ? 0 : damp(this.approach, Number(addressing && summoned), 3, dt);
    const motion = still ? 0 : 1;
    const glide = Math.sin(Math.PI * progress);
    const x = cornerX * (1 - 0.12 * this.approach + 0.58 * (1 - this.arrival)) + motion * 0.035 * Math.sin(phase * 0.88);
    const y = cornerY * (1 - 0.14 * this.approach) + motion * (0.042 * Math.sin(phase * 1.5) - cornerY * 0.14 * glide);
    const depth = 7.4 - 2.2 * this.approach + 2.8 * (1 - this.arrival) + motion * 0.47 * Math.sin(phase * 0.7);

    const w = window.innerWidth;
    const h = window.innerHeight;
    const camera = this.hudCamera;
    if (camera.aspect !== w / h) {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    this.body.position.set(x, y, 0).applyMatrix4(camera.projectionMatrixInverse);
    this.body.position.multiplyScalar(-depth / this.body.position.z);
    this.body.scale.setScalar(0.62 * (0.8 + 0.2 * this.arrival));
    this.look.lookAt(camera.position, this.body.position, camera.up);
    this.angles.set(0.1 - 0.18 * this.approach + motion * Math.sin(phase * 1.7) * 0.09, motion * Math.sin(phase * 0.75) * 0.3,
      motion * (Math.sin(phase * 1.1) * 0.1 + (toX - fromX) * glide * 0.16));
    this.facing.setFromRotationMatrix(this.look).multiply(this.tilt.setFromEuler(this.angles));
    this.body.quaternion.slerp(this.facing, still || !this.body.visible ? 1 : 1 - Math.exp(-8 * dt));
    this.body.visible = true;

    this.body.updateMatrixWorld(true);
    const canvas = this.renderer.domElement;
    this.figure.animate(dt, t, { still, addressing, emphasis: this.approach });

    const tile = Math.round(clamp(h * 0.45, 240, 520));
    if (tile !== this.tile) {
      this.tile = tile;
      this.renderer.setSize(tile, tile);
    }
    const cx = (x + 1) * w / 2;
    const cy = (1 - y) * h / 2;
    if (canvas.hidden) canvas.hidden = false;
    canvas.style.opacity = this.arrival.toFixed(3);
    canvas.style.transform = `translate3d(${(cx - tile / 2).toFixed(1)}px, ${(cy - tile / 2).toFixed(1)}px, 0)`;
    const sx = w / tile;
    const sy = h / tile;
    this.crop.set(sx, 0, 0, -x * sx, 0, sy, 0, -y * sy, 0, 0, 1, 0, 0, 0, 0, 1);
    this.tileCamera.projectionMatrix.multiplyMatrices(this.crop, camera.projectionMatrix);
    this.tileCamera.projectionMatrixInverse.copy(this.tileCamera.projectionMatrix).invert();
    this.renderer.render(this.scene, this.tileCamera);

    this.head.set(0, 1.31, 0).applyMatrix4(this.body.matrixWorld).project(camera);
    this.feet.set(0, -1.25, 0).applyMatrix4(this.body.matrixWorld).project(camera);
    return true;
  }
}
