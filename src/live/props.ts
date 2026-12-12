import * as THREE from 'three';
import type { PreparedWorld, PropBatch, PropsRecipe, Triple } from './recipe';

interface PropLayer {
  group: THREE.Group;
  parent: THREE.Object3D;
  count: number;
  vertices: number;
  dispose(): void;
}

const MAX_INSTANCES = 4096;
const MAX_VERTICES = 120_000;

function validVector(value: unknown): value is Triple {
  return Array.isArray(value) && value.length === 3 && value.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 40_000);
}

function makeGeometry(shape: PropBatch['shape'], vertexBudget: number) {
  switch (shape) {
    case 'box': return new THREE.BoxGeometry(1, 1, 1);
    case 'sphere': return new THREE.SphereGeometry(0.5, 16, 12);
    case 'cylinder': return new THREE.CylinderGeometry(0.5, 0.5, 1, 16);
    default: {
      const { positions, indices } = shape ?? {};
      const vertices = positions?.length / 3;
      if (!(positions instanceof Float32Array) || !vertices || vertices > vertexBudget || !Number.isInteger(vertices) || !positions.every(Number.isFinite)) {
        throw new Error('Invalid prop mesh positions');
      }
      if (indices ? !(indices instanceof Uint16Array || indices instanceof Uint32Array) || indices.length > MAX_VERTICES * 3 || indices.length % 3 || !indices.every(i => i < vertices) : vertices % 3) {
        throw new Error('Invalid prop mesh triangles');
      }
      const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(positions, 3));
      if (indices) geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      return geometry;
    }
  }
}

export class LiveProps {
  private layers = new Map<string, PropLayer>();

  constructor(private scene: THREE.Scene, private city: THREE.Group) {}

  prepare(entries: ReadonlyMap<string, unknown>, signal: AbortSignal): PreparedWorld {
    const staged = new Map<string, PropLayer>();
    const unchanged = [...this.layers].filter(([id]) => !entries.has(id)).map(([, layer]) => layer);
    let remainingInstances = MAX_INSTANCES - unchanged.reduce((n, layer) => n + layer.count, 0);
    let remainingVertices = MAX_VERTICES - unchanged.reduce((n, layer) => n + layer.vertices, 0);
    const discard = () => { for (const layer of staged.values()) layer.dispose(); };
    try {
      for (const [id, value] of entries) {
        signal.throwIfAborted();
        if (value === null) continue;
        const layer = this.createLayer(id, value, remainingInstances, remainingVertices);
        staged.set(id, layer);
        remainingInstances -= layer.count;
        remainingVertices -= layer.vertices;
      }
    } catch (error) {
      discard();
      throw error;
    }
    return {
      discard,
      commit: () => {
        for (const id of entries.keys()) {
          this.layers.get(id)?.dispose();
          this.layers.delete(id);
          const next = staged.get(id);
          if (!next) continue;
          next.parent.add(next.group);
          this.layers.set(id, next);
        }
      },
    };
  }

  private createLayer(id: string, value: unknown, remainingInstances: number, remainingVertices: number): PropLayer {
    const recipe = value as Partial<PropsRecipe>;
    if (recipe?.kind !== 'props' || !Array.isArray(recipe.batches) || recipe.batches.length > 32 || (recipe.scope && recipe.scope !== 'city' && recipe.scope !== 'world')) {
      throw new Error(`${id} must return a props description with up to 32 batches`);
    }
    const group = new THREE.Group();
    group.name = `world-props:${id}`;
    const material = new THREE.MeshBasicMaterial();
    const meshes: THREE.InstancedMesh[] = [];
    const dispose = () => {
      group.removeFromParent();
      for (const mesh of meshes) { mesh.dispose(); mesh.geometry.dispose(); }
      material.dispose();
    };
    let count = 0;
    let vertices = 0;
    const transform = new THREE.Object3D();
    const color = new THREE.Color();
    const names = new Set<string>();
    try {
      for (const batch of recipe.batches) {
        if (!batch?.name || typeof batch.name !== 'string' || names.has(batch.name) || !Array.isArray(batch.instances)) {
          throw new Error(`${id} has a missing or duplicate prop batch name`);
        }
        names.add(batch.name);
        count += batch.instances.length;
        if (count > remainingInstances) throw new Error('The world exceeds the prop instance budget');
        const geometry = makeGeometry(batch.shape, remainingVertices - vertices);
        const mesh = new THREE.InstancedMesh(geometry, material, batch.instances.length);
        meshes.push(mesh);
        vertices += geometry.getAttribute('position').count;
        if (vertices > remainingVertices) throw new Error('The world exceeds the prop vertex budget');
        mesh.name = batch.name;
        for (const [i, instance] of batch.instances.entries()) {
          const rotation = instance?.rotation ?? [0, 0, 0];
          const tint = instance?.color ?? 0xffffff;
          if (!validVector(instance?.position) || !validVector(instance.scale) || instance.scale.some(n => n <= 0) || !validVector(rotation) || !Number.isInteger(tint) || tint < 0 || tint > 0xffffff) {
            throw new Error(`${id} contains an invalid prop transform or color`);
          }
          transform.position.fromArray(instance.position);
          transform.scale.fromArray(instance.scale);
          transform.rotation.set(...rotation);
          transform.updateMatrix();
          mesh.setMatrixAt(i, transform.matrix);
          mesh.setColorAt(i, color.setHex(tint));
        }
        mesh.computeBoundingSphere();
        group.add(mesh);
      }
    } catch (error) {
      dispose();
      throw error;
    }
    return { group, parent: recipe.scope === 'world' ? this.scene : this.city, count, vertices, dispose };
  }
}
