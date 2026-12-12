import * as THREE from 'three';
import { globals } from '../shaders/common';
import { skyShaders } from '../world/sky.world';

/** Camera-centred sky dome: gradient, synth sun, procedural skyline, stars, aurora. */
export function createSky(shaders = skyShaders) {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uTime: globals.uTime,
      uSunDir: { value: new THREE.Vector3(0, 0.1, -1).normalize() },
      uHorizon: { value: new THREE.Color(0x4a0d5e) },
      uZenith: { value: new THREE.Color(0x020008) },
      uIntensity: { value: 1 },
    },
    ...shaders,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(4000, 64, 32), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  return {
    mesh,
    material: mat,
    update(camera: THREE.Camera) {
      mesh.position.copy(camera.position);
    },
    dispose() {
      mesh.geometry.dispose();
      mat.dispose();
    },
  };
}
