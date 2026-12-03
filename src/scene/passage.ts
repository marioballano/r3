import * as THREE from 'three';
import { globals } from '../shaders/common';
import { DOOR_HEIGHT, DOOR_WIDTH, EYE_HEIGHT, LiftDoors, WALK_RADIUS } from './interior';

export interface PassageEnd {
  eye: THREE.Vector3;
  outward: THREE.Vector3;
  radius?: number;
}

const HALF_WIDTH = DOOR_WIDTH / 2;
const HEIGHT = DOOR_HEIGHT;
const BEVEL = 0.20;
const CROSS_SECTION = [
  [-HALF_WIDTH + BEVEL, 0], [HALF_WIDTH - BEVEL, 0],
  [HALF_WIDTH, BEVEL], [HALF_WIDTH, HEIGHT - BEVEL],
  [HALF_WIDTH - BEVEL, HEIGHT], [-HALF_WIDTH + BEVEL, HEIGHT],
  [-HALF_WIDTH, HEIGHT - BEVEL], [-HALF_WIDTH, BEVEL],
];

export function isDirectPassage(start: PassageEnd, end: PassageEnd) {
  return start.eye.distanceToSquared(end.eye) < 0.01;
}

function passagePath(start: PassageEnd, end: PassageEnd, slide: boolean, reverse: boolean) {
  if (reverse) [start, end] = [end, start];
  const distance = start.eye.distanceTo(end.eye);
  const handle = Math.min(3.8, Math.max(0.25, distance * 0.28));
  const leave = start.eye.clone().addScaledVector(start.outward, handle);
  const join = end.eye.clone().addScaledVector(end.outward, handle);
  if (slide) join.y += 1.3;
  const direction = end.eye.clone().sub(start.eye);
  const facing = direction.dot(start.outward) > 0 && direction.dot(end.outward) < 0;
  const curve = facing ? new THREE.CubicBezierCurve3(start.eye, leave, join, end.eye)
    : new THREE.CatmullRomCurve3([start.eye, leave, join, end.eye]);
  const segments = Math.max(8, Math.min(320, Math.ceil(distance / 0.36)));
  const points = curve.getSpacedPoints(segments);
  if (reverse) points.reverse();
  const length = curve.getLength();
  return { points, length, samplesPerUnit: segments / length };
}

function raise(point: THREE.Vector3, height: number) {
  const raised = point.clone();
  raised.y += height;
  return raised;
}

function appendRibbon(positions: number[], rows: THREE.Vector3[][]) {
  for (let i = 1; i < rows.length; i++) {
    const [a, b] = rows[i - 1], [c, d] = rows[i];
    for (const p of [a, b, c, c, b, d]) positions.push(p.x, p.y, p.z);
  }
}

function corridorGeometry(positions: number[]) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  return geometry;
}

function corridorShell(path: THREE.Vector3[], start: PassageEnd, end: PassageEnd, color: THREE.Color, sampleLength: number) {
  const positions: number[] = [];
  const coords: number[] = [];
  const indices: number[] = [];
  const last = path.length - 1;
  const corners = CROSS_SECTION.length;
  let distance = 0;
  for (const [i, point] of path.entries()) {
    const tangent = i === 0 ? start.outward : i === last ? end.outward.clone().negate()
      : path[i + 1].clone().sub(path[i - 1]).setY(0).normalize();
    if (i) distance += point.distanceTo(path[i - 1]);
    // The full tunnel meets the sphere's circular opening, then narrows to the usual cross section.
    const startRadius = (start.radius ?? 0) * (1 - THREE.MathUtils.smoothstep(i * sampleLength, 0, 1.4));
    const endRadius = (end.radius ?? 0) * (1 - THREE.MathUtils.smoothstep((last - i) * sampleLength, 0, 1.4));
    const radius = Math.max(startRadius, endRadius);
    const widthScale = Math.max(1, radius / HALF_WIDTH);
    const heightScale = Math.max(1, (EYE_HEIGHT + radius) / HEIGHT);
    for (const [across, rise] of CROSS_SECTION) {
      positions.push(point.x - tangent.z * across * widthScale, point.y - EYE_HEIGHT + rise * heightScale,
        point.z + tangent.x * across * widthScale);
      coords.push(across / HALF_WIDTH, rise, distance);
    }
    if (!i) continue;
    for (let corner = 0; corner < corners; corner++) {
      const a = (i - 1) * corners + corner;
      const b = (i - 1) * corners + (corner + 1) % corners;
      indices.push(a, b, a + corners, a + corners, b, b + corners);
    }
  }
  const geometry = corridorGeometry(positions);
  geometry.setAttribute('passageCoord', new THREE.Float32BufferAttribute(coords, 3));
  geometry.setIndex(indices);
  const material = new THREE.MeshBasicMaterial({ color });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Corridor shell';
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uPassageTime = globals.uTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vPassage;
        attribute vec3 passageCoord;`)
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n vPassage = passageCoord;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPassage;\nuniform float uPassageTime;')
      .replace('#include <opaque_fragment>', /* glsl */ `
        // Paint light on the shell to avoid overlapping geometry and hard rail edges.
        float rise = vPassage.y;
        float inset = 1.0 - abs(vPassage.x);
        float railDist = min(abs(rise - 0.24), abs(rise - ${HEIGHT - 0.24}));
        float halo = exp(-45.0 * railDist * railDist);
        float rail = 1.0 - smoothstep(0.009, 0.05 + fwidth(rise), railDist);
        float wave = pow(0.5 + 0.5 * cos(vPassage.z * 1.65 - uPassageTime * 3.1), 4.0);
        vec3 light = mix(diffuseColor.rgb, vec3(0.36, 0.74, 1.0), wave * 0.38);
        vec3 shell = mix(vec3(0.015, 0.025, 0.045), vec3(0.023, 0.039, 0.067), exp(-1.6 * inset));
        shell += light * exp(-7.0 * inset) * (halo * (0.12 + 0.16 * wave) + rail * (0.11 + 0.34 * wave));
        outgoingLight = shell;
        #include <opaque_fragment>`);
  };
  return mesh;
}

/** A corridor follows the doors' world coordinates and constrains normal player movement. */
export class WalkPassage {
  readonly group = new THREE.Group();
  readonly length: number;
  private path: THREE.Vector3[];
  private samplesPerUnit: number;
  private progress = 0;
  private entryDepth = WALK_RADIUS + 0.04;
  private lifts: [LiftDoors, LiftDoors] | null = null;
  private clipping: THREE.Plane[] | null = null;

  constructor(readonly start: PassageEnd, readonly end: PassageEnd, color: THREE.Color, slide: boolean, elevator: boolean,
    readonly reverse: boolean) {
    this.group.name = 'Walk passage';
    const { points, length, samplesPerUnit } = passagePath(start, end, slide, reverse);
    this.path = points;
    this.length = length;
    this.samplesPerUnit = samplesPerUnit;
    const forwardPath = reverse ? points.slice().reverse() : points;
    this.group.add(corridorShell(forwardPath, reverse ? end : start, reverse ? start : end, color, 1 / samplesPerUnit));
    this.addChevrons(forwardPath);
    if (elevator) {
      this.lifts = [this.lift(start, color), this.lift(end, color)];
      this.lifts[1].close(1);
    }
  }

  begin(entryDepth: number) {
    this.entryDepth = Math.max(WALK_RADIUS + 0.04, entryDepth);
    this.progress = 0;
    this.lifts?.[0].close(0);
    this.lifts?.[1].close(1);
  }

  setClipping(planes: THREE.Plane[] | null) {
    if (planes === this.clipping) return;
    this.clipping = planes;
    this.group.traverse((object) => {
      if (object instanceof THREE.Mesh) (object.material as THREE.Material).clippingPlanes = planes;
    });
  }

  beforeEntrance(eye: THREE.Vector3) {
    return (eye.x - this.start.eye.x) * this.start.outward.x + (eye.z - this.start.eye.z) * this.start.outward.z < 0;
  }

  get travelled() { return this.progress / this.samplesPerUnit; }

  get speedScale() {
    const distanceToDoor = Math.min(this.travelled, this.length - this.travelled);
    const scale = THREE.MathUtils.clamp(this.length / 24, 1, 3);
    return THREE.MathUtils.lerp(1, scale, THREE.MathUtils.smoothstep(distanceToDoor, 1, 6));
  }

  private addChevrons(path: THREE.Vector3[]) {
    const points: number[] = [];
    const spacing = Math.max(2, Math.round(this.samplesPerUnit * 2.8));
    for (let i = 1; i < path.length - 1; i += spacing) {
      const direction = path[i + 1].clone().sub(path[i - 1]).normalize();
      const side = new THREE.Vector3(-direction.z, 0, direction.x).normalize();
      const tail = raise(path[i], 0.045 - EYE_HEIGHT);
      const tip = tail.clone().addScaledVector(direction, 0.48);
      for (const arm of [-1, 1]) {
        const end = tail.clone().addScaledVector(side, arm * 0.35);
        appendRibbon(points, [[end, end.clone().addScaledVector(direction, 0.11)], [tip, tip.clone().addScaledVector(direction, 0.11)]]);
      }
    }
    const arrows = new THREE.Mesh(corridorGeometry(points), new THREE.MeshBasicMaterial({ color: 0x63edff, side: THREE.DoubleSide }));
    arrows.name = 'Corridor direction chevrons';
    this.group.add(arrows);
  }

  private lift(end: PassageEnd, color: THREE.Color) {
    const lift = new LiftDoors(color);
    lift.group.position.copy(end.eye).addScaledVector(end.outward, 0.04);
    lift.group.position.y -= EYE_HEIGHT;
    lift.group.rotation.y = Math.atan2(end.outward.x, end.outward.z);
    this.group.add(lift.group);
    return lift;
  }

  heading(eye: THREE.Vector3, direction: 1 | -1) {
    const last = this.path.length - 1;
    const ahead = this.progress + direction * 1.15 * this.samplesPerUnit;
    const index = Math.floor(THREE.MathUtils.clamp(ahead, 0, last - 1));
    const target = this.path[index].clone().lerp(this.path[index + 1], THREE.MathUtils.clamp(ahead - index, 0, 1));
    // Aim past the threshold so holding the movement key carries you into the room.
    if (ahead < 0) target.addScaledVector(this.start.outward, Math.min(ahead / this.samplesPerUnit, -this.entryDepth - 0.25));
    if (ahead > last) target.addScaledVector(this.end.outward, (last - ahead) / this.samplesPerUnit);
    return target.sub(eye).normalize();
  }

  move(pos: THREE.Vector3): { floor: number; arrived?: boolean } {
    const last = this.path.length - 2;
    let best = Infinity;
    let step = Math.floor(this.progress);
    let along = 0;
    for (let i = Math.max(0, step - 6), end = Math.min(last, step + 6); i <= end; i++) {
      const a = this.path[i], b = this.path[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const t = THREE.MathUtils.clamp(((pos.x - a.x) * dx + (pos.z - a.z) * dz) / Math.max(dx * dx + dz * dz, 1e-6), 0, 1);
      const d = (pos.x - a.x - dx * t) ** 2 + (pos.z - a.z - dz * t) ** 2;
      if (d >= best) continue;
      best = d;
      step = i;
      along = t;
    }
    this.progress = step + along;
    const center = this.path[step].clone().lerp(this.path[step + 1], along);
    const endpoint = step === 0 && along === 0 ? this.start : step === last && along === 1 ? this.end : null;
    const offset = new THREE.Vector3(pos.x - center.x, 0, pos.z - center.z);
    const forward = endpoint ? Math.min(0, offset.dot(endpoint.outward)) : 0;
    if (endpoint) offset.addScaledVector(endpoint.outward, -forward);
    const width = HALF_WIDTH - WALK_RADIUS;
    if (offset.lengthSq() > width * width) offset.setLength(width);
    if (endpoint) offset.addScaledVector(endpoint.outward, forward);
    pos.x = center.x + offset.x;
    pos.z = center.z + offset.z;
    pos.y = center.y;
    if (this.lifts) {
      const progress = step + along;
      this.lifts[0].close(THREE.MathUtils.smoothstep(progress, 3, 8));
      this.lifts[1].close(1 - THREE.MathUtils.smoothstep(progress, last - 8, last - 3));
    }
    if (endpoint && forward < -(endpoint === this.start ? this.entryDepth : WALK_RADIUS + 0.04)) {
      return { floor: center.y, arrived: endpoint === this.end };
    }
    return { floor: center.y };
  }

  dispose() {
    const materials = new Set<THREE.Material>();
    const geometry = new Set<THREE.BufferGeometry>();
    this.group.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      materials.add(object.material as THREE.Material);
      geometry.add(object.geometry);
    });
    for (const mat of materials) mat.dispose();
    for (const geo of geometry) geo.dispose();
  }
}
