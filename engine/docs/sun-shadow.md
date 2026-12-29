# The sun's shadow near the eye

`shaders/lib-sun.shade.ts` holds the reads of the shadow maps. The ground, the sand and the meshes share it. The near map
reaches 30 m, and a texel of it is 3.1 cm wide.

## The fault

The map holds a leaf in whole texels. A leaf that sways by 3 mm in a frame does not move in the map for some frames, and then
its edge jumps by a texel. A filter of one map shows each jump. A wide filter spreads it over more pixels, and does not remove it.

## Four maps

`src/frame/near-maps.ts` keeps the near map of the last four frames. Each frame draws one, over the oldest, so a frame draws as much as before.
The texels of each map lie another half texel beside those of the others. The mean of the four has half the texel, and one jump
changes a quarter of the light. Where nothing moves the mean stands still. A shadow is the mean of the last 50 ms at 60 frames a second.

A map holds the casters of the picture that it was drawn for, made a little wider. The shaders read a map only while that picture holds the picture of now:
a turn of up to 0.09 rad, a way of 0.5 m, the same lens, the same sun and at most 0.15 s. The newest map stands in for each other one.
In a quick turn the shadow is the mean of one, two or three maps, so its edges change a little until the turn ends. A quick turn leaves no trail, and no shadow is missing at the side that comes in.

The four maps have the axes of the newest one. So a shader makes one matrix product, and adds one offset for each map (`near0` to `near3` of the Frame uniform).
While the sun moves an older map is read only up to a turn of 0.033 degrees. That is half a texel at 30 m.

### The cost

- Memory: three more maps, 50 MB (2048 x 2048 texels of 4 bytes each). `shadow=narrow` and a phone have two layers and do not pay it. With `hooks=1` the
  layers are always there, because `setShadowEdge` may ask for them.
- The draw: one near map and one far map a frame, as before. The voxels, the triangles and the cut are the same as with the narrow filter.

A first version gave each voxel a whole number of texels by a random number. That opened gaps between the voxels of a closed leaf, and
the ground got up to 7 % too much light. The four maps are as calm without it. So a voxel is drawn as before.

## The soft filter

1. Each map gives one read, 0.75 texels from the place, in a corner of its own. Where the four agree that all is sun or all is shade, that is the result.
2. At an edge each map gives one read more, on the other side of the place and 0.25 texels from it. The result is the mean of the eight.

The filter reaches as far as the narrow one. So a shadow is as dark and as sharp where a low plant touches the ground. It does not get wider below a high caster.
Over the first tenth of the light the second reads come in little by little. Without that the edge has a hard line where the first reads agree.

A leaf takes only one read of each map. It moves itself and is small on the screen. A surface of a mesh that faces away from the sun does the same.
A pixel of the ground that spans more than three texels has its reads all over what it spans.

There is no noise and no pattern that turns from pixel to pixel. So each single frame is smooth, and the filter needs no temporal filter.
Over the last 3 m before 30 m the near maps and the far one are mixed, and both are read there. The far map keeps its narrow filters.

| Reads of the near maps | narrow | soft |
| --- | --- | --- |
| all in the sun, or all in the shade | 4 (8 on far slopes) | 4 |
| a leaf | 4 | 4 |
| the edge of a shadow | 4 | 8 |

### The filters that cost too much

The first version took 16 reads for a place, and 32 or 48 at an edge. On an RTX 2080 the main pass took 40 to 50 % more time in a glade and a walk.
A version with 24 reads at an edge, wider below high casters, had half as many steps of 8 levels or more as this one. Its cost on a device was not measured.
The maps remove the large steps, and that needs only one read of each. More reads remove the small steps.

## The measurement

`bun tools/sun/build.ts`, then `node tools/sun/run.cjs <folder>`. It draws leaves of voxels in the engine's wind over a flat ground, through the
code of `lib-sun.shade.ts` and `near-maps.ts`. A change is the step of a place from frame to frame, in levels of 255. Sun and shade are 110 levels apart.
"Back" counts two changes of 8 or more in a row with opposite signs. On 2026-12-29, with a software GPU, the narrow spline / the soft filter:

| Casters | Reads, soft | 8 or more | 16 or more | 32 or more | Mean | Back | Light, exact |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Low grass, 0.05 to 0.3 m | 5.2 | 1.59 / 1.84 % | 1.06 / 0.14 % | 0.49 / 0.01 % | 0.45 / 0.39 | 0.09 / 0.07 % | 0.908 / 0.909, 0.909 |
| Ground plants, 0.2 to 1 m | 5.6 | 2.03 / 2.42 % | 1.34 / 0.10 % | 0.59 / 0.01 % | 0.56 / 0.52 | 0.09 / 0.10 % | 0.871 / 0.870, 0.870 |
| Low branches, 2 to 5 m | 5.6 | 1.78 / 2.11 % | 1.17 / 0.08 % | 0.51 / 0.01 % | 0.49 / 0.46 | 0.05 / 0.07 % | 0.871 / 0.871, 0.870 |
| Crowns, 8 to 20 m | 5.7 | 1.37 / 1.66 % | 0.90 / 0.05 % | 0.40 / 0.01 % | 0.38 / 0.36 | 0.05 / 0.04 % | 0.872 / 0.870, 0.872 |
| Closed leaves, 2 to 20 m | 6.3 | 1.80 / 2.02 % | 1.17 / 0.03 % | 0.49 / 0.00 % | 0.48 / 0.46 | 0.06 / 0.03 % | 0.685 / 0.684, 0.684 |
| A dense crown, 8 to 20 m | 7.5 | 3.55 / 4.40 % | 2.33 / 0.18 % | 1.03 / 0.02 % | 0.98 / 0.93 | 0.15 / 0.14 % | 0.529 / 0.526, 0.530 |
| A strong wind, 2 to 20 m | 5.6 | 4.40 / 4.75 % | 2.92 / 0.27 % | 1.29 / 0.02 % | 1.22 / 0.96 | 0.42 / 0.29 % | 0.866 / 0.867, 0.868 |

"Reads" is the mean for a place on this ground. Leaves and open ground take four. "Light" is the mean light. The exact one comes from a map whose grid lies elsewhere in each picture.
The page ends with a fault for acne, for a mean light that is off by more than 1 %, and for a hard line where the first reads agree.

So a large step becomes a few steps of 8 to 15. The steps of 16 or more are 7 to 40 times fewer, and those of 8 or more are up to a quarter more.
Some steps are the wind's own. In a calculation of the exact shadow of a scene like a forest, 2.6 % of the steps are 8 or more.
They are 3.6 % when the shadow is the mean of four pictures. Below high crowns the exact shadow has none, and what the filter shows there is the grid of the maps.

`node tools/sun/flicker.cjs <view>` measures a scene of the shipped build with each of the three: the change of the picture and the GPU time.
With `TURN={}` it makes quick turns, a quick walk and quick orbits, and compares each picture with that of a camera that stands there.
That was done with the first version in a small scene of crowns, with a turn of 6 rad/s. At most 1.2 % of the pixels differ by 8 levels or more, on the edges of shadows.
The largest difference is 25 levels. From the third picture after the turn there is no difference. A walk of 6 m/s makes none.
The GPU time of this version on a device is not measured yet.

## The history, a trial

`shadow=history` mixes the value of the sun's shadow with that of earlier frames. It never mixes the picture, so the textures stay as they are.
No tier uses it by default.

1. After the picture, `shaders/contact.shade.ts` (`sun`) finds the point and the normal of each texel from the depth. It reads the four maps with the soft filter there.
2. It finds the same point in the history of the last frame. Where that shows the same surface, half of the value comes from it (`keep` in `src/units/contact.ts`).
3. The ground, the sand and the meshes of the next frame read the result (`kept` in `lib-sun.shade.ts`). It takes the place of their reads of the maps.
4. Where the history does not know the surface, they run the soft filter as before. So no shadow is missing at the side that comes in.

The history has 1280 x 720 texels at each size of the picture. Leaves do not use it, because they move themselves. Past 30 m the far map stays as it is.
The shadow comes one frame late. After a sudden change of the casters, 90 % of the change is there after six frames. The soft filter needs four.

- Memory: 10.1 MB for the history and its work texture, and the 50 MB of the four maps. With `hooks=1` it is always there.
- The GPU time on a device is not measured yet.

`tools/sun` with `?time=1` compares ways to mix over time. On 2026-12-29, with a software GPU and 200 levels between sun and shade.
The share of the places that change by 8 / 16 or more in a frame:

| Casters | narrow | soft | history | exact |
| --- | --- | --- | --- | --- |
| Like a forest | 2.25 / 1.66 % | 4.38 / 1.41 % | 2.12 / 0.10 % | 1.40 / 0.04 % |

There the history has 14 times fewer steps of 16 or more than the soft filter. With 240 levels it has 9 times fewer, and with a wind three times as strong 4 to 6 times.
With 240 levels it has 1.3 times the steps of 8 or more of the narrow filter. `keep` 0.6 brings them under it, and the shadow comes one frame later still.
These numbers are of a page without a camera. The page shows fewer steps than the forest does, so only a device can tell the rest.

In the engine, with a made scene of crowns at 1280 x 720, a still picture has no difference of 8 or more from the soft filter.
The next numbers are of pictures of 480 x 270. With a turn of 3 or 6 rad/s at most 0.9 % of the pixels differ by 8 or more from a camera that stands there. The soft filter has up to 5.4 %.
With an orbit of 1 rad/s both have 1.1 %. With one of 3 rad/s they have 2.5 and 2.9 %. With a walk of 6 m/s the history has 0.1 %, and the soft filter none.

## The switch

`shadow=narrow` shows the filters of before, `shadow=soft` the new one and `shadow=history` the trial. Without it the tier decides: soft on a desktop and a laptop, narrow
on a phone. With `hooks=1`, `__app.setShadowEdge('narrow')` changes it in one page.
