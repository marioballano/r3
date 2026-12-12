import * as THREE from 'three';
import { createGround } from '../scene/ground';
import { createHexRain, createMotes } from '../scene/particles';
import { createSky } from '../scene/sky';
import type { Engine } from '../scene/engine';
import { skyShaders } from '../world/sky.world';
import { groundShaders } from '../world/ground.world';
import motes from '../world/motes.world';
import rain from '../world/rain.world';
import type { PreparedWorld } from './recipe';
import { equalShaders, readShaders } from './shader-recipe';

const DEFAULT_MOTES = motes();
const DEFAULT_RAIN = rain();

function amount(value: number, max: number, label: string) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${label}, expected 1–${max}`);
  return value;
}

export class LiveScenery {
  sky = createSky();
  ground;
  private motes = createMotes();
  private rain = createHexRain();
  private moteSettings = DEFAULT_MOTES;
  private rainSettings = DEFAULT_RAIN;

  constructor(private engine: Engine, private cityGroup: THREE.Group) {
    this.ground = createGround(engine);
    engine.scene.add(this.sky.mesh, this.ground.mesh, this.motes.points);
    cityGroup.add(this.rain.mesh);
  }

  async prepare(id: string, value: unknown, signal: AbortSignal): Promise<PreparedWorld | undefined> {
    switch (id) {
      case 'sky': {
        const shaders = readShaders(value ?? skyShaders);
        if (equalShaders(shaders, this.sky.material)) return;
        const next = createSky(shaders);
        return this.stage(next.mesh, this.sky.mesh, next.dispose, this.sky.dispose, signal, () => {
          next.material.uniforms.uIntensity.value = this.sky.material.uniforms.uIntensity.value;
          next.update(this.engine.camera);
          this.sky = next;
        });
      }
      case 'ground': {
        const shaders = readShaders(value ?? groundShaders);
        if (equalShaders(shaders, this.ground.mesh.material)) return;
        const next = createGround(this.engine, shaders);
        next.mesh.material.clippingPlanes = this.ground.mesh.material.clippingPlanes;
        return this.stage(next.mesh, this.ground.mesh, next.dispose, this.ground.dispose, signal, () => {
          next.takeState(this.ground);
          this.ground = next;
        });
      }
      case 'motes': {
        const settings = { ...DEFAULT_MOTES, ...(value as Partial<typeof DEFAULT_MOTES> | null), ...readShaders(value ?? DEFAULT_MOTES) };
        const old = this.moteSettings;
        if (equalShaders(settings, old) && settings.count === old.count && settings.radius === old.radius && settings.height === old.height) return;
        const next = createMotes(amount(settings.count, 20_000, 'mote count'), amount(settings.radius, 8000, 'mote radius'), amount(settings.height, 4000, 'mote height'), readShaders(settings));
        return this.stage(next.points, this.motes.points, next.dispose, this.motes.dispose, signal, () => {
          this.motes = next;
          this.moteSettings = settings;
        });
      }
      case 'rain': {
        const settings = { ...DEFAULT_RAIN, ...(value as Partial<typeof DEFAULT_RAIN> | null), ...readShaders(value ?? DEFAULT_RAIN) };
        const old = this.rainSettings;
        if (equalShaders(settings, old) && settings.columns === old.columns && settings.perColumn === old.perColumn && settings.radius === old.radius) return;
        const next = createHexRain(amount(settings.columns, 300, 'rain column count'), amount(settings.perColumn, 100, 'glyph count'), amount(settings.radius, 8000, 'rain radius'), readShaders(settings));
        return this.stage(next.mesh, this.rain.mesh, next.dispose, this.rain.dispose, signal, () => {
          this.rain = next;
          this.rainSettings = settings;
        }, this.cityGroup);
      }
      default: throw new Error(`Unknown scenery entry: ${id}`);
    }
  }

  private async stage(
    next: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>,
    old: THREE.Object3D,
    discard: () => void,
    retire: () => void,
    signal: AbortSignal,
    publish: () => void,
    parent: THREE.Object3D = this.engine.scene,
  ): Promise<PreparedWorld> {
    const probe = new THREE.Scene();
    probe.add(next);
    try { await this.engine.validateShaders(probe, [next.material], signal); }
    catch (error) { discard(); throw error; }
    finally { next.removeFromParent(); }
    return {
      discard,
      commit() {
        next.visible = old.visible;
        publish();
        parent.add(next);
        old.removeFromParent();
        retire();
      },
    };
  }
}
