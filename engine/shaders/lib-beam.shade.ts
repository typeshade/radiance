"use typeshade";

// The light of the sun as lines through a shadow map, and where they meet the ground. The maps that are made from the near shadow map share it (crowns.shade.ts, casters.shade.ts).

/** the light that goes through a place of a shadow map: from the depth 0 on, a metre a metre */
export class Beam {
  from: vec3;
  way: vec3;     // away from the sun
  metre: f32;    // the depth of a metre

  /** m: world -> clip of the map, uv: the place */
  static at(m: mat4, uv: vec2): Beam {
    const x = vec3(m[0].x, m[1].x, m[2].x);
    const y = vec3(m[0].y, m[1].y, m[2].y);
    const z = vec3(m[0].z, m[1].z, m[2].z);
    const at = vec3(uv.x * 2. - 1. - m[3].x, 1. - uv.y * 2. - m[3].y, -m[3].z);
    const metre = length(z);
    return { from: x * (at.x / dot(x, x)) + y * (at.y / dot(y, y)) + z * (at.z / dot(z, z)), way: z / metre, metre: metre };
  }
  /** How far on it meets the ground: metres, and by how much the last step was off. eye: where the search begins (x, z), heightTex: the scene's height samples, size: metres across them */
  ground(eye: vec2, heightTex: texture_2d<f32>, size: f32): vec2 {
    let s = (this.from.y - groundAt(heightTex, eye, size)) / max(-this.way.y, 0.05);
    let was = s;
    for (let k: u32 = 0; k < 4; k++) {
      was = s;
      s = (this.from.y - groundAt(heightTex, this.from.xz + this.way.xz * s, size)) / max(-this.way.y, 0.05);
    }
    return vec2(s, abs(s - was));
  }
}
/** the height of the ground, straight between its samples */
function groundAt(heightTex: texture_2d<f32>, p: vec2, size: f32): f32 {
  const n = f32(textureDimensions(heightTex, 0).x);
  const u = clamp((p / size + 0.5) * (n - 1.), vec2(0.), vec2(n - 1.001));
  const c = floor(u);
  const f = u - c;
  const i = vec2i(i32(c.x), i32(c.y));
  const a = mix(textureLoad(heightTex, i, 0).x, textureLoad(heightTex, i + vec2i(1, 0), 0).x, f.x);
  const b = mix(textureLoad(heightTex, i + vec2i(0, 1), 0).x, textureLoad(heightTex, i + vec2i(1, 1), 0).x, f.x);
  return mix(a, b, f.y);
}
