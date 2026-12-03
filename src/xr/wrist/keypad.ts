import * as THREE from 'three';

/**
 * The Power Glove keypad on the left forearm, as WristOS's keyboard.
 *
 * The key layout comes from the glove itself (scripts/blender/hands/build.py exports it as glTF
 * extras): per key [x, z, half x, half z, top y] in the wrist bone's frame. Keys are read like a
 * watch, with the forearm rolled palm-down across the body: from the eyes, up is -X (the little-finger
 * side) and right is -Z (towards the fingers). Ids starting with '_' are decor (logo, tab LEDs).
 */

export type KeyId = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'back' | 'fwd' | 'up' | 'down' | 'left' | 'right' | 'a' | 'b' | 'prog' | 'enter';

export interface KeyDef {
  id: string;
  x: number;
  z: number;
  hx: number;
  hz: number;
  top: number;
}

export function readKeys(userData: Record<string, unknown>): KeyDef[] {
  const raw = (userData.keys ?? {}) as Record<string, number[]>;
  return Object.entries(raw).map(([id, [x, z, hx, hz, top]]) => ({ id, x, z, hx, hz, top }));
}

const GLYPH: Record<string, string> = {
  back: '«',
  fwd: '»',
  up: '▲',
  down: '▼',
  left: '◀',
  right: '▶',
  a: 'A',
  b: 'B',
  prog: 'PROG',
  enter: 'ENTER',
  _logo: 'WRIST OS',
};
const glyphOf = (id: string) => GLYPH[id] ?? (id.startsWith('_led') ? '●' : id);

/** Label size on the key (metres, along the view's right and up), from the key's footprint. */
function labelSize(k: KeyDef): [number, number] {
  if (k.id === '_logo') return [k.hz * 2, k.hx * 2];
  if (k.id.startsWith('_led')) return [k.hz * 2.4, k.hx * 2.4];
  const w = k.hz * 2 * 0.86;
  const h = k.hx * 2 * 0.86;
  // round and square keys: square glyph cells; bars keep their aspect
  return GLYPH[k.id]?.length > 2 ? [w, h] : [Math.min(w, h) * 0.95, Math.min(w, h) * 0.95];
}

/**
 * The glowing key labels: one mesh of quads (one draw call) under the wrist bone, with a glyph atlas
 * and a brightness per key (uLit[aKey]) so keys can light up when pressed.
 */
export class KeyLabels {
  readonly mesh: THREE.Mesh;
  private readonly lit: Float32Array;
  private readonly index = new Map<string, number>();
  private readonly tex: THREE.CanvasTexture;

  constructor(keys: KeyDef[]) {
    this.lit = new Float32Array(Math.max(1, keys.length)).fill(0.5);
    keys.forEach((k, i) => this.index.set(k.id, i));

    // atlas: one row-packed cell per key, its aspect matching the label quad
    const S = 1024;
    const CH = 96;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = S;
    const g = canvas.getContext('2d')!;
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const cells: { u0: number; v0: number; u1: number; v1: number }[] = [];
    let cx = 0;
    let cy = 0;
    for (const k of keys) {
      const [w, h] = labelSize(k);
      const cw = Math.max(CH * 0.6, Math.round((CH * w) / h));
      if (cx + cw > S) {
        cx = 0;
        cy += CH;
      }
      const glyph = glyphOf(k.id);
      const bold = /^[A-Z ]+$/.test(glyph) ? '700' : '600';
      let size = CH * (glyph.length > 2 ? 0.62 : 0.8);
      g.font = `${bold} ${size}px Orbitron, "JetBrains Mono", sans-serif`;
      const fit = (cw * 0.9) / Math.max(1, g.measureText(glyph).width);
      if (fit < 1) size *= fit;
      g.font = `${bold} ${size}px Orbitron, "JetBrains Mono", sans-serif`;
      g.shadowColor = 'rgba(255,255,255,0.9)';
      g.shadowBlur = CH * 0.06;
      g.fillText(glyph, cx + cw / 2, cy + CH / 2 + CH * 0.03);
      cells.push({ u0: cx / S, u1: (cx + cw) / S, v1: 1 - cy / S, v0: 1 - (cy + CH) / S });
      cx += cw + 4;
    }
    this.tex = new THREE.CanvasTexture(canvas);
    this.tex.colorSpace = THREE.SRGBColorSpace;
    this.tex.anisotropy = 4;

    // quads in the wrist frame, facing +Y: right = -Z, up = -X (watch reading)
    const pos: number[] = [];
    const uv: number[] = [];
    const key: number[] = [];
    const idx: number[] = [];
    keys.forEach((k, i) => {
      const [w, h] = labelSize(k);
      const c = cells[i];
      const y = k.top + 0.0003;
      // bottom-left, bottom-right, top-right, top-left
      const corners: [number, number, number, number][] = [
        [-1, -1, c.u0, c.v0],
        [1, -1, c.u1, c.v0],
        [1, 1, c.u1, c.v1],
        [-1, 1, c.u0, c.v1],
      ];
      for (const [sr, su, u, v] of corners) {
        pos.push(k.x - (su * h) / 2, y, k.z - (sr * w) / 2);
        uv.push(u, v);
        key.push(i);
      }
      const b = i * 4;
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('aKey', new THREE.Float32BufferAttribute(key, 1));
    geo.setIndex(idx);

    const lit = this.lit;
    const mat = new THREE.MeshBasicMaterial({ map: this.tex, color: 0x00f0ff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false, fog: false, side: THREE.DoubleSide });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uLit = { value: lit };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\nattribute float aKey;\nuniform float uLit[${lit.length}];\nvarying float vLit;`)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vLit = uLit[int(aKey + 0.5)];');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vLit;')
        .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( mix(diffuse, vec3(1.0), clamp(vLit - 1.0, 0.0, 1.0)) * min(vLit, 1.0), opacity );');
    };
    mat.customProgramCacheKey = () => `r3-wrist-keys-${lit.length}`;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.name = 'wristos-keys';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
  }

  /** Brightness of a key's label: ~0.5 idle, 1 lit, up to 2 flashing white. */
  set(id: string, v: number): void {
    const i = this.index.get(id);
    if (i !== undefined) this.lit[i] = v;
  }

  get(id: string): number {
    const i = this.index.get(id);
    return i === undefined ? 0 : this.lit[i];
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.tex.dispose();
  }
}

/**
 * Poking keys with the right index fingertip, given in the wrist bone's frame. A key goes down
 * when the fingertip comes onto it from above (within its footprint plus a margin, and below its
 * top plus the finger pad's thickness); it must lift off before the next press.
 */
export class Poker {
  private down: KeyDef | null = null;
  private armed = false;
  private cool = 0;
  /** finger pad: the tip joint sits this far above the surface it touches */
  static PAD = 0.0065;

  update(dt: number, tip: THREE.Vector3 | null, keys: KeyDef[]): string | null {
    this.cool = Math.max(0, this.cool - dt);
    if (!tip) {
      this.down = null;
      this.armed = false;
      return null;
    }
    const m = 0.0025;
    let best: KeyDef | null = null;
    let bestD = Infinity;
    for (const k of keys) {
      if (k.id[0] === '_') continue;
      const dx = Math.abs(tip.x - k.x);
      const dz = Math.abs(tip.z - k.z);
      if (dx > k.hx + m || dz > k.hz + m) continue;
      const d = dx * dx + dz * dz;
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    }
    if (this.down) {
      const k = this.down;
      if (tip.y > k.top + Poker.PAD + 0.006 || Math.abs(tip.x - k.x) > k.hx + 0.005 || Math.abs(tip.z - k.z) > k.hz + 0.005) {
        this.down = null;
        this.armed = tip.y > k.top + Poker.PAD;
      }
      return null;
    }
    if (!best) {
      this.armed = true;
      return null;
    }
    const h = tip.y - best.top;
    if (h > Poker.PAD + 0.003) {
      this.armed = true;
      return null;
    }
    if (this.armed && this.cool <= 0 && h < Poker.PAD && h > -0.03) {
      this.down = best;
      this.armed = false;
      this.cool = 0.12;
      return best.id;
    }
    return null;
  }

  /** the key being held down, if any */
  get held(): string | null {
    return this.down?.id ?? null;
  }
}
