import * as THREE from 'three';
import { LiveFacade } from '../live/facade';
import { LiveScenery } from '../live/scenery';
import { LiveProps } from '../live/props';
import { LiveTextures } from '../live/textures';
import { boxTouch, type TouchSurface } from './touch';
import { equalShaders, readShaders, validateGraphShader } from '../live/shader-recipe';
import type { CityRecipe, PreparedWorld, RoomRecipe } from '../live/recipe';
import { panelShaders } from '../world/control-flow.world';
import { nodeShaders } from '../world/constellation.world';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import gsap from 'gsap';
import type { Engine } from './engine';
import { CELL, WALK_CELL, City, DEFAULT_CITY, sameCityLayout, type Tower } from './city';
import { CityArcs, NO_REFLECT_LAYER } from './callgraph';
import { EntropyHalo, HALO_GAP } from './entropy';
import { ImportRing, IMPORT_GAP, StringCloud } from './satellites';
import { FuncView } from './funcview';
import { FocusLayer } from './focus';
import { Constellation } from './constellation';
import { CameraRig } from './camera';
import { streetExitPath, streetPath } from './streetpath';
import { BlockRoom, DEFAULT_ROOMS, EYE_HEIGHT, ROOM_ARCH, WALK_RADIUS, type InteriorPlan, type RoomArrival, type RoomDoorway, type RoomExit } from './interior';
import { DoorNames } from './doornames';
import { LabelField } from './labels';
import { doorFrameGeometry, archHalfWidthAt, guideOpening, STREET_ARCH, type DoorOpening } from './doorway';
import { DoorSightline, EntranceVista, FacadeStrings, PassageRoomView } from './entryvista';
import { isDirectPassage, WalkPassage, type PassageEnd } from './passage';
import { globals } from '../shaders/common';
import type { Fn, FnGraph, InfoMsg } from '../types';
import type { NearbyCity } from '../net/client';
import type { Model } from '../model';
import { audio } from '../audio/audio';

export type View = 'city' | 'constellation' | 'function' | 'interior';
export type RoomMotion = 'door' | 'lift' | 'slide' | 'quick' | 'warp';

const HEX_APOTHEM = Math.sqrt(3) / 2;
const STREET_START_DISTANCE = 3.4;
const XR_HELD_AIM = Math.cos(THREE.MathUtils.degToRad(3));

type CityDistrict = { fd: number; path: string; center: THREE.Vector3; apothem: number };

function hexDistance(x: number, z: number) {
  return Math.max(Math.abs(x), Math.abs(x / 2 + z * HEX_APOTHEM), Math.abs(x / 2 - z * HEX_APOTHEM));
}

function hexCityPositions(count: number, spacing: number) {
  const positions = [new THREE.Vector3()];
  const directions = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
  for (let ring = 1; positions.length < count; ring++) {
    let column = -ring;
    let row = ring;
    for (const [dc, dr] of directions) {
      for (let step = 0; step < ring; step++) {
        if (positions.length === count) return positions;
        positions.push(new THREE.Vector3(spacing * (column + row / 2), 0, spacing * row * HEX_APOTHEM));
        column += dc;
        row += dr;
      }
    }
  }
  return positions;
}

export type Pick =
  | { kind: 'tower'; fi: number; addr: number; tower: Tower }
  | { kind: 'sat'; fi: number | null; name: string }
  | { kind: 'node'; fi: number; index: number }
  | { kind: 'op'; addr: number }
  | { kind: 'ring'; site: number; caller: number; callee: number };

function samePick(a: Pick, b: Pick | null) {
  if (!b) return false;
  switch (a.kind) {
    case 'tower': return b.kind === 'tower' && a.tower === b.tower;
    case 'node': return b.kind === 'node' && a.index === b.index && a.fi === b.fi;
    case 'op': return b.kind === 'op' && a.addr === b.addr;
    case 'sat': return b.kind === 'sat' && a.name === b.name && a.fi === b.fi;
    case 'ring': return b.kind === 'ring' && a.caller === b.caller && a.callee === b.callee && a.site === b.site;
  }
}

export type LookState = 'captured' | 'click' | 'none';

export interface WorldEvents {
  hover?: (p: Pick | null, screen: { x: number; y: number }) => void;
  click?: (p: Pick | null) => void;
  dbl?: (p: Pick | null) => void;
  caption?: (text: string, sub?: string) => void;
  enterTower?: (tower: Tower, quick?: boolean) => void;
  touchTower?: (tower: Tower) => void;
  xrStreet?: (tower: Tower) => void;
  xrCity?: () => void;
  previewTower?: (tower: Tower) => void;
  previewStrings?: (tower: Tower) => Promise<void>;
  roomExit?: (exit: RoomExit, quick?: boolean) => void;
  roomChanged?: (room: BlockRoom) => void;
  walkHint?: (tower: Tower | null, exit?: RoomExit) => void;
  /** walk's cursor: captured (crosshair), free and waiting for a click, or neither */
  look?: (state: LookState) => void;
  enterCity?: (city: { fd: number; path: string }) => boolean;
}

function fakeFunctions(n: number): Fn[] {
  const out: Fn[] = [];
  let addr = 0x1000;
  for (let i = 0; i < n; i++) {
    const size = Math.floor(Math.pow(Math.random(), 3) * 6000) + 16;
    out.push({ addr, name: `fcn.${addr.toString(16).padStart(8, '0')}`, size, nbbs: 1 + Math.floor(size / 40), cc: 1 + Math.floor(Math.pow(Math.random(), 2) * 40), ninstrs: size / 4, indeg: 0, outdeg: 0, nargs: 0, nlocals: 0, stack: 0, imp: false, min: addr, max: addr + size, sig: '' });
    addr += size + 16;
  }
  return out;
}

export class World {
  engine: Engine;
  rig: CameraRig;
  ev: WorldEvents = {};
  view: View = 'city';
  model: Model | null = null;
  city: City | null = null;
  arcs: CityArcs | null = null;
  halo: EntropyHalo | null = null;
  sats: ImportRing | null = null;
  strings: StringCloud | null = null;
  func: FuncView | null = null;
  room: BlockRoom | null = null;
  roomMap = false;
  constel: Constellation | null = null;
  focus: FocusLayer | null = null;
  info: InfoMsg | null = null;
  private cityGroup = new THREE.Group();
  private facadeStyle: LiveFacade;
  private cityDesign = DEFAULT_CITY;
  roomDesign = DEFAULT_ROOMS;
  private panelShaders = panelShaders;
  private nodeShaders = nodeShaders;
  private nearbyCities: { data: NearbyCity; city: City }[] = [];
  private cityDistricts: CityDistrict[] = [];
  private activeCityFd?: number;
  private enteredDistrict?: number;
  private cityNames: LabelField | null = null;
  private cityMarkers: THREE.InstancedMesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>[] = [];
  private scenery: LiveScenery;
  private props: LiveProps;
  private get ground() { return this.scenery.ground; }
  private get sky() { return this.scenery.sky; }
  private tunnel: THREE.Mesh;
  private raycaster = new THREE.Raycaster();
  private screenCenter = new THREE.Vector2();
  private pointer = new THREE.Vector2(9, 9);
  private pointerPx = { x: 0, y: 0 };
  private pointerDirty = false;
  private lookState: LookState = 'none';
  private hoverKey = '';
  hovered: Pick | null = null;
  private placeholder = true;
  private savedCityCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  transitioning = false;
  private touring = false;
  private grid = new Map<string, Tower[]>();
  private entrances: THREE.InstancedMesh | null = null;
  private doorNames: DoorNames | null = null;
  private previewedTower: Tower | null = null;
  private entranceVista: EntranceVista | null = null;
  private streetSightline: DoorSightline | null = null;
  private facade = new Map<Tower, FacadeStrings>();
  private requestedFacades = new Set<Tower>();
  private fetchingFacade = false;
  private inPltSuburbs = false;
  private beforeWalk: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  private mapReturn: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  private doorway: Tower | RoomExit | null = null;
  private roomCorridors = new Map<RoomExit, { route: WalkPassage; sightline: DoorSightline; throughStreet?: THREE.Plane[] }>();
  private passage: {
    route: WalkPassage;
    landing?: BlockRoom;
    move: (p: THREE.Vector3) => { floor: number; arrived?: boolean };
    finish: (arrived: boolean) => void;
    cancel: () => void;
  } | null = null;
  /** WebXR: pick along this ray instead of the mouse pointer */
  xrRay: THREE.Ray | null = null;
  /** the headset ray is on a UI surface (the wrist screen): pick nothing in the world */
  xrPickOff = false;
  /** world point of the last successful pick (WebXR laser length, tooltip anchor) */
  hitPoint: THREE.Vector3 | null = null;
  /** WebXR: the camera and eye-buffer height that the CFG text LOD is judged from */
  lod: { camera: THREE.PerspectiveCamera; viewH: number } | null = null;
  private fogRadius = 160;
  private fogOn = true;
  private lastXrSelect: { pick: Pick; t: number; hand: number; view: View } | null = null;
  private readonly lastXrDirection = new THREE.Vector3();

  constructor(engine: Engine) {
    this.engine = engine;
    const canvas = engine.renderer.domElement;
    const textures = new LiveTextures();
    this.facadeStyle = new LiveFacade(engine, textures, () => [...(this.city ? [this.city] : []), ...this.nearbyCities.map(({ city }) => city)]);
    engine.renderer.localClippingEnabled = true;
    engine.camera.layers.enable(NO_REFLECT_LAYER);
    this.rig = new CameraRig(engine, canvas);
    engine.rig = this.rig;
    this.rig.collide = (p) => this.collide(p);
    this.rig.walkCollision = (pos, from) => this.collideWalk(pos, from);
    this.rig.walkHeading = (eye, direction) => this.passage?.route?.heading(eye, direction);
    this.rig.corridorSpeed = () => this.passage?.route?.speedScale;
    const scene = engine.scene;
    this.scenery = new LiveScenery(engine, this.cityGroup);
    this.props = new LiveProps(engine, this.cityGroup, textures);
    scene.add(this.cityGroup);

    // warp tunnel, parented to the camera
    const tg = new THREE.CylinderGeometry(7, 7, 600, 64, 1, true);
    tg.rotateX(Math.PI / 2);
    const tm = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      uniforms: { ...globals, uOpacity: { value: 0 }, uSpeed: { value: 3 } },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uOpacity;
        uniform float uSpeed;
        varying vec2 vUv;
        float h(float x){ return fract(sin(x * 91.7) * 43758.5453); }
        void main() {
          float lane = floor(vUv.x * 160.0);
          float r = h(lane);
          float y = fract(vUv.y * (2.0 + r * 3.0) + uTime * uSpeed * (0.6 + r));
          float streak = smoothstep(0.0, 0.05, y) * smoothstep(0.35 + r * 0.4, 0.05, y) * step(0.55, r);
          vec3 c = mix(vec3(0.0, 0.9, 1.0), vec3(1.0, 0.15, 0.85), h(lane + 3.0));
          float edge = smoothstep(0.0, 0.2, vUv.y) * smoothstep(1.0, 0.6, vUv.y);
          gl_FragColor = vec4(c * 2.5, streak * uOpacity * edge);
        }`,
    });
    this.tunnel = new THREE.Mesh(tg, tm);
    this.tunnel.position.z = -250;
    this.tunnel.renderOrder = 100;
    this.tunnel.visible = false;
    engine.camera.add(this.tunnel);
    scene.add(engine.camera);

    this.buildCity(fakeFunctions(900), null);
    this.city!.rise();

    engine.add((dt, t) => {
      this.ground.update(dt, t);
      const room = this.view === 'interior' ? this.room : null;
      this.props.placeRoom(room?.block.addr, room?.group.position);
      globals.uTime.value = t;
      this.sky.update(engine.camera);
      this.streetSightline?.aim(engine.camera.position);
      if (this.view === 'interior') this.updateRoomCorridors(engine.camera.position);
      this.city?.update(dt);
      this.halo?.update(dt);
      if (this.view === 'function') this.func?.updateLod(this.lod?.camera ?? engine.camera, this.lod?.viewH);
      if (this.rig.mode === 'walk' && !this.rig.walkBlocked) {
        if (this.view === 'city' && !this.passage) {
          this.checkCityBorder();
          this.updateStreetVista(t);
          this.updateFacadeStrings(t);
          this.updateSuburbs();
        }
        const aimed = this.view === 'interior' ? this.aimedRoomExit() : undefined;
        if (this.passage) this.room?.animate(t);
        else this.room?.update(t, engine.camera.position, aimed);
        this.ev.walkHint?.(this.view === 'city' ? this.nearEntrance() : null, aimed);
      }
      const look: LookState = this.rig.mode !== 'orbit' && this.rig.locked ? 'captured' : this.rig.needsClick ? 'click' : 'none';
      if (look !== this.lookState) {
        this.lookState = look;
        this.ev.look?.(look);
      }
      // with a captured cursor (on foot or in drone) the crosshair picks
      if (look === 'captured') {
        this.pointer.set(0, 0);
        this.pointerPx = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        this.pointerDirty = true;
      }
      if (this.pointerDirty && !this.transitioning) {
        this.pointerDirty = false;
        this.updateHover();
      }
      this.engine.bloom.intensity = this.rig.mode === 'walk' || this.roomMap ? 0.28 + audio.level() * 0.11 : 1.25 + audio.level() * 0.8;
    });

    canvas.addEventListener('pointermove', (e) => {
      if (this.lookState === 'captured') return; // the crosshair stays the pointer
      this.pointer.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
      this.pointerPx = { x: e.clientX, y: e.clientY };
      this.pointerDirty = true;
    });
    canvas.addEventListener('pointerleave', () => {
      this.pointer.set(9, 9);
      this.pointerDirty = true;
    });
    let downAt = { x: 0, y: 0, b: 0, locked: false };
    canvas.addEventListener('pointerdown', (e) => {
      downAt = { x: e.clientX, y: e.clientY, b: e.button, locked: this.rig.locked };
      if (this.touring) this.stopTour();
    });
    // the first click of a double-click starts a camera flight, so the second click may
    // land on something else: a double-click acts on whatever the first click hit
    let lastClick: { pick: Pick | null; t: number } = { pick: null, t: 0 };
    canvas.addEventListener('click', (e) => {
      if (downAt.b !== 0 || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return;
      if (this.transitioning || this.placeholder) return;
      if (this.rig.mode === 'walk') {
        if (!this.rig.locked) this.rig.lock();
        return;
      }
      // drone: a click with a free cursor only captures it; once captured, it picks at the crosshair
      if (this.rig.mode === 'drone' && !downAt.locked) {
        if (!this.rig.locked) this.rig.lock();
        return;
      }
      const pick = this.pickNow();
      if (e.detail === 1) lastClick = { pick, t: performance.now() };
      if (e.detail === 1) this.ev.click?.(pick);
    });
    canvas.addEventListener('dblclick', () => {
      if (this.transitioning || this.placeholder || this.rig.mode === 'walk') return;
      const recent = performance.now() - lastClick.t < 700 && lastClick.pick;
      this.ev.dbl?.(recent ? lastClick.pick : this.pickNow());
    });

    this.setFog(160);
    engine.camera.position.set(0, 420, 900);
    engine.controls.target.set(0, 20, 0);
    engine.start();
  }

  // ------------------------------------------------------------ environment
  private setFog(radius: number) {
    this.fogRadius = radius;
    const d = this.fogOn && !this.roomMap ? 0.9 / (radius * 2.2 + 380) : 0;
    globals.uFogDensity.value = d;
    (this.engine.scene.fog as THREE.FogExp2).density = d;
    this.ground.mesh.material.uniforms.uFogDensity.value = d;
  }

  /** WebXR passthrough has no fog: it would tint the room. */
  setFogOn(on: boolean) {
    this.fogOn = on;
    this.setFog(this.fogRadius);
  }

  /** WebXR passthrough: drop the sky, ground and background so the room shows through. */
  setPassthrough(on: boolean) {
    this.sky.mesh.visible = !on;
    this.ground.mesh.visible = !on && (this.view === 'city' || !!this.streetSightline);
    this.engine.scene.background = on ? null : new THREE.Color(0x05020c);
    this.passthrough = on;
  }
  private passthrough = false;

  private setMood(view: View) {
    const city = view === 'city';
    const fogCol = city ? new THREE.Color(0x12052a) : view === 'function' || view === 'interior'
      ? new THREE.Color(0x020814) : new THREE.Color(0x07031a);
    gsap.to(globals.uFogColor.value, { r: fogCol.r, g: fogCol.g, b: fogCol.b, duration: 1 });
    this.sky.material.uniforms.uIntensity.value = city ? 1 : view === 'function' ? 0.28 : 0.5;
    this.ground.mesh.material.uniforms.uFogColor.value = globals.uFogColor.value;
    audio.setMood(city ? 'city' : 'function');
  }

  private buildCity(functions: Fn[], entry: number | null) {
    this.setStreetSightline(null);
    this.clearFacadeStrings();
    this.clearEntranceVista();
    if (this.doorNames) {
      this.cityGroup.remove(this.doorNames.group);
      this.doorNames.dispose();
      this.doorNames = null;
    }
    if (this.city) {
      this.cityGroup.remove(this.city.group);
      this.city.dispose();
    }
    this.city = new City(functions, entry, true, this.facadeStyle.appearance, this.cityDesign);
    this.cityGroup.add(this.city.group);
    this.ground.setCityRadius(this.city.radius);
    if (this.entrances) {
      this.cityGroup.remove(this.entrances);
      this.entrances.geometry.dispose();
      (this.entrances.material as THREE.Material).dispose();
      this.entrances.dispose();
    }
    const rim = doorFrameGeometry(STREET_ARCH);
    const sill = new THREE.BoxGeometry(STREET_ARCH.halfWidth * 2 + 0.12, 0.035, 0.45).translate(0, 0.015, 0.18);
    const flatSill = sill.toNonIndexed();
    const entrance = mergeGeometries([rim, flatSill]);
    rim.dispose();
    sill.dispose();
    flatSill.dispose();
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0x8be8ff).multiplyScalar(0.82) });
    this.entrances = new THREE.InstancedMesh(entrance, mat, this.city.towers.length);
    this.entrances.name = 'Street arches';
    this.entrances.visible = false;
    this.cityGroup.add(this.entrances);
    this.updateStreetGeometry();
  }

  private updateStreetGeometry() {
    const city = this.city;
    const entrances = this.entrances;
    if (!city || !entrances) return;
    this.grid.clear();
    const matrix = new THREE.Matrix4();
    for (const [i, tower] of city.towers.entries()) {
      const key = this.streetCell(tower.pos);
      const cell = this.grid.get(key);
      if (cell) cell.push(tower);
      else this.grid.set(key, [tower]);
      const z = tower.pos.z + tower.width / 2 + 0.055;
      entrances.setMatrixAt(i, matrix.makeTranslation(tower.pos.x, 0, z));
    }
    entrances.instanceMatrix.needsUpdate = true;
    entrances.computeBoundingSphere();
  }

  private streetCell(p: THREE.Vector3) {
    const spacing = this.city?.spacing ?? CELL;
    return `${Math.round(p.x / spacing)},${Math.round(p.z / spacing)}`;
  }

  private setStreetLayout(walking: boolean, updateDistricts = true) {
    const city = this.city;
    if (!city?.setSpacing(walking ? WALK_CELL : CELL)) return;
    this.refreshStreetLayout(city, updateDistricts);
  }

  private refreshStreetLayout(city: City, updateDistricts = true) {
    this.clearFacadeStrings();
    this.clearEntranceVista();
    this.updateStreetGeometry();
    this.ground.setCityRadius(city.radius);
    this.setFog(city.radius);
    const haloRadius = city.footprintRadius + HALO_GAP;
    if (this.halo) {
      const s = haloRadius / this.halo.radius;
      this.halo.group.scale.set(s, 1, s);
    }
    if (this.sats) {
      const s = (haloRadius + IMPORT_GAP) / this.sats.radius;
      this.sats.group.scale.set(s, 1, s);
    }
    this.arcs?.setLayoutScale(city.baseSpacing / CELL, this.sats?.group.scale.x ?? 1);
    if (this.focus) {
      const { fi, depth } = this.focus;
      this.clearFocus(false);
      this.setFocus(fi, depth);
    }
    if (updateDistricts && this.nearbyCities.length) this.layoutDistricts();
  }

  private nearbyTowers(p: THREE.Vector3, reach = 1) {
    const spacing = this.city?.spacing ?? CELL;
    const cx = Math.round(p.x / spacing);
    const cz = Math.round(p.z / spacing);
    const towers: Tower[] = [];
    for (let dx = -reach; dx <= reach; dx++)
      for (let dz = -reach; dz <= reach; dz++)
        towers.push(...(this.grid.get(`${cx + dx},${cz + dz}`) ?? []));
    return towers;
  }

  nearEntrance() {
    const eye = this.engine.camera.position;
    return this.nearbyTowers(eye).find((tower) => {
      const dz = eye.z - tower.pos.z - tower.width / 2;
      return dz >= 0 && dz < 1.6 && Math.abs(eye.x - tower.pos.x) < 0.83;
    }) ?? null;
  }

  private clearFacadeStrings() {
    for (const tower of this.facade.keys()) this.removeFacade(tower);
    this.requestedFacades.clear();
  }

  private clearEntranceVista() {
    const active = this.entranceVista;
    if (active) {
      this.clearRoomCorridors();
      active.room.group.removeFromParent();
      active.dispose();
      this.entranceVista = null;
    }
    this.previewedTower = null;
    this.city?.setOpenDoor(null);
  }

  private updateStreetVista(t: number) {
    if (this.rig.streetProgress !== null) return;
    const eye = this.engine.camera.position;
    if (eye.y > 5) return;
    let nearest: Tower | null = null;
    let best = 7;
    for (const tower of this.nearbyTowers(eye)) {
      const z = eye.z - tower.pos.z - tower.width / 2;
      const x = Math.abs(eye.x - tower.pos.x);
      if (z < -1e-5 || x > 3.5) continue;
      const distance = Math.hypot(z, x);
      if (distance < best) {
        nearest = tower;
        best = distance;
      }
    }
    if (nearest !== this.previewedTower) {
      this.clearEntranceVista();
      this.previewedTower = nearest;
      if (nearest) this.ev.previewTower?.(nearest);
    }
    if (this.entranceVista) {
      this.entranceVista.update(eye, t);
      this.updateRoomCorridors(eye);
    }
  }

  showEntranceVista(tower: Tower, plan: InteriorPlan, model: Model, readSummary: (addr: number) => Promise<string>) {
    if (tower !== this.previewedTower || this.entranceVista || this.view !== 'city' || this.rig.mode !== 'walk') return false;
    const room = new BlockRoom(plan, plan.entry, model, '', null, readSummary, this.roomDesign);
    this.clipEntrance(tower, room);
    return room;
  }

  private clipEntrance(tower: Tower, room: BlockRoom) {
    this.clearEntranceVista();
    this.previewedTower = tower;
    const vista = new EntranceVista(room);
    this.entranceVista = vista;
    // This is the live room, including its exits. Crossing the arch only changes clipping.
    if (!room.group.parent) {
      this.engine.scene.add(room.group);
      this.addRoomCorridors(room);
    }
    for (const corridor of this.roomCorridors.values()) {
      corridor.throughStreet = corridor.sightline.planes.concat(vista.sightline.planes);
    }
    vista.update(this.engine.camera.position, this.engine.time);
    this.updateRoomCorridors(this.engine.camera.position);
    this.city?.setOpenDoor(tower);
  }

  entranceRoom(plan: InteriorPlan) {
    const room = this.entranceVista?.room;
    return room?.plan === plan ? room : null;
  }

  updateEntranceSummary(tower: Tower, summary: string) {
    if (tower === this.previewedTower) this.entranceVista?.setSummary(summary);
  }

  updateEntranceStrings(tower: Tower, strings: string[]) {
    if (this.view !== 'city' || this.rig.mode !== 'walk' || !this.requestedFacades.has(tower) || !strings.length || this.facade.has(tower)) return;
    const text = new FacadeStrings(tower, strings);
    this.facade.set(tower, text);
    this.cityGroup.add(text.group);
    text.update(this.engine.time);
  }

  private removeFacade(tower: Tower) {
    const text = this.facade.get(tower);
    if (!text) return;
    this.facade.delete(tower);
    this.cityGroup.remove(text.group);
    text.dispose();
  }

  private updateFacadeStrings(t: number) {
    const eye = this.engine.camera.position;
    if (this.rig.flying || eye.y > 5) return;
    const nearby = new Set(this.nearbyTowers(eye, 2));
    for (const tower of this.requestedFacades) {
      if (nearby.has(tower)) continue;
      this.requestedFacades.delete(tower);
      this.removeFacade(tower);
    }
    for (const text of this.facade.values()) text.update(t);
    if (this.fetchingFacade) return;
    let nearest: Tower | undefined;
    let best = Infinity;
    for (const tower of nearby) {
      if (this.requestedFacades.has(tower)) continue;
      const d = tower.pos.distanceToSquared(eye);
      if (d < best) { nearest = tower; best = d; }
    }
    if (!nearest || !this.ev.previewStrings) return;
    this.requestedFacades.add(nearest);
    this.fetchingFacade = true;
    void this.ev.previewStrings(nearest).finally(() => { this.fetchingFacade = false; });
  }

  private updateSuburbs() {
    if (this.rig.flying || !this.sats?.sats.length) return;
    const eye = this.engine.camera.position;
    const distance = Math.abs(Math.hypot(eye.x, eye.z) - this.sats.radius * this.sats.group.scale.x);
    const inside = distance < (this.inPltSuburbs ? 10 : 7);
    if (inside && !this.inPltSuburbs) this.ev.caption?.('ENTERING THE PLT SUBURBS', 'Import relays · Procedure Linkage Table');
    this.inPltSuburbs = inside;
  }

  private collideWalk(pos: THREE.Vector3, from: THREE.Vector3) {
    if (this.passage) {
      const result = this.passage.move(pos);
      this.rig.walkFloor = result.floor;
      if (result.arrived !== undefined) {
        this.rig.walkBlocked = true;
        this.passage.finish(result.arrived);
      }
      return;
    }
    let doorway: Tower | RoomExit | null = null;
    if (this.view === 'interior') doorway = this.room?.collide(pos, from) ?? null;
    if (this.view === 'city') {
      for (const tower of this.nearbyTowers(pos)) {
        const x = tower.pos.x;
        const z = tower.pos.z;
        const boundary = tower.width / 2 + WALK_RADIUS;
        const face = z + tower.width / 2;
        const advance = from.z - pos.z;
        if (from.z >= face - 1e-5 && pos.z < z + boundary + 0.75 && Math.abs(from.x - x) < boundary) {
          const width = archHalfWidthAt(pos.y, STREET_ARCH.halfWidth, STREET_ARCH.height);
          const straddling = from.z < z + boundary - 1e-5 && Math.abs(from.x - x) < STREET_ARCH.halfWidth;
          const guide = guideOpening(pos.x - x, advance, width, WALK_RADIUS, straddling);
          pos.x = x + guide.across;
          if (guide.clear) {
            if (advance > 0 && pos.z <= face) {
              pos.z = face;
              doorway = tower;
            }
            continue;
          }
        }
        if (Math.abs(pos.x - x) >= boundary || Math.abs(pos.z - z) >= boundary) continue;
        // Resolve against the side the player came from, so diagonal movement slides along it.
        if (Math.abs(from.x - x) >= boundary - 0.0001) pos.x = x + Math.sign(from.x - x) * boundary;
        else if (Math.abs(from.z - z) >= boundary - 0.0001) pos.z = z + Math.sign(from.z - z) * boundary;
        else if (Math.abs(pos.x - x) > Math.abs(pos.z - z)) pos.x = x + Math.sign(pos.x - x || 1) * boundary;
        else pos.z = z + Math.sign(pos.z - z || 1) * boundary;
      }
      // Keep the entry latched until the player steps away or explicitly retries with E.
      if (!doorway && this.doorway && 'fnIndex' in this.doorway && this.nearEntrance() === this.doorway) return;
    }
    if (doorway && this.doorway !== doorway) {
      this.doorway = doorway;
      if ('fnIndex' in doorway) this.ev.enterTower?.(doorway);
      else this.ev.roomExit?.(doorway);
    } else this.doorway = doorway;
  }

  private streetFrame(tower: Tower) {
    const face = tower.pos.clone().add(new THREE.Vector3(0, EYE_HEIGHT, tower.width / 2));
    const spacing = this.city?.spacing ?? CELL;
    const behind = this.nearbyTowers(tower.pos).find((t) => t.pos.x === tower.pos.x && t.pos.z > tower.pos.z && t.pos.z - tower.pos.z < spacing + 0.001);
    const gap = behind ? behind.pos.z - tower.pos.z - (tower.width + behind.width) / 2 : Infinity;
    const distance = Math.min(STREET_START_DISTANCE, gap - WALK_RADIUS - 0.08);
    return { pos: face.clone().add(new THREE.Vector3(0, 0, distance)), target: face };
  }

  private async approachStreet(pos: THREE.Vector3, target: THREE.Vector3, spacing: number) {
    const start = this.engine.camera.position.clone();
    const city = this.city!;
    const sample = streetPath(start, pos, city.towers, spacing);
    const duration = THREE.MathUtils.clamp(0.65 + Math.log1p(start.distanceTo(pos)) * 0.38, 0.75, 3.8);
    const scale = city.material.uniforms.uStreetSpacing;
    scale.value = spacing;
    if (this.entrances) this.entrances.visible = false;
    if (this.doorNames) this.doorNames.group.visible = false;
    await this.rig.flyTo(pos, target, duration, 'none', (t, eye) => {
      scale.value = sample(t, eye);
    });
    if (this.rig.streetProgress !== null) return;
    scale.value = 1;
    if (this.view === 'city' && this.rig.mode === 'walk') {
      this.showStreetLevel();
      this.updateStreetVista(this.engine.time);
    }
  }

  startStreet(tower: Tower, approach = false, preservePosition = false) {
    this.stopTour();
    if (this.rig.mode !== 'walk') this.beforeWalk = this.view === 'city' ? this.cameraFrame() : this.savedCityCam;
    if (this.view !== 'city') this.showOnly('city');
    const spacing = (this.city?.baseSpacing ?? WALK_CELL) / WALK_CELL;
    this.doorway = null;
    this.setStreetLayout(true);
    this.rig.walkFloor = EYE_HEIGHT;
    this.rig.zeroGravity = false;
    this.rig.setMode('walk');
    this.showStreetLevel();
    this.ev.caption?.('');
    const frame = this.streetFrame(tower);
    if (approach) return this.approachStreet(frame.pos, frame.target, spacing);
    if (!preservePosition) this.rig.place(frame.pos, frame.target);
    this.updateStreetVista(this.engine.time);
  }

  private showStreetLevel() {
    this.engine.setReadingView(true);
    this.engine.bloom.intensity = 0.28;
    this.city?.setStreetLevel(true);
    this.sky.material.uniforms.uIntensity.value = 0.52;
    if (this.entrances) this.entrances.visible = true;
    if (!this.doorNames && this.city) {
      this.doorNames = new DoorNames(this.city);
      this.cityGroup.add(this.doorNames.group);
    }
    if (this.doorNames) this.doorNames.group.visible = true;
  }

  stopWalking(restore = false) {
    const before = this.beforeWalk ?? this.savedCityCam;
    const wasWalking = this.rig.mode === 'walk';
    this.beforeWalk = null;
    this.inPltSuburbs = false;
    if (this.rig.mode === 'walk') this.rig.setMode('orbit');
    if (!this.roomMap && !this.room) this.engine.setReadingView(false);
    this.city?.setStreetLevel(false);
    if (this.view === 'city') this.sky.material.uniforms.uIntensity.value = 1;
    if (this.entrances) this.entrances.visible = false;
    if (this.doorNames) this.doorNames.group.visible = false;
    this.clearFacadeStrings();
    this.clearEntranceVista();
    this.setStreetLayout(false);
    if (restore && before) this.rig.place(before.pos, before.target);
    else if (wasWalking && this.view === 'city') {
      const { pos, target } = this.cameraFrame();
      const scale = new THREE.Vector3(CELL / WALK_CELL, 1, CELL / WALK_CELL);
      this.rig.place(pos.multiply(scale), target.multiply(scale));
    }
  }

  aimedRoomExit() {
    const camera = this.engine.camera;
    return this.room?.aimExit(camera.position, camera.getWorldDirection(new THREE.Vector3()));
  }

  aimedRoomCall() {
    if (!this.room?.calls.length || this.roomMap || this.passage || this.transitioning) return;
    this.raycaster.setFromCamera(this.screenCenter, this.engine.camera);
    return this.room.aimCall(this.raycaster);
  }

  /** Drone collision: stay above ground, slide off buildings. */
  private collide(p: THREE.Vector3, floor = 1.5, clearance = 0.9) {
    if (this.view !== 'city' || !this.city) return; // the core / constellation float in open space
    p.y = Math.max(p.y, floor);
    for (const t of this.nearbyTowers(p)) {
      const m = t.width / 2 + clearance;
      const ox = p.x - t.pos.x;
      const oz = p.z - t.pos.z;
      if (Math.abs(ox) < m && Math.abs(oz) < m && p.y < t.height + clearance) {
        const px = m - Math.abs(ox);
        const pz = m - Math.abs(oz);
        const py = t.height + clearance - p.y;
        if (py < px && py < pz) p.y = t.height + clearance;
        else if (px < pz) p.x = t.pos.x + Math.sign(ox || 1) * m;
        else p.z = t.pos.z + Math.sign(oz || 1) * m;
      }
    }
  }

  // ------------------------------------------------------------ data
  loadInfo(info: InfoMsg, animate = true) {
    if (animate || this.info?.hash !== info.hash || this.info.path !== info.path) audio.seed(info.hash || `${info.path}:${info.size}`);
    this.info = info;
    if (animate) this.engine.glitch(0.5, 0.6);
  }

  async prepareLive(entries: ReadonlyMap<string, unknown>, signal: AbortSignal): Promise<PreparedWorld> {
    const staged: PreparedWorld[] = [];
    const props = new Map<string, unknown>();
    const discard = () => { for (const change of staged) change.discard(); };
    try {
      for (const [id, value] of entries) {
        signal.throwIfAborted();
        if (id === 'facade') staged.push(await this.facadeStyle.prepare(value, signal));
        else if (id === 'city') {
          const change = await this.prepareCityDesign(value, signal);
          if (change) staged.push(change);
        } else if (id === 'rooms') {
          const change = this.prepareRoomDesign(value);
          if (change) staged.push(change);
        } else if (id === 'control-flow' || id === 'constellation') {
          const change = await this.prepareGraphDesign(id, value, signal);
          if (change) staged.push(change);
        } else if (['sky', 'ground', 'motes', 'rain'].includes(id)) {
          const change = await this.scenery.prepare(id, value, signal);
          if (change) staged.push(change);
        } else props.set(id, value);
      }
      if (props.size) staged.push(await this.props.prepare(props, signal));
    } catch (error) {
      discard();
      throw error;
    }
    return {
      valid: () => staged.every(change => change.valid?.() !== false),
      ready: () => staged.every(change => change.ready?.() !== false),
      commit() {
        for (const [index, change] of staged.entries()) {
          try { change.commit(); }
          catch (error) {
            for (const remaining of staged.slice(index + 1)) remaining.discard();
            throw error;
          }
        }
      },
      discard,
    };
  }

  private async prepareGraphDesign(id: 'control-flow' | 'constellation', value: unknown, signal: AbortSignal): Promise<PreparedWorld | undefined> {
    const panels = id === 'control-flow';
    const shaders = readShaders(value ?? (panels ? panelShaders : nodeShaders));
    if (equalShaders(shaders, panels ? this.panelShaders : this.nodeShaders)) return;
    const { func, constel } = this;
    await validateGraphShader(this.engine, shaders, !panels, signal);
    if (panels ? this.func !== func : this.constel !== constel) {
      return { valid: () => false, commit() {}, discard() {} };
    }
    const update = panels ? func?.stagePanelShaders(shaders) : constel?.stageNodeShaders(shaders);
    return {
      valid: () => panels ? this.func === func : this.constel === constel,
      discard() { update?.discard(); },
      commit: () => {
        if (panels) this.panelShaders = shaders;
        else this.nodeShaders = shaders;
        update?.commit();
      },
    };
  }

  private prepareRoomDesign(value: unknown): PreparedWorld | undefined {
    const design = (value === null ? DEFAULT_ROOMS : value) as RoomRecipe;
    const color = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffffff;
    if (!design || ![design.wall, design.floor, design.ceiling, design.trim, design.grid].every(color) || !(
      [design.halfWidth, design.height, design.corridorWidth, design.corridorHeight].every(Number.isFinite) &&
      design.halfWidth >= 4 && design.halfWidth <= 20 && design.height >= 4.2 && design.height <= 5.8 &&
      design.corridorWidth >= 1.4 && design.corridorWidth <= 4 && design.corridorHeight >= 2.4 && design.corridorHeight <= 4
    )) throw new Error('Invalid room or corridor dimensions or colors');
    const before = this.roomDesign;
    if ((Object.keys(DEFAULT_ROOMS) as (keyof RoomRecipe)[]).every(key => design[key] === before[key])) return;
    const old = this.room;
    const next = old?.redesign(design);
    return {
      valid: () => this.room === old,
      ready: () => !this.transitioning && !this.rig.flying && !this.passage && !this.rig.walkBlocked,
      discard() { next?.dispose(); },
      commit: () => {
        this.roomDesign = design;
        this.clearEntranceVista();
        if (!old || !next) return;
        next.takeState(old);
        this.room = next;
        this.doorway = null;
        this.clearRoomCorridors();
        this.addRoomCorridors(next);
        this.engine.scene.add(next.group);
        old.group.removeFromParent();
        old.dispose();
        if (this.view === 'interior') {
          const eye = this.engine.camera.position;
          const safe = eye.clone();
          next.collide(safe);
          if (safe.distanceToSquared(eye) > 0) this.rig.translate(safe.sub(eye));
        }
        this.ev.roomChanged?.(next);
      },
    };
  }

  private async prepareCityDesign(value: unknown, signal: AbortSignal): Promise<PreparedWorld | undefined> {
    const design = (value === null ? DEFAULT_CITY : value) as CityRecipe;
    if (!design || !['hilbert', 'rows'].includes(design.layout) || !(
      design.spacing >= 0.65 && design.spacing <= 3 && design.height >= 0.5 && design.height <= 3 &&
      design.width >= 0.5 && design.width <= 3 && design.taper >= 0.25 && design.taper <= 1 &&
      [design.spacing, design.height, design.width, design.taper].every(Number.isFinite)
    )) throw new Error('Invalid city spacing, building dimensions, taper or layout');
    if (design.towers !== undefined) {
      const scale = (value: number | undefined) => value === undefined || Number.isFinite(value) && value >= 0.5 && value <= 3;
      if (!design.towers || typeof design.towers !== 'object' || Array.isArray(design.towers) ||
        Object.keys(design.towers).length > 20_000 || Object.values(design.towers).some(tower =>
          !tower || typeof tower !== 'object' || Array.isArray(tower) || !scale(tower.width) || !scale(tower.height))) {
        throw new Error('Invalid tower scales. Use function names or hexadecimal addresses and scales between 0.5 and 3.');
      }
    }
    const { city, arcs, model, sats } = this;
    const neighbors = this.nearbyCities;
    const before = this.cityDesign;
    const anchorsChanged = !sameCityLayout(design, before);
    if (!anchorsChanged && design.taper === before.taper) return;
    const current = city?.prepareDesign(design);
    const districts = neighbors.map(({ city }) => city.prepareDesign(design));
    const discard = () => { current?.discard(); for (const district of districts) district.discard(); };
    const satellite = (fi: number) => sats?.sats[sats.satOfFn(fi)]?.pos ?? null;
    let updateArcs: (() => void) | undefined;
    try {
      if (current && arcs && model && anchorsChanged) updateArcs = await arcs.prepareLayout({
        site: (fi, addr) => current.position(fi, model.frac(fi, addr)) ?? satellite(fi),
        entry: fi => current.position(fi) ?? satellite(fi),
      }, signal);
    } catch (error) { discard(); throw error; }
    return {
      valid: () => this.city === city && this.nearbyCities === neighbors && this.arcs === arcs,
      ready: () => !this.transitioning && !this.rig.flying && !this.passage && !this.rig.walkBlocked,
      discard,
      commit: () => {
        const eye = this.engine.camera.position;
        const street = this.view === 'city' && this.rig.mode === 'walk';
        let tower: Tower | undefined;
        if (street) {
          let best = Infinity;
          for (const candidate of this.nearbyTowers(eye)) {
            const distance = candidate.pos.distanceToSquared(eye);
            if (distance < best) { best = distance; tower = candidate; }
          }
        }
        const room = this.room;
        const anchor = room?.group.position.clone() ?? tower?.pos.clone();
        current?.commit();
        for (const district of districts) district.commit();
        this.cityDesign = design;
        if (!city || !anchorsChanged) return;
        updateArcs?.();
        this.doorNames?.reposition(city);
        this.refreshStreetLayout(city);
        if (street) this.showStreetLevel();
        this.hovered = null;
        this.pointerDirty = true;
        this.doorway = null;
        if (room && anchor) {
          const position = room.plan.position(room.block.addr);
          const delta = position.clone().sub(anchor);
          room.group.position.copy(position);
          this.clearRoomCorridors();
          this.addRoomCorridors(room);
          if (this.streetSightline) this.setStreetSightline(this.entryStreetSightline());
          this.rig.walkFloor = room.floorY + EYE_HEIGHT;
          if (this.mapReturn) { this.mapReturn.pos.add(delta); this.mapReturn.target.add(delta); }
          if (this.view === 'interior' && delta.lengthSq() > 0) this.rig.translate(delta);
          return;
        }
        if (this.view !== 'city') return;
        const position = eye.clone();
        if (tower && anchor) position.add(tower.pos.clone().sub(anchor));
        if (street) this.collideWalk(position, position);
        else if (this.rig.mode === 'drone') this.collide(position);
        const delta = position.sub(eye);
        if (delta.lengthSq() > 0) this.rig.translate(delta);
      },
    };
  }

  loadModel(model: Model | null, animate = true, keepWalking = false) {
    this.stopTour();
    this.clearRoom();
    if (!keepWalking) {
      this.stopWalking();
      this.rig.walkBlocked = false;
    }
    this.doorway = null;
    this.model = model;
    this.clearXrSelection();
    this.placeholder = !model;
    this.hovered = null;
    this.hoverKey = '';
    this.pointerDirty = true;
    this.clearFocus();
    if (this.constel) {
      this.engine.scene.remove(this.constel.group);
      this.constel.dispose();
      this.constel = null;
    }
    if (this.func) {
      this.engine.scene.remove(this.func.group);
      this.func.dispose();
      this.func = null;
    }
    for (const o of [this.halo?.group, this.strings?.labels.mesh, this.sats?.group, this.arcs?.mesh]) if (o) this.cityGroup.remove(o);
    this.halo?.dispose();
    this.strings?.dispose();
    this.sats?.dispose();
    this.arcs?.dispose();
    if (!model) {
      this.info = null;
      this.halo = this.strings = this.sats = this.arcs = null;
      this.rig.stop();
      this.buildCity(fakeFunctions(900), null);
      this.city!.rise();
      this.setFog(160);
      return;
    }
    const entryAddr = this.info?.entries?.[0]?.vaddr ?? null;
    const r = City.radiusFor(model.fns, 60, this.cityDesign);
    const footprint = City.radiusFor(model.fns, 0, this.cityDesign);
    this.setFog(r);
    if (this.info) {
      this.halo = new EntropyHalo(this.info.entropy, this.info.sections ?? [], footprint);
      this.cityGroup.add(this.halo.group);
      this.halo.reveal();
      this.strings = new StringCloud(this.info.strings ?? [], r, 260);
      this.cityGroup.add(this.strings.labels.mesh);
    }
    this.sats = new ImportRing(this.info?.imports ?? [], model.fns, this.halo?.radius ?? footprint + HALO_GAP);
    this.cityGroup.add(this.sats.group);
    this.buildCity(model.fns, entryAddr);
    const city = this.city!;
    this.arcs = new CityArcs(model, {
      site: (fi, addr) => {
        const t = city.towerOfFn(fi);
        return t ? city.floor(t, model.frac(fi, addr)) : (this.sats?.posOfFn(fi)?.clone() ?? null);
      },
      entry: (fi) => {
        const t = city.towerOfFn(fi);
        return t ? new THREE.Vector3(t.pos.x, t.height, t.pos.z) : (this.sats?.posOfFn(fi)?.clone() ?? null);
      },
      color: (fi) => city.towerOfFn(fi)?.color ?? new THREE.Color(0xffd23a),
    });
    this.arcs.material.uniforms.uReveal.value = animate ? 0 : 1;
    if (animate) gsap.to(this.arcs.material.uniforms.uReveal, { value: 1, duration: 4, delay: 1.5, ease: 'power1.in' });
    this.cityGroup.add(this.arcs.mesh);
    city.rise(animate);
    if (keepWalking) {
      this.setStreetLayout(true, false);
      this.showStreetLevel();
    }
    if (!animate) return;
    this.ground.pulse();
    this.engine.flash(0.35, 0.8);
    this.engine.glitch(0.8, 0.7);
    audio.impact();
    const R = city.radius;
    this.flyTo(new THREE.Vector3(R * 1.25, R * 0.6 + 45, R * 1.7), new THREE.Vector3(0, 12, 0), 4.5);
  }

  clearNearbyCities() {
    this.updateNeighbors([]);
    this.clearDistrictMarkers();
    this.cityDistricts = [];
    this.activeCityFd = undefined;
    this.enteredDistrict = undefined;
  }

  private clearDistrictMarkers() {
    for (const marker of this.cityMarkers) {
      this.cityGroup.remove(marker);
      marker.geometry.dispose();
      marker.material.dispose();
      marker.dispose();
    }
    this.cityMarkers = [];
    if (this.cityNames) {
      this.cityGroup.remove(this.cityNames.mesh);
      this.cityNames.dispose();
      this.cityNames = null;
    }
  }

  private updateNeighbors(neighbors: NearbyCity[]) {
    const old = new Map(this.nearbyCities.map(neighbor => [neighbor.data.fd, neighbor]));
    this.nearbyCities = neighbors.map(data => {
      const previous = old.get(data.fd);
      const functions = previous?.data.functions;
      if (previous?.data.path === data.path && functions?.length === data.functions.length && functions.every((fn, i) => {
        const next = data.functions[i];
        return fn.addr === next.addr && fn.name === next.name && fn.size === next.size && fn.nbbs === next.nbbs && fn.cc === next.cc;
      })) {
        old.delete(data.fd);
        return { data, city: previous.city };
      }
      const city = new City(data.functions, null, false, this.facadeStyle.appearance, this.cityDesign);
      city.rise(false);
      this.cityGroup.add(city.group);
      return { data, city };
    });
    for (const { city } of old.values()) {
      this.cityGroup.remove(city.group);
      city.dispose();
    }
  }

  showNearbyCities(neighbors: NearbyCity[], fd: number, options: { focus?: boolean; crossing?: boolean } = {}) {
    const oldTarget = this.cityDistricts.find(city => city.fd === fd);
    const oldFd = this.activeCityFd;
    this.activeCityFd = fd;
    this.updateNeighbors(neighbors);
    this.layoutDistricts();
    if (!this.city) return;
    if (this.rig.mode === 'walk') {
      if (options.crossing && oldTarget) {
        const eye = this.engine.camera.position;
        const local = eye.clone().sub(oldTarget.center);
        const apothem = this.cityDistricts.find(city => city.fd === fd)?.apothem ?? oldTarget.apothem;
        const scale = apothem / oldTarget.apothem;
        local.x *= scale;
        local.z *= scale;
        this.rig.translate(local.sub(eye));
        this.updateSuburbs();
      } else if (options.focus) {
        const entry = this.info?.entries?.[0]?.vaddr;
        const tower = (entry === undefined ? null : this.city.towerAt(entry)) ?? this.city.towers[0];
        if (tower) void this.startStreet(tower, true);
      }
      if (options.focus || options.crossing) this.beforeWalk = this.nearbyCityFrame();
    } else if (options.focus && neighbors.length) {
      // The active city is the origin. Translate the old view before framing the new selection.
      if (oldFd !== fd && oldTarget) this.rig.translate(oldTarget.center.clone().negate());
      const { pos, target } = this.nearbyCityFrame();
      const focus = target.clone().setY(0).multiplyScalar(-0.2);
      void this.flyTo(pos.add(focus), target.add(focus), 0.38, 'power2.out');
    }
  }

  private layoutDistricts() {
    this.clearDistrictMarkers();
    this.cityDistricts = [];
    const active = this.city;
    if (!active || this.activeCityFd === undefined || !this.nearbyCities.length) return;
    const fd = this.activeCityFd;
    const cities = [
      { fd, path: this.info?.path ?? '', city: active, mapSizes: this.info?.sections.map(section => section.vsize || section.size) ?? [] },
      ...this.nearbyCities.map(({ data, city }) => ({ ...data, city })),
    ].sort((a, b) => a.fd - b.fd);
    for (const { city } of this.nearbyCities) city.setSpacing(active.baseSpacing);
    const radii = cities.map(({ city }) => city.radius).sort((a, b) => b - a);
    const hexes = hexCityPositions(cities.length, radii[0] + radii[1] + 30);
    const center = hexes[cities.findIndex(city => city.fd === fd)];
    const rings = new THREE.InstancedMesh(new THREE.RingGeometry(0.975, 1, 6).rotateX(-Math.PI / 2).rotateY(Math.PI / 6),
      new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), cities.length);
    const regions: { x: number; z: number; height: number; color: THREE.Color }[] = [];
    const matrix = new THREE.Matrix4();
    const labels = cities.map(({ fd: id, path, city, mapSizes }, i) => {
      const offset = hexes[i].clone().sub(center);
      const color = new THREE.Color(city === active ? 0xa6f6ff : 0xa89cf9);
      const apothem = city.radius + 12;
      const radius = apothem / HEX_APOTHEM;
      this.cityDistricts.push({ fd: id, path, center: offset, apothem });
      rings.setMatrixAt(i, matrix.makeScale(radius, 1, radius).setPosition(offset.x, 0.1, offset.z));
      rings.setColorAt(i, color);
      city.group.position.copy(offset);
      if (!city.towers.length) {
        const sizes = mapSizes.filter(size => Number.isFinite(size) && size > 0).slice(0, 16);
        City.layout(sizes.length).forEach(([col, row], index) => {
          regions.push({ x: offset.x + col * 19, z: offset.z + row * 19, height: Math.min(32, 2 + 1.25 * Math.log2(sizes[index])), color });
        });
      }
      return {
        text: path.split('/').at(-1) || path,
        color,
        position: offset.clone().setY(Math.max(city.maxHeight, city.towers.length ? 0 : 32) + 16),
        size: 9 + city.radius * 0.05,
      };
    });
    rings.computeBoundingSphere();
    this.cityMarkers.push(rings);
    this.cityGroup.add(rings);
    if (regions.length) {
      const blocks = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial(), regions.length);
      regions.forEach(({ x, z, height, color }, i) => {
        blocks.setMatrixAt(i, matrix.makeScale(11, height, 11).setPosition(x, height / 2, z));
        blocks.setColorAt(i, color.clone().multiplyScalar(0.36));
      });
      blocks.computeBoundingSphere();
      this.cityMarkers.push(blocks);
      this.cityGroup.add(blocks);
    }
    this.cityNames = new LabelField(labels);
    this.cityGroup.add(this.cityNames.mesh);
    this.nearbyCityFrame();
  }

  private checkCityBorder() {
    if (this.rig.flying || this.transitioning) return;
    const { x, z } = this.engine.camera.position;
    const district = this.cityDistricts.find(city => city.fd !== this.activeCityFd
      && hexDistance(x - city.center.x, z - city.center.z) <= city.apothem);
    if (!district) {
      this.enteredDistrict = undefined;
    } else if (this.enteredDistrict !== district.fd && this.ev.enterCity?.(district)) {
      this.enteredDistrict = district.fd;
    }
  }

  highlightDistrict(pendingFd?: number) {
    const rings = this.cityMarkers[0];
    if (!rings) return;
    const color = new THREE.Color();
    this.cityDistricts.forEach((city, i) => rings.setColorAt(i, color.setHex(
      city.fd === pendingFd ? 0xffd23a : city.fd === this.activeCityFd ? 0xa6f6ff : 0xa89cf9,
    )));
    if (rings.instanceColor) rings.instanceColor.needsUpdate = true;
  }

  private nearbyCityFrame() {
    const bounds = new THREE.Box3();
    for (const city of [this.city!, ...this.nearbyCities.map(neighbor => neighbor.city)]) {
      const r = (city.radius + 12) / HEX_APOTHEM + 8;
      const { x, z } = city.group.position;
      bounds.expandByPoint(new THREE.Vector3(x - r, 0, z - r));
      bounds.expandByPoint(new THREE.Vector3(x + r, Math.max(city.maxHeight, 32) + 35, z + r));
    }
    const camera = this.engine.camera;
    const slope = Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()) / 2);
    const shift = camera.view?.enabled ? Math.abs(camera.view.offsetX) : 0;
    const aspect = Math.max(0.1, (window.innerWidth - 2 * shift) / window.innerHeight);
    const half = bounds.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    const pitch = Math.PI / 6;
    const cos = Math.cos(pitch);
    const sin = Math.sin(pitch);
    const distance = 1.12 * Math.max(half.x / (slope * aspect), (half.y * cos + half.z * sin) / slope)
      + half.z * cos + half.y * sin;
    this.engine.controls.maxDistance = Math.max(2400, distance * 1.5);
    camera.far = Math.max(9000, distance * 3);
    camera.updateProjectionMatrix();
    this.setFog(Math.max(this.city!.radius, distance));
    if (this.cityNames) this.cityNames.material.uniforms.uFadeFar.value = Math.max(1000, distance * 2.5);
    const target = bounds.getCenter(new THREE.Vector3());
    const pos = target.clone().add(new THREE.Vector3(0, distance * sin, distance * cos));
    return { pos, target };
  }

  // ------------------------------------------------------------ camera
  flyTo(pos: THREE.Vector3, target: THREE.Vector3, duration = 2.2, ease = 'power3.inOut'): Promise<void> {
    return this.rig.flyTo(pos, target, duration, ease);
  }

  /** Frame a tower; optionally aim at a specific address "floor". */
  focusTower(t: Tower, duration = 2, addr?: number) {
    const top = this.city!.top(t);
    const d = Math.max(34, t.height * 1.3 + 30);
    const cam = this.engine.camera.position;
    const dir = new THREE.Vector3(cam.x - top.x, 0, cam.z - top.z);
    if (dir.lengthSq() < 0.1) dir.set(0.6, 0, 0.8);
    dir.normalize();
    const fy = addr !== undefined && this.model ? this.city!.floor(t, this.model.frac(t.fnIndex, addr)).y : t.height * 0.6;
    const pos = new THREE.Vector3(t.pos.x, fy, t.pos.z).add(dir.multiplyScalar(d)).add(new THREE.Vector3(0, d * 0.35 + 4, 0));
    const target = new THREE.Vector3(t.pos.x, fy, t.pos.z);
    return this.flyTo(pos, target, duration);
  }

  get isPlaceholder() {
    return this.placeholder;
  }

  // ------------------------------------------------------------ focus (in-city call graph)
  setFocus(fi: number | null, depth = 1) {
    const m = this.model;
    const city = this.city;
    if (!m || !city) return;
    if (fi === null) return this.clearFocus();
    if (this.focus && this.focus.fi === fi && this.focus.depth === depth) return;
    this.clearFocus(false);
    // string column goes on the camera's left (the Inspector docks on the right)
    const right = new THREE.Vector3().setFromMatrixColumn(this.engine.camera.matrixWorld, 0);
    this.focus = new FocusLayer(m, city, this.sats, fi, depth, right.negate());
    this.focus.finalize();
    this.cityGroup.add(this.focus.group);
    const states = new Map<number, number>();
    const roles = new Map<number, number>();
    for (const [g, n] of this.focus.nb) {
      const ti = city.byFn.get(g);
      if (ti === undefined) continue;
      states.set(ti, n.hop === 0 ? 2 : n.hop === 1 ? 0.55 : 0.2);
      if (n.hop > 0) roles.set(ti, n.role === 'caller' ? 1 : n.role === 'callee' ? 2 : 3);
    }
    // referrers / referenced functions (address taken) stay lit, untinted
    for (const g of [...m.referrers(fi), ...m.referenced(fi)]) {
      const ti = city.byFn.get(g);
      if (ti !== undefined && !states.has(ti)) states.set(ti, 0.35);
    }
    city.setStates(states, roles);
    this.arcs?.setDim(1);
  }

  clearFocus(restore = true) {
    if (this.focus) {
      this.cityGroup.remove(this.focus.group);
      this.focus.dispose();
      this.focus = null;
    }
    if (restore) {
      this.city?.setStates(null);
      this.arcs?.setDim(0);
    }
  }

  // ------------------------------------------------------------ picking
  private pickNow(): Pick | null {
    this.hitPoint = null;
    if (this.view === 'interior' || this.rig.mode === 'walk') return null;
    if (this.engine.presenting) {
      if (!this.xrRay || this.xrPickOff) return null;
      this.raycaster.ray.copy(this.xrRay);
    }
    else if (this.pointer.x > 2) return null;
    else this.raycaster.setFromCamera(this.pointer, this.engine.camera);
    const ray = this.raycaster;
    if (this.view === 'function' && this.func) {
      const hit = ray.intersectObjects(this.func.pickables(), false)[0];
      if (hit?.uv) {
        const addr = this.func.opAtHit(hit.object, hit.uv);
        this.hitPoint = hit.point;
        if (addr !== null) return { kind: 'op', addr };
      }
      return null;
    }
    if (this.view === 'constellation' && this.constel) {
      const i = this.constel.pick(ray);
      if (i < 0) return null;
      this.hitPoint = this.constel.nodes[i].pos.clone().applyMatrix4(this.constel.group.matrixWorld);
      return { kind: 'node', fi: this.constel.nodes[i].fi, index: i };
    }
    if (!this.city || this.placeholder || !this.model) return null;
    const hits = ray.intersectObject(this.city.mesh, false);
    const h = hits[0];
    if (h) this.hitPoint = h.point;
    if (h?.instanceId !== undefined) {
      const t = this.city.towers[h.instanceId];
      const f = this.model.fns[t.fnIndex];
      const frac = this.city.fracAtY(t, h.point.y);
      // snap to the nearest real call site on this floor if we're in focus mode
      const addr = Math.round(f.min + frac * (f.max - f.min));
      return { kind: 'tower', fi: t.fnIndex, addr, tower: t };
    }
    if (this.sats) {
      const sh = ray.intersectObject(this.sats.group.children[0], false)[0];
      if (sh?.instanceId !== undefined) {
        const s = this.sats.sats[sh.instanceId];
        this.hitPoint = sh.point;
        return { kind: 'sat', fi: s.fnIndex, name: s.name };
      }
    }
    return null;
  }

  xrDoor(ray: THREE.Ray): { point: THREE.Vector3; use(): void } | null {
    if (this.rig.mode !== 'walk' || this.transitioning || this.rig.walkBlocked || this.rig.flying || this.passage || this.roomMap) return null;
    const reach = 6;
    const { origin, direction } = ray;
    if (this.room) {
      const exit = this.room.aimExit(origin, direction, reach);
      if (!exit) return null;
      const center = this.room.doorwayPosition(exit);
      const distance = ((center.x - origin.x) * exit.nx + (center.z - origin.z) * exit.nz) / (direction.x * exit.nx + direction.z * exit.nz);
      return { point: ray.at(distance, center), use: () => this.ev.roomExit?.(exit, true) };
    }
    if (this.view !== 'city' || direction.z >= -0.01) return null;
    let door: Tower | null = null;
    let distance = reach;
    for (const tower of this.nearbyTowers(origin)) {
      const t = (tower.pos.z + tower.width / 2 - origin.z) / direction.z;
      if (t < 0 || t > distance) continue;
      const width = archHalfWidthAt(origin.y + t * direction.y, STREET_ARCH.halfWidth, STREET_ARCH.height);
      if (Math.abs(origin.x + t * direction.x - tower.pos.x) >= width) continue;
      door = tower;
      distance = t;
    }
    if (!door) return null;
    const tower = door;
    return { point: ray.at(distance, new THREE.Vector3()), use: () => this.ev.enterTower?.(tower, true) };
  }

  /** Whether an XR ray would land on a door or on something to select, without moving the hover. */
  xrAims(ray: THREE.Ray) {
    if (this.xrDoor(ray)) return true;
    const { xrRay, xrPickOff, hitPoint } = this;
    this.xrRay = ray;
    this.xrPickOff = false;
    const pick = this.pickNow();
    this.xrRay = xrRay;
    this.xrPickOff = xrPickOff;
    this.hitPoint = hitPoint;
    return !!pick;
  }

  setXrPointer(ray: THREE.Ray | null, onUI = false) {
    this.xrRay = ray;
    this.xrPickOff = onUI;
    this.pointerDirty = true;
    if (!ray) this.clearXrSelection();
  }

  clearXrSelection() {
    this.lastXrSelect = null;
  }

  private canTapCityFloor(point: THREE.Vector3) {
    return this.view === 'city' && !!this.city && !this.placeholder && this.rig.mode !== 'walk' &&
      point.x * point.x + point.z * point.z <= this.city.radius ** 2;
  }

  xrGroundPoint(ray: THREE.Ray) {
    if (ray.direction.y >= -0.02 || this.view !== 'city' || this.rig.mode === 'walk') return null;
    const distance = -ray.origin.y / ray.direction.y;
    if (distance <= 0) return null;
    const point = ray.at(distance, new THREE.Vector3());
    return this.canTapCityFloor(point) ? point : null;
  }

  /** Check a teleport preview without triggering the door and passage logic used while walking. */
  xrTeleportBlocked(point: THREE.Vector3, clearance = this.rig.mode === 'walk' ? WALK_RADIUS : 0.9) {
    if (this.room) {
      const { group, halfWidth, halfDepth, zeroGravity, ceilingY, condition } = this.room;
      const x = point.x - group.position.x, z = point.z - group.position.z;
      if (zeroGravity) return x * x + z * z + (point.y - group.position.y - EYE_HEIGHT) ** 2 >= (halfDepth - clearance) ** 2;
      return Math.abs(x) >= halfWidth - clearance || Math.abs(z) >= halfDepth - clearance ||
        point.y > ceilingY - clearance || (!!condition && x * x + z * z < (0.6 + clearance) ** 2);
    }
    if (this.view !== 'city' || !this.city) return false;
    return this.nearbyTowers(point).some(tower => {
      const half = tower.width / 2 + clearance;
      return Math.abs(tower.pos.x - point.x) < half && Math.abs(tower.pos.z - point.z) < half && point.y < tower.height + clearance;
    });
  }

  private xrWalkAt(point: THREE.Vector3) {
    let nearest: Tower | null = null;
    let distance = Infinity;
    for (const tower of this.city?.towers ?? []) {
      const d = tower.pos.distanceToSquared(point);
      if (d >= distance) continue;
      distance = d;
      nearest = tower;
    }
    if (nearest) this.ev.xrStreet?.(nearest);
  }

  /** XR trigger or pinch. Point twice at a target to open its detail. */
  xrSelect(hand: number, pointing: THREE.Vector3) {
    if (!this.xrRay || this.xrPickOff || this.transitioning || this.placeholder) return this.clearXrSelection();
    if (this.rig.mode === 'walk') {
      this.clearXrSelection();
      const door = this.xrDoor(this.xrRay);
      if (door) door.use();
      else if (this.view === 'city' && this.city && !this.passage && !this.rig.flying && !this.rig.walkBlocked && this.xrRay.direction.y > 0.25) {
        this.raycaster.ray.copy(this.xrRay);
        if (!this.raycaster.intersectObject(this.city.mesh, false).length) this.ev.xrCity?.();
      }
      return;
    }
    const now = performance.now();
    const last = this.lastXrSelect;
    const pick = this.pickNow();
    // The first press may start a flight. A held pointing direction preserves the target during that motion.
    const heldAim = !pick && this.rig.flying && this.lastXrDirection.dot(pointing) >= XR_HELD_AIM;
    if (last && last.view === this.view && hand === last.hand && now - last.t < 450 && (samePick(last.pick, pick) || heldAim)) {
      this.clearXrSelection();
      this.ev.dbl?.(last.pick);
      return;
    }
    const floor = !pick ? this.xrGroundPoint(this.xrRay) : null;
    if (floor) {
      this.clearXrSelection();
      return this.xrWalkAt(floor);
    }
    this.lastXrSelect = pick ? { pick, t: now, hand, view: this.view } : null;
    if (pick) this.lastXrDirection.copy(pointing);
    this.ev.click?.(pick);
  }

  xrTouch(point: THREE.Vector3, radius: number): TouchSurface | null {
    if (this.placeholder || this.transitioning || this.rig.flying || this.rig.walkBlocked) return null;
    if (this.passage) return this.passage.route?.touch(point, radius) ?? null;
    if (this.view === 'interior') return this.room?.touch(point, radius, exit => this.ev.roomExit?.(exit, true)) ?? null;
    if (this.view !== 'city' || point.y < -radius) return null;
    let nearest: TouchSurface | null = null;
    let distance = Infinity;
    const min = new THREE.Vector3();
    const max = new THREE.Vector3();
    for (const tower of this.nearbyTowers(point, Math.ceil(radius / (this.city?.spacing ?? CELL)))) {
      const half = tower.width / 2;
      const { x, z } = tower.pos;
      const hit = boxTouch(point, radius, min.set(x - half, 0, z - half), max.set(x + half, tower.height, z + half));
      if (!hit) continue;
      const d = hit.point.distanceToSquared(point);
      if (d >= distance) continue;
      distance = d;
      const door = this.rig.mode === 'walk' && hit.normal.z > 0.8 && Math.abs(hit.point.x - x) < archHalfWidthAt(hit.point.y, STREET_ARCH.halfWidth, STREET_ARCH.height);
      nearest = { ...hit, key: tower, use: door ? () => this.ev.enterTower?.(tower, true)
        : this.rig.mode !== 'walk' ? () => this.ev.touchTower?.(tower) : undefined };
    }
    if (nearest || point.y > radius || !this.canTapCityFloor(point)) return nearest;
    const at = point.clone().setY(0);
    return { key: this.ground, point: at, normal: new THREE.Vector3(0, 1, 0), use: () => this.xrWalkAt(at) };
  }

  /** Substep both flight and two-hand motion so a fast zoom cannot skip a whole tower. */
  collidePoint(p: THREE.Vector3, from?: THREE.Vector3) {
    if (from && this.city && Math.min(from.y, p.y) < this.city.maxHeight + 0.9 && from.distanceToSquared(p) > 0.6 ** 2) {
      const steps = Math.ceil(from.distanceTo(p) / 0.6);
      const delta = p.clone().sub(from).divideScalar(steps);
      p.copy(from);
      for (let i = 0; i < steps; i++) this.collide(p.add(delta));
    } else this.collide(p);
    return p;
  }

  /** Approximate clearance without casting through every building on every frame. */
  xrClearance(eye: THREE.Vector3) {
    if (this.view === 'function') return Math.abs(eye.z);
    if (this.view === 'constellation' && this.constel) {
      const local = this.constel.group.worldToLocal(eye.clone());
      let distance = Infinity;
      for (const n of this.constel.nodes) distance = Math.min(distance, local.distanceTo(n.pos) - n.radius);
      return distance;
    }
    if (this.view !== 'city' || !this.city) return 15;
    let distance = Math.max(15, eye.y - this.city.maxHeight, Math.hypot(eye.x, eye.z) - this.city.radius);
    if (distance > 15) return distance;
    for (const tower of this.nearbyTowers(eye, 2)) {
      const half = tower.width / 2;
      distance = Math.min(distance, Math.hypot(Math.max(0, Math.abs(eye.x - tower.pos.x) - half),
        Math.max(0, Math.abs(eye.z - tower.pos.z) - half), Math.max(0, eye.y - tower.height)));
    }
    return distance;
  }

  /** Sample only at grab time. Empty space uses the view's framing depth. */
  xrNavigationAnchor(ray: THREE.Ray, fallbackDepth: number, minDepth: number) {
    this.raycaster.ray.copy(ray);
    if (this.view === 'city' && this.city) {
      const hit = this.raycaster.intersectObject(this.city.mesh, false).find(candidate => candidate.distance >= minDepth);
      if (hit) return hit.point;
      const floor = this.xrGroundPoint(ray);
      if (floor && floor.distanceTo(ray.origin) >= minDepth) return floor;
    } else if (this.view === 'function' && this.func) {
      const hit = this.raycaster.intersectObjects(this.func.pickables(), false).find(candidate => candidate.distance >= minDepth);
      if (hit) return hit.point;
    } else if (this.view === 'constellation' && this.constel) {
      const node = this.constel.nodes[this.constel.pick(this.raycaster)];
      if (node) {
        const depth = node.pos.clone().applyMatrix4(this.constel.group.matrixWorld).sub(ray.origin).dot(ray.direction);
        if (depth >= minDepth) return ray.at(depth, new THREE.Vector3());
      }
    }
    return ray.at(fallbackDepth, new THREE.Vector3());
  }

  /** Airborne street swimming uses the same clearance as walking. */
  collideStreetSwim(p: THREE.Vector3, from: THREE.Vector3, floor: number) {
    if (p.y < STREET_ARCH.height) this.collideWalk(p, from);
    else this.collide(p, floor, WALK_RADIUS);
  }

  private updateHover() {
    const p = this.pickNow();
    const key = p ? `${p.kind}:${'fi' in p ? p.fi : ''}:${'index' in p ? p.index : ''}:${p.kind === 'op' ? p.addr : ''}` : '';
    this.hovered = p;
    if (this.view === 'function' && this.func) {
      const hit = p?.kind === 'op' ? this.func.panelAt(p.addr) : null;
      this.func.hover(hit ? hit.mesh : null);
    }
    if (this.view === 'constellation' && this.constel) this.constel.hover(p?.kind === 'node' ? p.index : -1);
    if (this.view === 'city' && this.sats) this.sats.select(p?.kind === 'sat' ? this.sats.sats.findIndex((s) => s.name === p.name) : -1);
    if (key !== this.hoverKey) {
      this.hoverKey = key;
      if (p && p.kind !== 'op') audio.hover();
      document.body.style.cursor = p ? 'pointer' : '';
    }
    this.ev.hover?.(p, this.pointerPx);
  }

  // ------------------------------------------------------------ views
  private setWarp(v: number) {
    this.tunnel.visible = v > 0.001;
    (this.tunnel.material as THREE.ShaderMaterial).uniforms.uOpacity.value = v;
  }

  /** Dive → swap scenes behind a flash → arrive. */
  private async warp(swap: () => Promise<{ pos: THREE.Vector3; target: THREE.Vector3 }>, out = false, fast = false) {
    this.transitioning = true;
    this.ev.hover?.(null, { x: 0, y: 0 });
    try {
      await this.warpInner(swap, out, fast);
    } finally {
      this.transitioning = false;
      this.setWarp(0);
      const cam = this.engine.camera;
      if (cam.fov !== 55) {
        cam.fov = 55;
        cam.updateProjectionMatrix();
      }
    }
  }

  private async warpInner(swap: () => Promise<{ pos: THREE.Vector3; target: THREE.Vector3 }>, out: boolean, fast: boolean) {
    this.rig.stop();
    const cam = this.engine.camera;
    const ctl = this.engine.controls;
    audio.whoosh(out ? 1.1 : 1.3, !out);
    this.engine.glitch(fast ? 0.03 : 0.45, fast ? 0.3 : 1.0);
    const warp = { v: 0, fov: cam.fov };
    const tw = (to: { v: number; fov: number }, d: number, ease: string) =>
      new Promise<void>((r) =>
        gsap.to(warp, {
          ...to,
          duration: d,
          ease,
          onInterrupt: () => r(),
          onUpdate: () => {
            this.setWarp(warp.v);
            cam.fov = warp.fov;
            cam.updateProjectionMatrix();
          },
          onComplete: () => r(),
        }),
      );
    const look = this.rig.mode === 'orbit' ? ctl.target.clone() : cam.position.clone().add(cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(40));
    if (fast) {
      await tw({ v: 0.34, fov: 64 }, 0.17, 'power2.in');
      const frame = await swap();
      this.rig.place(frame.pos, frame.target);
      await tw({ v: 0, fov: 55 }, 0.21, 'power3.out');
      return;
    }
    const dive = cam.position.clone().lerp(look, out ? -0.4 : 0.8);
    await Promise.all([tw({ v: 1, fov: out ? 32 : 105 }, out ? 0.7 : 1.0, 'power2.in'), this.flyTo(dive, look, out ? 0.7 : 1.0, 'power2.in')]);
    this.engine.flash(out ? 0.7 : 1.0, 0.6);
    audio.impact();
    const land = await swap();
    cam.position.copy(land.pos).add(land.pos.clone().sub(land.target).normalize().multiplyScalar(out ? -30 : 120));
    if (this.rig.mode === 'orbit') ctl.target.copy(land.target);
    else cam.lookAt(land.target);
    await Promise.all([tw({ v: 0, fov: 55 }, 1.5, 'power3.out'), this.flyTo(land.pos, land.target, 1.7, 'power3.out')]);
  }

  private showOnly(view: View) {
    this.view = view;
    this.cityGroup.visible = view === 'city';
    if (view !== 'city') this.clearEntranceVista();
    if (this.entrances) this.entrances.visible = view === 'city' && this.rig.mode === 'walk';
    this.setStreetSightline(view === 'interior' ? this.entryStreetSightline() : null);
    if (this.func) this.func.group.visible = view === 'function';
    if (this.constel) this.constel.group.visible = view === 'constellation';
    if (this.room) this.room.group.visible = view === 'interior';
    this.updateRoomCorridors(this.engine.camera.position);
    if (this.passage?.landing) this.passage.landing.group.visible = view === 'interior';
    this.sky.mesh.visible = (view !== 'interior' || !!this.streetSightline) && !this.passthrough;
    this.engine.controls.maxPolarAngle = view === 'city' ? Math.PI * 0.495 : Math.PI;
    this.engine.controls.maxDistance = 2400;
    this.engine.camera.far = 9000;
    this.engine.camera.updateProjectionMatrix();
    if (view === 'city' && this.nearbyCities.length) this.nearbyCityFrame();
    this.rig.minY = view === 'city' ? 1.5 : -1e9;
    this.rig.liftAxis.set(0, view === 'function' ? 0 : 1, view === 'function' ? 1 : 0);
    this.setFog(this.fogRadius);
    this.engine.setReadingView(view === 'interior' || this.roomMap);
    this.setMood(this.streetSightline ? 'city' : view);
    if (this.streetSightline) this.sky.material.uniforms.uIntensity.value = 0.52;
  }

  cameraFrame() {
    const cam = this.engine.camera;
    const target = this.rig.mode === 'orbit' ? this.engine.controls.target.clone() : cam.position.clone().add(cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(40));
    return { pos: cam.position.clone(), target };
  }

  get walkPassage() { return this.passage?.route; }
  get inCorridor() { return !!this.walkPassage; }
  get inPassage() { return this.passage !== null; }
  get corridorDirection() { return this.rig.walkDirection * (this.passage?.route?.reverse ? -1 : 1); }
  get corridorDestination() { return this.passage?.landing?.block.addr; }

  cancelPassage() {
    this.passage?.cancel();
  }

  private rememberCity() {
    if (this.view === 'city') this.savedCityCam = this.beforeWalk ?? this.cameraFrame();
  }

  clearRoom() {
    this.passage?.finish(false);
    if (this.room) {
      this.engine.scene.remove(this.room.group);
      this.room.dispose();
      this.room = null;
    }
    this.clearRoomCorridors();
    this.setStreetSightline(null);
    if (this.roomMap) this.func?.clearLocation();
    this.roomMap = false;
    this.mapReturn = null;
    this.doorway = null;
  }

  private clearRoomCorridors() {
    for (const { route } of this.roomCorridors.values()) {
      this.engine.scene.remove(route.group);
      route.dispose();
    }
    this.roomCorridors.clear();
  }

  private roomEnd(room: BlockRoom, exit: RoomDoorway & { opening: DoorOpening }): PassageEnd {
    return { eye: room.doorwayPosition(exit), outward: new THREE.Vector3(exit.nx, 0, exit.nz), opening: exit.opening, radius: exit.radius };
  }

  private streetEnd(tower: Tower): PassageEnd {
    return {
      eye: tower.pos.clone().add(new THREE.Vector3(0, EYE_HEIGHT, tower.width / 2)),
      outward: new THREE.Vector3(0, 0, -1),
      opening: STREET_ARCH,
    };
  }

  private entryStreetSightline() {
    const room = this.room;
    if (!room || room.block !== room.plan.entry || room.exits.at(-1)?.destination) return null;
    const tower = this.city?.towerOfFn(room.plan.fi);
    if (!tower) return null;
    const base = this.streetEnd(tower).eye.setY(0);
    return new DoorSightline(base, new THREE.Vector3(0, 0, 1), STREET_ARCH.halfWidth, STREET_ARCH.height, -0.035);
  }

  private setStreetSightline(sightline: DoorSightline | null) {
    const city = this.city;
    if (city && sightline !== this.streetSightline) {
      // Reparent the same tower mesh while the rest of the city is hidden.
      (sightline ? this.engine.scene : city.group).add(city.mesh);
      city.material.clippingPlanes = sightline?.planes ?? null;
    }
    this.streetSightline = sightline;
    sightline?.aim(this.engine.camera.position);
    this.ground.mesh.material.clippingPlanes = sightline?.planes ?? null;
    this.ground.mesh.visible = !this.passthrough && (this.view === 'city' || !!sightline);
  }

  private addRoomCorridors(room: BlockRoom) {
    const tower = this.city?.towerOfFn(room.plan.fi);
    for (const exit of room.exits) {
      const destination = exit.destination;
      const returnDoor = destination?.doorway;
      let end: PassageEnd;
      if (destination) {
        const { plan, block } = destination;
        const door = returnDoor ?? plan.returnDoorway(block.addr);
        end = {
          eye: plan.position(block.addr).add(new THREE.Vector3(door.x, door.y, door.z)),
          outward: new THREE.Vector3(door.nx, 0, door.nz),
          opening: returnDoor?.opening ?? ROOM_ARCH,
          radius: door.radius,
        };
      } else if (!exit.edge && tower) end = this.streetEnd(tower);
      else continue;
      const start = this.roomEnd(room, exit);
      if (isDirectPassage(start, end)) continue;
      const style = returnDoor ?? exit;
      const route = new WalkPassage(start, end, style.color, style.slide, style.elevator, !!returnDoor, this.roomDesign);
      const base = start.eye.clone();
      base.y -= start.radius ?? EYE_HEIGHT;
      const sightline = new DoorSightline(base, start.outward, start.radius ?? start.opening.halfWidth,
        start.radius ? start.radius * 2 : start.opening.height, 0);
      this.roomCorridors.set(exit, { route, sightline });
      this.engine.scene.add(route.group);
    }
  }

  private updateRoomCorridors(eye: THREE.Vector3) {
    const active = this.passage?.route;
    const inPassage = active && (active.travelled > 0 || !active.beforeEntrance(eye));
    for (const { route, sightline, throughStreet } of this.roomCorridors.values()) {
      route.group.visible = (this.view === 'interior' || !!this.entranceVista) && (!inPassage || route === active);
      if (!route.group.visible) continue;
      // Doorways limit sightlines when several paths overlap outside the room.
      if (inPassage) route.setClipping(null);
      else {
        sightline.aim(eye);
        route.setClipping(this.entranceVista && throughStreet ? throughStreet : sightline.planes);
      }
    }
  }

  private async walkConnection(start: PassageEnd, end: PassageEnd, route: WalkPassage | null, landing?: BlockRoom) {
    if (!route) return isDirectPassage(start, end);
    const space = -this.engine.camera.position.clone().sub(start.eye).dot(start.outward);
    route.begin(space + 0.16);
    const sourceView = this.room ? new PassageRoomView(this.room, start) : null;
    const targetView = landing ? new PassageRoomView(landing, end) : null;
    const departure = this.cameraFrame();
    sourceView?.update(departure.pos, true);
    targetView?.update(departure.pos, false);
    this.rig.walkBlocked = false;
    if (this.rig.zeroGravity) this.rig.walkFloor = this.engine.camera.position.y;
    this.rig.zeroGravity = false;
    return new Promise<boolean>((resolve) => {
      const finish = (arrived: boolean) => {
        this.passage = null;
        this.doorway = null;
        sourceView?.release();
        targetView?.release();
        route.begin(0);
        resolve(arrived);
      };
      this.passage = {
        route,
        landing,
        move: (p) => {
          const result = route.move(p);
          this.updateRoomCorridors(p);
          sourceView?.update(p, route.travelled < 1);
          targetView?.update(p, route.length - route.travelled < 1);
          return result;
        },
        finish,
        cancel: () => {
          finish(false);
          this.rig.place(departure.pos, departure.target);
        },
      };
    });
  }

  async enterRoom(room: BlockRoom, motion: RoomMotion, exit?: RoomExit, arrival?: RoomArrival) {
    this.stopTour();
    this.rememberCity();
    const source = this.room;
    const land = () => {
      if (this.entranceVista?.room === room) {
        this.entranceVista.release();
        this.entranceVista = null;
        this.doorway = null;
      } else {
        this.clearEntranceVista();
        this.clearRoom();
        this.setStreetLayout(true);
        this.addRoomCorridors(room);
        if (!room.group.parent) this.engine.scene.add(room.group);
      }
      this.room = room;
      this.showOnly('interior');
      this.rig.setMode('walk');
      this.rig.walkFloor = room.floorY + EYE_HEIGHT;
      this.rig.zeroGravity = room.zeroGravity;
    };
    if (motion === 'warp') {
      await this.warp(async () => {
        land();
        return arrival?.pose ?? room.spawn();
      }, false, true);
      return;
    }
    if (motion === 'quick') {
      land();
      const frame = arrival?.pose ?? room.spawn();
      this.rig.place(frame.pos, frame.target);
      return;
    }

    const tower = this.city?.towerOfFn(room.plan.fi);
    const start = source && exit ? this.roomEnd(source, exit) : tower && this.streetEnd(tower);
    if (!start) { room.dispose(); return; }
    const end = this.roomEnd(room, arrival?.doorway ?? room.exits.at(-1)!);
    if (!source && isDirectPassage(start, end)) { land(); return; }
    if (source) this.engine.scene.add(room.group);
    const route = exit ? this.roomCorridors.get(exit)?.route ?? null : null;
    const arrived = await this.walkConnection(start, end, route, source ? room : undefined);
    if (!arrived) {
      if (this.entranceVista?.room !== room) {
        this.engine.scene.remove(room.group);
        room.dispose();
      }
      this.rig.walkFloor = start.eye.y;
      this.rig.zeroGravity = source?.zeroGravity ?? false;
      return;
    }
    land();
  }

  async openRoomMap() {
    const room = this.room;
    if (!room || this.mapReturn) return;
    const frame = this.mapReturn = this.cameraFrame();
    const fv = new FuncView(room.plan.graph, this.panelShaders);
    await fv.ready;
    if (this.room !== room || this.mapReturn !== frame) {
      fv.dispose();
      return;
    }
    if (this.func) {
      this.engine.scene.remove(this.func.group);
      this.func.dispose();
    }
    this.func = fv;
    this.engine.scene.add(fv.group);
    fv.setSeek(room.block.addr);
    fv.setLocation(room.block.addr);
    fv.reveal();
    this.roomMap = true;
    this.showOnly('function');
    this.rig.setMode('orbit');
    const overview = fv.overview(this.engine.camera.aspect, this.engine.camera.fov, true);
    const distance = overview.pos.distanceTo(overview.target);
    this.engine.controls.maxDistance = Math.max(2400, distance * 1.5);
    this.engine.camera.far = Math.max(9000, distance * 3);
    this.engine.camera.updateProjectionMatrix();
    this.rig.place(overview.pos, overview.target);
  }

  closeRoomMap() {
    const frame = this.mapReturn;
    if (!this.room || !frame) return;
    this.roomMap = false;
    this.mapReturn = null;
    this.func?.clearLocation();
    this.showOnly('interior');
    this.rig.setMode('walk');
    this.rig.zeroGravity = !this.inCorridor && this.room.zeroGravity;
    this.rig.place(frame.pos, frame.target);
  }

  private crossToStreet(tower: Tower, source: BlockRoom) {
    this.room = null;
    this.doorway = null;
    this.rig.zeroGravity = false;
    this.rig.walkFloor = EYE_HEIGHT;
    this.showOnly('city');
    this.showStreetLevel();
    this.clipEntrance(tower, source);
    this.rig.walkBlocked = false;
  }

  async exitToStreet(tower: Tower, exit?: RoomExit) {
    const source = this.room;
    if (!source) return false;
    const door = exit ?? source.exits.at(-1);
    if (door && !door.destination && source.block === source.plan.entry &&
        isDirectPassage(this.roomEnd(source, door), this.streetEnd(tower))) {
      if (exit) {
        this.crossToStreet(tower, source);
        return true;
      }
      const { pos, target } = this.streetFrame(tower);
      const path = streetExitPath(this.engine.camera.position.clone(), target, pos, source.condition ? source.group.position : undefined);
      this.rig.resetMotion();
      const duration = THREE.MathUtils.clamp(path.getLength() / 4, 1, 3.8);
      await this.rig.flyTo(pos, target, duration, 'none', (t, eye) => {
        path.getPoint(THREE.MathUtils.smoothstep(t, 0, 1), eye);
        if (this.room === source && eye.z >= target.z) this.crossToStreet(tower, source);
      });
      return this.room === null;
    }
    if (exit) {
      const start = this.roomEnd(source, exit);
      const arrived = await this.walkConnection(start, this.streetEnd(tower), this.roomCorridors.get(exit)?.route ?? null);
      if (!arrived) {
        this.rig.walkFloor = start.eye.y;
        this.rig.zeroGravity = source.zeroGravity;
        this.rig.walkBlocked = false;
        return false;
      }
    }
    this.clearRoom();
    this.showOnly('city');
    await this.startStreet(tower, !exit, !!exit);
    this.rig.walkBlocked = false;
    return true;
  }

  async walkToImport(fi: number) {
    if (!this.sats?.posOfFn(fi)) return false;
    await this.warp(async () => {
      this.clearRoom();
      this.setStreetLayout(true);
      this.showOnly('city');
      this.rig.walkFloor = EYE_HEIGHT;
      this.rig.zeroGravity = false;
      this.rig.setMode('walk');
      this.rig.walkBlocked = false;
      const target = this.sats!.posOfFn(fi)!.setY(EYE_HEIGHT);
      const outward = target.clone().setY(0).normalize();
      return { pos: target.clone().addScaledVector(outward, -3.5), target };
    }, false, true);
    return this.view === 'city';
  }

  async enterFunction(graph: FnGraph, seek?: number) {
    if (this.transitioning) return;
    this.stopTour();
    this.rememberCity();
    this.stopWalking();
    const fv = new FuncView(graph, this.panelShaders);
    await this.warp(async () => {
      await fv.ready;
      if (this.func) {
        this.engine.scene.remove(this.func.group);
        this.func.dispose();
      }
      this.func = fv;
      this.engine.scene.add(fv.group);
      this.showOnly('function');
      const p = fv.setSeek(seek ?? graph.addr);
      fv.reveal((fn) => this.engine.add(fn));
      return seek !== undefined && seek !== graph.addr && p ? fv.frameOf(p) : fv.overview();
    });
  }

  async enterConstellation(fi: number) {
    if (!this.model || this.transitioning) return;
    this.stopTour();
    this.rememberCity();
    this.stopWalking();
    if (this.view === 'constellation' && this.constel) {
      await this.recenter(fi);
      return;
    }
    await this.warp(async () => {
      if (!this.constel) {
        this.constel = new Constellation(this.model!, this.nodeShaders);
        this.engine.scene.add(this.constel.group);
      }
      this.showOnly('constellation');
      const done = this.constel.center(fi);
      void done;
      return this.constel.overview();
    });
  }

  async recenter(fi: number) {
    if (!this.constel || this.transitioning) return;
    audio.whoosh(0.9, true);
    this.engine.glitch(0.25, 0.5);
    const from = this.constel.nodes.find((n) => n.fi === fi)?.pos.clone();
    const p = this.constel.center(fi, from);
    const o = this.constel.overview();
    this.flyTo(o.pos, o.target, 1.4);
    await p;
  }

  async backToCity() {
    if (this.view === 'city' || this.transitioning) return;
    this.stopWalking();
    await this.warp(async () => {
      this.showOnly('city');
      const back = this.savedCityCam ?? { pos: new THREE.Vector3(200, 200, 300), target: new THREE.Vector3() };
      return back;
    }, true);
  }

  // ------------------------------------------------------------ highlights
  sweep() {
    this.city?.sweep();
    this.ground.pulse();
  }

  pulseStrings() {
    if (!this.strings || this.rig.mode === 'walk') return;
    const u = this.strings.labels.material.uniforms;
    gsap.fromTo(u.uPulse, { value: 1.5 }, { value: 0, duration: 3, ease: 'power2.out' });
    gsap.fromTo(u.uOpacity, { value: 1 }, { value: 0.5, duration: 3 });
    const R = this.city?.radius ?? 100;
    this.flyTo(new THREE.Vector3(R * 0.4, 140, R * 1.3), new THREE.Vector3(0, 170, 0), 2.4);
  }

  pulseImports() {
    if (!this.sats || this.rig.mode === 'walk') return;
    const o = { v: 1.5 };
    gsap.to(o, { v: 0, duration: 3, onUpdate: () => this.sats?.pulse(o.v) });
    const R = this.sats.radius;
    this.flyTo(new THREE.Vector3(0, 170, R * 1.25), new THREE.Vector3(0, 60, 0), 2.6);
  }

  focusEntropy() {
    if (!this.halo || this.rig.mode === 'walk') return;
    const o = { v: 1 };
    gsap.to(o, { v: 0, duration: 3, onUpdate: () => this.halo?.setFocus(o.v) });
    const p = this.halo.focusPoint();
    const out = p.clone().setY(0).normalize();
    this.flyTo(p.clone().add(out.clone().multiplyScalar(-90)).setY(70), p.clone().setY(35), 2.4);
  }

  overview() {
    if (this.transitioning || this.rig.mode === 'walk') return;
    if (this.view === 'function' && this.func) {
      const o = this.func.overview(undefined, undefined, this.roomMap);
      return this.flyTo(o.pos, o.target, 1.6);
    }
    if (this.view === 'constellation' && this.constel) {
      const o = this.constel.overview();
      return this.flyTo(o.pos, o.target, 1.6);
    }
    if (this.nearbyCities.length) {
      const frame = this.nearbyCityFrame();
      return this.flyTo(frame.pos, frame.target, 1.6);
    }
    const R = this.city?.radius ?? 120;
    return this.flyTo(new THREE.Vector3(R * 1.5, R * 1.1 + 80, R * 2.0), new THREE.Vector3(0, 10, 0), 2.6);
  }

  // ------------------------------------------------------------ tour
  async tour() {
    if (!this.city || this.placeholder || this.view !== 'city' || this.rig.mode === 'walk') return;
    this.stopTour();
    this.touring = true;
    const R = this.city.radius;
    const towers = this.city.towers;
    const biggest = [...towers].sort((a, b) => b.fn.size - a.fn.size)[0];
    const hub = [...towers].sort((a, b) => (this.model?.in[b.fnIndex].length ?? 0) - (this.model?.in[a.fnIndex].length ?? 0))[0];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const steps: (() => Promise<void>)[] = [
      async () => {
        this.ev.caption?.('// ESTABLISHING UPLINK', this.info?.path);
        await this.flyTo(new THREE.Vector3(0, R * 2.5 + 200, R * 0.2), new THREE.Vector3(0, 0, 0), 4);
      },
      async () => {
        this.ev.caption?.('// ENTROPY HALO', 'byte entropy of the file, ringed by section');
        const a = { t: 0 };
        const H = this.halo?.radius ?? R + 55;
        await new Promise<void>((res) =>
          gsap.to(a, {
            t: Math.PI * 1.2,
            duration: 7,
            ease: 'sine.inOut',
            onUpdate: () => {
              if (!this.touring) return;
              this.engine.camera.position.set(Math.cos(a.t) * (H + 60), 45, Math.sin(a.t) * (H + 60));
              this.engine.controls.target.set(Math.cos(a.t + 0.5) * H, 30, Math.sin(a.t + 0.5) * H);
            },
            onComplete: () => res(),
          }),
        );
      },
      async () => {
        if (!biggest) return;
        this.ev.caption?.(`// MEGASTRUCTURE ${biggest.fn.name}`, `${biggest.fn.size} bytes · ${biggest.fn.nbbs} blocks`);
        await this.focusTower(biggest, 3.5);
        await wait(1500);
      },
      async () => {
        if (!hub || !this.model) return;
        this.ev.caption?.(`// HUB ${hub.fn.name}`, `called from ${this.model.in[hub.fnIndex].length} call sites`);
        this.setFocus(hub.fnIndex, 1);
        await this.focusTower(hub, 3.5);
        await wait(2500);
        this.clearFocus();
      },
      async () => {
        this.ev.caption?.('// STRING NEBULA', `${this.info?.strings.length ?? 0} strings adrift`);
        await this.flyTo(new THREE.Vector3(R * 0.3, 150, R * 0.9), new THREE.Vector3(0, 175, 0), 3.5);
        await wait(1200);
      },
      async () => {
        this.ev.caption?.('// IMPORT RELAYS', `${this.sats?.sats.length ?? 0} uplinks to the outside world`);
        const S = this.sats?.radius ?? R + 140;
        await this.flyTo(new THREE.Vector3(S * 0.9, 90, S * 0.6), new THREE.Vector3(S * 0.3, 60, S * 0.9), 4);
      },
      async () => {
        this.ev.caption?.('// END OF LINE', 'click a tower to focus · C constellation · Enter core · F drone · Ctrl+K search');
        await this.overview();
      },
    ];
    for (const s of steps) {
      if (!this.touring) break;
      await s();
    }
    this.touring = false;
    this.ev.caption?.('');
  }

  stopTour() {
    if (!this.touring) return;
    this.touring = false;
    this.rig.stop();
    this.ev.caption?.('');
  }

  // ------------------------------------------------------------ minimap support
  cameraXZ() {
    const cam = this.engine.camera;
    const d = cam.getWorldDirection(new THREE.Vector3());
    return { x: cam.position.x, z: cam.position.z, dx: d.x, dz: d.z, fov: cam.fov, aspect: cam.aspect };
  }
}
