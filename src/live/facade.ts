import * as THREE from 'three';
import { DEFAULT_FACADE, type City } from '../scene/city';
import type { Engine } from '../scene/engine';
import type { FacadeRecipe, PreparedWorld } from './recipe';

interface FacadeTexture {
  key: string;
  texture: THREE.Texture;
  bitmap: ImageBitmap;
}

function recipe(value: unknown): FacadeRecipe {
  if (value === null) return DEFAULT_FACADE.shaders;
  if (!value || typeof value !== 'object') throw new Error('Expected a facade description');
  const { vertexShader, fragmentShader, texture } = value as Partial<FacadeRecipe>;
  for (const shader of [vertexShader, fragmentShader]) {
    if (typeof shader !== 'string' || !shader.length || shader.length > 256_000) throw new Error('Invalid facade shader source');
    for (const [, chunk] of shader.matchAll(/^\s*#include +<([\w./]+)>/gm)) {
      if (!Object.hasOwn(THREE.ShaderChunk, chunk)) throw new Error(`Unknown shader include <${chunk}>`);
    }
  }
  if (texture !== undefined && (typeof texture !== 'string' || new URL(texture).origin !== location.origin)) {
    throw new Error('The facade texture must use a local asset');
  }
  return { vertexShader: vertexShader!, fragmentShader: fragmentShader!, texture };
}

async function loadTexture(url: string, key: string, signal: AbortSignal): Promise<FacadeTexture> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Could not load facade texture (${response.status})`);
  const blob = await response.blob();
  if (blob.size > 16 * 1024 * 1024) throw new Error('Facade texture exceeds 16 MiB');
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'flipY' });
  if (signal.aborted || bitmap.width * bitmap.height > 2048 * 2048) {
    bitmap.close();
    signal.throwIfAborted();
    throw new Error('Facade texture exceeds the pixel budget');
  }
  const texture = new THREE.Texture(bitmap);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.needsUpdate = true;
  return { key, texture, bitmap };
}

function release(asset: FacadeTexture | null) {
  asset?.texture.dispose();
  asset?.bitmap.close();
}

export class LiveFacade {
  appearance = DEFAULT_FACADE;
  private texture: FacadeTexture | null = null;

  constructor(private engine: Engine, private cities: () => readonly City[]) {}

  async prepare(value: unknown, signal: AbortSignal): Promise<PreparedWorld> {
    const { texture: url, ...shaders } = recipe(value);
    const key = url && new URL(url).pathname.replace(/^\/__r3\/live\/asset\/[^/]+\//, '');
    const previous = this.texture;
    const next = url && key ? key === previous?.key ? previous : await loadTexture(url, key, signal) : null;
    const appearance = { shaders, texture: next?.texture ?? null };
    const changed = shaders.vertexShader !== this.appearance.shaders.vertexShader || shaders.fragmentShader !== this.appearance.shaders.fragmentShader;
    const staged = new Map<City, THREE.ShaderMaterial>();
    const discard = () => {
      for (const material of staged.values()) material.dispose();
      if (next !== previous) release(next);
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
        if (next !== previous) release(previous);
      },
      discard,
    };
  }
}
