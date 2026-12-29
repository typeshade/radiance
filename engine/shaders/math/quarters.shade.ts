"use typeshade";

// Four places round a middle, each a quarter turn on from another. A filter that reads at them is as wide along each axis, and has no way of its own.

export class Quarters {
  x: vec4;
  y: vec4;

  /** p and its three turns: p, -p, p a quarter turn on, p a quarter turn back */
  static of(p: vec2): Quarters {
    return { x: vec4(p.x, -p.x, -p.y, p.y), y: vec4(p.y, -p.y, p.x, -p.x) };
  }
  /** Spread over the parallelogram with the sides a and b: each place in a row and a column of its own of four by four, so none of the four lies before another
   *  along a side. mirrored: the other way along a, so two sets have eight places */
  over(a: vec2, b: vec2, mirrored: bool): Quarters {
    const s = vec4(-0.125, 0.375, -0.375, 0.125) * select(1., -1., mirrored);
    const t = vec4(-0.375, -0.125, 0.125, 0.375);
    return { x: this.x + a.x * s + b.x * t, y: this.y + a.y * s + b.y * t };
  }
}
