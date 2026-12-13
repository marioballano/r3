import * as THREE from 'three';
import type { World } from '../../scene/world';

const SAMPLES = 32;
const UP = new THREE.Vector3(0, 1, 0);
const AIM = 0x7afff4;
const BLOCKED = 0xff8298;

/** A reusable world-space arc from the pointing hand to a reachable floor. */
export class HandTeleport {
  readonly root = new THREE.Group();
  readonly landing = new THREE.Vector3();
  valid = false;
  // One draw for the whole arc. A one-pixel WebGL line disappears easily in a headset.
  private readonly line = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 6, 1, true),
    new THREE.MeshBasicMaterial({ color: AIM, toneMapped: false, transparent: true, opacity: 0.9, depthWrite: false }), SAMPLES - 1);
  private readonly segment = new THREE.Object3D();
  private readonly previous = new THREE.Vector3();
  private readonly tangent = new THREE.Vector3();
  private readonly marker = new THREE.Mesh(new THREE.RingGeometry(0.73, 1, 32), new THREE.MeshBasicMaterial({ color: AIM, toneMapped: false, depthWrite: false, side: THREE.DoubleSide }));
  private readonly at = new THREE.Vector3();
  private readonly eye = new THREE.Vector3();
  private readonly normal = new THREE.Vector3();

  constructor() {
    this.root.name = 'xr-hand-teleport';
    this.line.frustumCulled = false;
    this.line.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.marker.rotation.x = -Math.PI / 2;
    this.root.add(this.line, this.marker);
    this.hide();
  }

  hide() {
    this.root.visible = this.valid = false;
  }

  update(ray: THREE.Ray, world: World, floor: number, headHeight: number, scale: number, tabletop: boolean) {
    this.root.visible = true;
    this.valid = false;
    const { origin, direction } = ray;
    const speed = scale * (tabletop ? 2 : 5.2);
    const gravity = scale * 5.5;
    const rise = THREE.MathUtils.clamp(direction.y + 0.2, -0.85, 0.85) * speed;
    const height = origin.y - floor;
    const flight = (rise + Math.sqrt(Math.max(0, rise * rise + 4 * gravity * height))) / (2 * gravity);
    const duration = THREE.MathUtils.clamp(flight, 0.06, 1.65);
    // In the city, pad the samples to cover gaps between them when the rig is scaled up.
    const clearance = world.view === 'city' ? 0.06 + Math.min(1.5, speed * duration / (SAMPLES - 1) / 2) : 0.06;
    const passage = world.walkPassage;
    this.normal.copy(UP);
    const step = passage && !world.rig.walkBlocked && passage.castFloor(direction, this.landing, this.normal);
    let count = 0;
    for (let i = 0; i < SAMPLES; i++) {
      const t = duration * i / (SAMPLES - 1);
      if (step) {
        const u = i / (SAMPLES - 1);
        this.at.lerpVectors(origin, this.landing, u);
        this.at.y += 1.5 * u * (1 - u);
      } else {
        this.at.copy(origin).addScaledVector(direction, speed * t);
        this.at.y = Math.max(floor, origin.y + rise * t - gravity * t * t);
      }
      if (i) {
        const length = this.tangent.subVectors(this.at, this.previous).length();
        const radius = scale * (0.002 + 0.003 * i / SAMPLES);
        this.segment.position.copy(this.previous).lerp(this.at, 0.5);
        this.segment.quaternion.setFromUnitVectors(UP, this.tangent.normalize());
        this.segment.scale.set(radius, length + radius * 0.3, radius);
        this.segment.updateMatrix();
        this.line.setMatrixAt(count++, this.segment.matrix);
      }
      this.previous.copy(this.at);
      if (passage || world.rig.walkBlocked) continue;
      if (world.xrTeleportBlocked(this.at, clearance)) break;
      if (i !== SAMPLES - 1 || flight !== duration) continue;
      this.landing.copy(this.at).setY(floor);
      this.eye.copy(this.landing).y += headHeight;
      this.valid = height >= 0 && direction.y < 0.75 && this.landing.distanceToSquared(origin) > (0.32 * scale) ** 2 &&
        !world.xrTeleportBlocked(this.landing) && !world.xrTeleportBlocked(this.eye);
    }

    if (step) this.valid = true;
    this.line.instanceMatrix.needsUpdate = true;
    this.line.count = count;
    this.line.material.color.setHex(this.valid ? AIM : BLOCKED);
    this.marker.visible = this.valid;
    // Clear the raised room tiles, door strips and corridor chevrons.
    this.marker.position.copy(this.landing).addScaledVector(this.normal, 0.075 * scale);
    this.marker.quaternion.setFromUnitVectors(UP, this.normal);
    this.marker.rotateX(-Math.PI / 2);
    this.marker.scale.setScalar(0.14 * scale);
  }
}
