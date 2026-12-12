import { FOG_PARS } from '../shaders/glsl';

export const nodeShaders = {
  vertexShader: /* glsl */ `
    attribute vec3 aCol;
    attribute float aFocus;
    uniform float uHover;
    uniform float uTime;
    varying vec3 vN;
    varying vec3 vW;
    varying vec3 vCol;
    varying float vHi;
    varying float vFocus;
    varying float vDist;
    void main() {
      vHi = abs(float(gl_InstanceID) - uHover) < 0.5 ? 1.0 : 0.0;
      vFocus = aFocus;
      vCol = aCol;
      vec3 p = position * (1.0 + vHi * 0.25 + aFocus * 0.08 * sin(uTime * 3.0));
      vec4 w = modelMatrix * instanceMatrix * vec4(p, 1.0);
      vW = w.xyz;
      vN = normalize(mat3(modelMatrix * instanceMatrix) * normal);
      vec4 mv = viewMatrix * w;
      vDist = -mv.z / length(viewMatrix[0].xyz); // world units, also under a scaled XR rig
      gl_Position = projectionMatrix * mv;
    }`,
  fragmentShader: /* glsl */ `
    ${FOG_PARS}
    uniform float uTime;
    varying vec3 vN;
    varying vec3 vW;
    varying vec3 vCol;
    varying float vHi;
    varying float vFocus;
    varying float vDist;
    void main() {
      vec3 V = normalize(cameraPosition - vW);
      float fr = pow(1.0 - abs(dot(V, vN)), 2.2);
      float bands = 0.6 + 0.4 * sin(vW.y * 6.0 - uTime * 3.0);
      vec3 c = vCol * (0.12 + fr * (1.1 + vHi * 2.0) + vFocus * 0.6 * bands);
      c += vec3(1.0) * vHi * fr;
      gl_FragColor = vec4(applyFog(c, vDist * 0.5), 1.0);
    }`,
};

export default function recipe() {
  return nodeShaders;
}
