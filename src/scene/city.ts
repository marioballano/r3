import * as THREE from 'three';
import { globals, heat } from '../shaders/common';
import type { Fn } from '../types';
import { LabelField } from './labels';
import { STREET_ARCH } from './doorway';
import { facadeShaders } from '../world/facade.world';
import defaultCity from '../world/city.world';
import type { CityRecipe, FacadeRecipe } from '../live/recipe';

export interface FacadeAppearance {
  shaders: Pick<FacadeRecipe, 'vertexShader' | 'fragmentShader'>;
  texture: THREE.Texture | null;
}

export const DEFAULT_FACADE: FacadeAppearance = { shaders: facadeShaders, texture: null };
export const DEFAULT_CITY = defaultCity();

export function sameCityLayout(a: CityRecipe, b: CityRecipe) {
  if (a.layout !== b.layout || a.spacing !== b.spacing || a.width !== b.width || a.height !== b.height) return false;
  if (a.towers === b.towers) return true;
  const entries = Object.entries(a.towers ?? {});
  return entries.length === Object.keys(b.towers ?? {}).length && entries.every(([key, tower]) => {
    const other = b.towers && Object.hasOwn(b.towers, key) ? b.towers[key] : undefined;
    return !!other && tower.width === other.width && tower.height === other.height;
  });
}

function towerStyle(fn: Fn, design: CityRecipe) {
  const towers = design.towers;
  if (!towers) return;
  const address = `0x${fn.addr.toString(16)}`;
  if (Object.hasOwn(towers, address)) return towers[address];
  if (Object.hasOwn(towers, fn.name)) return towers[fn.name];
}

function towerGeometry(taper: number) {
  const geometry = new THREE.BoxGeometry(1, 1, 1, 1, taper === 1 ? 1 : 2, 1).translate(0, 0.5, 0);
  if (taper === 1) return geometry;
  const points = geometry.getAttribute('position');
  for (let i = 0; i < points.count; i++) {
    if (points.getY(i) > 0.75) points.setXYZ(i, points.getX(i) * taper, 1, points.getZ(i) * taper);
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** Hilbert curve index -> (x, y) on an n x n grid (n power of two). */
function d2xy(n: number, d: number): [number, number] {
  let x = 0;
  let y = 0;
  let t = d;
  for (let s = 1; s < n; s *= 2) {
    const rx = 1 & (t / 2);
    const ry = 1 & (t ^ rx);
    if (ry === 0) {
      if (rx === 1) {
        x = s - 1 - x;
        y = s - 1 - y;
      }
      [x, y] = [y, x];
    }
    x += s * rx;
    y += s * ry;
    t = Math.floor(t / 4);
  }
  return [x, y];
}

export const CELL = 7;
export const WALK_CELL = 11;

export interface Tower {
  fn: Fn;
  fnIndex: number; // index into the full functions[] list
  pos: THREE.Vector3; // base centre
  height: number;
  width: number;
  color: THREE.Color;
}

/** The function city: one holographic tower per function, Hilbert-ordered by address. */
export class City {
  group = new THREE.Group();
  mesh: THREE.InstancedMesh;
  material: THREE.ShaderMaterial;
  towers: Tower[] = [];
  radius = 60;
  footprintRadius = 0;
  spacing = CELL;
  layoutRevision = 0;
  get baseSpacing() { return this.spacing / this.design.spacing; }
  get streetScale() { return WALK_CELL / this.baseSpacing; }
  labels: LabelField | null = null;
  private aHi: THREE.InstancedBufferAttribute;
  private aRole: THREE.InstancedBufferAttribute;
  /** fn index -> tower index */
  byFn = new Map<number, number>();
  private sorted: Tower[];
  private cells: [number, number][];
  private labelTowers: Tower[] = [];
  private entryTower: Tower | null = null;
  private sweepT = -1;
  private growT = 0;
  pillar: THREE.Mesh | null = null;
  maxHeight = 10;

  /** Contiguous Hilbert cells (compact blob, address locality), centred on their centroid. */
  static layout(n: number, pattern = DEFAULT_CITY.layout): [number, number][] {
    if (pattern === 'rows') {
      const side = Math.ceil(Math.sqrt(n));
      return Array.from({ length: n }, (_, i) => [i % side - (side - 1) / 2, Math.floor(i / side) - (side - 1) / 2]);
    }
    let side = 1;
    while (side * side < Math.max(1, n)) side *= 2;
    const pts: [number, number][] = [];
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < n; i++) {
      const p = d2xy(side, i);
      pts.push(p);
      cx += p[0];
      cy += p[1];
    }
    cx /= Math.max(1, n);
    cy /= Math.max(1, n);
    return pts.map(([x, y]) => [x - cx, y - cy]);
  }

  static radiusFor(functions: Fn[], minimum = 60, design = DEFAULT_CITY): number {
    const pts = City.layout(functions.filter((f) => !f.imp).length, design.layout);
    let r = minimum;
    for (const [x, y] of pts) r = Math.max(r, (Math.hypot(x, y) + 1) * CELL * design.spacing);
    return r;
  }

  constructor(functions: Fn[], entry: number | null, showLabels = true, appearance = DEFAULT_FACADE, private design = DEFAULT_CITY) {
    this.spacing = CELL * design.spacing;
    functions.forEach((fn, i) => {
      if (!fn.imp) this.towers.push({ fn, fnIndex: i, pos: new THREE.Vector3(), height: 1, width: 1, color: new THREE.Color() });
    });
    this.towers.sort((a, b) => a.fn.addr - b.fn.addr);
    // colour by complexity percentile: mostly cyan/violet, only the gnarliest go hot
    const ccSorted = this.towers.map((t) => t.fn.cc).sort((a, b) => a - b);
    const pct = (cc: number) => {
      let lo = 0;
      let hi = ccSorted.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (ccSorted[m] < cc) lo = m + 1;
        else hi = m;
      }
      return ccSorted.length > 1 ? lo / (ccSorted.length - 1) : 0;
    };
    const cells = this.cells = City.layout(this.towers.length, design.layout);
    this.towers.forEach((t, i) => {
      t.pos.set(cells[i][0] * this.spacing, 0, cells[i][1] * this.spacing);
      t.height = City.height(t.fn, design);
      t.width = City.width(t.fn, design);
      heat(Math.pow(pct(t.fn.cc), 2.2) * (t.fn.cc > 1 ? 1 : 0.3), t.color);
      this.footprintRadius = Math.max(this.footprintRadius, t.pos.length() + this.spacing);
      this.maxHeight = Math.max(this.maxHeight, t.height);
    });
    this.sorted = [...this.towers];
    this.radius = Math.max(60, this.footprintRadius);

    const geo = towerGeometry(design.taper);
    const count = Math.max(1, this.towers.length);
    const aColor = new Float32Array(count * 3);
    const aSize = new Float32Array(count * 3);
    const aSeed = new Float32Array(count * 2);
    const hi = new Float32Array(count);
    this.towers.forEach((t, i) => {
      aColor.set([t.color.r, t.color.g, t.color.b], i * 3);
      aSize.set([t.width, t.height, t.width], i * 3);
      aSeed.set([Math.random(), t.pos.length() / this.radius], i * 2);
    });
    geo.setAttribute('aColor', new THREE.InstancedBufferAttribute(aColor, 3));
    geo.setAttribute('aSize', new THREE.InstancedBufferAttribute(aSize, 3));
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(aSeed, 2));
    this.aHi = new THREE.InstancedBufferAttribute(hi, 1);
    this.aHi.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aHi', this.aHi);
    this.aRole = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
    this.aRole.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aRole', this.aRole);
    this.towers.forEach((t, i) => this.byFn.set(t.fnIndex, i));

    this.material = new THREE.ShaderMaterial({
      clipping: true,
      uniforms: {
        ...globals,
        uGrow: { value: 0 },
        uSweep: { value: 0 },
        uCityR: { value: this.radius },
        uFocus: { value: 0 },
        uStreetLevel: { value: 0 },
        uStreetSpacing: { value: 1 },
        uOpenDoor: { value: new THREE.Vector3() },
        uDoorOpen: { value: 0 },
        uDoorArch: { value: new THREE.Vector2(STREET_ARCH.height - STREET_ARCH.halfWidth, STREET_ARCH.halfWidth ** 2) },
        uFacadeMap: { value: appearance.texture },
        uFacadeTextured: { value: Number(!!appearance.texture) },
      },
      ...appearance.shaders,
    });
    this.mesh = new THREE.InstancedMesh(geo, this.material, count);
    const m = new THREE.Matrix4();
    this.towers.forEach((t, i) => {
      m.makeScale(t.width, t.height, t.width).setPosition(t.pos);
      this.mesh.setMatrixAt(i, m);
    });
    this.mesh.count = this.towers.length;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.computeBoundingSphere();
    this.mesh.computeBoundingBox();
    this.group.add(this.mesh);

    // labels above the most significant towers
    const entryT = this.entryTower = entry !== null ? this.towerAt(entry) : null;
    if (showLabels) {
      const ranked = [...this.towers].sort((a, b) => b.fn.size * (1 + b.fn.indeg) - a.fn.size * (1 + a.fn.indeg));
      const top = ranked.slice(0, 140);
      if (entryT && !top.includes(entryT)) top.push(entryT);
      this.labelTowers = top;
      this.labels = new LabelField(
        top.map((t) => ({
          text: t.fn.name.replace(/^sym\./, ''),
          color: t.color,
          position: new THREE.Vector3(t.pos.x, t.height + 2.4, t.pos.z),
          size: 1.6 + Math.min(2.4, t.height / 30),
        })),
        { fadeFar: 360, fadeNear: 6, px: 34, shrink: 140 },
      );
      this.group.add(this.labels.mesh);
    }

    if (entryT) this.addPillar(entryT);
  }

  private addPillar(t: Tower) {
    const geo = new THREE.CylinderGeometry(1, 1, 1, 48, 1, true);
    geo.translate(0, 0.5, 0);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: { ...globals },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying float vDist;
        void main() {
          vUv = uv;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vDist = -mv.z / length(viewMatrix[0].xyz); // world units, also under a scaled XR rig
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying vec2 vUv;
        varying float vDist;
        void main() {
          float stripes = 0.6 + 0.4 * sin(vUv.y * 240.0 - uTime * 14.0);
          float flick = 0.85 + 0.15 * sin(uTime * 31.0);
          float a = (1.0 - vUv.y) * stripes * flick;
          a *= 0.55 + 0.45 * pow(abs(sin(vUv.x * 3.14159 * 2.0)), 0.3);
          vec3 c = mix(vec3(1.0, 0.2, 0.85), vec3(0.6, 1.0, 1.0), pow(1.0 - vUv.y, 6.0));
          gl_FragColor = vec4(c * 2.2, a * 0.55);
        }`,
    });
    const pillar = new THREE.Mesh(geo, mat);
    pillar.scale.set(t.width * 0.45, 900, t.width * 0.45);
    pillar.position.set(t.pos.x, t.height, t.pos.z);
    this.pillar = pillar;
    this.group.add(pillar);
  }

  setStreetLevel(on: boolean) {
    this.material.uniforms.uStreetLevel.value = Number(on);
    if (this.pillar) this.pillar.visible = !on;
    if (this.labels) this.labels.mesh.visible = !on;
  }

  setOpenDoor(tower: Tower | null) {
    const u = this.material.uniforms;
    u.uDoorOpen.value = Number(!!tower);
    if (tower) u.uOpenDoor.value.set(tower.pos.x, 0, tower.pos.z + tower.width / 2);
  }

  facadeMaterial(shaders: FacadeAppearance['shaders']) {
    return new THREE.ShaderMaterial({
      ...shaders, clipping: true, clippingPlanes: this.material.clippingPlanes ?? undefined, uniforms: this.material.uniforms,
    });
  }

  applyFacade(appearance: FacadeAppearance, material?: THREE.ShaderMaterial) {
    if (material) {
      material.clippingPlanes = this.material.clippingPlanes;
      this.material.dispose();
      this.mesh.material = this.material = material;
    }
    this.material.uniforms.uFacadeMap.value = appearance.texture;
    this.material.uniforms.uFacadeTextured.value = Number(!!appearance.texture);
  }

  setSpacing(base: number, force = false) {
    const spacing = base * this.design.spacing;
    if (!force && spacing === this.spacing) return false;
    this.spacing = spacing;
    this.footprintRadius = 0;
    const m = new THREE.Matrix4();
    const bounds = this.mesh.boundingBox ??= new THREE.Box3();
    bounds.makeEmpty();
    const corner = new THREE.Vector3();
    this.towers.forEach((t, i) => {
      const [x, z] = this.cells[i];
      t.pos.set(x * spacing, 0, z * spacing);
      this.mesh.setMatrixAt(i, m.makeScale(t.width, t.height, t.width).setPosition(t.pos));
      this.footprintRadius = Math.max(this.footprintRadius, t.pos.length() + spacing);
      const half = t.width / 2;
      bounds.expandByPoint(corner.set(t.pos.x - half, 0, t.pos.z - half));
      bounds.expandByPoint(corner.set(t.pos.x + half, t.height, t.pos.z + half));
    });
    this.radius = Math.max(60, this.footprintRadius);
    this.mesh.instanceMatrix.needsUpdate = true;
    bounds.getBoundingSphere(this.mesh.boundingSphere ??= new THREE.Sphere());
    this.material.uniforms.uCityR.value = this.radius;
    const labelPosition = new THREE.Vector3();
    this.labelTowers.forEach((t, i) => this.labels?.setPosition(i, labelPosition.set(t.pos.x, t.height + 2.4, t.pos.z)));
    if (this.pillar && this.entryTower) {
      const tower = this.entryTower;
      this.pillar.position.set(tower.pos.x, tower.height, tower.pos.z);
      this.pillar.scale.set(tower.width * 0.45, 900, tower.width * 0.45);
    }
    return true;
  }

  streetPosition(tower: Tower) {
    return tower.pos.clone().multiplyScalar(this.streetScale);
  }

  private static width(fn: Fn, design: CityRecipe) {
    const scale = towerStyle(fn, design)?.width ?? design.width;
    return Math.max(STREET_ARCH.halfWidth * 2 + 0.2, Math.min(CELL * design.spacing * 0.8, (1.6 + Math.log2(1 + fn.nbbs) * 0.5) * scale));
  }

  private static height(fn: Fn, design: CityRecipe) {
    const scale = towerStyle(fn, design)?.height ?? design.height;
    return Math.max(STREET_ARCH.height + 0.15, Math.min(150, 2 + Math.sqrt(Math.max(4, fn.size)) * 0.42) * scale);
  }

  prepareDesign(design: CityRecipe) {
    const reflow = !sameCityLayout(design, this.design);
    const cells = design.layout === this.design.layout ? this.cells : City.layout(this.towers.length, design.layout);
    const widths = reflow ? this.towers.map(t => City.width(t.fn, design)) : [];
    const heights = reflow ? this.towers.map(t => City.height(t.fn, design)) : [];
    const geometry = design.taper === this.design.taper ? null : towerGeometry(design.taper);
    return {
      position: (fi: number, frac = 0) => {
        const index = this.byFn.get(fi);
        if (index === undefined) return null;
        const [x, z] = cells[index];
        const height = heights[index] ?? this.towers[index].height;
        return new THREE.Vector3(x * CELL * design.spacing, Math.max(0.4, height * (1 - frac * 0.97)), z * CELL * design.spacing);
      },
      discard() { geometry?.dispose(); },
      commit: () => {
        const base = this.baseSpacing;
        this.design = design;
        this.cells = cells;
        const old = this.mesh.geometry;
        if (geometry) {
          for (const name of ['aColor', 'aSize', 'aSeed', 'aHi', 'aRole']) geometry.setAttribute(name, old.getAttribute(name));
          this.mesh.geometry = geometry;
          old.dispose();
        }
        if (!reflow) return;
        const sizes = this.mesh.geometry.getAttribute('aSize');
        this.maxHeight = 10;
        this.towers.forEach((tower, i) => {
          tower.width = widths[i];
          tower.height = heights[i];
          sizes.setXYZ(i, tower.width, tower.height, tower.width);
          this.maxHeight = Math.max(this.maxHeight, tower.height);
        });
        sizes.needsUpdate = true;
        this.setSpacing(base, true);
        const seed = this.mesh.geometry.getAttribute('aSeed');
        this.towers.forEach((t, i) => seed.setY(i, t.pos.length() / this.radius));
        seed.needsUpdate = true;
        this.layoutRevision++;
      },
    };
  }

  /** Tower containing (or nearest below) a virtual address. */
  towerAt(addr: number): Tower | null {
    const s = this.sorted;
    if (!s.length) return null;
    let lo = 0;
    let hi = s.length - 1;
    if (addr < s[0].fn.addr) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid].fn.addr <= addr) lo = mid;
      else hi = mid - 1;
    }
    const t = s[lo];
    return addr < t.fn.addr + Math.max(t.fn.size, 1) + 64 ? t : null;
  }

  indexOf(t: Tower) {
    return this.towers.indexOf(t);
  }

  top(t: Tower) {
    return new THREE.Vector3(t.pos.x, t.height, t.pos.z);
  }

  /** hi: -1 dim, 0 normal, 0..1 related, 2 selected (keys are tower indices); role 1 caller 2 callee 3 both */
  setStates(states: Map<number, number> | null, roles?: Map<number, number>) {
    const arr = this.aHi.array as Float32Array;
    arr.fill(states ? -1 : 0);
    if (states) for (const [i, v] of states) arr[i] = v;
    this.aHi.needsUpdate = true;
    const r = this.aRole.array as Float32Array;
    r.fill(0);
    if (roles) for (const [i, v] of roles) r[i] = v;
    this.aRole.needsUpdate = true;
  }

  towerOfFn(fi: number): Tower | null {
    const i = this.byFn.get(fi);
    return i === undefined ? null : this.towers[i];
  }

  /**
   * A tower's vertical axis is its function's address range: the entry is the roof,
   * later code is further down. `frac` 0 = entry, 1 = last byte.
   */
  floor(t: Tower, frac: number, side = 0): THREE.Vector3 {
    const y = Math.max(0.4, t.height * (1 - frac * 0.97));
    const p = new THREE.Vector3(t.pos.x, y, t.pos.z);
    if (side) p.x += (t.width / 2) * side;
    return p;
  }

  /** Inverse of floor(): address fraction at a world height on a tower. */
  fracAtY(t: Tower, y: number) {
    return Math.max(0, Math.min(1, (1 - y / t.height) / 0.97));
  }

  sweep() {
    this.sweepT = 0;
  }

  rise(animate = true) {
    this.growT = animate ? 0.0001 : 1;
    this.material.uniforms.uGrow.value = this.growT;
  }

  update(dt: number) {
    if (this.growT > 0 && this.growT < 1) {
      this.growT = Math.min(1, this.growT + dt / 3.2);
      this.material.uniforms.uGrow.value = this.growT;
    }
    if (this.sweepT >= 0) {
      this.sweepT += dt / 1.6;
      this.material.uniforms.uSweep.value = Math.min(this.sweepT, 1);
      if (this.sweepT >= 1) {
        this.sweepT = -1;
        this.material.uniforms.uSweep.value = 0;
      }
    }
  }

  dispose() {
    this.mesh.dispose();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.labels?.dispose();
    if (this.pillar) {
      this.pillar.geometry.dispose();
      (this.pillar.material as THREE.Material).dispose();
    }
  }
}
