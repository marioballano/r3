import * as THREE from 'three';
import { DEFAULT_FACADE, type City } from '../scene/city';
import type { Engine } from '../scene/engine';
import type { FacadeRecipe, PreparedWorld } from './recipe';
import { equalShaders, readShaders } from './shader-recipe';
import type { LiveTextures, TextureLease } from './textures';

function recipe(value: unknown): FacadeRecipe {
  if (value === null) return DEFAULT_FACADE.shaders;
  if (!value || typeof value !== 'object') throw new Error('Expected a facade description');
  const { texture } = value as Partial<FacadeRecipe>;
  if (texture !== undefined && typeof texture !== 'string') throw new Error('Invalid facade texture');
  return { ...readShaders(value), texture };
}

export class LiveFacade {
  appearance = DEFAULT_FACADE;
  private texture: TextureLease | null = null;

  constructor(private engine: Engine, private assets: LiveTextures, private cities: () => readonly City[]) {}

  async prepare(value: unknown, signal: AbortSignal): Promise<PreparedWorld> {
    const { texture: url, ...shaders } = recipe(value);
    const previous = this.texture;
    const next = url ? await this.assets.acquire(url, THREE.NoColorSpace, signal) : null;
    const appearance = { shaders, texture: next?.texture ?? null };
    const changed = !equalShaders(shaders, this.appearance.shaders);
    const staged = new Map<City, THREE.ShaderMaterial>();
    const discard = () => {
      for (const material of staged.values()) material.dispose();
      next?.release();
    };

    try {
      if (changed) {
        const scene = new THREE.Scene();
        const probes: THREE.InstancedMesh[] = [];
        // The build keeps each city's uniforms and instance data. Compile against its render variant.
        for (const city of this.cities()) {
          const material = city.facadeMaterial(shaders);
          staged.set(city, material);
          const probe = new THREE.InstancedMesh(city.mesh.geometry, material, 1);
          probes.push(probe);
          scene.add(probe);
        }
        try { await this.engine.validateShaders(scene, staged.values(), signal); }
        finally { for (const probe of probes) probe.dispose(); }
      }
      signal.throwIfAborted();
    } catch (error) {
      discard();
      throw error;
    }

    return {
      commit: () => {
        for (const city of this.cities()) {
          city.applyFacade(appearance, changed ? staged.get(city) ?? city.facadeMaterial(shaders) : undefined);
          staged.delete(city);
        }
        for (const material of staged.values()) material.dispose();
        this.appearance = appearance;
        this.texture = next;
        previous?.release();
      },
      discard,
    };
  }
}
