import * as THREE from 'three';
import { globals } from '../shaders/common';
import type { Engine } from '../scene/engine';
import type { PreparedWorld, PropBatch, PropsRecipe, Triple } from './recipe';
import { readShaders } from './shader-recipe';
import type { LiveTextures, TextureLease } from './textures';

interface PropLayer {
  group: THREE.Group;
  parent: THREE.Object3D;
  count: number;
  vertices: number;
  block?: number;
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
      const { positions, uv, indices } = shape ?? {};
      const vertices = positions?.length / 3;
      if (!(positions instanceof Float32Array) || !vertices || vertices > vertexBudget || !Number.isInteger(vertices) || !positions.every(Number.isFinite)) {
        throw new Error('Invalid prop mesh positions');
      }
      if (indices ? !(indices instanceof Uint16Array || indices instanceof Uint32Array) || indices.length > MAX_VERTICES * 3 || indices.length % 3 || !indices.every(i => i < vertices) : vertices % 3) {
        throw new Error('Invalid prop mesh triangles');
      }
      if (uv && (!(uv instanceof Float32Array) || uv.length !== vertices * 2 || !uv.every(Number.isFinite))) throw new Error('Invalid prop mesh UV coordinates');
      const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(positions, 3));
      if (indices) geometry.setIndex(new THREE.BufferAttribute(indices, 1));
      if (uv) geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geometry.computeVertexNormals();
      return geometry;
    }
  }
}

export class LiveProps {
  private layers = new Map<string, PropLayer>();
  private room = new THREE.Group();
  private roomBlock?: number;

  constructor(private engine: Engine, private city: THREE.Group, private textures: LiveTextures) {
    this.room.visible = false;
    engine.scene.add(this.room);
  }

  placeRoom(block?: number, position?: THREE.Vector3) {
    this.room.visible = block !== undefined;
    if (position) this.room.position.copy(position);
    if (block === this.roomBlock) return;
    this.roomBlock = block;
    for (const layer of this.layers.values()) this.updateVisibility(layer);
  }

  private updateVisibility(layer: PropLayer) {
    if (layer.parent === this.room) layer.group.visible = layer.block === undefined || layer.block === this.roomBlock;
  }

  async prepare(entries: ReadonlyMap<string, unknown>, signal: AbortSignal): Promise<PreparedWorld> {
    const staged = new Map<string, PropLayer>();
    const unchanged = [...this.layers].filter(([id]) => !entries.has(id)).map(([, layer]) => layer);
    let remainingInstances = MAX_INSTANCES - unchanged.reduce((n, layer) => n + layer.count, 0);
    let remainingVertices = MAX_VERTICES - unchanged.reduce((n, layer) => n + layer.vertices, 0);
    const discard = () => { for (const layer of staged.values()) layer.dispose(); };
    try {
      for (const [id, value] of entries) {
        signal.throwIfAborted();
        if (value === null) continue;
        const layer = await this.createLayer(id, value, remainingInstances, remainingVertices, signal);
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
          this.updateVisibility(next);
          next.parent.add(next.group);
          this.layers.set(id, next);
        }
      },
    };
  }

  private async createLayer(id: string, value: unknown, remainingInstances: number, remainingVertices: number, signal: AbortSignal): Promise<PropLayer> {
    const recipe = value as Partial<PropsRecipe>;
    if (recipe?.kind !== 'props' || !Array.isArray(recipe.batches) || recipe.batches.length > 32 ||
      (recipe.scope !== undefined && !['city', 'world', 'room'].includes(recipe.scope)) ||
      (recipe.block !== undefined && (recipe.scope !== 'room' || !Number.isSafeInteger(recipe.block) || recipe.block < 0))) {
      throw new Error(`${id} must return a props description with up to 32 batches`);
    }
    const group = new THREE.Group();
    group.name = `world-props:${id}`;
    const material = new THREE.MeshBasicMaterial();
    const meshes: THREE.InstancedMesh[] = [];
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.Material[] = [material];
    const shaders: THREE.ShaderMaterial[] = [];
    const textures: TextureLease[] = [];
    const dispose = () => {
      group.removeFromParent();
      for (const mesh of meshes) mesh.dispose();
      for (const geometry of geometries) geometry.dispose();
      for (const surface of materials) surface.dispose();
      for (const texture of textures) texture.release();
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
        geometries.push(geometry);
        vertices += geometry.getAttribute('position').count;
        if (vertices > remainingVertices) throw new Error('The world exceeds the prop vertex budget');
        let surface: THREE.Material = material;
        let texture: TextureLease | undefined;
        if (batch.texture) {
          texture = await this.textures.acquire(batch.texture, THREE.SRGBColorSpace, signal);
          textures.push(texture);
        }
        if (batch.shader) {
          const shader = new THREE.ShaderMaterial({
            ...readShaders(batch.shader), uniforms: { ...globals, uMap: { value: texture?.texture ?? null } },
            transparent: batch.transparent === true, depthWrite: batch.transparent !== true,
          });
          surface = shader;
          shaders.push(shader);
        } else if (texture || batch.transparent) {
          surface = new THREE.MeshBasicMaterial({ map: texture?.texture, transparent: batch.transparent === true });
        }
        if (surface !== material) materials.push(surface);
        const mesh = new THREE.InstancedMesh(geometry, surface, batch.instances.length);
        meshes.push(mesh);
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
      if (shaders.length) {
        const scene = new THREE.Scene();
        scene.add(group);
        try { await this.engine.validateShaders(scene, shaders, signal); }
        finally { group.removeFromParent(); }
      }
    } catch (error) {
      dispose();
      throw error;
    }
    const parent = recipe.scope === 'world' ? this.engine.scene : recipe.scope === 'room' ? this.room : this.city;
    return { group, parent, count, vertices, block: recipe.block, dispose };
  }
}
