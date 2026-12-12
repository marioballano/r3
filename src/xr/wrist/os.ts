import * as THREE from 'three';
import { audio } from '../../audio/audio';
import { hex } from '../../types';
import { KeyLabels, Poker, readKeys, type KeyDef } from './keypad';
import { Screen, type Frame, type Row } from './screen';
import { isItem, TABS, type Item, type WristCtx } from './tabs';
import { development } from './development';
import type { TouchSurface } from '../../scene/touch';

/**
 * WristOS: the little computer on the left glove's Power Glove keypad.
 *
 * Its screen floats above the keypad (read like a watch: forearm rolled palm-down across the body)
 * and holds tabs: STATUS, SELECT (callers, callees, strings of the selection), NAV (history) and HELP.
 * Drive it by poking the keypad with the right index fingertip, or by pointing the right-hand ray at
 * the screen and pulling the trigger. It brightens when the wrist faces your eyes and drops to a dim
 * one-line status otherwise (PROG keeps it on).
 */

const PANEL_W = 0.235;
const PAGE = 9;
const LIVE_TABS = [...TABS, development];

/**
 * The screen's place in the `wrist-screen` node's frame (x thumb side, y up off the deck, z towards
 * the elbow): its top is the little-finger side (away from you), its lines run towards the fingers,
 * and it leans towards the eyes. It hovers past the far edge of the forearm, so the keypad below it
 * stays in view while you poke it (the screen draws over everything).
 */
const ON_KEYPAD = (() => {
  const lean = 0.6;
  const x = new THREE.Vector3(0, 0, -1);
  const z = new THREE.Vector3(Math.sin(lean), Math.cos(lean), 0);
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(-0.1, 0.04, 0.03);
})();

/** faint projection lines from the keypad screen's corners up to the floating screen's */
function projectionLines(w: number, h: number) {
  const pts: number[] = [];
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const c = new THREE.Vector3((sx * w) / 2, (sy * h) / 2, 0).applyMatrix4(ON_KEYPAD);
    pts.push(-sy * 0.021, 0, -sx * 0.011, c.x, c.y, c.z);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x00f0ff, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
  l.frustumCulled = false;
  return l;
}

const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);
const tmpV = new THREE.Vector3();
const tmpN = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();

export interface WristFx {
  /** haptic pulse on a controller */
  pulse(side: 'left' | 'right', v: number, ms: number): void;
}

export class WristOS {
  readonly screen = new Screen(PANEL_W);
  private readonly beam = projectionLines(PANEL_W, PANEL_W * this.screen.aspect);
  /** 0 = dimmed, 1 = fully on (glancing at it, or pinned) */
  bright = 0;
  pinned = false;
  tab = 0;
  get inSourceTab() { return this.tab === TABS.length; }
  get inTerminalTab() { return TABS[this.tab]?.name === 'TERM'; }
  get tabCount() { return this.ctx().live ? LIVE_TABS.length : TABS.length; }
  private cursor = 0;
  private selKey = '';
  private labels: KeyLabels | null = null;
  private keys: KeyDef[] = [];
  private wristBone: THREE.Object3D | null = null;
  private readonly poker = new Poker();
  private readonly raycaster = new THREE.Raycaster();
  private hover: string | null = null;
  private tapArmed = false;
  private lastTap = -Infinity;
  /** where the ray meets the screen (world), if it does */
  rayPoint: THREE.Vector3 | null = null;
  private flash = new Map<string, number>();
  private drawn = '';
  private frame = 0;
  private dirty = true;
  /** the last frame's items (for activation by number / cursor) */
  private items: Item[] = [];

  constructor(
    private readonly ctx: () => WristCtx,
    private readonly fx: WristFx,
  ) {}

  // ---------------------------------------------------------------- mounting
  /** On the left glove's keypad screen (`wrist-screen` node), or above the bare controller grip. */
  mount(node: THREE.Object3D, onKeypad: boolean) {
    const m = this.screen.mesh;
    node.add(m);
    if (onKeypad) {
      node.add(this.beam);
      ON_KEYPAD.decompose(m.position, m.quaternion, m.scale);
    } else {
      this.beam.removeFromParent();
      m.position.set(0, 0.085, 0.01);
      m.rotation.set(-0.75, 0, 0);
      m.scale.setScalar(1);
    }
    this.dirty = true;
  }

  unmount() {
    this.screen.mesh.removeFromParent();
    this.beam.removeFromParent();
    this.setKeypad(null);
    this.bright = 0;
    this.tapArmed = false;
    this.lastTap = -Infinity;
    this.ray(null);
    this.dirty = true;
  }

  /** The left glove (its root carries the key layout) gets labels and becomes pokeable; null when it goes. */
  setKeypad(glove: THREE.Object3D | null) {
    this.labels?.dispose();
    this.labels = null;
    this.keys = [];
    this.wristBone = null;
    if (!glove) return;
    const wrist = glove.getObjectByName('wrist');
    if (!wrist) return;
    this.keys = readKeys(glove.userData);
    if (!this.keys.length) return;
    this.wristBone = wrist;
    this.labels = new KeyLabels(this.keys);
    wrist.add(this.labels.mesh);
  }

  // ---------------------------------------------------------------- frame
  private get visible() {
    const mesh = this.screen.mesh;
    if (!mesh.parent) return false;
    for (let node: THREE.Object3D | null = mesh; node; node = node.parent) if (!node.visible) return false;
    return true;
  }

  /**
   * Per frame, after the gloves are posed: `eye` is the head (world); `tip` the right index fingertip
   * (world), if a glove is on the right hand.
   */
  update(dt: number, eye: THREE.Vector3, tip: THREE.Vector3 | null) {
    const m = this.screen.mesh;
    if (!this.visible) {
      this.bright = 0;
      this.poker.update(dt, null, this.keys);
      return;
    }
    this.frame++;
    // glance: the screen faces the eyes
    m.updateWorldMatrix(true, false);
    m.getWorldPosition(tmpV);
    tmpN.set(0, 0, 1).applyQuaternion(m.getWorldQuaternion(tmpQ));
    const facing = tmpN.dot(eye.clone().sub(tmpV).normalize());
    const on = this.pinned || facing > 0.5;
    const was = this.bright >= 0.5;
    this.bright += ((on ? 1 : 0) - this.bright) * damp(on ? 10 : 5, dt);
    if (was !== this.bright >= 0.5) this.dirty = true;
    this.screen.material.opacity = 0.45 + 0.55 * this.bright;
    (this.beam.material as THREE.LineBasicMaterial).opacity = 0.22 * this.bright;

    // pokes
    let pressed: string | null = null;
    if (this.wristBone && tip && this.bright > 0.6) {
      this.wristBone.updateWorldMatrix(true, false);
      pressed = this.poker.update(dt, this.wristBone.worldToLocal(tip.clone()), this.keys);
    } else this.poker.update(dt, null, this.keys);
    if (pressed) {
      this.fx.pulse('right', 0.25, 12);
      this.fx.pulse('left', 0.15, 10);
      this.press(pressed);
    }

    this.light(dt);
    if (this.dirty || this.frame % 8 === 0) this.refresh();
  }

  /** key labels: idle glow, the held key, flashes, the tab LEDs */
  private light(dt: number) {
    const L = this.labels;
    if (!L) return;
    const base = 0.22 + 0.38 * this.bright;
    for (const k of this.keys) {
      if (k.id.startsWith('_led')) {
        L.set(k.id, Number(k.id.slice(4)) === this.tab ? 0.5 + 0.9 * this.bright : 0.18);
        continue;
      }
      if (k.id === '_logo') {
        L.set(k.id, 0.45 + 0.5 * this.bright);
        continue;
      }
      let v = base;
      if (k.id === 'prog' && this.pinned) v = 1;
      const f = this.flash.get(k.id) ?? 0;
      if (f > 0) {
        this.flash.set(k.id, Math.max(0, f - dt * 3));
        v = Math.max(v, 1 + f);
      }
      if (this.poker.held === k.id) v = Math.max(v, 1.5);
      L.set(k.id, v);
    }
  }

  // ---------------------------------------------------------------- content
  private refresh() {
    const c = this.ctx();
    const selKey = `${c.room?.fi ?? c.sel}`;
    if (selKey !== this.selKey) {
      this.selKey = selKey;
      if (this.tab === 1) this.cursor = 0;
    }
    if (this.bright < 0.5) {
      this.items = [];
      const m = c.model;
      const fi = c.room ? c.room.fi : c.sel;
      const at = c.room ? c.room.addr : c.seek;
      const line = [c.walking ? 'ON FOOT' : c.view.toUpperCase(), m && fi !== null ? m.fns[fi].name : '', at !== null ? `@${hex(at)}` : ''].filter(Boolean).join(' · ');
      const key = `mini|${line}`;
      if (key !== this.drawn) {
        this.drawn = key;
        this.screen.drawMini(line);
      }
      this.dirty = false;
      return;
    }
    const tabs = c.live ? LIVE_TABS : TABS;
    const v = tabs[this.tab].view(c);
    const items = v.items.filter(isItem);
    this.items = items;
    this.cursor = Math.max(0, Math.min(this.cursor, items.length - 1));
    const page = Math.floor(this.cursor / PAGE);
    const pages = Math.max(1, Math.ceil(items.length / PAGE));
    // this page's items, with the group label each one falls under
    const rows: Row[] = [...v.head];
    let group: string | null = null;
    let shownGroup: string | null = null;
    let k = 0;
    for (const e of v.items) {
      if (!isItem(e)) {
        group = e.group;
        if (!items.length) rows.push({ text: e.group, style: 'dim' });
        continue;
      }
      const p = Math.floor(k / PAGE);
      if (p === page) {
        if (group && group !== shownGroup) {
          rows.push({ text: group, style: 'group' });
          shownGroup = group;
        }
        rows.push({ text: e.text, note: e.note, style: 'item', num: (k % PAGE) + 1, cursor: k === this.cursor, hit: `item:${k}` });
      }
      k++;
    }
    const footer = this.inTerminalTab ? 'Touch keys or use a paired keyboard' : items.length ? `◀▶ tab  ▲▼ move  A open  1-9 pick  ${pages > 1 ? `0 page ${page + 1}/${pages}` : ''}` : '◀▶ tab   B status   « » history   PROG pin';
    const frame: Frame = { tabs: tabs.map((t) => t.name), tab: this.tab, rows, footer, pages: pages > 1, hover: this.hover };
    const key = JSON.stringify(frame) + (this.pinned ? 'P' : '');
    if (key !== this.drawn) {
      this.drawn = key;
      this.screen.draw(frame);
    }
    this.dirty = false;
  }

  // ---------------------------------------------------------------- input
  /** A key, from a poke (or a test). */
  press(id: string) {
    this.flash.set(id, 1);
    const n = this.items.length;
    let ok = true;
    if (id === 'left' || id === 'right') this.setTab(this.tab + (id === 'left' ? -1 : 1));
    else if (id === 'up' || id === 'down') {
      if (n) this.cursor = Math.max(0, Math.min(n - 1, this.cursor + (id === 'up' ? -1 : 1)));
      else ok = false;
    } else if (id === 'a' || id === 'enter') ok = this.activate(this.cursor);
    else if (/^[1-9]$/.test(id)) ok = this.activate(Math.floor(this.cursor / PAGE) * PAGE + Number(id) - 1);
    else if (id === '0') {
      if (n > PAGE) this.cursor = (Math.floor(this.cursor / PAGE) + 1) * PAGE >= n ? 0 : (Math.floor(this.cursor / PAGE) + 1) * PAGE;
      else ok = false;
    } else if (id === 'b') this.setTab(0);
    else if (id === 'back') this.ctx().app.back();
    else if (id === 'fwd') this.ctx().app.forward();
    else if (id === 'prog') this.pinned = !this.pinned;
    else ok = false;
    audio.blip(ok ? 1180 : 220, 0.035, ok ? 'square' : 'sawtooth', 0.025);
    this.dirty = true;
  }

  private setTab(i: number) {
    const live = this.ctx().live;
    const count = this.tabCount;
    this.tab = (i + count) % count;
    if (live && !this.inSourceTab) live.source.editing = false;
    this.cursor = 0;
    this.hover = null;
    this.dirty = true;
  }

  private activate(k: number): boolean {
    const it = this.items[k];
    if (!it) return false;
    this.cursor = k;
    it.act();
    return true;
  }

  /** The active hand's aim ray: whether it is on the screen (which then takes it from the world). */
  ray(r: THREE.Ray | null): boolean {
    let hover: string | null = null;
    this.rayPoint = null;
    if (r && this.bright > 0.6 && this.visible) {
      this.raycaster.ray.copy(r);
      const hit = this.raycaster.intersectObject(this.screen.mesh, false)[0];
      if (hit?.uv) {
        this.rayPoint = hit.point.clone();
        hover = this.screen.hit(hit.uv);
      }
    }
    if (hover !== this.hover) {
      this.hover = hover;
      this.dirty = true;
      if (hover) this.fx.pulse('right', 0.08, 8);
    }
    return !!this.rayPoint;
  }

  /** Trigger while the ray is on the screen: press what it points at. False if it isn't on the screen. */
  click(fromPokingHand = false): boolean {
    if (!this.rayPoint) return false;
    if (!fromPokingHand || performance.now() - this.lastTap > 220) this.activateRegion(this.hover);
    return true;
  }

  touch(point: THREE.Vector3 | null): TouchSurface | null {
    if (!point || this.bright <= 0.55 || !this.visible) {
      this.tapArmed = false;
      return null;
    }
    // Measure front approach and release in screen-local metres at every world scale.
    const { depth, hit } = this.screen.fingertip(point);
    if (depth >= 0.024) this.tapArmed = true;
    if (depth < -0.016) this.tapArmed = false;
    if (!this.tapArmed || depth > 0.011) return null;
    this.tapArmed = false;
    if (!hit) return null;
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(this.screen.mesh.matrixWorld);
    return { key: this.screen, point: point.clone(), normal, use: () => {
      this.lastTap = performance.now();
      this.activateRegion(hit);
    } };
  }

  private activateRegion(h: string | null) {
    if (h?.startsWith('tab:')) this.setTab(Number(h.slice(4)));
    else if (h?.startsWith('item:')) this.activate(Number(h.slice(5)));
    else if (h?.startsWith('term:')) this.ctx().terminal.press(h.slice(5));
    else if (h?.startsWith('page:')) {
      const pages = Math.ceil(this.items.length / PAGE);
      const page = Math.floor(this.cursor / PAGE);
      this.cursor = ((page + Number(h.slice(5)) + pages) % pages) * PAGE;
    }
    audio.blip(h ? 1180 : 400, 0.035, 'square', 0.025);
    this.dirty = true;
  }

  /** true when the ray is on something pressable (the laser turns magenta) */
  get hovering(): boolean {
    return !!this.hover;
  }

  /** for tests: the current frame's text */
  get text(): string {
    return this.drawn;
  }
}
