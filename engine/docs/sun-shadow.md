# The sun's shadow near the eye

`shaders/lib-sun.shade.ts` holds the reads of the shadow maps. The ground, the sand and the meshes share it. The near map
reaches 30 m, and a texel of it is 3.1 cm wide.

## The fault

The map holds a leaf in whole texels. A leaf that sways by 3 mm in a frame does not move in the map for some frames, and then
its edge jumps by a texel. The filters read one or two texels each way, so one texel of the map can change the light by 76 %.

## The soft filter

1. 16 reads take the mean of 8 x 8 texels, with a smooth weight that falls to 0 at 3.5 texels. A place that is all in the sun or all in the shade is done.
2. Else the same 16 reads ask once more, for casters more than 1.5 m above the surface. That gives the share of the high casters.
3. Where every caster is high, the result of step 1 stays. Else at most 16 more reads make a filter between 1.75 and 3.5 texels, by that share.

Steps 1 and 3 ask half a texel (1.6 cm) above the surface. So a slope of voxels shades itself no more than with four reads.

There is no noise and no pattern that turns from pixel to pixel. So each single frame is smooth, and the filter needs no temporal filter.
A pixel of the ground that spans more than three texels takes eight more reads over what it spans. Over the last 3 m before 30 m the
two maps are mixed, and both are read there. The far map keeps its narrow filters.

The sun makes a softer edge for a higher caster: 9 cm at 10 m. The filter gives about 12 cm from 1.5 m up, because the map has no more detail
than its texels. Three numbers in `lib-sun.shade.ts` set this: `LEAST`, `MOST` and `HIGH`.

| Reads for each map | narrow | soft |
| --- | --- | --- |
| all in the sun, or all in the shade | 4 (8 on far slopes) | 16 |
| the edge of a high caster | 4 | 32 |
| the edge of a caster close by | 4 | 36 to 48 |
| a far slope | 8 | 24 to 40 |

## The measurement

`bun tools/sun/build.ts`, then `node tools/sun/run.cjs <folder>`. It draws leaves of voxels in the engine's wind over a flat ground, through the
code of `lib-sun.shade.ts`. On 2026-12-29, with a software GPU, over 180 frames of 1/60 s:

| Casters | Filter | Change a frame, rms | Largest | Places that change by more than 0.1 in a frame |
| --- | --- | --- | --- | --- |
| Plants, 0.2 to 1 m | four reads / spline / soft | 0.025 / 0.031 / 0.023 | 0.59 / 0.72 / 0.45 | 1.69 / 1.23 / 1.65 % |
| Branches, 2 to 5 m | four reads / spline / soft | 0.024 / 0.030 / 0.011 | 0.59 / 0.76 / 0.16 | 1.54 / 1.12 / 0.02 % |
| Crowns, 8 to 20 m | four reads / spline / soft | 0.021 / 0.026 / 0.010 | 0.58 / 0.75 / 0.17 | 1.12 / 0.81 / 0.02 % |

So the shadow of a plant lower than 1.5 m still steps nearly as before. Only a finer map can change that, because a wider filter would lose the small shadow.

`node tools/sun/flicker.cjs <view>` measures a scene of the shipped build with both filters: the change of the picture and the GPU time.
The GPU time on a device is not measured yet.

## The switch

`shadow=narrow` shows the filters of before, `shadow=soft` the new one. Without it the tier decides: soft on a desktop and a laptop, narrow
on a phone. `engine.setShadowEdge('narrow')` changes it in one page.
