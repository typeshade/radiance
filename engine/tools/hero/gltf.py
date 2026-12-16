# Hero tree, offline: read the source glTF (positions, normals, uv, colours, indices) of one primitive.
# Shared by analyse_twigs.py and the hero builder. No third-party glTF library: numpy views of the .bin.
import json
import os
import numpy as np

CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


class Gltf:
    def __init__(self, path):
        self.path = path
        self.dir = os.path.dirname(path)
        with open(path, 'r', encoding='utf8') as f:
            self.g = json.load(f)
        self.bin = np.memmap(os.path.join(self.dir, self.g['buffers'][0]['uri']), dtype=np.uint8, mode='r')

    def acc(self, i):
        a = self.g['accessors'][i]
        bv = self.g['bufferViews'][a['bufferView']]
        dt = np.dtype(CT[a['componentType']])
        n = NC[a['type']]
        off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
        stride = bv.get('byteStride', 0) or dt.itemsize * n
        if stride != dt.itemsize * n:
            raw = np.ndarray((a['count'], n), dtype=dt, buffer=self.bin, offset=off, strides=(stride, dt.itemsize))
            return np.array(raw)
        return np.array(np.frombuffer(self.bin, dtype=dt, count=a['count'] * n, offset=off).reshape(a['count'], n) if n > 1
                        else np.frombuffer(self.bin, dtype=dt, count=a['count'], offset=off))

    def meshes(self):
        return [(i, m['name']) for i, m in enumerate(self.g['meshes'])]

    def material_name(self, p):
        return self.g['materials'][p['material']]['name']

    def prim(self, mesh, mat_suffix):
        """the primitive of mesh `mesh` whose material name ends with mat_suffix: dict of arrays"""
        for p in self.g['meshes'][mesh]['primitives']:
            if self.material_name(p).endswith(mat_suffix):
                a = p['attributes']
                out = {'idx': self.acc(p['indices']).astype(np.int64).reshape(-1, 3), 'material': self.material_name(p)}
                for k, key in (('POSITION', 'pos'), ('NORMAL', 'nrm'), ('TEXCOORD_0', 'uv'), ('COLOR_0', 'c0'), ('COLOR_1', 'c1')):
                    if k in a:
                        out[key] = self.acc(a[k])
                return out
        return None

    def prims(self, mesh):
        return [self.material_name(p) for p in self.g['meshes'][mesh]['primitives']]

    def node_of_mesh(self, mesh):
        for n in self.g['nodes']:
            if n.get('mesh') == mesh:
                return n
        return None
