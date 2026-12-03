import * as THREE from 'three';
import { globals } from '../shaders/common';

let atlas: THREE.CanvasTexture | undefined;

function byteGlyphs() {
  if (atlas) return atlas;
  const canvas = document.createElement('canvas');
  const width = 64, height = 48;
  canvas.width = width * 16;
  canvas.height = height * 16;
  const ctx = canvas.getContext('2d')!;
  ctx.font = '600 34px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  ctx.shadowColor = 'rgba(255,255,255,0.72)';
  ctx.shadowBlur = 7;
  for (let byte = 0; byte < 256; byte++) {
    ctx.fillText(byte.toString(16).padStart(2, '0').toUpperCase(),
      (byte % 16 + 0.5) * width, (Math.floor(byte / 16) + 0.53) * height);
  }
  atlas = new THREE.CanvasTexture(canvas);
  return atlas;
}

/** Project falling runs of block bytes onto the existing wall surfaces and cutouts. */
export function addByteRain(wall: THREE.MeshBasicMaterial, dump: string, origin: THREE.Vector3, halfSize: THREE.Vector2, radius: number) {
  const hex = dump.trim().split('\n', 1)[0].trim();
  if (hex.length % 2 !== 0 || !/^[\da-f]+$/i.test(hex)) return null;
  const count = hex.length / 2;
  const width = 256, height = Math.ceil(count / width);
  const values = new Uint8Array(width * height);
  for (let i = 0; i < count; i++) values[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const bytes = new THREE.DataTexture(values, width, height, THREE.RedFormat);
  bytes.needsUpdate = true;
  const glyphs = byteGlyphs();
  const varyings = 'varying vec3 vRainPosition; varying vec3 vRainNormal;';

  wall.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uRainTime: globals.uTime,
      uRainOrigin: { value: origin },
      uRainHalfSize: { value: halfSize },
      uRainRadius: { value: radius },
      uByteCount: { value: count },
      uByteMapSize: { value: new THREE.Vector2(width, height) },
      uByteMap: { value: bytes },
      uByteGlyphs: { value: glyphs },
    });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        ${varyings}
        uniform vec3 uRainOrigin;`)
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
        vRainPosition = (modelMatrix * vec4(transformed, 1.0)).xyz - uRainOrigin;
        vRainNormal = normalize(mat3(modelMatrix) * normal);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */ `#include <common>
        ${varyings}
        uniform float uRainTime;
        uniform vec2 uRainHalfSize;
        uniform float uRainRadius;
        uniform float uByteCount;
        uniform vec2 uByteMapSize;
        uniform sampler2D uByteMap;
        uniform sampler2D uByteGlyphs;

        float rainHash(float x) { return fract(sin(x * 91.7) * 43758.5453); }

        vec3 byteRain() {
          vec3 p = vRainPosition;
          float across;
          float wall = 0.0;
          if (uRainRadius > 0.0) {
            across = atan(-p.x, p.z) * uRainRadius;
          } else {
            vec3 normal = abs(vRainNormal);
            if (normal.y > 0.5) return vec3(0.0);
            bool side = normal.x > 0.5;
            // Jambs and the underside of an arch use the plain wall color.
            float depth = side ? abs(p.x) - uRainHalfSize.x : abs(p.z) - uRainHalfSize.y;
            if (abs(depth) > 0.1) return vec3(0.0);
            across = side ? sign(p.x) * p.z : -sign(p.z) * p.x;
            wall = side ? sign(p.x) : 2.0 * sign(p.z);
          }
          vec2 grid = vec2(across / 0.48, p.y / 0.31);
          // Atlas tiles jump at every byte. Filter using the continuous wall coordinates.
          vec2 dx = dFdx(grid), dy = dFdy(grid);
          float column = grid.x;
          float seed = floor(column) + wall * 73.17 + 0.1;
          float period = 16.0 + floor(rainHash(seed + 12.0) * 11.0);
          float speed = mix(1.7, 4.3, rainHash(seed + 23.0));
          float y = grid.y + uRainTime * speed + period * rainHash(seed);
          float age = mod(y, period);
          float trailLength = mix(7.0, 13.0, rainHash(seed + 3.0));
          if (age >= trailLength) return vec3(0.0);

          // A new stream starts at a random offset, then shows successive bytes top to bottom.
          float start = floor(rainHash(seed + floor(y / period) * 31.31) * uByteCount);
          float index = mod(start - floor(age), uByteCount);
          vec2 texel = vec2(mod(index, uByteMapSize.x), floor(index / uByteMapSize.x));
          float value = floor(texture2D(uByteMap, (texel + 0.5) / uByteMapSize).r * 255.0 + 0.5);
          vec2 glyph = vec2(mod(value, 16.0), 15.0 - floor(value / 16.0));
          vec2 cell = fract(vec2(column, y));
          vec2 gutter = smoothstep(vec2(0.025), vec2(0.12), min(cell, 1.0 - cell));
          float ink = textureGrad(uByteGlyphs, (glyph + cell) / 16.0, dx / 16.0, dy / 16.0).a * gutter.x * gutter.y;
          float core = smoothstep(0.28, 0.87, ink);
          float tail = pow(1.0 - age / trailLength, 1.65);
          float head = 1.0 - smoothstep(0.45, 1.2, age);
          float shimmer = 0.92 + 0.08 * sin(uRainTime * 2.4 + seed + floor(y));
          return vec3(0.018, 0.81, 0.22) * (0.42 * ink + 0.58 * core) * tail * shimmer
            + vec3(0.42, 1.25, 0.76) * (0.32 * ink + 0.68 * core) * head;
        }`)
      .replace('#include <opaque_fragment>', 'outgoingLight += byteRain();\n#include <opaque_fragment>');
  };
  wall.needsUpdate = true;
  return bytes;
}
