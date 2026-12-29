"use typeshade";

// The optics of still water (design record 0115, section 2): what a surface mirrors, what is left of a light after a way through the water, and what the
// water sends back. The formulas come from the ocean demo of typeshade/web (optics.shade.ts and glitter.shade.ts). A caller brings each number: there is
// no binding, no wave and no sky here. The ray in the water is the built-in refract(-toEye, normal, 1. / water.index). It always exists for an eye in the air.
// The lights of the engine are over pi, so sentBack and glint are shares times pi, as phaseOf of lib-air.shade.ts.

/** the refractive index of water. The fit of the Ocean Optics Web Book gives 1.334 at 550 nm */
export const WATER_INDEX = 1.33;

/** The least variance that the glint is made with. A mirror with no ripple would show the sun as a point with no size. The ocean demo chose the number:
 *  a deviation of 0.26 degrees */
const LEAST_VARIANCE = 0.00002;
/** The radius of the sun in the sky (radians) */
const SUN_RADIUS = 0.004675;

/** How much surface the ripples hide from a direction, for each part that they show (the Lambda of Smith 1967, as Bruneton, Neyret and Holzschuch 2010 use it).
 *  cosine: of the angle between the direction and the normal, variance: of the slope along one axis. The 2.319 and 1.52 are an approximation of erfc(a),
 *  here over exp(-a * a) */
function smithLambda(cosine: f32, variance: f32): f32 {
  const c = clamp(cosine, 0.001, 0.9999);
  const a = c / sqrt((1. - c * c) * 2. * variance);
  const erfc = 2. / (2.319 * a + sqrt(4. + 1.52 * a * a));
  const root = a * sqrt(Math.PI);
  return max(exp(-a * a) * (1. - root * erfc) / (2. * root), 0.);
}

/** A body of water and the ripples on it that are smaller than a pixel. */
export class Water {
  absorb: vec3;    // the light that a metre takes (1/m)
  scatter: vec3;   // the light that a metre sends back (1/m). What goes on forward is not in it, and is not lost
  index: f32;      // the refractive index: WATER_INDEX
  variance: f32;   // of the slope of those ripples, along one axis. They have no wind, so it is the same along each. 0: a flat mirror

  /** The share of the light that a flat surface mirrors: the exact form of Fresnel, the mean of the two polarisations. cosine: of the angle
   *  between the direction to the eye and the normal */
  mirrored(cosine: f32): f32 {
    const n = this.index;
    const c = clamp(cosine, 0., 1.);
    const t = sqrt(max(1. - (1. - c * c) / (n * n), 0.));   // the same cosine in the water (Snell)
    const across = (c - n * t) / (c + n * t);
    const along = (n * c - t) / (n * c + t);
    return 0.5 * (across * across + along * along);
  }
  /** The mean of that share over the ripples smaller than a pixel (Bruneton, Neyret and Holzschuch 2010, "Real-time Realistic Ocean Lighting using
   *  Seamless Transitions from Geometry to BRDF"). It is a fit on the form of Schlick. So with no ripple and an index of 1.33 it is not the
   *  exact share: at most 0.060 over it, at 6 degrees to the surface, and at most 0.010 under it, at 33 degrees */
  mirroredMean(cosine: f32): f32 {
    const sigma = sqrt(this.variance);
    const least = ((this.index - 1.) / (this.index + 1.)) ** 2.;
    const rise = max(1. - clamp(cosine, 0., 1.), 0.0001) ** (5. * exp(-2.69 * sigma));
    return least + (1. - least) * rise / (1. + 22.7 * sigma * sqrt(sigma));
  }

  /** what a metre takes out of a ray (1/m): the light that it absorbs and the light that it sends back */
  loss(): vec3 {
    return this.absorb + this.scatter;
  }
  /** the share of a light that is left after `way` metres */
  left(way: f32): vec3 {
    return exp(-this.loss() * way);
  }
  /** The light that `way` metres of water send back along the view, for a light of 1 just below a level surface. The light crosses the water down to each
   *  place, and up again. viewDown, lightDown: how steeply the view and the light go down in the water (the sine of the angle to the surface, after the
   *  refraction). The caller brings the light through the surface. Down: times 1 less the mirrored share, and times the sine of the light's angle in the air
   *  over lightDown, because the beam gets wider. Up: times 1 less the mirrored share, over index * index.
   *  `scatter` has only the light that is sent back. So the phase function has no forward lobe: it is even over the half of the directions that go
   *  back, 1 / (2 pi), and 0.5 times pi. This assumes one scattering, and a view and a light that both go down */
  sentBack(way: f32, viewDown: f32, lightDown: f32): vec3 {
    // (the least loss keeps clear water from a division by 0)
    const rate = max(this.loss() * (1. + max(viewDown, 0.) / max(lightDown, 0.05)), vec3(0.0001));
    return 0.5 * this.scatter * (1. - exp(-rate * way)) / rate;
  }

  /** The light of the sun that the ripples smaller than a pixel mirror to the eye, for a sun of 1 (Bruneton, Neyret and Holzschuch 2010): the share of the
   *  ripples that stand right for it, less what other ripples hide. It is at most what a flat mirror shows of the sun's disc. That is still up to
   *  46,000 for a low sun, so the caller limits what it writes into a target of half floats. The normal faces the eye. toEye, sun: the directions to them, of length 1 */
  glint(normal: vec3, toEye: vec3, sun: vec3): f32 {
    const middle = toEye + sun;
    const size = max(length(middle), 0.0001);
    const rise = dot(middle, normal);
    const up = rise / size;
    const cosSun = dot(sun, normal);
    // (no ripple has a slope of 20. An eye and a sun in opposite directions have no middle, and end here too)
    if (cosSun <= 0. || up <= 0.05) {
      return 0.;
    }
    const variance = max(this.variance, LEAST_VARIANCE);
    const slope = middle / rise - normal;   // of the ripple that mirrors the sun to the eye
    const density = exp(-0.5 * dot(slope, slope) / variance) / (2. * variance);   // (times pi)
    const cosEye = max(dot(toEye, normal), 0.01);
    const masking = 1. + smithLambda(cosEye, variance) + smithLambda(cosSun, variance);
    const disc = 1. / (SUN_RADIUS * SUN_RADIUS);   // (a sun of 1 over the solid angle of its disc, times pi)
    return this.mirrored(dot(toEye, middle) / size) * min(density / (4. * up ** 4. * cosEye * masking), disc);
  }
}
