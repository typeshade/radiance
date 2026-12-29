"use typeshade";

// The kernel `spread` as it was before it wrote the textures itself: it packed the texels into a buffer, and four copies took the buffer into the
// textures. tools/gi/texels_entry.ts holds the new kernel to it, bit for bit, and times both on a real GPU. It goes when that is measured.
import { bits, cubeIndex, hasBit } from "../../shaders/math/bits.shade.ts";
import { Rgb9e5 } from "../../shaders/math/packed.shade.ts";

class Gi {
  sun: vec4;
  sunCol: vec4;
  sky: vec4;
  shadow: mat4;
  map: vec4;
  land: vec4;
}
class Run {
  a: vec4u;
}
declare const u: uniform<Gi>;
declare const run: uniform<Run>;
declare const cells: storage<array<u32>>;
declare const raw: storage<array<vec4u>>;
declare const texels: storage<array<u32>, "read_write">;

const CELLS: u32 = 131072;
const LAYER: u32 = 2048;
const TEXTURE: u32 = 270336;

// the cell c of volume lv (any whole numbers: it wraps)
function cellAt(lv: u32, c: vec3<i32>): u32 {
  const w = vec3u(u32(c.x & 63), u32(c.y & 31), u32(c.z & 63));
  return (lv * 256 + (w.x >> 3) + (w.y >> 3) * 8 + (w.z >> 3) * 32) * 512 + cubeIndex(w & vec3u(7), 3);
}
@compute([64, 1, 1])
export function spread(gid: builtin<"global_invocation_id">): void {
  const lv = run.a.x;
  const w = vec3<i32>(i32(gid.x & 63), i32(bits(gid.x, 6, 5)), i32(gid.x >> 11));
  const at = cellAt(lv, w);
  // a cell in rock takes the light of the open ones round it with a small weight: it shows only where a read finds no open cell
  const open = (cells[at] >> 31) != 0;
  const st = select(u32(134217727), cells[at], open);
  let j = vec3(0.);
  let dr = vec3(0.);
  let dg = vec3(0.);
  let db = vec3(0.);
  let thin = 0.;
  let s = 0.;
  for (let i: u32 = 0; i < 27; i++) {
    if (!hasBit(st, i)) {
      continue;
    }
    const o = vec3<i32>(i32(i % 3), i32((i / 3) % 3), i32(i / 9)) - 1;
    const r = raw[cellAt(lv, w + o)];
    if (r.y == 0) {
      continue;
    }
    // (a cell farther off says less of this place: its ways fill the gaps between the cell's own)
    const f = exp(-u.land.w * f32(o.x * o.x + o.y * o.y + o.z * o.z)) * unpack4x8snorm(r.y).w;
    const l = Rgb9e5.unpack(r.x) * f;
    j = j + l;
    dr = dr + unpack4x8snorm(r.y).xyz * l.r;
    dg = dg + unpack4x8snorm(r.z).xyz * l.g;
    db = db + unpack4x8snorm(r.w).xyz * l.b;
    thin = thin + f * unpack4x8snorm(r.w).w;
    s = s + f;
  }
  const have = select(0.06, 1., open) * select(0., 1., s > 0.);
  const m = max(j, vec3(0.0000001));
  const at0 = (lv * 66 + 1) * LAYER + gid.x;
  const light = Rgb9e5.pack(j * (have / max(s, 0.0001)));
  const red = pack4x8snorm(vec4(dr / m.r, 1.) * have);
  const green = pack4x8snorm(vec4(dg / m.g, 1.) * have);
  const blue = pack4x8snorm(vec4(db / m.b, thin / max(s, 0.0001)) * have);
  show(at0, light, red, green, blue);
  if (w.z == 63) {
    show(at0 - CELLS, light, red, green, blue);
  }
  if (w.z == 0) {
    show(at0 + CELLS, light, red, green, blue);
  }
}
function show(at: u32, light: u32, red: u32, green: u32, blue: u32): void {
  texels[at] = light;
  texels[at + TEXTURE] = red;
  texels[at + TEXTURE * 2] = green;
  texels[at + TEXTURE * 3] = blue;
}
