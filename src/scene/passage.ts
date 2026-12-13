import * as THREE from 'three';
import { DEFAULT_ROOMS, EYE_HEIGHT, LiftDoors, WALK_RADIUS } from './interior';
import type { RoomRecipe } from '../live/recipe';
import type { DoorOpening } from './doorway';
import type { TouchSurface } from './touch';

export interface PassageEnd {
  eye: THREE.Vector3;
  outward: THREE.Vector3;
  opening: DoorOpening;
  radius?: number;
}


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

function shellSection(distance: number, length: number, door: PassageEnd, style: RoomRecipe) {
  const blend = 1 - THREE.MathUtils.smoothstep(distance, 0, Math.min(1.4, length / 2));
  const doorWidth = door.radius ?? door.opening.halfWidth;
  const doorHeight = door.radius ? EYE_HEIGHT + door.radius : door.opening.height;
  return {
    halfWidth: THREE.MathUtils.lerp(style.corridorWidth / 2, doorWidth + 0.035, blend),
    height: THREE.MathUtils.lerp(style.corridorHeight, doorHeight + 0.035, blend),
    curve: door.opening.arched ? doorWidth * blend : 0,
  };
}

function corridorShell(path: THREE.Vector3[], start: PassageEnd, end: PassageEnd, color: THREE.Color, sampleLength: number, style: RoomRecipe) {
  const positions: number[] = [];
  const heights: number[] = [];
  const indices: number[] = [];
  const last = path.length - 1;
  const segments = start.opening.arched || end.opening.arched ? 32 : 1;
  const ceiling = Array.from({ length: segments + 1 }, (_, i) => {
    const angle = Math.PI * i / segments;
    return { across: Math.cos(angle), inset: 1 - Math.sin(angle) };
  });
  const corners = ceiling.length + 2;
  for (const [i, point] of path.entries()) {
    const tangent = i === 0 ? start.outward : i === last ? end.outward.clone().negate()
      : path[i + 1].clone().sub(path[i - 1]).setY(0).normalize();
    const door = i <= last / 2 ? start : end;
    // Let the shell meet the full aperture behind the trim, then blend into the regular tunnel.
    const { halfWidth, height, curve } = shellSection(Math.min(i, last - i) * sampleLength, last * sampleLength, door, style);
    const vertex = (across: number, rise: number) => {
      positions.push(point.x - tangent.z * across, point.y - EYE_HEIGHT + rise, point.z + tangent.x * across);
      heights.push(rise / height);
    };
    vertex(-halfWidth, 0);
    vertex(halfWidth, 0);
    for (const { across, inset } of ceiling) vertex(across * halfWidth, height - curve * inset);
    if (!i) continue;
    for (let corner = 0; corner < corners; corner++) {
      const a = (i - 1) * corners + corner;
      const b = (i - 1) * corners + (corner + 1) % corners;
      indices.push(a, b, a + corners, a + corners, b, b + corners);
    }
  }
  const geometry = corridorGeometry(positions);
  geometry.setAttribute('passageHeight', new THREE.Float32BufferAttribute(heights, 1));
  geometry.setIndex(indices);
  const material = new THREE.MeshBasicMaterial({ color });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Corridor shell';
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying float vPassageHeight;
        attribute float passageHeight;`)
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n vPassageHeight = passageHeight;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vPassageHeight;')
      .replace('#include <opaque_fragment>', /* glsl */ `
        float bounce = 1.0 - smoothstep(0.0, 0.68, vPassageHeight);
        outgoingLight = mix(vec3(0.015, 0.024, 0.044), vec3(0.026, 0.039, 0.063), bounce)
          + diffuseColor.rgb * (0.012 + 0.032 * bounce);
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
    readonly reverse: boolean, private style: RoomRecipe = DEFAULT_ROOMS) {
    this.group.name = 'Walk passage';
    const { points, length, samplesPerUnit } = passagePath(start, end, slide, reverse);
    this.path = points;
    this.length = length;
    this.samplesPerUnit = samplesPerUnit;
    const forwardPath = reverse ? points.slice().reverse() : points;
    this.group.add(corridorShell(forwardPath, reverse ? end : start, reverse ? start : end, color, 1 / samplesPerUnit, style));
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
    const span = Math.max(1, Math.round(this.samplesPerUnit * 0.55));
    for (let i = 1; i + span < path.length - 1; i += spacing) {
      const left: THREE.Vector3[][] = [];
      const right: THREE.Vector3[][] = [];
      for (let step = 0; step <= span; step++) {
        const row = i + step;
        const direction = path[row + 1].clone().sub(path[row - 1]);
        const side = new THREE.Vector3(-direction.z, 0, direction.x).normalize();
        const center = raise(path[row], 0.045 - EYE_HEIGHT);
        const width = 0.35 * (1 - step / span);
        left.push([center.clone().addScaledVector(side, -width - 0.08), center.clone().addScaledVector(side, -width)]);
        right.push([center.clone().addScaledVector(side, width), center.clone().addScaledVector(side, width + 0.08)]);
      }
      appendRibbon(points, left);
      appendRibbon(points, right);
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

  /** Keep short casts on the current bend, within the range of nearestSegment.
   * A cast at the last step can carry the walker past the same threshold as a stick. */
  castFloor(direction: THREE.Vector3, floor: THREE.Vector3, normal: THREE.Vector3) {
    const last = this.path.length - 1;
    const i = Math.min(last - 1, Math.floor(this.progress));
    const tangent = this.path[i + 1].clone().sub(this.path[i]).setY(0).normalize();
    const facing = direction.dot(tangent);
    if (Math.abs(facing) < 0.14 || direction.y > 0.75) return false;
    const distance = THREE.MathUtils.clamp(1.65 + direction.y, 0.65, 1.8);
    const step = this.progress + Math.sign(facing) * Math.min(5, distance * this.samplesPerUnit);
    normal.set(0, 1, 0);
    if (step <= 0 || step >= last) {
      const door = step <= 0 ? this.start : this.end;
      const depth = step <= 0 ? this.entryDepth : WALK_RADIUS + 0.04;
      floor.copy(door.eye).addScaledVector(door.outward, -depth - 0.08);
    } else {
      const index = Math.floor(step);
      const a = this.path[index], b = this.path[index + 1];
      floor.lerpVectors(a, b, step - index);
      tangent.subVectors(b, a).normalize();
      normal.addScaledVector(tangent, -tangent.y).normalize();
    }
    floor.y -= EYE_HEIGHT;
    return true;
  }

  private nearestSegment(pos: THREE.Vector3) {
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
    return { step, along };
  }

  touch(point: THREE.Vector3, radius: number): TouchSurface | null {
    const end = this.path.length - 1;
    const { step, along } = this.nearestSegment(point);
    if ((step === 0 && along === 0 && this.beforeEntrance(point)) ||
        (step === end - 1 && along === 1 && (point.x - this.end.eye.x) * this.end.outward.x + (point.z - this.end.eye.z) * this.end.outward.z < 0)) return null;
    const center = this.path[step].clone().lerp(this.path[step + 1], along);
    const progress = step + along;
    const door = progress <= end / 2 ? this.start : this.end;
    const { halfWidth, height, curve } = shellSection(Math.min(progress, end - progress) / this.samplesPerUnit, this.length, door, this.style);
    const rise = point.y - center.y + EYE_HEIGHT;
    if (rise < 0 || rise > height - curve) return null;
    const a = this.path[step], b = this.path[step + 1];
    const normal = new THREE.Vector3(a.z - b.z, 0, b.x - a.x).normalize();
    const across = (point.x - center.x) * normal.x + (point.z - center.z) * normal.z;
    if (Math.abs(Math.abs(across) - halfWidth) > radius) return null;
    const surface = center.addScaledVector(normal, Math.sign(across) * halfWidth);
    surface.y = point.y;
    if (this.clipping?.some(plane => plane.distanceToPoint(surface) < 0)) return null;
    return { key: this, point: surface, normal: normal.multiplyScalar(-Math.sign(across)) };
  }

  move(pos: THREE.Vector3): { floor: number; arrived?: boolean } {
    const last = this.path.length - 2;
    const { step, along } = this.nearestSegment(pos);
    this.progress = step + along;
    const center = this.path[step].clone().lerp(this.path[step + 1], along);
    const endpoint = step === 0 && along === 0 ? this.start : step === last && along === 1 ? this.end : null;
    const offset = new THREE.Vector3(pos.x - center.x, 0, pos.z - center.z);
    const forward = endpoint ? Math.min(0, offset.dot(endpoint.outward)) : 0;
    if (endpoint) offset.addScaledVector(endpoint.outward, -forward);
    // Use the rendered shell at this point, including its narrower mouth and rounded shoulders.
    const distance = Math.min(this.travelled, this.length - this.travelled);
    const door = this.travelled <= this.length / 2 ? this.start : this.end;
    const { halfWidth, height, curve } = shellSection(distance, this.length, door, this.style);
    const rise = pos.y - center.y + EYE_HEIGHT;
    const arc = curve ? THREE.MathUtils.clamp((rise - height + curve) / curve, 0, 1) : 0;
    const width = Math.max(0.06, halfWidth * Math.sqrt(1 - arc * arc) - WALK_RADIUS);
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
