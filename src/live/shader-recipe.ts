import * as THREE from 'three';
import type { ShaderRecipe } from './recipe';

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
