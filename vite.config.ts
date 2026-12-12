import { defineConfig } from 'vite';
import { liveCertificate } from './server/tls';

const API = `http://127.0.0.1:${process.env.R3_PORT ?? 3133}`;

// R3_LAN=1: serve on every interface over HTTPS so a headset browser on the network can open r3.
// WebXR needs a secure context, and a self-signed certificate is enough once accepted in the browser.
// This exposes the API (which browses the host filesystem) to the LAN.
const LAN = !!process.env.R3_LAN;

export default defineConfig(({ command }) => ({
  base: './',
  server: {
    host: LAN ? '0.0.0.0' : '127.0.0.1',
    https: LAN && command === 'serve' ? liveCertificate() : undefined,
    port: 5173,
    proxy: {
      '/api': API,
      '/ws': { target: API.replace('http', 'ws'), ws: true },
    },
  },
  build: { chunkSizeWarningLimit: 2000, target: 'es2022' },
  // pre-bundle deps only reached from the CFG layout worker, so the dev server never
  // discovers them lazily (which would force a full page reload mid-session)
  optimizeDeps: { include: ['@dagrejs/dagre', 'three', 'gsap', 'postprocessing', '@xterm/xterm', '@xterm/addon-fit'] },
  worker: { format: 'es' },
  assetsInclude: ['**/*.glsl'],
}));
