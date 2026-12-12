import * as THREE from 'three';
import type { TouchSurface } from '../scene/touch';

const FACE = new THREE.Vector3(0, 0, 1);

export class HandTouch {
  private key: object | null = null;
  private remaining = 0;
  private scale = 1;
  private material = new THREE.MeshBasicMaterial({ color: 0x7afff4, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false, toneMapped: false });
  private ring = new THREE.Mesh(new THREE.RingGeometry(0.72, 1, 24), this.material);

  constructor(scene: THREE.Scene) {
    this.ring.visible = false;
    scene.add(this.ring);
  }

  update(dt: number, hit: TouchSurface | null, scale: number) {
    const pressed = !!hit && hit.key !== this.key;
    this.key = hit?.key ?? null;
    if (pressed && hit) {
      this.remaining = 1;
      this.scale = scale;
      this.ring.position.copy(hit.point).addScaledVector(hit.normal, 0.003 * scale);
      this.ring.quaternion.setFromUnitVectors(FACE, hit.normal);
    }
    this.remaining = Math.max(0, this.remaining - dt * 3.8);
    this.ring.visible = this.remaining > 0;
    if (this.ring.visible) {
      this.ring.scale.setScalar(this.scale * (0.023 + 0.043 * (1 - this.remaining)));
      this.material.opacity = this.remaining * 0.9;
    }
    return pressed;
  }

  clear() {
    this.key = null;
    this.remaining = 0;
    this.ring.visible = false;
  }
}
