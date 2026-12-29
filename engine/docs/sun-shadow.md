# The sun's shadow near the eye

`shaders/lib-sun.shade.ts` holds the reads of the shadow maps. The ground, the sand and the meshes share it. The near map
reaches 30 m, and a texel of it is 3.1 cm wide.

## The fault

The map holds a leaf in whole texels. A leaf that sways by 3 mm in a frame does not move in the map for some frames, and then
its edge jumps by a texel. A filter of one map shows each jump. A wide filter spreads it over more pixels, and does not remove it.

There was a second fault. A texel was dark when its middle lay in the outline of a voxel. So a voxel of 1.2 texels took one, two or four
texels, by the place where it was. Its shadow blinked while the voxel moved.

## Four maps

`src/frame/near-maps.ts` keeps the near map of the last four frames. Each frame draws one, over the oldest, so a frame draws as much as before.
The texels of each map lie another half texel beside those of the others. The mean of the four has half the texel, and one jump
changes a quarter of the light. Where nothing moves the mean stands still. A shadow is the mean of the last 50 ms at 60 frames a second.

With the soft shadow a voxel takes a whole number of texels that stays while it moves (`putSun` in `shaders/vis.shade.ts`). A random number
of the voxel rounds it up or down, and the mean is the true outline. A device without `atomic-vec2u-min-max` draws the voxels as triangles, which still blink.
There the four maps alone make the shadow calmer.

A map holds the casters of the picture that it was drawn for, made a little wider. The shaders read a map only while that picture holds the picture of now:
a turn of up to 0.09 rad, a way of 0.5 m, the same lens, the same sun and at most 0.15 s. The newest map stands in for each other one.
In a quick turn the shadow is the mean of one, two or three maps, so its edges change a little until the turn ends. A quick turn leaves no trail, and no shadow is missing at the side that comes in.

The three more maps take 50 MB (2048 x 2048 texels of 4 bytes each).

## The soft filter

1. Each map gives four reads, with a smooth weight that falls to 0 at two texels. The four maps are read 1.25 texels from the place, each in a corner of its own.
   A place that is all in the sun or all in the shade is done after these 16 reads.
2. Else the same 16 reads ask once more, for casters more than 1.5 m above the surface. That gives the share of the high casters.
3. Where every caster is high, the result of step 1 stays. Else 16 more reads lie closer to the place, by that share. Beside a low caster all four maps
   are read at the place itself.

There is no noise and no pattern that turns from pixel to pixel. So each single frame is smooth, and the filter needs no temporal filter.
A pixel of the ground that spans more than five texels takes 16 reads over what it spans. Over the last 3 m before 30 m the
near maps and the far one are mixed, and both are read there. The far map keeps its narrow filters.

| Reads of the near maps | narrow | soft |
| --- | --- | --- |
| all in the sun, or all in the shade | 4 (8 on far slopes) | 16 |
| the edge of a high caster | 4 | 32 |
| the edge of a low caster | 4 | 48 |
| a far slope | 8 | 16 |

## The measurement

`bun tools/sun/build.ts`, then `node tools/sun/run.cjs <folder>`. It draws leaves of voxels in the engine's wind over a flat ground, through the
code of `lib-sun.shade.ts` and `near-maps.ts`. A change is the step of a place from frame to frame, in levels of 255. Sun and shade are 110 levels apart.
"Back" counts two changes of 8 or more in a row with opposite signs. On 2026-12-29, with a software GPU:

| Casters | Filter | 8 or more | 16 or more | 32 or more | Mean | Back |
| --- | --- | --- | --- | --- | --- | --- |
| Ground plants, 0.2 to 1 m | spline / soft | 2.03 / 0.11 % | 1.34 / 0.00 % | 0.59 / 0.00 % | 0.56 / 0.34 | 0.09 / 0.00 % |
| Low branches, 2 to 5 m | spline / soft | 1.78 / 0.08 % | 1.17 / 0.00 % | 0.51 / 0.00 % | 0.49 / 0.31 | 0.05 / 0.00 % |
| Crowns, 8 to 20 m | spline / soft | 1.37 / 0.05 % | 0.90 / 0.00 % | 0.40 / 0.00 % | 0.38 / 0.23 | 0.05 / 0.00 % |
| A dense crown, 8 to 20 m | spline / soft | 3.55 / 0.17 % | 2.33 / 0.00 % | 1.03 / 0.00 % | 0.98 / 0.68 | 0.15 / 0.00 % |
| A strong wind, 2 to 20 m | spline / soft | 4.40 / 0.35 % | 2.92 / 0.00 % | 1.29 / 0.00 % | 1.22 / 0.64 | 0.42 / 0.00 % |

`node tools/sun/flicker.cjs <view>` measures a scene of the shipped build with both filters: the change of the picture and the GPU time.
With `TURN={}` it makes a quick turn and a quick walk, and compares each picture with that of a camera that stands there.
That was done in a small scene of crowns, with a turn of 6 rad/s. At most 1.2 % of the pixels differ by 8 levels or more, on the edges of shadows.
The largest difference is 25 levels. From the third picture after the turn there is no difference. A walk of 6 m/s makes none.
The GPU time on a device is not measured yet.

## The switch

`shadow=narrow` shows the filters of before, `shadow=soft` the new one. Without it the tier decides: soft on a desktop and a laptop, narrow
on a phone. `engine.setShadowEdge('narrow')` changes it in one page.
