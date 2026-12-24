"use typeshade";

// What the weather of a scene is made with (src/units/weather.ts, docs/weather.md), once when the scene opens:
// - noise: a volume of smooth noise that repeats, its slope in rgb and its value in alpha. One read of it gives a rock's surface a
//   number that goes on over the edges of pieces and of their uvs.
// - soften: a coarser level of it. fade: a coarser level of a painting, its colour weighed by how much paint there is.
declare const words: storage<array<u32>, "read_write">;

function hash3(p: vec3u): vec3 {
  let h = (p.x * 0x8DA6B343) ^ (p.y * 0xD8163841) ^ (p.z * 0xCB1AB31F);
  h = (h ^ (h >> 13)) * 0x85EBCA6B;
  const a = h ^ (h >> 16);
  const b = (a * 0xC2B2AE35) ^ (a >> 15);
  const c = (b * 0x27D4EB2F) ^ (b >> 14);
  return vec3(f32(a & 65535), f32(b & 65535), f32(c & 65535)) / 32767.5 - 1.;
}

// gradient noise with `n` cells a side that repeats after them: xyz the slope a side of the volume, w the value (about -0.7 .. 0.7)
function waves(p: vec3, n: u32): vec4 {
  const at = p * f32(n);
  const i = vec3u(floor(at));
  const f = fract(at);
  const u = f * f * f * (f * (f * 6. - 15.) + 10.);
  const du = 30. * f * f * (f * (f - 2.) + 1.);
  let v = 0.;
  let d = vec3(0.);
  for (let k: u32 = 0; k < 8; k++) {
    const c = vec3u(k & 1, (k >> 1) & 1, k >> 2);
    const g = hash3((i + c) % n + vec3u(n, n * 3, n * 7));
    const o = f - vec3(c);
    const s = select(1. - u, u, c == vec3u(1, 1, 1));
    const e = select(-du, du, c == vec3u(1, 1, 1));
    const h = dot(g, o);
    const w = s.x * s.y * s.z;
    v = v + w * h;
    d = d + g * w + h * vec3(e.x * s.y * s.z, s.x * e.y * s.z, s.x * s.y * e.z);
  }
  return vec4(d * f32(n), v);
}

// (the slope in units of 20 a side)
function wordOf(s: vec4): u32 {
  const q = vec4u(clamp(vec4(s.xyz / 20. * 0.5 + 0.5, s.w * 0.75 + 0.5), vec4(0.), vec4(1.)) * 255. + 0.5);
  return q.x | (q.y << 8) | (q.z << 16) | (q.w << 24);
}
const SIDE: u32 = 64;
// the finest level lies in the words from 0, the next ones after it (units/weather.ts); rows of 64 words, the least that a copy to a texture takes
@compute([4, 4, 4])
export function noise(gid: builtin<"global_invocation_id">): void {
  const p = (vec3(gid) + 0.5) / f32(SIDE);
  words[gid.x + SIDE * (gid.y + SIDE * gid.z)] = wordOf(waves(p, 4) + waves(p, 8) * 0.55 + waves(p, 16) * 0.3);
}
class Level {
  at: vec4u;   // x, y: the first word of the level above and of this one, z: its side
}
declare const level: uniform<Level>;
@compute([4, 4, 4])
export function soften(gid: builtin<"global_invocation_id">): void {
  const n = level.at.z;
  if (gid.x >= n || gid.y >= n || gid.z >= n) {
    return;
  }
  let s = vec4u(0, 0, 0, 0);
  for (let k: u32 = 0; k < 8; k++) {
    const q = gid * 2 + vec3u(k & 1, (k >> 1) & 1, k >> 2);
    const w = words[level.at.x + q.x + SIDE * (q.y + 2 * n * q.z)];
    s = s + vec4u(w & 255, (w >> 8) & 255, (w >> 16) & 255, w >> 24);
  }
  const m = (s + 4) >> vec4u(3, 3, 3, 3);
  words[level.at.y + gid.x + SIDE * (gid.y + n * gid.z)] = m.x | (m.y << 8) | (m.z << 16) | (m.w << 24);
}

declare const paintIn: texture_2d<f32>;
declare const paintOut: texture_storage_2d<"rgba8unorm", "write">;
@compute([8, 8, 1])
export function fade(gid: builtin<"global_invocation_id">): void {
  const size: vec2u = textureDimensions(paintOut);
  if (gid.x >= size.x || gid.y >= size.y) {
    return;
  }
  let s = vec4(0.);
  for (let k: u32 = 0; k < 4; k++) {
    const c = textureLoad(paintIn, gid.xy * 2 + vec2u(k & 1, k >> 1), 0);
    s = s + vec4(c.rgb * c.a, c.a);
  }
  textureStore(paintOut, gid.xy, vec4(s.rgb / max(s.a, 0.001), s.a / 4.));
}
