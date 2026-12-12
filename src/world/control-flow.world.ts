import { FOG_PARS } from '../shaders/glsl';

export const panelShaders = {
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    varying float vDist;
    void main() { vUv = uv; vec4 mv = modelViewMatrix * vec4(position, 1.0); vDist = -mv.z / length(viewMatrix[0].xyz); gl_Position = projectionMatrix * mv; }`,
  fragmentShader: /* glsl */ `
    ${FOG_PARS}
    uniform sampler2D uMap;
    uniform sampler2D uBar;
    uniform float uDetail;
    uniform vec3 uBarRows;
    uniform vec2 uSize;
    uniform vec2 uPx;
    uniform float uHeader;
    uniform vec3 uFontMetrics;
    uniform vec3 uAccent;
    uniform float uHover;
    uniform float uSeek;
    uniform vec2 uRow;
    uniform vec2 uRow2;
    uniform float uTime;
    uniform float uReveal;
    varying vec2 vUv;
    varying float vDist;
    void main() {
      float yTop = 1.0 - vUv.y;
      if (yTop > uReveal) discard;
      vec2 w = vUv * uSize;
      vec2 e = min(w, uSize - w);
      float ed = min(e.x, e.y);
      float border = 1.0 - smoothstep(0.0, 0.06, ed);
      float glow = exp(-ed * 2.4) * 0.3;
      float corner = step(e.x, 1.0) * step(e.y, 1.0) * (1.0 - smoothstep(0.08, 0.16, ed));
      vec3 bg = mix(vec3(0.035, 0.012, 0.085), vec3(0.012, 0.02, 0.05), vUv.y);
      float header = step(yTop, uHeader);
      bg += uAccent * header * 0.13;
      bg += uAccent * (1.0 - smoothstep(0.0, 0.004, abs(yTop - uHeader))) * 0.8;
      bg *= 0.88 + 0.12 * sin(w.y * 40.0);
      float row = step(uRow.x, yTop) * step(yTop, uRow.y);
      float row2 = step(uRow2.x, yTop) * step(yTop, uRow2.y);
      bg += vec3(1.0, 0.85, 0.1) * row * (0.26 + 0.06 * sin(uTime * 6.0));
      bg += vec3(1.0, 0.9, 0.2) * row * step(vUv.x, 0.012) * 3.0;
      bg += vec3(0.2, 0.9, 1.0) * row2 * 0.18;
      vec3 text = vec3(0.0);
      if (uDetail > 0.5) {
        vec4 t = texture2D(uMap, vUv);
        text = t.rgb * t.a * 0.85;
      } else if (yTop > uHeader) {
        // far LOD: one bar per instruction, coloured by instruction class
        float py = yTop * uPx.y - uFontMetrics.x - 4.0;
        float r = floor(py / uFontMetrics.y);
        float fy = fract(py / uFontMetrics.y);
        if (r >= 0.0 && r < uBarRows.y) {
          float idx = uBarRows.x + r;
          vec4 b = texture2D(uBar, vec2((mod(idx, 256.0) + 0.5) / 256.0, (floor(idx / 256.0) + 0.5) / uBarRows.z));
          float x = vUv.x * uPx.x;
          float bar = step(uFontMetrics.z, x) * step(x, b.a * uPx.x) * step(0.3, fy) * step(fy, 0.7);
          text = b.rgb * b.rgb * bar * 0.6;
        }
      }
      float bb = 1.0 + uHover * 1.4 + uSeek * 1.3;
      vec3 col = bg + text + uAccent * (border * 1.7 + glow + corner * 2.4) * bb;
      col = applyFog(col, vDist * 0.5);
      gl_FragColor = vec4(col, 0.82 + border * 0.18);
    }`,
};

export default function recipe() {
  return panelShaders;
}
