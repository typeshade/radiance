"use typeshade";

/** A rotation in space, as a unit quaternion. As a field of a stored record it is one vec4: the record keeps its bytes. */
export class Quat {
  xyzw: vec4;   // xyz the axis times the sine of half the turn, w the cosine of half the turn

  static of(xyzw: vec4): Quat {
    return { xyzw: xyzw };
  }
  /** the turn by `angle` about the y axis, which stands upright */
  static aboutY(angle: f32): Quat {
    return Quat.of(vec4(0., sin(angle * 0.5), 0., cos(angle * 0.5)));
  }
  /** the shortest turn that takes +y to `up`, a unit vector that does not point straight down */
  static fromUp(up: vec3): Quat {
    return Quat.of(normalize(vec4(up.z, 0., -up.x, 1. + up.y)));
  }
  /** From one word: the three smaller numbers in 10 bits each, x first, and in the two highest bits which one is left out. That one
   *  is the largest, and it is not below zero: the length of 1 gives it back. */
  static unpack(word: u32): Quat {
    const v = (vec3(f32(word & 1023), f32((word >> 10) & 1023), f32((word >> 20) & 1023)) / 1023. - 0.5) * 1.41421356;
    const big = sqrt(max(1. - dot(v, v), 0.));
    const i = word >> 30;
    let q = vec4(v.x, v.y, v.z, big);
    if (i == 0) {
      q = vec4(big, v.x, v.y, v.z);
    } else if (i == 1) {
      q = vec4(v.x, big, v.y, v.z);
    } else if (i == 2) {
      q = vec4(v.x, v.y, big, v.z);
    }
    return Quat.of(q);
  }

  /** `v`, turned */
  rotate(v: vec3): vec3 {
    // (one read: the rotation may lie in a buffer)
    const q = this.xyzw;
    const t = 2. * cross(q.xyz, v);
    return v + q.w * t + cross(q.xyz, t);
  }
  /** the turn `first`, and this one after it */
  times(first: Quat): Quat {
    const a = this.xyzw;
    const b = first.xyzw;
    return Quat.of(vec4(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz)));
  }
  /** the turn back */
  inverse(): Quat {
    const q = this.xyzw;
    return Quat.of(vec4(-q.xyz, q.w));
  }
}
