import { FOG_PARS, NOISE } from '../shaders/glsl';
import type { FacadeRecipe } from '../live/recipe';

export const facadeShaders = {
  vertexShader: /* glsl */ `
    #include <clipping_planes_pars_vertex>
    uniform float uGrow;
    uniform float uStreetSpacing;
    attribute vec3 aColor;
    attribute vec3 aSize;
    attribute vec2 aSeed;
    attribute float aHi;
    attribute float aRole;
    varying float vRole;
    varying vec3 vLocal;
    varying vec3 vN;
    varying vec3 vSize;
    varying vec3 vColor;
    varying vec3 vWorld;
    varying float vHi;
    varying float vSeed;
    varying float vDist;
    varying float vGrow;
    void main() {
      float g = clamp(uGrow * 1.7 - aSeed.y * 0.7, 0.0, 1.0);
      g = 1.0 - pow(1.0 - g, 3.0);
      vGrow = g;
      vec3 p = position;
      p.y *= max(g, 0.001);
      vLocal = position;
      vN = normal;
      vSize = aSize;
      vColor = aColor;
      vHi = aHi;
      vRole = aRole;
      vSeed = aSeed.x;
      vec4 local = instanceMatrix * vec4(p, 1.0);
      local.xz += instanceMatrix[3].xz * (uStreetSpacing - 1.0);
      vec4 w = modelMatrix * local;
      vWorld = w.xyz;
      vec4 mvPosition = viewMatrix * w;
      vDist = -mvPosition.z / length(viewMatrix[0].xyz); // world units, also under a scaled XR rig
      gl_Position = projectionMatrix * mvPosition;
      #include <clipping_planes_vertex>
    }`,
  fragmentShader: /* glsl */ `
    #include <clipping_planes_pars_fragment>
    ${NOISE}
    ${FOG_PARS}
    uniform float uTime;
    uniform float uSweep;
    uniform float uCityR;
    uniform float uFocus;
    uniform float uStreetLevel;
    uniform float uDoorOpen;
    uniform vec2 uDoorArch;
    uniform sampler2D uFacadeMap;
    uniform float uFacadeTextured;
    uniform vec3 uOpenDoor;
    varying vec3 vLocal;
    varying vec3 vN;
    varying vec3 vSize;
    varying vec3 vColor;
    varying vec3 vWorld;
    varying float vHi;
    varying float vSeed;
    varying float vDist;
    varying float vGrow;
    varying float vRole;
    void main() {
      vec3 n = normalize(vN);
      bool top = n.y > 0.5;
      vec2 f; vec2 sz;
      if (top || n.y < -0.5) { f = vLocal.xz + 0.5; sz = vSize.xz; }
      else if (abs(n.x) > 0.5) { f = vec2(vLocal.z + 0.5, vLocal.y); sz = vSize.zy; }
      else { f = vec2(vLocal.x + 0.5, vLocal.y); sz = vSize.xy; }
      vec2 w = f * sz;
      vec2 e = min(w, sz - w);
      float ew = 0.07 + vDist * 0.0006;
      float edge = 1.0 - smoothstep(0.0, ew, min(e.x, e.y));

      // windows
      vec2 cell = vec2(0.62, 0.95);
      vec2 gid = floor(w / cell);
      vec2 gf = fract(w / cell);
      float win = step(0.22, gf.x) * step(gf.x, 0.78) * step(0.3, gf.y) * step(gf.y, 0.72);
      float rnd = h21(gid + vSeed * 173.0);
      float lit = step(0.58, rnd) * (0.55 + 0.45 * sin(uTime * (0.4 + rnd * 2.5) + rnd * 60.0));
      lit *= step(0.02, h21(gid + floor(uTime * 0.7 + rnd * 9.0)));
      if (top) win = 0.0;
      // window detail fades at distance to avoid shimmer
      win *= smoothstep(420.0, 160.0, vDist);

      float y = vLocal.y * vSize.y;
      float scan = mod(uTime * (6.0 + vSeed * 10.0) + vSeed * 300.0, vSize.y + 30.0);
      float band = exp(-pow((y - scan) / 0.7, 2.0));

      float focus = vHi < -0.5 ? 0.16 : 1.0;
      float hi = max(vHi, 0.0);
      // role tint in focus mode: callers cyan, callees magenta, both white
      vec3 base = vColor;
      if (vRole > 0.5) base = vRole < 1.5 ? vec3(0.05, 0.95, 1.0) : vRole < 2.5 ? vec3(1.0, 0.18, 0.85) : vec3(1.0, 0.95, 0.8);
      vec3 tint = base;

      vec3 col = tint * 0.035 + vec3(0.008, 0.004, 0.02);
      col += tint * 0.06 * smoothstep(0.0, 1.0, vLocal.y);
      col += tint * edge * (1.5 + hi * 2.5);
      col += mix(tint, vec3(1.0), 0.25) * win * lit * 0.85;
      col += tint * band * 1.4 * (1.0 - float(top));
      if (top) col += tint * (0.5 + 0.35 * sin(uTime * 2.0 + vSeed * 20.0));
      vec3 V = normalize(cameraPosition - vWorld);
      float fr = pow(1.0 - abs(dot(V, n)), 3.0);
      col += tint * fr * 0.3;

      col *= focus;
      col *= 1.0 + hi * (0.8 + 0.5 * sin(uTime * 7.0));
      if (vHi > 1.5) col += vec3(1.0) * edge * 0.8;

      // radial sweep
      float sw = uSweep > 0.0 && uSweep < 1.0 ? exp(-pow((length(vWorld.xz) / uCityR - (uSweep * 1.3 - 0.15)) * 9.0, 2.0)) : 0.0;
      col += mix(tint, vec3(1.0), 0.5) * sw * 2.0;

      // materialisation shimmer while growing
      col += tint * (1.0 - vGrow) * 2.0 * step(0.5, h21(vec2(floor(y * 3.0), floor(uTime * 20.0))));
      float street = uStreetLevel * (1.0 - smoothstep(4.0, 24.0, y));
      col = mix(col, col / (1.0 + col * 4.0) + vec3(0.035, 0.043, 0.065), street);

      #include <clipping_planes_fragment>
      if (uDoorOpen > 0.5 && vWorld.z <= uOpenDoor.z + 0.035) {
        float rayZ = vWorld.z - cameraPosition.z;
        if (rayZ < -0.001) {
          float t = (uOpenDoor.z - cameraPosition.z) / rayZ;
          vec3 opening = mix(cameraPosition, vWorld, t);
          vec2 arch = vec2(opening.x - uOpenDoor.x, max(0.0, opening.y - uDoorArch.x));
          if (opening.y > 0.0 && dot(arch, arch) < uDoorArch.y) discard;
        }
      }
      if (uFacadeTextured > 0.5 && !top) {
        float detail = texture2D(uFacadeMap, w * 0.35).r;
        col *= mix(1.0, mix(0.82, 1.18, detail), 1.0 - smoothstep(25.0, 130.0, vDist));
      }
      col = applyFog(col, vDist);
      gl_FragColor = vec4(col, 1.0);
    }`,
};

export default function facade(): FacadeRecipe {
  return { ...facadeShaders, texture: new URL('./facade.png', import.meta.url).href };
}
