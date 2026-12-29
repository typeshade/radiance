"use typeshade";

// A plane in triangles, all of one shape and nearly equal-sided: the sides are 0.87, 1.06 and 1.12 long.

/** The triangle of the grid that holds a place, and how near the place lies to each of its corners. */
export class Triangle {
  w: vec3;      // the share of each corner: 1 on it, 0 on the side across from it
  v0: vec2;     // the corners, by their whole numbers in the grid
  v1: vec2;
  v2: vec2;

  /** the triangle round the place p. */
  static at(p: vec2): Triangle {
    const s = vec2(p.x, -0.57735027 * p.x + 1.15470054 * p.y);
    const b = floor(s);
    const fr = s - b;
    const fz = 1. - fr.x - fr.y;
    const up = fz > 0.;
    const w = max(select(vec3(-fz, 1. - fr.y, 1. - fr.x), vec3(fz, fr.y, fr.x), up), vec3(0.));
    const v0 = select(b + vec2(1., 1.), b, up);
    const v1 = select(b + vec2(1., 0.), b + vec2(0., 1.), up);
    const v2 = select(b + vec2(0., 1.), b + vec2(1., 0.), up);
    return { w: w, v0: v0, v1: v1, v2: v2 };
  }
  /** the whole numbers of the corner k, 0 to 2 */
  corner(k: i32): vec2 {
    return select(select(this.v2, this.v1, k == 1), this.v0, k == 0);
  }
  /** where the corner with the whole numbers v lies */
  static place(v: vec2): vec2 {
    return vec2(v.x, (v.y + 0.57735027 * v.x) * 0.8660254);
  }
}
