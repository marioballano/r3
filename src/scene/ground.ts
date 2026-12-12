import * as THREE from 'three';
import { Reflector } from 'three/examples/jsm/objects/Reflector.js';
import { globals } from '../shaders/common';
import { groundShaders } from '../world/ground.world';
import type { Engine } from './engine';

/** Infinite-looking neon grid with blurred real-time reflections and outgoing pulse rings. */
export function createGround(engine: Engine, shaders = groundShaders) {
  const shader = {
    name: 'R3Ground',
    uniforms: {
      color: { value: new THREE.Color(0x7f7f7f) },
      tDiffuse: { value: null },
      textureMatrix: { value: new THREE.Matrix4() },
      uTime: { value: 0 },
      uFogColor: { value: globals.uFogColor.value },
      uFogDensity: { value: globals.uFogDensity.value },
      uCityRadius: { value: 120 },
      uReflect: { value: 1 },
      uPulse: { value: 0 },
    },
    ...shaders,
  };

  const size = 7000;
  const ground = new Reflector(new THREE.PlaneGeometry(size, size), {
    textureWidth: Math.floor(window.innerWidth * 0.5),
    textureHeight: Math.floor(window.innerHeight * 0.5),
    clipBias: 0.003,
    shader,
  }) as Reflector & { material: THREE.ShaderMaterial };
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.02;
  ground.material.extensions = { ...(ground.material.extensions ?? {}), derivatives: true } as any;
  ground.material.clipping = true;

  const origBefore = ground.onBeforeRender;
  ground.onBeforeRender = function (this: Reflector, ...args: Parameters<typeof origBefore>) {
    // in a headset the reflection would re-render the whole city once per eye: skip it
    if (engine.quality >= 1 && !engine.presenting && !ground.material.clippingPlanes) origBefore.apply(this, args);
  } as typeof origBefore;

  const u = ground.material.uniforms;
  let pulseT = -1;
  return {
    mesh: ground,
    get pulseTime() { return pulseT; },
    update(dt: number, time: number) {
      u.uTime.value = time;
      u.uReflect.value = engine.quality >= 1 && !engine.presenting && !ground.material.clippingPlanes ? 1 : 0;
      if (pulseT >= 0) {
        pulseT += dt / 2.2;
        u.uPulse.value = Math.min(pulseT, 1);
        if (pulseT >= 1) {
          pulseT = -1;
          u.uPulse.value = 0;
        }
      }
    },
    setCityRadius(r: number) {
      u.uCityRadius.value = r;
    },
    pulse() {
      pulseT = 0;
    },
    takeState(previous: { mesh: typeof ground; pulseTime: number }) {
      ground.visible = previous.mesh.visible;
      ground.material.clippingPlanes = previous.mesh.material.clippingPlanes;
      const old = previous.mesh.material.uniforms;
      for (const name of ['uTime', 'uFogColor', 'uFogDensity', 'uCityRadius', 'uReflect', 'uPulse']) u[name].value = old[name].value;
      pulseT = previous.pulseTime;
    },
    dispose() {
      ground.dispose();
      ground.geometry.dispose();
    },
  };
}
