import * as THREE from 'three';

/** Uniforms shared by reference across all custom materials. */
export const globals = {
  uTime: { value: 0 },
  uFogColor: { value: new THREE.Color(0x12052a) },
  uFogDensity: { value: 0.0016 },
  /** size in px that screen-space line widths are measured against (the window, or a nominal eye buffer in XR) */
  uRes: { value: new THREE.Vector2(window.innerWidth, window.innerHeight) },
};

export { FOG_PARS, NOISE } from './glsl';

export const PALETTE = {
  magenta: new THREE.Color(0xff2bd6),
  cyan: new THREE.Color(0x00f0ff),
  yellow: new THREE.Color(0xfff200),
  violet: new THREE.Color(0x8a3dff),
  green: new THREE.Color(0x39ff88),
  red: new THREE.Color(0xff3864),
  orange: new THREE.Color(0xff8a00),
  ice: new THREE.Color(0xc8f6ff),
};

/** cyan → violet → magenta → hot yellow, t in [0,1] */
export function heat(t: number, out = new THREE.Color()): THREE.Color {
  const stops = [PALETTE.cyan, PALETTE.violet, PALETTE.magenta, PALETTE.orange, PALETTE.yellow];
  const x = Math.max(0, Math.min(0.9999, t)) * (stops.length - 1);
  const i = Math.floor(x);
  return out.copy(stops[i]).lerp(stops[i + 1], x - i);
}

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFrom(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
