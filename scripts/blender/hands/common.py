"""Mesh helpers for the r3 glove build (Blender 5.x, headless).

Trimmed from taylorslair's scripts/blender/gnvr_robot (common.py, parts.py, materials.py).
"""
from __future__ import annotations

import math
from typing import Iterable, Sequence

import bmesh
import bpy
from mathutils import Matrix, Vector


def hex_rgb(h: str) -> tuple[float, float, float]:
    """sRGB hex -> linear RGB."""
    h = h.lstrip('#')
    out = []
    for i in range(3):
        c = int(h[i * 2:i * 2 + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return tuple(out)  # type: ignore[return-value]


def reset_scene() -> None:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for block in (bpy.data.meshes, bpy.data.materials, bpy.data.images, bpy.data.cameras, bpy.data.lights):
        for item in list(block):
            block.remove(item)


def collection(name: str) -> bpy.types.Collection:
    col = bpy.data.collections.get(name) or bpy.data.collections.new(name)
    if col.name not in bpy.context.scene.collection.children:
        bpy.context.scene.collection.children.link(col)
    return col


def principled(name: str, color, metallic: float, roughness: float, emission=None, strength: float = 0.0) -> bpy.types.Material:
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    bsdf = mat.node_tree.nodes['Principled BSDF']
    bsdf.inputs['Base Color'].default_value = (*color, 1)
    bsdf.inputs['Metallic'].default_value = metallic
    bsdf.inputs['Roughness'].default_value = roughness
    if emission is not None:
        bsdf.inputs['Emission Color'].default_value = (*emission, 1)
        bsdf.inputs['Emission Strength'].default_value = strength
    return mat


def lathe(profile: Sequence[tuple[float, float]], segments: int = 32, scale_xy: tuple[float, float] = (1.0, 1.0)) -> bmesh.types.BMesh:
    """Revolves (radius, z) points around Z. Points with radius 0 become poles."""
    bm = bmesh.new()
    rings: list = []
    for r, z in profile:
        if r <= 1e-6:
            rings.append(bm.verts.new((0, 0, z)))
            continue
        rings.append([bm.verts.new((math.cos(s / segments * math.tau) * r * scale_xy[0], math.sin(s / segments * math.tau) * r * scale_xy[1], z)) for s in range(segments)])
    for a, b in zip(rings, rings[1:]):
        if isinstance(a, list) and isinstance(b, list):
            for s in range(segments):
                bm.faces.new((a[s], a[(s + 1) % segments], b[(s + 1) % segments], b[s]))
        elif isinstance(a, list):
            for s in range(segments):
                bm.faces.new((a[s], a[(s + 1) % segments], b))
        elif isinstance(b, list):
            for s in range(segments):
                bm.faces.new((a, b[(s + 1) % segments], b[s]))
    bm.normal_update()
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def transform(bm: bmesh.types.BMesh, m: Matrix) -> bmesh.types.BMesh:
    bmesh.ops.transform(bm, matrix=m, verts=bm.verts)
    return bm


def sphere(r: float, u: int = 12, v: int = 8) -> bmesh.types.BMesh:
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=u, v_segments=v, radius=r)
    return bm


def disc(r: float, seg: int = 8) -> bmesh.types.BMesh:
    """A filled circle in the XY plane, facing +Z."""
    bm = bmesh.new()
    bmesh.ops.create_circle(bm, cap_ends=True, cap_tris=False, segments=seg, radius=r)
    for f in bm.faces:
        if f.normal.z < 0:
            f.normal_flip()
    return bm


def torus(major: float, minor: float, seg: int = 32, ring: int = 10) -> bmesh.types.BMesh:
    """In the XY plane."""
    profile = [(major + math.cos(a) * minor, math.sin(a) * minor) for a in (i / ring * math.tau for i in range(ring))]
    bm = bmesh.new()
    rings = []
    for s in range(seg):
        a = s / seg * math.tau
        rings.append([bm.verts.new((math.cos(a) * r, math.sin(a) * r, z)) for r, z in profile])
    for s in range(seg):
        a, b = rings[s], rings[(s + 1) % seg]
        for i in range(ring):
            bm.faces.new((a[i], b[i], b[(i + 1) % ring], a[(i + 1) % ring]))
    bm.normal_update()
    return bm


def hull(points) -> bmesh.types.BMesh:
    bm = bmesh.new()
    for p in points:
        bm.verts.new(Vector(p))
    bmesh.ops.convex_hull(bm, input=bm.verts)
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if not v.link_faces], context='VERTS')
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def copy(bm: bmesh.types.BMesh) -> bmesh.types.BMesh:
    return bm.copy()


def tri_count(obs: Iterable[bpy.types.Object]) -> int:
    dg = bpy.context.evaluated_depsgraph_get()
    total = 0
    for ob in obs:
        if ob.type != 'MESH':
            continue
        me = ob.evaluated_get(dg).to_mesh()
        total += sum(len(p.vertices) - 2 for p in me.polygons)
        ob.evaluated_get(dg).to_mesh_clear()
    return total


def look_at(ob: bpy.types.Object, target: Vector) -> None:
    d = Vector(target) - ob.location
    ob.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()


_SMOOTH_GROUP = None
ANGLE_SOCKET = 'Socket_1'


def forget_smooth_group() -> None:
    global _SMOOTH_GROUP
    _SMOOTH_GROUP = None


def smooth_by_angle_group():
    """Equivalent of 'Shade Auto Smooth' as a geometry-nodes group (Blender 4.1+ removed auto smooth)."""
    global _SMOOTH_GROUP
    if _SMOOTH_GROUP:
        return _SMOOTH_GROUP
    ng = bpy.data.node_groups.new('SmoothByAngle', 'GeometryNodeTree')
    ng.interface.new_socket('Geometry', in_out='INPUT', socket_type='NodeSocketGeometry')
    ang = ng.interface.new_socket('Angle', in_out='INPUT', socket_type='NodeSocketFloat')
    assert ang.identifier == ANGLE_SOCKET, ang.identifier
    ng.interface.new_socket('Geometry', in_out='OUTPUT', socket_type='NodeSocketGeometry')
    n = ng.nodes
    gi, go = n.new('NodeGroupInput'), n.new('NodeGroupOutput')
    angle = n.new('GeometryNodeInputMeshEdgeAngle')
    cmp = n.new('FunctionNodeCompare')
    cmp.data_type = 'FLOAT'
    cmp.operation = 'GREATER_THAN'
    sharp = n.new('GeometryNodeSetShadeSmooth')
    sharp.domain = 'EDGE'
    notn = n.new('FunctionNodeBooleanMath')
    notn.operation = 'NOT'
    l = ng.links
    l.new(angle.outputs['Unsigned Angle'], cmp.inputs[0])
    l.new(gi.outputs[1], cmp.inputs[1])
    l.new(cmp.outputs[0], notn.inputs[0])
    l.new(gi.outputs[0], sharp.inputs[0])
    l.new(notn.outputs[0], sharp.inputs['Shade Smooth'])
    l.new(sharp.outputs[0], go.inputs[0])
    _SMOOTH_GROUP = ng
    return ng
