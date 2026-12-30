"use typeshade";

// Fewer and larger plants with the distance (after Cook, Halstead, Planck and Ryu 2007, "Stochastic Simplification of Aggregate
// Detail"). Past `start` metres the share of the plants that stand falls as (start / d)^2 where the eye looks down on them, so their number
// on a piece of the picture stays about the same. For an eye near the ground they stand one behind the other, and it falls as
// (start / d)^4. Those that stand grow, so that together they cover the ground as before. A plant does not go in one step: it
// shrinks to nothing over the last part of its own way. Nothing changes nearer than `start`.
import { bits } from "../math/bits.shade.ts";
import { murmur32 } from "../math/random.shade.ts";

/** the plants that shrink at a distance, as a share of those that stand in full */
const GOING: f32 = 0.5;
/** the share of `end` where the last plants begin to shrink */
const LAST: f32 = 0.8;
/** plants cover the ground from the side by their height, so fewer do there and they need no growth. The sine of the angle at which the eye looks down on a plant:
 *  up to the first the view is flat, from the second on it is steep */
const FLAT: f32 = 0.05;
const STEEP: f32 = 0.35;

export class Thinning {
  start: f32;   // metres to where every plant stands in its own size. 0: the model has no thinning of this kind
  most: f32;    // a plant grows to so many times its size at most
  end: f32;     // metres past which none stands

  /** the share of the plants that stand in full at d metres. steep: how much of a view from above this is, 0 to 1 */
  share(d: f32, steep: f32): f32 {
    return min(this.start / max(d, 0.001), 1.) ** mix(4., 2., steep);
  }
  /** How large a plant with the place `order` (0 up to 1) stands at d metres, in its own size and before it grows: 1 all of it, 0 it is gone. */
  stands(order: f32, d: f32, steep: f32): f32 {
    const s = this.share(d, steep);
    return clamp((s * (1. + GOING) - order) / (s * GOING), 0., 1.) * (1. - smoothstep(LAST * this.end, this.end, d));
  }
  /** The ground that the plants at d metres cover before they grow, over what all of them cover: the mean of the square of `stands` over all orders */
  covered(d: f32, steep: f32): f32 {
    const s = this.share(d, steep);
    const least = clamp((s * (1. + GOING) - 1.) / (s * GOING), 0., 1.);   // (the last in the order: near `start` it has not shrunk to nothing)
    return s * (1. + GOING / 3. * (1. - least * least * least));
  }
  /** How many times its size a plant at d metres grows to */
  growth(d: f32, steep: f32): f32 {
    return mix(1., clamp(1. / sqrt(this.covered(d, steep)), 1., this.most), steep);
  }
  /** the factor on the size of the plant. up: the sine of the angle at which the eye looks down on it */
  size(order: f32, d: f32, up: f32): f32 {
    const steep = smoothstep(FLAT, STEEP, up);
    return this.stands(order, d, steep) * this.growth(d, steep);
  }
  /** the distance from which a plant with this place in the order is gone in each view */
  gone(order: f32): f32 {
    return min(this.start * sqrt((1. + GOING) / max(order, 0.000001)), this.end);
  }
}

/** The place of a plant in the order in which plants go, 0 up to 1, from its two words (place.shade.ts): its random number, and between two of its 128 steps its place on the map */
export function orderOf(a: u32, b: u32): f32 {
  return (f32(bits(b, 25, 7)) + f32(murmur32(a) >> 8) / 16777216.) / 128.;
}
