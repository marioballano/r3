import * as THREE from 'three';
import { audio } from '../../audio/audio';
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
const newContact = () => ({ armed: false, tracking: false, last: new THREE.Vector3(), hover: null as string | null });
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
  private readonly tapLocal = new THREE.Vector3();
  private readonly tapPoint = new THREE.Vector3();
  tab = 0;
  get inSourceTab() { return this.tab === TABS.length; }
  get inTerminalTab() { return TABS[this.tab]?.name === 'TERM'; }
  get tabCount() { return this.ctx().live ? LIVE_TABS.length : TABS.length; }
  tabIndex(name: string) { return LIVE_TABS.findIndex(tab => tab.name === name); }
  private cursor = 0;
  private selKey = '';
  private labels: KeyLabels | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private hover: string | null = null;
  private readonly taps = Array.from({ length: 2 }, () => ({
    screen: newContact(), keyboard: newContact(), activatedAt: -Infinity, activatedRegion: null as string | null,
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
    for (const tap of this.taps) {
      this.clearContact(tap.screen);
      this.clearContact(tap.keyboard);
    }
  }

  tryGrab(hand: number, wrist: THREE.Vector3, pinch: THREE.Vector3 | null, targetedTitle = false) {
    if (!this.visible || this.grabbedBy !== null) return false;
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
    }
    const keyboardVisible = this.inTerminalTab && c.ready;
    this.keyboard.mesh.visible = keyboardVisible;
    const footer = keyboardVisible ? 'Return runs · Output ▲/▼ scrolls' : pages > 1 ? `Page ${page + 1} of ${pages}` : '';
    const hovered = this.grabbedBy !== null ? 'chrome:grab' : this.taps[1].screen.hover ?? this.taps[0].screen.hover ?? this.hover;
    const hover = hovered?.startsWith('term:') ? null : hovered;
    const frame: Frame = { tabs: tabs.map((t) => t.name), tab: this.tab, rows, footer, pages: pages > 1, hover };
    const key = JSON.stringify(frame);
    if (key !== this.drawn) {
      this.drawn = key;
      this.screen.draw(frame);
    }
    if (keyboardVisible) {
      const aim = this.hover?.startsWith('term:') ? this.hover : null;
      this.keyboard.draw(c.terminal.keyboardState, this.taps[1].keyboard.hover ?? this.taps[0].keyboard.hover ?? aim);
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

  private setTab(i: number) {
    const live = this.ctx().live;
    const count = this.tabCount;
    this.tab = (i + count) % count;
    if (live && !this.inSourceTab) live.source.editing = false;
    if (!this.inTerminalTab) this.keyboard.mesh.visible = false;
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

  /** The active hand's aim ray, intercepted by the closest WristOS surface. */
  ray(r: THREE.Ray | null): boolean {
    let hover: string | null = null;
    this.rayPoint = null;
    if (r && this.visible && this.grabbedBy === null) {
      this.raycaster.ray.copy(r);
      const hits = this.keyboard.mesh.visible && this.inTerminalTab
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
    return near(this.screen) || (this.keyboard.mesh.visible && this.inTerminalTab && near(this.keyboard));
  }

  click(hand: number, target = this.hover): boolean {
    if (!this.visible || !target) return false;
    if (!this.recentTap(hand, target)) this.activateRegion(target);
    return true;
  }

  touch(point: THREE.Vector3 | null, hand: number): TouchSurface | null {
    const tap = this.taps[hand];
    if (!point || !this.visible || this.grabbedBy !== null) {
      this.clearContact(tap.screen);
      this.clearContact(tap.keyboard);
      return null;
    }
    const screen = this.poke(this.screen, tap.screen, point, hand);
    const keys = this.keyboard.mesh.visible && this.inTerminalTab ? this.poke(this.keyboard, tap.keyboard, point, hand) : null;
    return screen && keys ? (screen.point.distanceToSquared(point) <= keys.point.distanceToSquared(point) ? screen : keys) : screen ?? keys;
  }

  private clearContact(contact: Contact) {
    contact.armed = contact.tracking = false;
    if (contact.hover) this.dirty = true;
    contact.hover = null;
  }

  private poke(panel: PanelSurface, tap: Contact, point: THREE.Vector3, hand: number): TouchSurface | null {
    const m = panel.mesh;
    const local = m.worldToLocal(this.tapLocal.copy(point));
    const prior = tap.last;
    const keyboard = panel === this.keyboard;
    const pressDepth = keyboard ? 0.006 : 0.02;
    const releaseDepth = keyboard ? 0.016 : 0.036;
    const motionIsContinuous = tap.tracking && prior.distanceToSquared(local) < 0.15 ** 2;
    const descent = prior.z - local.z;
    let hit: string | null = null;
    if (tap.armed && motionIsContinuous && local.z <= pressDepth && descent > 0) {
      if (prior.z > pressDepth) {
        hit = panel.localHit(this.tapPoint.copy(prior).lerp(local, (prior.z - pressDepth) / descent));
      }
      // An angled tap can land just beyond a key edge within the same shallow downstroke.
      if (!hit && keyboard && local.z >= -0.014 && descent >= 0.002) {
        hit = panel.localHit(this.tapPoint.copy(local));
      }
    }
    const hover = local.z >= -0.025 && local.z <= 0.085 ? panel.localHit(local) : null;
    if (hover !== tap.hover) this.dirty = true;
    tap.hover = hover;
    if (hit || (!motionIsContinuous && tap.tracking)) tap.armed = false;
    if (local.z >= releaseDepth || (keyboard && !tap.tracking && local.z > pressDepth)) tap.armed = true;
    else if (keyboard ? local.z < -0.014 : local.z <= pressDepth) tap.armed = false;
    prior.copy(local);
    tap.tracking = true;
    if (!hit || hit === 'chrome:grab') return null;
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(m.matrixWorld);
    return { key: panel, point: m.localToWorld(this.tapPoint.clone().setZ(0)), normal, use: () => {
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
    else if (h.startsWith('term:') && this.inTerminalTab && this.keyboard.mesh.visible) {
      this.keyboard.flash(h, performance.now());
      this.ctx().terminal.press(h.slice(5));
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
