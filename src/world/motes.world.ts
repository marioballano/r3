import { FOG_PARS } from '../shaders/glsl';

export const moteShaders = {
  vertexShader: /* glsl */ `
    uniform float uTime;
    uniform float uHeight;
    uniform float uPixel;
    attribute float aSeed;
    attribute vec3 aColor;
    varying vec3 vColor;
    varying float vAlpha;
    varying float vDist;
    void main() {
      vec3 p = position;
      p.y = mod(p.y + uTime * (2.0 + aSeed * 6.0), uHeight);
      p.x += sin(uTime * 0.2 + aSeed * 40.0) * 6.0;
      p.z += cos(uTime * 0.17 + aSeed * 30.0) * 6.0;
      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      vDist = -mv.z / length(viewMatrix[0].xyz); // world units, also under a scaled XR rig
      gl_Position = projectionMatrix * mv;
      float tw = 0.5 + 0.5 * sin(uTime * (1.5 + aSeed * 4.0) + aSeed * 60.0);
      gl_PointSize = (1.2 + aSeed * 2.6) * uPixel * (300.0 / max(vDist, 1.0)) * (0.6 + tw * 0.6);
      vColor = aColor;
      vAlpha = (0.35 + 0.65 * tw) * smoothstep(0.0, 30.0, p.y) * smoothstep(uHeight, uHeight - 60.0, p.y);
    }`,
  fragmentShader: /* glsl */ `
    ${FOG_PARS}
    uniform float uIntensity;
    varying vec3 vColor;
    varying float vAlpha;
    varying float vDist;
    void main() {
      float d = length(gl_PointCoord - 0.5);
      float a = smoothstep(0.5, 0.0, d);
      a = a * a;
      float fog = exp(-uFogDensity * uFogDensity * vDist * vDist);
      gl_FragColor = vec4(vColor * 2.2 * uIntensity, a * vAlpha * fog);
    }`,
};

export default function motes() {
  return { ...moteShaders, count: 5000, radius: 900, height: 420 };
}
