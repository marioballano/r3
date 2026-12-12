import { FOG_PARS } from '../shaders/glsl';

export const rainShaders = {
  vertexShader: /* glsl */ `
    uniform float uTime;
    uniform float uColumnLength;
    attribute vec4 aOff;
    attribute vec2 aParam;
    varying vec2 vUv;
    varying float vGlyph;
    varying float vBright;
    varying float vDist;
    varying float vHue;
    void main() {
      float top = aParam.y;
      float speed = aParam.x;
      float cid = aOff.w;
      float k = aOff.z;
      float glyphH = 3.2;
      float colLen = uColumnLength * glyphH;
      float head = mod(uTime * speed + cid * 13.0, top + colLen) ;
      float y = top - head + k * glyphH;
      vec3 center = vec3(aOff.x, y, aOff.y);
      // camera-facing billboard
      vec3 right = normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
      vec3 up = vec3(0.0, 1.0, 0.0);
      vec3 p = center + right * position.x * 2.6 + up * position.y * 2.6;
      vec4 mv = viewMatrix * vec4(p, 1.0);
      vDist = -mv.z / length(viewMatrix[0].xyz); // world units, also under a scaled XR rig
      gl_Position = projectionMatrix * mv;
      vUv = uv;
      float t = floor(uTime * (4.0 + mod(cid, 5.0)) + k * 7.0 + cid);
      vGlyph = mod(floor(fract(sin(t * 12.9898 + k * 78.233) * 43758.5453) * 16.0), 16.0);
      vBright = (k < 0.5 ? 2.5 : 1.0) * (1.0 - k / uColumnLength) * step(0.0, y);
      vHue = mod(cid, 3.0);
    }`,
  fragmentShader: /* glsl */ `
    ${FOG_PARS}
    uniform sampler2D uMap;
    uniform float uIntensity;
    varying vec2 vUv;
    varying float vGlyph;
    varying float vBright;
    varying float vDist;
    varying float vHue;
    void main() {
      vec2 uv = vec2((vGlyph + vUv.x) / 16.0, vUv.y);
      float a = texture2D(uMap, uv).a;
      vec3 c = vHue < 1.0 ? vec3(0.1, 1.0, 0.7) : vHue < 2.0 ? vec3(1.0, 0.2, 0.85) : vec3(0.0, 0.8, 1.0);
      if (vBright > 2.0) c = vec3(0.9, 1.0, 1.0);
      float fog = exp(-uFogDensity * uFogDensity * vDist * vDist * 0.6);
      gl_FragColor = vec4(c * vBright * uIntensity, a * fog * 0.85);
    }`,
};

export default function rain() {
  return { ...rainShaders, columns: 70, perColumn: 26, radius: 700 };
}
