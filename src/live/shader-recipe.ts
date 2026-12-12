import * as THREE from 'three';
import type { ShaderRecipe } from './recipe';
import type { Engine } from '../scene/engine';

function shaderSource(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > 256_000) throw new Error('Invalid world shader source');
  for (const [, chunk] of value.matchAll(/^\s*#include +<([\w./]+)>/gm)) {
    if (!Object.hasOwn(THREE.ShaderChunk, chunk)) throw new Error(`Unknown shader include <${chunk}>`);
  }
  return value;
}

export function readShaders(value: unknown): ShaderRecipe {
  if (!value || typeof value !== 'object') throw new Error('Expected a shader description');
  const { vertexShader, fragmentShader } = value as Partial<ShaderRecipe>;
  return { vertexShader: shaderSource(vertexShader), fragmentShader: shaderSource(fragmentShader) };
}

export function equalShaders(a: ShaderRecipe, b: ShaderRecipe) {
  return a.vertexShader === b.vertexShader && a.fragmentShader === b.fragmentShader;
}

export async function validateGraphShader(engine: Engine, shaders: ShaderRecipe, instanced: boolean, signal: AbortSignal) {
  const scene = new THREE.Scene();
  const geometry = new THREE.PlaneGeometry(1, 1);
  const material = new THREE.ShaderMaterial(shaders);
  const batch = instanced ? new THREE.InstancedMesh(geometry, material, 1) : null;
  scene.add(batch ?? new THREE.Mesh(geometry, material));
  try { await engine.validateShaders(scene, [material], signal); }
  finally { batch?.dispose(); geometry.dispose(); material.dispose(); }
}
