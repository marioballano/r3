import * as THREE from 'three';
import type { TouchSurface } from '../scene/touch';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { ClippyFigure } from '../scene/clippy';
import type { ClippyVR } from '../ui/clippy';

/**
 * r2clippy in the headset: the paperclip floats beside you at arm's length, turns to face you and
 * follows your head lazily (only once you have looked well away), with his speech bubble above him.
 * Point at him and pull the trigger to talk; point at the bubble and pull it to turn the page.
 *
 * Everything lives in the XR rig in its unscaled (metre) frame, so he keeps his size at any world scale.
 */

/** where he waits, from the head, in the head's heading frame (metres): front left, a little low */
const SPOT = new THREE.Vector3(-0.32, -0.12, -0.78);
/** how far the head turns away before he follows */
const FOLLOW_AFTER = 0.65;
/** about 0.2 m tall */
const SIZE = 0.09;
/** pointing at him: a sphere this size (metres) around him */
const HIT_RADIUS = 0.14;
const GRAB_RADIUS = HIT_RADIUS + 0.04;
const BUBBLE_W = 0.44;
const PAGE_LINES = 7;
const PAGE_TIME = 8_000;
const MONO = '"JetBrains Mono", monospace';

const UP = new THREE.Vector3(0, 1, 0);
const yawOf = (q: THREE.Quaternion) => {
  const f = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
  return Math.atan2(-f.x, -f.z);
};
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

/** the speech bubble: a word-wrapped, paged text card in the HUD style */
class Bubble {
  readonly mesh: THREE.Mesh;
  readonly aspect: number;
  private canvas = document.createElement('canvas');
  private g: CanvasRenderingContext2D;
  private tex: THREE.CanvasTexture;
  private lines: string[] = [];
  private drawn = '';
  page = 0;

  constructor(private w = 768, private h = 400) {
    this.aspect = h / w;
    this.canvas.width = w;
    this.canvas.height = h;
    this.g = this.canvas.getContext('2d')!;
    this.tex = new THREE.CanvasTexture(this.canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 4;
    const mat = new THREE.MeshBasicMaterial({ map: this.tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(BUBBLE_W, BUBBLE_W * this.aspect), mat);
    this.mesh.name = 'r2clippy-bubble';
    this.mesh.renderOrder = 1600;
    this.mesh.frustumCulled = false;
  }

  get pages() {
    return Math.max(1, Math.ceil(this.lines.length / PAGE_LINES));
  }

  private get pad() {
    return Math.round(this.w * 0.045);
  }

  /** wrap `text` to the card's width; returns the page count */
  layout(text: string) {
    const { g, w } = this;
    g.font = `500 ${Math.round(w / 26)}px ${MONO}`;
    const width = w - this.pad * 2;
    const lines: string[] = [];
    for (const para of text.split('\n')) {
      let line = '';
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (g.measureText(next).width <= width || !line) line = next;
        else {
          lines.push(line);
          line = word;
        }
        // a word wider than the card (an address list, a path): cut it
        while (g.measureText(line).width > width && line.length > 1) {
          let cut = line.length - 1;
          while (cut > 1 && g.measureText(line.slice(0, cut)).width > width) cut--;
          lines.push(line.slice(0, cut));
          line = line.slice(cut);
        }
      }
      if (line || !lines.length) lines.push(line);
    }
    this.lines = lines;
    this.page = 0;
    return this.pages;
  }

  draw(label: string, listening: boolean, hovered: boolean) {
    const key = `${label}|${this.page}|${listening}|${hovered}|${this.lines.length}|${this.lines[this.page * PAGE_LINES] ?? ''}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const { g, w, h, pad } = this;
    g.clearRect(0, 0, w, h);
    g.fillStyle = 'rgba(10, 4, 26, 0.86)';
    g.fillRect(0, 0, w, h);
    g.strokeStyle = listening ? 'rgba(255, 43, 214, 0.85)' : hovered ? 'rgba(0, 240, 255, 0.9)' : 'rgba(0, 240, 255, 0.45)';
    g.lineWidth = listening || hovered ? 4 : 2;
    g.strokeRect(1, 1, w - 2, h - 2);
    g.strokeStyle = '#ff2bd6';
    g.lineWidth = 4;
    const c = Math.round(w * 0.05);
    for (const [x, y, dx, dy] of [[2, 2, 1, 1], [w - 2, 2, -1, 1], [2, h - 2, 1, -1], [w - 2, h - 2, -1, -1]]) {
      g.beginPath();
      g.moveTo(x, y + dy * c);
      g.lineTo(x, y);
      g.lineTo(x + dx * c, y);
      g.stroke();
    }
    const base = w / 26;
    g.textBaseline = 'top';
    g.shadowBlur = 8;
    let y = pad;
    g.font = `700 ${Math.round(base * 0.8)}px Orbitron, sans-serif`;
    g.fillStyle = listening ? '#ff2bd6' : '#00f0ff';
    g.shadowColor = listening ? 'rgba(255,43,214,0.8)' : 'rgba(0,240,255,0.8)';
    g.fillText(label.toUpperCase(), pad, y, w - pad * 2 - base * 3);
    const pages = this.pages;
    if (pages > 1) {
      g.font = `500 ${Math.round(base * 0.75)}px ${MONO}`;
      g.fillStyle = '#8f7fc4';
      g.shadowColor = 'transparent';
      g.textAlign = 'right';
      g.fillText(`${this.page + 1}/${pages}`, w - pad, y);
      g.textAlign = 'left';
    }
    y += base * 1.5;
    g.font = `500 ${Math.round(base)}px ${MONO}`;
    g.fillStyle = '#dff8ff';
    g.shadowColor = 'rgba(0,240,255,0.35)';
    for (const line of this.lines.slice(this.page * PAGE_LINES, (this.page + 1) * PAGE_LINES)) {
      g.fillText(line, pad, y, w - pad * 2);
      y += base * 1.4;
    }
    if (pages > 1) {
      g.font = `500 ${Math.round(base * 0.7)}px ${MONO}`;
      g.fillStyle = '#8f7fc4';
      g.shadowColor = 'transparent';
      g.fillText('trigger: next page', pad, h - pad - base * 0.7);
    }
    g.shadowBlur = 0;
    this.tex.needsUpdate = true;
  }
}

export class XRClippy {
  /** in the rig: positioned beside the head, unrotated */
  readonly root = new THREE.Group();
  private figure: ClippyFigure | null = null;
  private bubble = new Bubble();
  private ring: THREE.Mesh;
  private anchorYaw = 0;
  private following = false;
  private wasSummoned = false;
  private arrival = 0;
  private placed = false;
  private reaction: ClippyVR['reaction'] = null;
  private text = '';
  private pageAt = 0;
  private shown = false;
  private hover: 'body' | 'bubble' | null = null;
  private raycaster = new THREE.Raycaster();
  private sphere = new THREE.Sphere();
  private tap = 0;
  grabbedBy: number | null = null;
  private readonly grabOffset = new THREE.Vector3();
  private readonly dropPoint = new THREE.Vector3();
  private dropped = false;
  private lastBodyActivation = -Infinity;
  private lastBodyTap = false;
  /** where the ray meets him or his bubble (world), if it does */
  rayPoint: THREE.Vector3 | null = null;

  constructor(private renderer: THREE.WebGLRenderer) {
    this.root.name = 'r2clippy-xr';
    this.root.visible = false;
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.115, 0.125, 48),
      new THREE.MeshBasicMaterial({ color: 0xff2bd6, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
    );
    this.ring.renderOrder = 1550;
    this.root.add(this.ring);
    this.bubble.mesh.visible = false;
    this.root.add(this.bubble.mesh);
  }

  /** the figure, lit by its own studio environment (the city has none), built the first time he shows up */
  private build() {
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const studio = new RoomEnvironment();
    const env = pmrem.fromScene(studio).texture;
    pmrem.dispose();
    studio.dispose();
    this.figure = new ClippyFigure(env);
    this.figure.body.name = 'r2clippy-figure';
    this.figure.body.scale.setScalar(SIZE);
    this.root.add(this.figure.body);
    return this.figure;
  }

  /**
   * Per frame, in the rig's frame: `head` / `headQ` the head pose (unscaled rig space), `eye` the
   * head in the world, `t` the engine time.
   */
  update(dt: number, t: number, head: THREE.Vector3, headQ: THREE.Quaternion, eye: THREE.Vector3, clippy: ClippyVR | null) {
    const { damp } = THREE.MathUtils;
    const summoned = !!clippy?.isSummoned;
    if (summoned && !this.wasSummoned) {
      this.placed = false;
      this.following = false;
      this.dropped = false;
    }
    this.wasSummoned = summoned;
    this.arrival = damp(this.arrival, Number(summoned), 5, dt);
    if (!summoned && this.arrival < 0.01) {
      this.hide();
      return;
    }
    const figure = this.figure ?? this.build();
    this.root.visible = true;

    // A placed Clippy stays at the same point in the scene as the headset rig moves.
    const held = this.grabbedBy !== null;
    if (this.dropped) {
      this.root.position.copy(this.dropPoint);
      this.root.parent?.worldToLocal(this.root.position);
    } else if (!held) this.followHead(dt, t, head, headQ);
    this.root.updateMatrixWorld(true);

    // face the eyes, with a little sway
    const listening = !!clippy?.isListening;
    const body = figure.body;
    body.lookAt(eye);
    this.tap = Math.max(0, this.tap - dt * 3);
    body.rotateX(0.08 + 0.05 * Math.sin(t * 1.7) + this.tap * 0.28);
    body.rotateZ(0.08 * Math.sin(t * 1.1));
    body.scale.setScalar(SIZE * (0.6 + 0.4 * this.arrival) * (this.hover === 'body' ? 1.08 : 1));
    if (clippy?.reaction && clippy.reaction !== this.reaction) {
      this.reaction = clippy.reaction;
      figure.react(this.reaction.face, this.reaction.until);
    }
    const addressing = !!clippy?.addressing;
    figure.animate(dt, t, { still: false, addressing, emphasis: addressing ? 1 : 0, face: listening ? 'interested' : undefined });

    const ringMat = this.ring.material as THREE.MeshBasicMaterial;
    const glow = held ? 0.8 : listening ? 0.55 + 0.35 * Math.sin(t * 6) : Math.max(this.tap, this.hover === 'body' ? 0.35 : 0);
    ringMat.opacity = damp(ringMat.opacity, glow, 10, dt);
    ringMat.color.set(listening && !held ? 0xff2bd6 : 0x00f0ff);
    this.ring.visible = ringMat.opacity > 0.01;
    this.ring.lookAt(eye);
    this.ring.scale.setScalar(listening && !held ? 1 + 0.06 * Math.sin(t * 6) : 1);

    // the bubble, over his head and facing you
    const b = summoned ? clippy!.vrFrame() : null;
    this.shown = !!b && this.arrival > 0.5;
    this.bubble.mesh.visible = this.shown;
    if (b && this.shown) {
      const text = b.text.replace(/\*\*|__|`/g, '');
      if (text !== this.text) {
        this.text = text;
        const pages = this.bubble.layout(text);
        this.pageAt = performance.now();
        // long replies stay up long enough to page through
        if (pages > 1 && !b.listening) clippy!.holdBubble(pages * PAGE_TIME + 2_000);
      } else if (this.bubble.pages > 1 && this.hover !== 'bubble' && performance.now() - this.pageAt > PAGE_TIME) this.turnPage();
      if (this.hover === 'bubble') clippy!.holdBubble(4_000);
      this.bubble.mesh.position.set(0, 0.13 + (BUBBLE_W * this.bubble.aspect) / 2, 0);
      this.bubble.mesh.lookAt(eye);
      this.bubble.draw(b.label, b.listening, this.hover === 'bubble');
    } else if (!b) this.text = '';
  }

  /** Follow the headset until the user picks a place for Clippy. */
  private followHead(dt: number, t: number, head: THREE.Vector3, headQ: THREE.Quaternion) {
    const yaw = yawOf(headQ);
    if (!this.placed) {
      this.anchorYaw = yaw;
      this.placed = true;
    }
    const off = wrap(yaw - this.anchorYaw);
    if (Math.abs(off) > FOLLOW_AFTER) this.following = true;
    if (this.following) {
      this.anchorYaw = wrap(this.anchorYaw + off * (1 - Math.exp(-3 * dt)));
      if (Math.abs(off) < 0.05) this.following = false;
    }
    const spot = SPOT.clone();
    spot.z -= 0.5 * (1 - this.arrival); // arrives from a little further out
    spot.applyAxisAngle(UP, this.anchorYaw).add(head);
    spot.y += 0.012 * Math.sin(t * 1.5);
    const k = this.arrival < 0.02 || this.root.position.lengthSq() === 0 ? 1 : 1 - Math.exp(-4 * dt);
    this.root.position.lerp(spot, k);
  }

  tryGrab(hand: number, pinch: THREE.Vector3) {
    if (this.grabbedBy !== null || !this.root.visible || this.arrival < 0.5 ||
      this.root.position.distanceToSquared(pinch) > GRAB_RADIUS ** 2) return false;
    this.grabOffset.subVectors(this.root.position, pinch);
    this.dropped = false;
    this.grabbedBy = hand;
    return true;
  }

  moveGrab(pinch: THREE.Vector3) {
    this.root.position.copy(pinch).add(this.grabOffset);
  }

  releaseGrab(hand: number) {
    if (this.grabbedBy !== hand) return false;
    this.root.getWorldPosition(this.dropPoint);
    this.grabbedBy = null;
    this.dropped = true;
    return true;
  }

  private turnPage() {
    this.bubble.page = (this.bubble.page + 1) % this.bubble.pages;
    this.pageAt = performance.now();
  }

  hide() {
    this.root.visible = false;
    this.bubble.mesh.visible = false;
    this.shown = false;
    this.placed = false;
    this.following = false;
    this.wasSummoned = false;
    this.grabbedBy = null;
    this.dropped = false;
    this.arrival = 0;
    this.text = '';
    this.root.position.set(0, 0, 0);
    this.hover = null;
    this.rayPoint = null;
    this.tap = 0;
    this.lastBodyActivation = -Infinity;
    this.lastBodyTap = false;
  }

  private activateBody(clippy: ClippyVR, tap: boolean) {
    if (this.grabbedBy !== null) return;
    const now = performance.now();
    // Both hands and the native pinch can report the same poke.
    if ((tap || this.lastBodyTap) && now - this.lastBodyActivation < 250) return;
    this.lastBodyActivation = now;
    this.lastBodyTap = tap;
    clippy.talk();
  }

  finishTap(clippy: ClippyVR) {
    this.activateBody(clippy, true);
  }

  touch(point: THREE.Vector3, radius: number, clippy: ClippyVR | null, talkOnContact: boolean): TouchSurface | null {
    if (!clippy?.isSummoned || !this.root.visible || this.arrival < 0.5) return null;
    const center = this.root.getWorldPosition(new THREE.Vector3());
    const extent = this.root.getWorldScale(new THREE.Vector3()).x * HIT_RADIUS;
    const normal = point.clone().sub(center);
    if (normal.lengthSq() > (extent + radius) ** 2) return null;
    if (normal.lengthSq() > 0) normal.normalize();
    else normal.set(0, 1, 0);
    return { key: this.root, point: center.addScaledVector(normal, extent), normal, use: () => {
      this.tap = 1;
      if (talkOnContact) this.finishTap(clippy);
    } };
  }

  /** The pointing hand's ray: whether it is on him or his bubble (which then take it from the world). */
  ray(r: THREE.Ray | null): 'body' | 'bubble' | null {
    this.hover = null;
    this.rayPoint = null;
    if (!r || !this.root.visible || this.arrival < 0.5) return null;
    if (this.shown) {
      this.raycaster.ray.copy(r);
      const hit = this.raycaster.intersectObject(this.bubble.mesh, false)[0];
      if (hit) {
        this.hover = 'bubble';
        this.rayPoint = hit.point.clone();
        return this.hover;
      }
    }
    const scale = this.root.getWorldScale(new THREE.Vector3()).x;
    this.root.getWorldPosition(this.sphere.center);
    this.sphere.radius = HIT_RADIUS * scale;
    const at = r.intersectSphere(this.sphere, new THREE.Vector3());
    if (at) {
      this.hover = 'body';
      this.rayPoint = at;
    }
    return this.hover;
  }

  /** Trigger while pointing at him (talk) or at the bubble (next page). False if the ray is elsewhere. */
  click(clippy: ClippyVR | null): boolean {
    if (!this.hover || !clippy) return false;
    if (this.hover === 'body') this.activateBody(clippy, false);
    else if (this.bubble.pages > 1) this.turnPage();
    else clippy.holdBubble(6_000);
    return true;
  }

  get hovering() {
    return this.hover !== null;
  }
}
