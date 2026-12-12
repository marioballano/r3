import * as THREE from 'three';
import { globals } from '../shaders/common';
import { moteShaders } from '../world/motes.world';
import { rainShaders } from '../world/rain.world';

/** Drifting luminous data motes filling the volume around the city. */
export function createMotes(count = 5000, radius = 900, height = 420, shaders = moteShaders) {
  const pos = new Float32Array(count * 3);
  const seed = new Float32Array(count);
  const col = new Float32Array(count * 3);
  const palette = [new THREE.Color(0x00f0ff), new THREE.Color(0xff2bd6), new THREE.Color(0xfff200), new THREE.Color(0x8a3dff)];
  for (let i = 0; i < count; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(Math.random()) * radius;
    pos[i * 3] = Math.cos(a) * r;
    pos[i * 3 + 1] = Math.random() * height;
    pos[i * 3 + 2] = Math.sin(a) * r;
    seed[i] = Math.random();
    const c = palette[Math.random() < 0.55 ? 0 : Math.random() < 0.6 ? 1 : Math.random() < 0.5 ? 2 : 3];
    col.set([c.r, c.g, c.b], i * 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { ...globals, uHeight: { value: height }, uPixel: { value: window.devicePixelRatio }, uIntensity: { value: 1 } },
    ...shaders,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return { points, material: mat, dispose() { geo.dispose(); mat.dispose(); } };
}

/** Falling glyph columns (hex digits), "data rain". */
export function createHexRain(columns = 70, perColumn = 26, radius = 700, shaders = rainShaders) {
  const glyphs = '0123456789ABCDEF';
  const cv = document.createElement('canvas');
  cv.width = 1024;
  cv.height = 64;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#fff';
  g.font = 'bold 52px "JetBrains Mono", monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (let i = 0; i < 16; i++) g.fillText(glyphs[i], i * 64 + 32, 34);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;

  const n = columns * perColumn;
  const geo = new THREE.InstancedBufferGeometry();
  const base = new THREE.PlaneGeometry(1, 1);
  geo.index = base.index;
  geo.setAttribute('position', base.getAttribute('position'));
  geo.setAttribute('uv', base.getAttribute('uv'));
  const off = new Float32Array(n * 4);
  const prm = new Float32Array(n * 2);
  for (let c = 0; c < columns; c++) {
    const a = Math.random() * Math.PI * 2;
    const r = radius * (0.35 + Math.random() * 0.65);
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const speed = 8 + Math.random() * 22;
    const top = 120 + Math.random() * 220;
    for (let k = 0; k < perColumn; k++) {
      const i = c * perColumn + k;
      off.set([x, z, k, c], i * 4);
      prm.set([speed, top], i * 2);
    }
  }
  // (x, z, index in column, column id) + (speed, top)
  geo.setAttribute('aOff', new THREE.InstancedBufferAttribute(off, 4));
  geo.setAttribute('aParam', new THREE.InstancedBufferAttribute(prm, 2));
  geo.instanceCount = n;

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: { ...globals, uMap: { value: tex }, uColumnLength: { value: perColumn }, uIntensity: { value: 1 } },
    ...shaders,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  return { mesh, material: mat, dispose() { geo.dispose(); mat.dispose(); tex.dispose(); } };
}
