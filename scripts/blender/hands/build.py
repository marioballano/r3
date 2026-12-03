"""r3 VR gloves: headless Blender build.

A late-80s data glove: a VPL-style black glove (perforated back shell, segmented finger
plates over light seams), neon fibre-optic strips along every finger, and on the left
forearm a Power Glove-style keypad unit whose screen projects r3's wrist display.

Usage (from the repo root):
  blender -b --factory-startup --gpu-backend vulkan \
      --python scripts/blender/hands/build.py -- [--export OUT_DIR] [--render OUT_DIR]

Rig contract (the same as taylorslair's gnvr robot hands, so the runtime is shared):
  glove-<side> root (identity = the controller grip space)
    <joint> empties, flat, named exactly like the WebXR hand joints, rest = 'relaxed'
      <code>_<material> meshes in that joint's frame
    laser-emitter (child of the index metacarpal), wrist-screen (left only, child of the wrist)
WebXR joint frames: -Z along the bone towards the fingertip, +Y out of the back of the hand.
The wrist frame (left hand): +X thumb side, +Y back of the hand, +Z towards the elbow.
Poses: src/xr/hands/handPoses.json (parent-relative; right = mirror of left).
src/xr/hands/rigidSkin.ts merges the parts into one rigidly skinned mesh per material.
Glove geometry is exported with export_yup=False, so the coordinates are written as-is.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
sys.path.insert(0, HERE)

import bmesh  # noqa: E402
import bpy  # noqa: E402
from mathutils import Matrix, Quaternion, Vector  # noqa: E402
from mathutils.bvhtree import BVHTree  # noqa: E402

from common import (ANGLE_SOCKET, collection, disc, forget_smooth_group, hex_rgb, hull, lathe, look_at,  # noqa: E402
                    principled, reset_scene, smooth_by_angle_group, sphere, torus, transform, tri_count)

POSE_FILE = os.path.join(ROOT, 'src/xr/hands/handPoses.json')
DATA = json.load(open(POSE_FILE))
FINGERS: dict[str, list[str]] = DATA['fingers']
BUDGET_TRIS = 6000  # per hand

CODES = {'wrist': 'W'}
for f, chain in FINGERS.items():
    for i, j in enumerate(chain):
        CODES[j] = f'{f[0].upper()}{i}'

CYAN = '#00f0ff'


def materials():
    return {
        'black': principled('glove_black', hex_rgb('#16151c'), 0.0, 0.5),
        'seam': principled('glove_seam', hex_rgb('#d4d6de'), 0.0, 0.6),
        'plastic': principled('glove_plastic', hex_rgb('#8b8e96'), 0.0, 0.42),
        'sleeve': principled('glove_sleeve', hex_rgb('#16151c'), 0.0, 0.5),
        'glow': principled('glove_glow', hex_rgb(CYAN), 0.0, 0.4, emission=hex_rgb(CYAN), strength=6.0),
    }


# ---------------------------------------------------------------- pose maths

def joint_local(pose: str, joint: str, mirror: bool) -> Matrix:
    a = DATA['poses'][pose][joint]
    if mirror:
        p, q = (-a[0], a[1], a[2]), Quaternion((a[6], a[3], -a[4], -a[5]))
    else:
        p, q = (a[0], a[1], a[2]), Quaternion((a[6], a[3], a[4], a[5]))
    return Matrix.LocRotScale(Vector(p), q, None)


def pose_world(pose: str, mirror: bool) -> dict[str, Matrix]:
    out = {'wrist': joint_local(pose, 'wrist', mirror)}
    for chain in FINGERS.values():
        parent = out['wrist']
        for j in chain:
            out[j] = parent @ joint_local(pose, j, mirror)
            parent = out[j]
    return out


def child_offset(chain: list[str], i: int) -> Vector:
    """Where the next joint sits in joint i's frame (left hand)."""
    return Vector(DATA['poses']['relaxed'][chain[i + 1]][:3])


# ---------------------------------------------------------------- primitives

def tube(a, b, profile, seg: int = 10, sx: float = 1.0, sy: float = 1.0) -> bmesh.types.BMesh:
    """A lathe along a→b. profile: (radius, t) pairs with t in [0, 1]; r = 0 makes a pole."""
    a, b = Vector(a), Vector(b)
    length = (b - a).length
    bm = lathe([(r, t * length) for r, t in profile], seg, (sx, sy))
    z = (b - a).normalized()
    x = Vector((1, 0, 0))
    if abs(x.dot(z)) > 0.9:
        x = Vector((0, 1, 0))
    x = (x - z * x.dot(z)).normalized()
    y = z.cross(x)
    if y.y < 0:
        x, y = -x, -y
    rot = Matrix((x, y, z)).transposed().to_4x4()
    return transform(bm, Matrix.Translation(a) @ rot)


def rod(r: float):
    return [(0, 0), (r, 0), (r, 1), (0, 1)]


def cuboid(c, size, chamfer: float = 0.0) -> bmesh.types.BMesh:
    """An axis-aligned box centred on c; chamfer bevels the top edges."""
    cx, cy, cz = c
    hx, hy, hz = (s / 2 for s in size)
    pts = []
    for sx in (-1, 1):
        for sz in (-1, 1):
            pts.append((cx + sx * hx, cy - hy, cz + sz * hz))
            if chamfer:
                pts.append((cx + sx * hx, cy + hy - chamfer, cz + sz * hz))
                pts.append((cx + sx * (hx - chamfer), cy + hy, cz + sz * (hz - chamfer)))
            else:
                pts.append((cx + sx * hx, cy + hy, cz + sz * hz))
    return hull(pts)


def oriented(bm: bmesh.types.BMesh, at: Vector, normal: Vector) -> bmesh.types.BMesh:
    """Moves a +Z-facing part to `at`, facing `normal`."""
    q = Vector((0, 0, 1)).rotation_difference(normal)
    return transform(bm, Matrix.Translation(at) @ q.to_matrix().to_4x4())


# ---------------------------------------------------------------- the glove

class Parts:
    """Collects bmeshes per (joint, material) in that joint's frame."""

    def __init__(self, world: dict[str, Matrix]):
        self.parts: dict[tuple[str, str], list[bmesh.types.BMesh]] = {}
        self.world = world
        self.sleeve = (0.0, 0.0)
        self.keys: dict[str, list[float]] = {}

    def add(self, joint: str, mat: str, bm: bmesh.types.BMesh):
        self.parts.setdefault((joint, mat), []).append(bm)

    def from_wrist(self, joint: str) -> Matrix:
        """Wrist frame → this joint's frame (relaxed pose)."""
        return self.world[joint].inverted() @ self.world['wrist']

    def add_w(self, joint: str, mat: str, bm: bmesh.types.BMesh):
        """Adds a part authored in the wrist frame to another joint."""
        self.add(joint, mat, transform(bm, self.from_wrist(joint)))


# Padded finger radius at the knuckle (the gnvr bone radii plus glove padding).
R0 = {'thumb': 0.0102, 'index': 0.0092, 'middle': 0.0095, 'ring': 0.0089, 'pinky': 0.0079}


def plate(z0: float, z1: float, w: float, ylo: float, yhi: float, front_round: float = 0.0):
    """Dorsal finger plate from z0 to z1 (z1 < z0): a rounded box over the top of the finger."""
    def section(z, k, drop):
        top = yhi - drop
        return [(sx * w * k, ylo, z) for sx in (-1, 1)] + [(sx * w * k, ylo + (top - ylo) * 0.55, z) for sx in (-1, 1)] \
            + [(sx * w * 0.8 * k, top - (top - ylo) * 0.08, z) for sx in (-1, 1)] + [(sx * w * 0.36 * k, top, z) for sx in (-1, 1)]
    c = 0.0014
    pts = section(z0, 0.86, 0.0012) + section(z0 - c, 1.0, 0) + section(z1 + c, 1.0, 0) + section(z1, 0.86, 0.0012)
    if front_round:
        pts += section(z1 - front_round * 0.6, 0.62, (yhi - ylo) * 0.35) + section(z1 - front_round, 0.25, (yhi - ylo) * 0.6)
    return hull(pts)


def phalanx(P: Parts, joint: str, length: float, r: float, *, last: bool, fat: float = 1.0):
    """One finger segment: padded core, a seam band at the joint, a dorsal plate and a fibre strip."""
    tip = r * 0.55 if last else 0.0
    rc = r * fat
    if last:
        prof = [(0, 0), (rc * 0.8, 0), (rc * 0.95, 0.1), (rc * 0.92, 0.6), (rc * 0.7, 0.88), (rc * 0.35, 0.97), (0, 1)]
    else:
        prof = [(0, 0), (rc * 0.8, 0), (rc * 0.96, 0.14), (rc * 0.96, 0.84), (rc * 0.8, 1), (0, 1)]
    P.add(joint, 'black', tube((0, 0, r * 0.25), (0, 0, -(length + tip)), prof, 10, 1.0, 0.86))
    # The light seam showing in the gap between plates (the white stripes of the VPL glove).
    P.add(joint, 'seam', tube((0, 0, 0.0026), (0, 0, -0.0026), rod(rc * 0.9), 10, 1.0, 0.86))
    w = r * 1.02
    ylo, yhi = r * 0.2, r * 1.08
    z1 = -(length - 0.0032) if not last else -(length + tip * 0.15)
    P.add(joint, 'black', plate(-0.0036, z1, w, ylo, yhi, front_round=tip * 0.75 if last else 0.0))
    # Fibre-optic strip down the middle of the plate.
    y = yhi + 0.0005
    P.add(joint, 'glow', tube((0, y, -0.0048), (0, y, z1 + 0.0026), rod(0.0008), 4))


def build_parts(side: str) -> tuple[Parts, dict[str, tuple[str, Matrix]]]:
    """The glove for `side`, authored as a left hand (right is mirrored later).

    Returns the parts and the marker nodes: name → (joint, matrix in that joint's frame).
    """
    left = side == 'left'
    W = pose_world('relaxed', False)
    P = Parts(W)
    wrist_inv = W['wrist'].inverted()
    markers: dict[str, tuple[str, Matrix]] = {}

    # ---- fingers: [metacarpal, proximal, (intermediate,) distal, tip]
    for f, chain in FINGERS.items():
        bones = chain[:-1]
        sizes = (1.15, 1.0, 0.84) if f == 'thumb' else (None, 1.0, 0.88, 0.78)
        for i, j in enumerate(bones):
            if sizes[i] is None:
                continue  # finger metacarpals live inside the palm body
            v = child_offset(chain, i)
            last = i == len(bones) - 1
            if f == 'thumb' and i == 0:
                # Thumb metacarpal: the fat thenar pad, a ball at its base, plate and fibre on top.
                r = R0['thumb'] * 1.22
                P.add(j, 'black', tube((0, 0, 0.008), (0, 0, -v.length), [(0, 0), (r * 0.7, 0), (r, 0.2), (r, 0.8), (r * 0.82, 1), (0, 1)], 10, 1.0, 0.85))
                P.add(j, 'black', plate(-0.004, -(v.length - 0.003), r * 0.9, r * 0.25, r * 0.98))
                P.add(j, 'glow', tube((0, r * 0.98 + 0.0005, -0.006), (0, r * 0.98 + 0.0005, -(v.length - 0.0055)), rod(0.0008), 4))
                continue
            phalanx(P, j, v.length, R0[f] * sizes[i], last=last)

    # ---- palm body and the perforated back shell (wrist frame)
    ms = {f: (wrist_inv @ W[FINGERS[f][0]]).translation for f in ('index', 'middle', 'ring', 'pinky')}
    ks = {f: (wrist_inv @ W[FINGERS[f][1]]).translation for f in ('index', 'middle', 'ring', 'pinky')}

    def across(t: float, pad: float):
        row = [ms[f].lerp(ks[f], t) for f in ('index', 'middle', 'ring', 'pinky')]
        row[0] = row[0] + Vector((pad, 0, 0))
        row[-1] = row[-1] - Vector((pad, 0, 0))
        return row

    def dome(rows, top: float, bottom: float, bulge: float):
        pts = []
        for row in rows:
            xs = [p.x for p in row]
            mid, half = (max(xs) + min(xs)) / 2, (max(xs) - min(xs)) / 2 or 1
            for p in row:
                u = (p.x - mid) / half
                pts += [p + Vector((0, top + bulge * (1 - u * u), 0)), p + Vector((0, bottom, 0))]
        return pts

    def wrist_row(z: float, k: float = 1.0):
        return [Vector((x * k, -0.004, z)) for x in (0.021, 0.008, -0.008, -0.022)]

    body = [wrist_row(0.004), across(0.0, 0.0085), across(0.5, 0.0095), across(0.96, 0.0085)]
    P.add('wrist', 'black', hull(dome(body, 0.009, -0.0135, 0.003)))
    # Light rim under the shell edge, then the raised shell itself.
    rim_rows = [wrist_row(-0.002, 0.95), across(0.06, 0.0062), across(0.5, 0.0068), across(0.9, 0.006)]
    P.add('wrist', 'seam', hull(dome(rim_rows, 0.0112, 0.0055, 0.0038)))
    shell_rows = [wrist_row(-0.004, 0.9), across(0.06, 0.005), across(0.5, 0.0056), across(0.89, 0.0048)]
    shell = hull(dome(shell_rows, 0.0132, 0.0062, 0.0042))
    bvh = BVHTree.FromBMesh(shell)
    P.add('wrist', 'black', shell)

    def on_shell(x: float, z: float, lift: float = 0.0):
        hit, n, _, _ = bvh.ray_cast(Vector((x, 0.1, z)), Vector((0, -1, 0)))
        if hit is None:
            return None, None
        return hit + n * lift, n

    # Fibres run from the interface box at the back of the wrist over the shell to each
    # knuckle (on the metacarpals, so each glows with its finger); the glowing perforations
    # sit in the lanes between them.
    starts = {'index': 0.009, 'middle': 0.003, 'ring': -0.003, 'pinky': -0.009}
    z_box = -0.0165

    def fibre_xz(f: str, t: float) -> Vector:
        k = ks[f]
        return Vector((starts[f], 0, z_box)).lerp(Vector((k.x * 0.92, 0, k.z + 0.009)), t)

    for f in starts:
        pts = []
        for s in range(7):
            q = fibre_xz(f, s / 6)
            at, _ = on_shell(q.x, q.z, 0.0008)
            if at is not None:
                pts.append(at)
        for p0, p1 in zip(pts, pts[1:]):
            P.add_w(FINGERS[f][0], 'glow', tube(p0, p1 + (p1 - p0).normalized() * 0.0005, rod(0.0008), 4))

    order = ['index', 'middle', 'ring', 'pinky']
    for t in (0.3, 0.45, 0.6, 0.75, 0.9):
        lanes = [fibre_xz(a, t).lerp(fibre_xz(b, t), 0.5) for a, b in zip(order, order[1:])]
        edge_i = fibre_xz('index', t) + Vector((0.0062, 0, 0))
        edge_p = fibre_xz('pinky', t) - Vector((0.0062, 0, 0))
        for q in [edge_i, *lanes, edge_p]:
            at, n = on_shell(q.x, q.z, 0.0003)
            if at is not None:
                P.add('wrist', 'glow', oriented(disc(0.0018, 8), at, n))

    # The interface box at the back of the wrist, where the fibres gather.
    box_top, _ = on_shell(0.0, -0.004)
    by = box_top.y
    P.add('wrist', 'plastic', cuboid((0.0, by + 0.002, -0.004), (0.026, 0.0085, 0.022), chamfer=0.0028))
    P.add('wrist', 'glow', cuboid((0.0, by + 0.0035, -0.0152), (0.018, 0.0022, 0.0012)))

    # Thenar pad: fills the palm towards the thumb's base.
    tb = (wrist_inv @ W[FINGERS['thumb'][0]]).translation
    P.add('wrist', 'black', tube((0.010, -0.007, 0.002), tb + Vector((-0.002, 0.002, 0.004)), [(0, 0), (0.008, 0), (0.0118, 0.3), (0.0108, 0.8), (0.007, 1), (0, 1)], 10, 1.0, 0.9))

    # ---- cuff (wrist frame, forearm along +Z); the left one is a gauntlet under the keypad.
    cuff_len = 0.094 if left else 0.03
    cx, cy, rx, ry = -0.001, -0.004, 0.0265, 0.0185
    # The arm end is closed by a shallow recessed cap behind a light lip, so it reads as a cuff
    # opening (with the arm inside) rather than a solid black bulb.
    prof = [(0, 0), (0.95, 0), (1.0, 0.04), (1.02, 0.5), (1.0, 0.97), (0.88, 1.0), (0.7, 0.9), (0.0, 0.84)]
    P.add('wrist', 'black', tube((cx, cy, -0.003), (cx, cy, cuff_len), prof, 16, rx, ry))
    lip = transform(torus(1.0, 0.0022 / rx, 24, 5), Matrix.Diagonal((rx * 0.97, ry * 0.97, rx, 1)))
    P.add('wrist', 'seam', transform(lip, Matrix.Translation((cx, cy, cuff_len - 0.0012))))
    ring = transform(torus(1.0, 0.0016 / rx, 24, 4), Matrix.Diagonal((rx * 1.03, ry * 1.03, rx, 1)))
    P.add('wrist', 'glow', transform(ring, Matrix.Translation((cx, cy, 0.008))))
    # A dark sleeve out of the cuff, widening like a forearm; the runtime fades it out towards the
    # elbow (it would otherwise end in an open pipe), over SLEEVE = (start, end) along the wrist's +Z.
    s0, s1 = cuff_len - 0.008, cuff_len + 0.13
    P.add('wrist', 'sleeve', tube((cx, cy, s0), (cx, cy, s1), [(0.95, 0), (1.0, 0.25), (1.12, 1)], 16, rx, ry))
    markers_sleeve = (s0 + 0.012, s1)

    # ---- left: the Power Glove keypad unit on the forearm
    if left:
        y0, y1 = cy + ry * 0.55, cy + ry + 0.0105  # housing bottom (inside the cuff) and top deck
        z0, z1 = 0.012, 0.092
        hx = 0.03
        pts = []
        for z, k in ((z0, 0.92), (z0 + 0.004, 1.0), (z1 - 0.004, 0.96), (z1, 0.88)):
            pts += [(s * hx * k, y0, z) for s in (-1, 1)]
            pts += [(s * hx * k, y1 - 0.004, z) for s in (-1, 1)]
            pts += [(s * (hx * k - 0.004), y1 - (0.0012 if z in (z0, z1) else 0), z) for s in (-1, 1)]
        P.add('wrist', 'plastic', hull(pts))
        top = y1
        # Screen: a dark window in a glowing frame, nearest the hand.
        sz0, sz1, sw = 0.017, 0.039, 0.021
        P.add('wrist', 'black', cuboid((0, top + 0.0002, (sz0 + sz1) / 2), (sw * 2, 0.0014, sz1 - sz0)))
        fw = 0.0011
        for z in (sz0 - fw / 2, sz1 + fw / 2):
            P.add('wrist', 'glow', cuboid((0, top + 0.0004, z), (sw * 2 + fw * 2, 0.0014, fw)))
        for x in (-sw - fw / 2, sw + fw / 2):
            P.add('wrist', 'glow', cuboid((x, top + 0.0004, (sz0 + sz1) / 2), (fw, 0.0014, sz1 - sz0)))
        markers['wrist-screen'] = ('wrist', Matrix.Translation((0, top + 0.001, (sz0 + sz1) / 2)))
        # Keys, laid out to be read like a watch (forearm palm-down across the body): seen from
        # the eyes, up is the little-finger side (-X) and right is towards the fingers (-Z).
        # Each key goes to P.keys as [x, z, half x, half z, top y] (wrist frame), exported for
        # the runtime's poke detection and glowing labels (src/xr/wrist/keypad.ts).
        def key(kid: str, x: float, z: float, hx: float, hz: float, h: float, mat: str = 'black', round_: bool = False):
            if round_:
                P.add('wrist', mat, tube((x, top - 0.0005, z), (x, top + h, z), rod(hx), 12))
            else:
                P.add('wrist', mat, cuboid((x, top + h / 2 - 0.0004, z), (hx * 2, h + 0.0008, hz * 2), min(hx, hz) * 0.28))
            P.keys[kid] = [x, z, hx, hz, top + h]

        # Number grid, phone layout: 1 2 3 / 4 5 6 / 7 8 9 / back 0 forward.
        cols = (0.064, 0.0562, 0.0484)
        rows = (-0.0205, -0.0127, -0.0049, 0.0029)
        labels = ('1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'fwd')
        for i, kid in enumerate(labels):
            key(kid, rows[i // 3], cols[i % 3], 0.0031, 0.0031, 0.0021)
        # D-pad, top left: one cross, four pokeable arms.
        dx, dz, arm = -0.013, 0.0795, 0.0052
        P.add('wrist', 'black', cuboid((dx, top + 0.001, dz), (0.0150, 0.003, 0.005), 0.0007))
        P.add('wrist', 'black', cuboid((dx, top + 0.001, dz), (0.005, 0.003, 0.0150), 0.0007))
        for kid, ox, oz in (('up', -arm, 0), ('down', arm, 0), ('left', 0, arm), ('right', 0, -arm)):
            P.keys[kid] = [dx + ox, dz + oz, 0.0026, 0.0026, top + 0.0025]
        # B and A, below it (B left, A right), and PROG / ENTER bars under them.
        key('b', 0.0045, 0.085, 0.0034, 0.0034, 0.0022, round_=True)
        key('a', 0.0045, 0.0745, 0.0034, 0.0034, 0.0022, round_=True)
        key('prog', 0.0165, 0.085, 0.0019, 0.0044, 0.0017, 'seam')
        key('enter', 0.0165, 0.0745, 0.0019, 0.0044, 0.0017, 'seam')
        # Under the number grid: a dark plate carrying the WRIST OS logo and one LED per tab
        # (decor: ids starting with '_' are drawn by the runtime but not pokeable).
        P.add('wrist', 'black', cuboid((0.0178, top + 0.0002, 0.0562), (0.0136, 0.0012, 0.0232), 0.0004))
        P.keys['_logo'] = [0.0146, 0.0562, 0.0030, 0.0105, top + 0.0009]
        for i in range(4):
            P.keys[f'_led{i}'] = [0.0215, 0.0634 - i * 0.0048, 0.0012, 0.0012, top + 0.0009]

    # ---- laser lens on the index knuckle, slightly towards the thumb
    j = FINGERS['index'][0]
    k = ks['index']
    at, _ = on_shell(k.x - 0.003, k.z + 0.012, 0.0)
    lens = Vector((at.x, at.y + 0.0026, at.z))
    P.add_w(j, 'plastic', tube(lens + Vector((0, -0.0012, 0.008)), lens + Vector((0, 0, -0.002)), [(0, 0), (0.0036, 0), (0.0036, 0.85), (0.0031, 1), (0, 1)], 10))
    P.add_w(j, 'glow', tube(lens + Vector((0, 0, -0.0018)), lens + Vector((0, 0, -0.0032)), rod(0.0024), 10))
    markers['laser-emitter'] = (j, P.from_wrist(j) @ Matrix.Translation(lens + Vector((0, 0, -0.0032))))
    P.sleeve = markers_sleeve
    return P, markers


def finish(ob, mat):
    ob.data.materials.append(mat)
    for p in ob.data.polygons:
        p.use_smooth = True
    sm = ob.modifiers.new('smooth', 'NODES')
    sm.node_group = smooth_by_angle_group()
    sm[ANGLE_SOCKET] = math.radians(50)


def build_hand(side: str, mats, col) -> tuple[bpy.types.Object, dict[str, bpy.types.Object]]:
    mirror = side == 'right'
    P, markers = build_parts(side)
    root = bpy.data.objects.new(f'glove-{side}', None)
    col.objects.link(root)
    root['sleeve'] = list(P.sleeve)  # glTF extras → userData.sleeve
    if P.keys:
        root['keys'] = {k: [round(v, 5) for v in vals] for k, vals in P.keys.items()}  # → userData.keys
    joints = {}
    for j, m in pose_world('relaxed', mirror).items():
        e = bpy.data.objects.new(j, None)
        e.empty_display_size = 0.004
        col.objects.link(e)
        e.parent = root
        e.matrix_basis = m
        joints[j] = e
    flip = Matrix.Diagonal((-1, 1, 1, 1))
    for (j, key), bms in P.parts.items():
        bm = bmesh.new()
        for part in bms:
            me = bpy.data.meshes.new('_tmp')
            part.to_mesh(me)
            part.free()
            bm.from_mesh(me)
            bpy.data.meshes.remove(me)
        if mirror:
            bmesh.ops.transform(bm, matrix=flip, verts=bm.verts)
            bmesh.ops.reverse_faces(bm, faces=bm.faces)
        me = bpy.data.meshes.new(f'{CODES[j]}_{key}')
        bm.to_mesh(me)
        bm.free()
        ob = bpy.data.objects.new(f'{CODES[j]}_{key}', me)
        col.objects.link(ob)
        ob.parent = joints[j]
        finish(ob, mats[key])
    for name, (j, m) in markers.items():
        e = bpy.data.objects.new(name, None)
        col.objects.link(e)
        e.parent = joints[j]
        e.matrix_basis = (flip @ m @ flip) if mirror else m
    return root, joints


def apply_pose(joints, pose: str, mirror: bool):
    for j, m in pose_world(pose, mirror).items():
        joints[j].matrix_basis = m


def export(root, path):
    bpy.ops.object.select_all(action='DESELECT')
    for ob in [root, *root.children_recursive]:
        ob.select_set(True)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format='GLB',
        use_selection=True,
        export_yup=False,
        export_apply=True,
        export_texcoords=False,
        export_normals=True,
        export_tangents=False,
        export_materials='EXPORT',
        export_image_format='NONE',
        export_animations=False,
        export_skins=False,
        export_morph=False,
        export_lights=False,
        export_cameras=False,
        export_extras=True,
    )
    print('EXPORTED', path, os.path.getsize(path))


# ---------------------------------------------------------------- review renders

def lights():
    w = bpy.data.worlds.new('r3')
    bpy.context.scene.world = w
    bg = w.node_tree.nodes['Background']
    bg.inputs['Color'].default_value = (0.012, 0.004, 0.03, 1)
    bg.inputs['Strength'].default_value = 1.0

    def area(name, loc, energy, color, size=0.5):
        ld = bpy.data.lights.new(name, 'AREA')
        ld.energy = energy
        ld.color = color
        ld.size = size
        ob = bpy.data.objects.new(name, ld)
        bpy.context.scene.collection.objects.link(ob)
        ob.location = loc
        look_at(ob, Vector((0, 0, 0)))
    # Scene is Z-up here (the glTF Y-up hand is rotated onto it).
    area('key', (-0.6, -0.8, 0.9), 40, (1.0, 0.95, 0.9))
    area('fill', (0.9, -0.6, 0.2), 10, (0.6, 0.8, 1.0))
    area('rim_c', (0.3, 0.9, 0.6), 35, (0.0, 0.94, 1.0))
    area('rim_m', (-0.7, 0.6, -0.3), 25, (1.0, 0.17, 0.84))


def render(roots_joints, out_dir, res):
    sc = bpy.context.scene
    sc.render.engine = 'BLENDER_EEVEE'
    sc.render.resolution_x = res
    sc.render.resolution_y = res
    sc.view_settings.view_transform = 'AgX'
    sc.view_settings.look = 'AgX - Punchy'
    sc.eevee.taa_render_samples = 32
    lights()
    up = bpy.data.objects.new('yup', None)
    sc.collection.objects.link(up)
    up.rotation_euler = (math.radians(90), 0, 0)
    cam_data = bpy.data.cameras.new('cam')
    cam_data.lens = 60
    cam_data.clip_start = 0.01
    cam = bpy.data.objects.new('cam', cam_data)
    sc.collection.objects.link(cam)
    sc.camera = cam
    for _side, (root, _j) in roots_joints.items():
        root.parent = up
    # (pose, view, eye in the wrist frame: x thumb side (left hand), y back of the hand, z forearm, target z)
    shots = [
        ('relaxed', 'back', (0.0, 0.42, -0.06), -0.06),
        ('relaxed', 'palm', (0.02, -0.42, -0.06), -0.06),
        ('point', 'side', (0.4, 0.06, -0.07), -0.06),
        ('grip', 'player', (0.09, 0.24, 0.3), -0.03),
        ('point', 'player', (0.09, 0.24, 0.3), -0.03),
        ('fist', 'hero', (0.22, 0.26, -0.22), -0.03),
    ]
    os.makedirs(out_dir, exist_ok=True)
    for side, (root, joints) in roots_joints.items():
        for other, (r2, _) in roots_joints.items():
            for c in [r2, *r2.children_recursive]:
                c.hide_render = other != side
        my_shots = list(shots)
        if side == 'left':
            my_shots.append(('grip', 'keypad', (0.03, 0.26, 0.26), 0.04))
        for pose, view, eye, tz in my_shots:
            apply_pose(joints, pose, side == 'right')
            bpy.context.view_layer.update()
            w = joints['wrist'].matrix_world
            ex, ey, ez = eye
            if side == 'right':
                ex = -ex
            target = w @ Vector((0, 0, tz))
            cam.location = w @ Vector((ex, ey, ez + tz))
            up_dir = (w.to_3x3() @ Vector((0, 1, 0))) if view in ('side', 'player', 'hero', 'keypad') else (w.to_3x3() @ Vector((0, 0, -1)))
            d = (target - cam.location).normalized()
            x = d.cross(up_dir).normalized()
            y = x.cross(d)
            cam.matrix_world = Matrix.Translation(cam.location) @ Matrix((x, y, -d)).transposed().to_4x4()
            sc.render.filepath = os.path.join(out_dir, f'glove_{side}_{pose}_{view}.png')
            bpy.ops.render.render(write_still=True)
            print('RENDERED', sc.render.filepath)


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument('--export')
    ap.add_argument('--render')
    ap.add_argument('--res', type=int, default=700)
    ap.add_argument('--sides', default='left,right')
    a = ap.parse_args(argv)
    sides = a.sides.split(',')
    if a.export:
        for side in sides:
            reset_scene()
            forget_smooth_group()
            mats = materials()
            root, _ = build_hand(side, mats, collection('hand'))
            tris = tri_count(root.children_recursive)
            print(f'TRIS {side} {tris}')
            assert tris <= BUDGET_TRIS, f'{side} hand: {tris} tris > {BUDGET_TRIS}'
            export(root, os.path.join(a.export, f'glove-{side}.glb'))
    if a.render:
        reset_scene()
        forget_smooth_group()
        mats = materials()
        built = {s: build_hand(s, mats, collection(f'hand_{s}')) for s in sides}
        for s, (root, _) in built.items():
            print(f'TRIS {s} {tri_count(root.children_recursive)}')
        render(built, a.render, a.res)


main()
