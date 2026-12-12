import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * The gloves (scripts/blender/hands/build.py) ship as rigid parts: one mesh per (joint, material)
 * hanging off a flat list of WebXR-named joint nodes, plus marker nodes (`laser-emitter`,
 * `wrist-screen`). Drawn as-is that would be ~70 draw calls per hand, so `rigidSkin` merges the
 * parts into one SkinnedMesh (a material group each) whose vertices follow their joint with weight 1.
 * The joints become Bones with the same names; markers are re-parented to their bone.
 *
 * Adapted from taylorslair's galactic-nova-vr robotHand.ts.
 */

export const MARKERS = ['laser-emitter', 'wrist-screen'] as const;
export const FOREARM = 'forearm';

export function isJointName(n: string): boolean {
  return n === 'wrist' || n.includes('finger') || n.startsWith('thumb');
}

/** Copies an attribute into a plain float array (glTF quantized data can't be transformed in place). */
function floatAttr(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, size: number): THREE.Float32BufferAttribute {
  const out = new Float32Array(a.count * size);
  for (let i = 0; i < a.count; i++) {
    out[i * size] = a.getX(i);
    if (size > 1) out[i * size + 1] = a.getY(i);
    if (size > 2) out[i * size + 2] = a.getZ(i);
  }
  return new THREE.Float32BufferAttribute(out, size);
}

/** Root-space, rigidly skinned copy of one part (position + normal only). */
function partGeometry(mesh: THREE.Mesh, toRoot: THREE.Matrix4, joint: number): THREE.BufferGeometry {
  const src = mesh.geometry;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', floatAttr(src.getAttribute('position'), 3));
  const n = src.getAttribute('normal');
  if (n) g.setAttribute('normal', floatAttr(n, 3));
  if (src.index) g.setIndex(Array.from(src.index.array));
  g.applyMatrix4(toRoot);
  if (!n) g.computeVertexNormals();
  const count = g.getAttribute('position').count;
  const idx = new Uint16Array(count * 4);
  const w = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    idx[i * 4] = joint;
    w[i * 4] = 1;
  }
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(idx, 4));
  g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(w, 4));
  return g;
}

/**
 * Builds a skinned hand from the exported hierarchy. `src` is the hand root node (joints are its
 * direct children). The result is a new Group holding the Bones (flat, rest = the exported joint
 * poses) and one SkinnedMesh.
 */
export function rigidSkin(src: THREE.Object3D): THREE.Group {
  src.updateWorldMatrix(true, true);
  const rootInv = src.matrixWorld.clone().invert();
  const joints = src.children.filter((o) => isJointName(o.name));
  const out = new THREE.Group();
  out.name = src.name || 'glove';
  out.userData = { ...src.userData }; // glTF extras: sleeve fade range, keypad layout
  const bones: THREE.Bone[] = [];
  const inverses: THREE.Matrix4[] = [];
  const byMaterial = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const sleeveIndex = joints.length;
  const forearm = new THREE.Bone();
  forearm.name = FOREARM;
  const armRest = new THREE.Matrix4();
  const tmp = new THREE.Matrix4();
  joints.forEach((j, index) => {
    const rest = new THREE.Matrix4().multiplyMatrices(rootInv, j.matrixWorld);
    const bone = new THREE.Bone();
    bone.name = j.name;
    rest.decompose(bone.position, bone.quaternion, bone.scale);
    if (j.name === 'wrist') {
      armRest.copy(rest);
      forearm.position.copy(bone.position);
      forearm.quaternion.copy(bone.quaternion);
    }
    bones.push(bone);
    inverses.push(rest.clone().invert());
    const jointInv = j.matrixWorld.clone().invert();
    j.traverse((o) => {
      if (o === j) return;
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
        const list = byMaterial.get(mat) ?? [];
        list.push(partGeometry(mesh, tmp.multiplyMatrices(rootInv, mesh.matrixWorld), mat.name === 'glove_sleeve' ? sleeveIndex : index));
        byMaterial.set(mat, list);
      } else if ((MARKERS as readonly string[]).includes(o.name)) {
        const e = new THREE.Object3D();
        e.name = o.name;
        tmp.multiplyMatrices(jointInv, o.matrixWorld).decompose(e.position, e.quaternion, e.scale);
        bone.add(e);
      }
    });
  });
  bones.push(forearm);
  inverses.push(armRest.invert());
  out.add(...bones);
  const materials = [...byMaterial.keys()];
  const perMaterial = materials.map((m) => mergeGeometries(byMaterial.get(m)!, false));
  if (perMaterial.some((g) => !g)) throw new Error('glove: parts could not be merged');
  const geometry = mergeGeometries(perMaterial as THREE.BufferGeometry[], true);
  if (!geometry) throw new Error('glove: material groups could not be merged');
  for (const g of perMaterial) g?.dispose();
  for (const list of byMaterial.values()) for (const g of list) g.dispose();
  const mesh = new THREE.SkinnedMesh(geometry, materials);
  mesh.name = `${out.name}-mesh`;
  // Bounds don't follow the bones; the hands are always in view anyway.
  mesh.frustumCulled = false;
  out.add(mesh);
  mesh.bind(new THREE.Skeleton(bones, inverses), new THREE.Matrix4());
  return out;
}
