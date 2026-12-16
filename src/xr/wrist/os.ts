import * as THREE from 'three';
import { audio } from '../../audio/audio';
import { FINGERTIPS } from '../hands/grasp';
import { KeyLabels, readKeys } from './keypad';
import { Screen, type Frame, type PanelSurface, type Row } from './screen';
import { TerminalKeyboard } from './terminalKeyboard';
import { isItem, TABS, type Item, type WristCtx } from './tabs';
import { development } from './development';
import type { TouchSurface } from '../../scene/touch';

const PANEL_W = 0.5;
const PANEL_DISTANCE = 0.55;
const PAGE = 9;
const LIVE_TABS = [...TABS, development];
const newContact = () => ({
  armed: false, tracking: false, last: new THREE.Vector3(), hover: null as string | null, down: null as string | null,
});
type Contact = ReturnType<typeof newContact>;

export interface WristFx {
  /** haptic pulse on a controller */
  pulse(side: 'left' | 'right', v: number, ms: number): void;
}

export class WristOS {
  readonly screen = new Screen(PANEL_W);
  private readonly keyboard = new TerminalKeyboard(PANEL_W);
  private readonly terminalSurfaces = [this.screen.mesh, this.keyboard.mesh];
  grabbedBy: number | null = null;
  private readonly relativeRotation = new THREE.Quaternion();
  private readonly lastWrist = new THREE.Vector3();
  private readonly wristMotion = new THREE.Vector3();
  private readonly grabLocal = new THREE.Vector3();
  private scrollHand: number | null = null;
  private scrollAnchor = 0;
  private readonly tapLocal = new THREE.Vector3();
  private readonly tapPoint = new THREE.Vector3();
  tab = 0;
  get inSourceTab() { return this.tab === TABS.length; }
  get inTerminalTab() { return TABS[this.tab]?.name === 'TERM'; }
  get inFilesTab() { return TABS[this.tab]?.name === 'FILES'; }
  get tabCount() { return this.ctx().live ? LIVE_TABS.length : TABS.length; }
  tabIndex(name: string) { return LIVE_TABS.findIndex(tab => tab.name === name); }
  private cursor = 0;
  private selKey = '';
  private labels: KeyLabels | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private hover: string | null = null;
  private readonly taps = Array.from({ length: 2 }, () => ({
    screen: newContact(), keyboard: FINGERTIPS.map(newContact), activatedAt: -Infinity, activatedRegion: null as string | null,
  }));
  /** where the ray meets the screen (world), if it does */
  rayPoint: THREE.Vector3 | null = null;
  private drawn = '';
  private frame = 0;
  private dirty = true;
  /** the last frame's items (for activation by number / cursor) */
  private items: Item[] = [];

  constructor(
    private readonly ctx: () => WristCtx,
    private readonly fx: WristFx,
  ) {
    this.screen.mesh.visible = false;
    const keys = this.keyboard.mesh;
    const angle = -Math.PI * 0.39;
    const halfDepth = keys.geometry.parameters.height / 2;
    keys.rotation.x = angle;
    keys.position.set(0, -PANEL_W / 2 - halfDepth * Math.cos(angle) - 0.004, -halfDepth * Math.sin(angle));
    keys.visible = false;
    this.screen.mesh.add(keys);
  }

  get visible() { return this.screen.mesh.visible; }
  get keyboardVisible() { return this.visible && this.keyboard.mesh.visible; }

  private input(c: WristCtx) {
    if (this.inFilesTab && c.files?.editing) return c.files;
    if (this.inTerminalTab && c.ready) return c.terminal;
  }

  get textInput() { return this.visible ? this.input(this.ctx()) : undefined; }

  toggle(head: THREE.Vector3, facing: THREE.Quaternion) {
    if (this.visible) return this.hide();
    this.show(head, facing);
  }

  show(head: THREE.Vector3, facing: THREE.Quaternion) {
    const m = this.screen.mesh;
    m.position.set(0, 0, -PANEL_DISTANCE).applyQuaternion(facing).add(head);
    m.quaternion.copy(facing);
    m.visible = true;
    this.labels?.setPanelOrder(m.renderOrder);
    m.updateWorldMatrix(true, false);
    this.resetTouches();
    this.dirty = true;
    this.refresh();
  }

  hide() {
    this.screen.mesh.visible = false;
    this.keyboard.mesh.visible = false;
    this.labels?.setPanelOrder(0);
    this.grabbedBy = null;
    this.resetTouches();
    this.ray(null);
    this.dirty = true;
    const source = this.ctx().live?.source;
    if (source) source.editing = false;
  }

  private resetTouches() {
    this.scrollHand = null;
    for (let i = 0; i < this.taps.length; i++) this.clearHand(i);
  }

  clearHand(hand: number) {
    if (this.scrollHand === hand) this.scrollHand = null;
    const tap = this.taps[hand];
    this.clearContact(tap.screen);
    for (const key of tap.keyboard) this.clearContact(key);
  }

  tryGrab(hand: number, wrist: THREE.Vector3, pinch: THREE.Vector3 | null, targetedTitle = false) {
    if (!this.visible || this.grabbedBy !== null || this.scrollHand === hand) return false;
    if (!targetedTitle) {
      if (!pinch) return false;
      const m = this.screen.mesh;
      this.grabLocal.copy(pinch).sub(m.position).applyQuaternion(this.relativeRotation.copy(m.quaternion).invert());
      if (Math.abs(this.grabLocal.z) > 0.065 || this.screen.localHit(this.grabLocal) !== 'chrome:grab') return false;
    }
    this.lastWrist.copy(wrist);
    this.grabbedBy = hand;
    this.resetTouches();
    return true;
  }

  moveGrab(wrist: THREE.Vector3, head: THREE.Vector3) {
    // Both the wrist and the panel are in the same play space. Drop pose samples that jump.
    const motion = this.wristMotion.subVectors(wrist, this.lastWrist);
    this.lastWrist.copy(wrist);
    if (motion.lengthSq() > 0.13 ** 2) return;
    this.screen.mesh.position.sub(head).add(motion).clampLength(0, 1.08).add(head);
  }

  releaseGrab(hand: number) {
    if (this.grabbedBy !== hand) return false;
    this.grabbedBy = null;
    this.resetTouches();
    return true;
  }

  /** Keep the labels on the glove model as a visual cue for the forearm switch. */
  setKeypad(glove: THREE.Object3D | null) {
    this.labels?.dispose();
    this.labels = null;
    if (!glove) return;
    const wrist = glove.getObjectByName('wrist');
    if (!wrist) return;
    const keys = readKeys(glove.userData);
    if (!keys.length) return;
    this.labels = new KeyLabels(keys);
    if (this.visible) this.labels.setPanelOrder(this.screen.mesh.renderOrder);
    for (const k of keys) this.labels.set(k.id, k.id === '_logo' ? 0.9 : 0.41);
    wrist.add(this.labels.mesh);
  }

  // ---------------------------------------------------------------- frame
  update() {
    if (!this.visible) return;
    const flashEnded = this.keyboard.expireFlashes(performance.now());
    if (this.dirty || flashEnded || ++this.frame % 8 === 0) this.refresh();
    this.screen.mesh.updateWorldMatrix(true, this.keyboard.mesh.visible);
  }

  // ---------------------------------------------------------------- content
  private refresh() {
    const c = this.ctx();
    const selKey = `${c.room?.fi ?? c.sel}`;
    if (selKey !== this.selKey) {
      this.selKey = selKey;
      if (this.tab === this.tabIndex('SELECT')) this.cursor = 0;
    }
    const tabs = c.live ? LIVE_TABS : TABS;
    const v = (tabs[this.tab] ?? tabs[0]).view(c);
    const items = v.items.every(isItem) ? v.items : v.items.filter(isItem);
    if (this.inFilesTab && c.files && items !== this.items) this.cursor = 0;
    this.items = items;
    this.cursor = Math.max(0, Math.min(this.cursor, items.length - 1));
    const page = Math.floor(this.cursor / PAGE);
    const pages = Math.max(1, Math.ceil(items.length / PAGE));
    // this page's items, with the group label each one falls under
    const rows: Row[] = [...v.head];
    let group: string | null = null;
    let shownGroup: string | null = null;
    let k = 0;
    if (v.grid) {
      for (let i = 0; i < items.length; i += 2) {
        rows.push({ text: '', style: 'actions', keys: items.slice(i, i + 2).map((item, j) => ({
          text: item.text, active: item.active, hit: item.disabled ? undefined : `item:${i + j}`,
        })) });
      }
    } else for (const e of v.items) {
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
      if (k >= (page + 1) * PAGE) break;
    }
    const input = this.input(c);
    if (this.keyboard.mesh.visible && !input) this.resetTouches();
    this.keyboard.mesh.visible = !!input;
    const footer = input === c.terminal ? 'Swipe output ↑↓ · Tap keys · Return runs' : pages > 1 ? `Page ${page + 1} of ${pages}` : '';
    const hovered = this.grabbedBy !== null ? 'chrome:grab' : this.taps[1].screen.hover ?? this.taps[0].screen.hover ?? this.hover;
    const hover = hovered?.startsWith('term:') ? null : hovered;
    const frame: Frame = { tabs: tabs.map((t) => t.name), tab: this.tab, rows, footer, pages: pages > 1, hover };
    const key = JSON.stringify(frame);
    if (key !== this.drawn) {
      this.drawn = key;
      this.screen.draw(frame);
    }
    if (input) {
      const hoveredKeys = new Set<string>();
      for (const tap of this.taps) {
        for (const key of tap.keyboard) if (key.hover) hoveredKeys.add(key.hover);
      }
      if (!hoveredKeys.size && this.hover?.startsWith('term:')) hoveredKeys.add(this.hover);
      this.keyboard.draw(input.keyboardState, hoveredKeys);
    }
    this.dirty = false;
  }

  // ---------------------------------------------------------------- input
  /** Keypad navigation shortcuts. */
  press(id: string) {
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
    else ok = false;
    audio.blip(ok ? 1180 : 220, 0.035, ok ? 'square' : 'sawtooth', 0.025);
    this.dirty = true;
  }

  setTab(i: number) {
    const live = this.ctx().live;
    const count = this.tabCount;
    this.tab = (i + count) % count;
    if (live && !this.inSourceTab) live.source.editing = false;
    this.items = [];
    this.keyboard.mesh.visible = false;
    this.cursor = 0;
    this.hover = null;
    this.resetTouches();
    this.dirty = true;
  }

  private activate(k: number): boolean {
    const it = this.items[k];
    if (!it || it.disabled) return false;
    this.cursor = k;
    if (it.dismiss) this.hide();
    it.act();
    return true;
  }

  /** A hand this close to the panel works it directly, by touch or by pinching on a control, without a ray.
   * Withdraw farther to aim again. */
  withinReach(point: THREE.Vector3, already: boolean) {
    if (!this.visible || this.grabbedBy !== null) return false;
    const margin = already ? 0.08 : 0.05;
    const front = already ? 0.2 : 0.15;
    const near = (panel: PanelSurface) => {
      const p = panel.mesh.worldToLocal(this.tapLocal.copy(point));
      const { width, height } = panel.mesh.geometry.parameters;
      return Math.abs(p.x) <= width / 2 + margin && Math.abs(p.y) <= height / 2 + margin && p.z >= -0.08 && p.z <= front;
    };
    return near(this.screen) || (this.keyboardVisible && near(this.keyboard));
  }

  /** The control highlighted under this hand's fingertip, if it is touching or hovering one. */
  touchedRegion(hand: number) {
    const tap = this.taps[hand];
    return tap?.screen.hover ?? tap?.keyboard.find(contact => contact.hover)?.hover ?? null;
  }

  /** The control under a pinch made on the panel, as for grabbing the title bar. */
  regionAt(point: THREE.Vector3) {
    if (!this.visible || this.grabbedBy !== null) return null;
    for (const panel of this.keyboardVisible ? [this.keyboard, this.screen] : [this.screen]) {
      const p = panel.mesh.worldToLocal(this.tapLocal.copy(point));
      const hit = Math.abs(p.z) <= 0.065 ? panel.localHit(p) : null;
      if (hit) return hit;
    }
    return null;
  }

  /** Whether a ray would land on WristOS, without changing what it highlights. */
  hits(r: THREE.Ray): boolean {
    if (!this.visible || this.grabbedBy !== null) return false;
    this.raycaster.ray.copy(r);
    const hits = this.keyboardVisible
      ? this.raycaster.intersectObjects(this.terminalSurfaces, false)
      : this.raycaster.intersectObject(this.screen.mesh, false);
    return !!hits[0]?.uv;
  }

  /** The active hand's aim ray, intercepted by the closest WristOS surface. */
  ray(r: THREE.Ray | null): boolean {
    let hover: string | null = null;
    this.rayPoint = null;
    if (r && this.visible && this.grabbedBy === null) {
      this.raycaster.ray.copy(r);
      const hits = this.keyboardVisible
        ? this.raycaster.intersectObjects(this.terminalSurfaces, false)
        : this.raycaster.intersectObject(this.screen.mesh, false);
      const hit = hits[0];
      if (hit?.uv) {
        this.rayPoint = hit.point;
        hover = (hit.object === this.keyboard.mesh ? this.keyboard : this.screen).hit(hit.uv);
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
  get pointedRegion() { return this.hover; }

  recentTap(hand: number, region?: string) {
    const tap = this.taps[hand];
    return performance.now() - tap.activatedAt <= 220 && (region === undefined || tap.activatedRegion === region);
  }

  nearControl(point: THREE.Vector3) {
    if (!this.visible) return false;
    const near = (panel: PanelSurface) => {
      const p = panel.mesh.worldToLocal(this.tapLocal.copy(point));
      return p.z >= -0.025 && p.z <= 0.085 && panel.localHit(p) !== null;
    };
    return near(this.screen) || (this.keyboardVisible && near(this.keyboard));
  }

  /** Include the spaces between keys and some travel past the surface. Withdraw farther to resume aiming. */
  nearKeyboard(point: THREE.Vector3, typing: boolean) {
    if (!this.keyboardVisible) return false;
    const mesh = this.keyboard.mesh;
    const p = mesh.worldToLocal(this.tapLocal.copy(point));
    const margin = typing ? 0.06 : 0.025;
    const { width, height } = mesh.geometry.parameters;
    return Math.abs(p.x) <= width / 2 + margin && Math.abs(p.y) <= height / 2 + margin &&
      p.z >= -0.065 - margin && p.z <= 0.085 + margin;
  }

  click(hand: number, target = this.hover): boolean {
    if (this.scrollHand === hand) return true;
    if (!this.visible || !target) return false;
    if (!this.recentTap(hand, target)) this.activateRegion(target);
    return true;
  }

  /** Follow the finger in panel space, independent of headset yaw and world scale.
   * Capture through the edges of the output so sliding across a control never presses it. */
  private scrollOutput(point: THREE.Vector3, hand: number) {
    if (!this.inTerminalTab || (this.scrollHand !== null && this.scrollHand !== hand)) return false;
    const p = this.screen.mesh.worldToLocal(this.tapLocal.copy(point));
    if (this.scrollHand === null) {
      if (p.z < -0.025 || p.z > 0.02 || this.screen.localHit(p) !== 'output') return false;
      this.scrollHand = hand;
      this.scrollAnchor = p.y;
    } else if (p.z > 0.036 || p.z < -0.065 || Math.abs(this.scrollAnchor - p.y) > 0.15) {
      this.scrollHand = null;
      return true;
    }
    const row = PANEL_W * this.screen.outputLineHeight;
    const lines = Math.trunc((this.scrollAnchor - p.y) / row);
    if (lines) {
      this.scrollAnchor -= lines * row;
      this.ctx().terminal.scrollBy(lines);
      this.dirty = true;
    }
    this.taps[hand].activatedAt = performance.now();
    return true;
  }

  touch(point: THREE.Vector3 | null, hand: number, finger = 0): TouchSurface | null {
    const tap = this.taps[hand];
    const key = tap.keyboard[finger];
    if (finger === 0 && !point && this.scrollHand === hand) this.scrollHand = null;
    if (point && this.visible && this.grabbedBy === null &&
        (finger === 0 ? this.scrollOutput(point, hand) : this.scrollHand === hand)) {
      if (finger === 0) this.clearContact(tap.screen);
      this.clearContact(key);
      return null;
    }
    if (!point || !this.visible || this.grabbedBy !== null) {
      if (finger === 0) this.clearContact(tap.screen);
      this.clearContact(key);
      return null;
    }
    // Keep navigation index-only so fingers resting behind the pointer cannot switch tabs.
    const screen = finger === 0 ? this.poke(this.screen, tap.screen, point, hand) : null;
    const keys = this.keyboardVisible ? this.poke(this.keyboard, key, point, hand) : null;
    return screen && keys ? (screen.point.distanceToSquared(point) <= keys.point.distanceToSquared(point) ? screen : keys) : screen ?? keys;
  }

  private clearContact(contact: Contact) {
    contact.armed = contact.tracking = false;
    if (contact.hover) this.dirty = true;
    contact.hover = contact.down = null;
  }

  private poke(panel: PanelSurface, tap: Contact, point: THREE.Vector3, hand: number): TouchSurface | null {
    const m = panel.mesh;
    const local = m.worldToLocal(this.tapLocal.copy(point));
    const prior = tap.last;
    const keyboard = panel === this.keyboard;
    const pressDepth = keyboard ? 0.006 : 0.02;
    const releaseDepth = keyboard ? 0.013 : 0.036;
    const motionIsContinuous = tap.tracking && prior.distanceToSquared(local) < 0.15 ** 2;
    const descent = prior.z - local.z;
    let hit: string | null = null;
    if (tap.armed && motionIsContinuous && descent > 0) {
      // Sweep through the plane even if a short stroke started inside the fingertip pad.
      const crossed = (depth: number) => prior.z > depth && local.z <= depth
        ? panel.localHit(this.tapPoint.copy(prior).lerp(local, (prior.z - depth) / descent)) : null;
      hit = (keyboard && crossed(0)) || crossed(pressDepth);
    }
    if (!motionIsContinuous || local.z >= releaseDepth) {
      tap.down = null;
      tap.armed = keyboard ? local.z > 0 : local.z >= releaseDepth;
    } else if (hit || local.z <= (keyboard ? 0 : pressDepth)) {
      tap.armed = false;
      if (keyboard && hit) {
        // Two adjacent fingertips can land on the same wide key together.
        const held = this.taps.some(t => t.keyboard.some(k => k.down === hit));
        tap.down = hit;
        if (held) hit = null;
      }
    }
    // Sliding off a held key frees it for another finger, without arming a sideways press.
    if (tap.down && !hit && (local.z < -0.04 || panel.localHit(local) !== tap.down)) tap.down = null;
    const near = keyboard ? tap.armed && local.z <= 0.045 : local.z >= -0.025 && local.z <= 0.085;
    const hover = tap.down ?? (near ? panel.localHit(local) : null);
    if (hover !== tap.hover) this.dirty = true;
    tap.hover = hover;
    prior.copy(local);
    tap.tracking = true;
    if (!hit || hit === 'chrome:grab') return null;
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(m.matrixWorld);
    return { key: tap, point: m.localToWorld(this.tapPoint.clone().setZ(0)), normal, use: () => {
      this.taps[hand].activatedAt = performance.now();
      this.taps[hand].activatedRegion = hit;
      this.activateRegion(hit);
    } };
  }

  private activateRegion(h: string | null) {
    if (h === 'chrome:close') return this.hide();
    if (h === 'chrome:grab' || !h) return;
    if (h?.startsWith('tab:')) this.setTab(Number(h.slice(4)));
    else if (h?.startsWith('item:')) this.activate(Number(h.slice(5)));
    else if (h === 'file:cancel' && this.inFilesTab) this.ctx().app.cancelPick();
    else if (h.startsWith('file:') && this.inFilesTab) this.ctx().files?.press(h.slice(5));
    else if (h.startsWith('term:') && this.keyboardVisible) {
      this.keyboard.flash(h);
      this.textInput?.press(h.slice(5));
    }
    else if (h?.startsWith('page:')) {
      const pages = Math.ceil(this.items.length / PAGE);
      const page = Math.floor(this.cursor / PAGE);
      this.cursor = ((page + Number(h.slice(5)) + pages) % pages) * PAGE;
    }
    audio.blip(1180, 0.035, 'square', 0.025);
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
