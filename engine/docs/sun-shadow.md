# The sun's shadow near the eye

`shaders/lib-sun.shade.ts` holds the reads of the shadow maps. The ground, the sand and the meshes share it. The near map
reaches 30 m, and a texel of it is 3.1 cm wide.

## The fault

The map holds a leaf in whole texels. A leaf that sways by 3 mm in a frame does not move in the map for some frames. Then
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

The sun is 0.53 degrees wide. So the edge of a shadow is as wide as 0.0093 of the way from the caster to the ground.
That is 14 cm for a crown 15 m up the light, and 2 mm for low grass.
Crowns lie in the near map as squares of about 9 cm. A filter of one width for all casters shows them as squares, and an edge of the right width does not.
This is the way of percentage closer soft shadows (Fernando 2005).

1. Each map gives one read, 1.2 texels from the place, in a corner of its own. Where the four agree that all is sun or all is shade, that is the result.
2. At an edge the same four places are read again, for the casters more than 8 m up the light alone. That gives the share of the shade that comes from high up.
3. Each map gives two reads more. The share of step 2 moves their places: from 0.4 and 0.7 texels to 0.8 and 1.9.
4. The result is the mean of the twelve reads of steps 1 and 3.

Where all casters are low, the filter is as wide as the edge of a caster 9 m up the light. Where all are high, it is that of 14 m. In between it changes little by little.
At a low plant it is as wide as the filter before (`1b0498d`), so a contact shadow is as dark and as sharp. A narrower one shows the texels.
The further reads come in little by little over the first 12 % of the light. Without that the edge has a hard line where the first reads agree.

The four places of a step are a quarter turn apart (`shaders/math/quarters.shade.ts`), so the filter is as wide along each axis of the map.
The first reads end the reach of the filter: 2.1 texels. Further out they leave a gap in the middle, and small spots of light get a dark dot there.
So the shadow of a crown 20 m up is still sharper than a real one.

A leaf takes only one read of each map. It moves itself and is small on the screen. A surface of a mesh that faces away from the sun does the same.
A pixel of the ground that spans more than three texels has its reads all over what it spans, and a little beyond.

There is no noise and no pattern that turns from pixel to pixel. So each single frame is smooth, and the filter needs no temporal filter.
Over the last 3 m before 30 m the near maps and the far one are mixed, and both are read there. The far map keeps its narrow filters. Its texels are wider than the soft edge.

| Reads of the near maps | narrow | soft of `1b0498d` | soft |
| --- | --- | --- | --- |
| all in the sun, or all in the shade | 4 (8 on far slopes) | 4 | 4 |
| a leaf | 4 | 4 | 4 |
| the edge of a shadow | 4 | 12 | 16 |
| the edge of a shadow where a pixel of the ground spans many texels | 8 | 8 | 8 |

The GPU time of the 16 reads on a device is not measured yet.

### The squares of the crowns

`tools/sun` draws crowns of 9 cm squares and holds the light against an exact shadow. That one has no map: 256 rays over the disc of the sun, and round leaves of the same area.
On 2026-12-29, with a software GPU, wind off, and 200 levels between sun and shade. "Off" is the root of the mean square of the difference, in levels.
"Steepest" is the mean of the steepest hundredth of the picture, in levels a centimetre.

| Casters | Off: narrow | `1b0498d` | now | Steepest: narrow | `1b0498d` | now | exact |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Crowns, 8 to 20 m up | 27.9 | 21.0 | 14.5 | 47.0 | 37.5 | 32.5 | 21.6 |
| Crowns, 8 to 12 m up | 17.6 | 10.0 | 7.6 | 46.9 | 37.0 | 30.8 | 24.9 |
| Crowns, 18 to 22 m up | 35.6 | 30.2 | 22.1 | 46.9 | 37.0 | 30.8 | 11.2 |
| A dense crown, 8 to 20 m up | 39.0 | 29.8 | 21.5 | 47.0 | 41.3 | 33.9 | 22.9 |
| Squares, 4 to 6 m up | 13.2 | 11.0 | 10.8 | 46.9 | 37.0 | 35.3 | 50.3 |
| Low grass | 47.7 | 47.9 | 47.5 | 102.2 | 94.0 | 93.4 | 212.9 |
| Ground plants, 0.2 to 1 m | 37.6 | 39.0 | 38.2 | 45.3 | 35.7 | 36.5 | 219.2 |

What was tried on the way, for the dense crown (off 21.5 now):

- Twelve reads at an edge, without one of the two of step 3, and with first reads 1.4 texels out: off 20.3.
  But the light has 1.6 to 2.1 times as many steps of 16 or more as with `1b0498d`.
- First reads 1.4 texels out: off 19.2, with dark dots in small spots of light.
- Depths from `textureGather`: not possible with this compiler. Its runtime gives a plain sampler the type "filtering", and WebGPU refuses that for a depth texture.
  `textureLoad` of a depth texture is refused by the compiler.

A phone has one map and the narrow filter, so the squares do show there. A near map with half the texels a side is a cheap cure. With it the same page gives 29.3 for the dense crown, not 39.0.
But the shadow of low grass gets weaker (mean light 0.950, not 0.914). It is not done.

### The filters that cost too much

The first version took 16 reads for a place, and 32 or 48 at an edge. On an RTX 2080 the main pass took 40 to 50 % more time in a glade and a walk.
A version with 24 reads at an edge, wider below high casters, had half as many steps of 8 levels or more as this one. Its cost on a device was not measured.
The version with 8 reads at an edge (`ff760d3`) is the one that the tables below call the first cheap one.
One read of each map splits a large step into smaller ones. More reads split it further.

## In a real forest

These numbers are from an RTX 2080 at five places on the ground of a real forest, with msaa, wind and a still camera. A change is the step of a pixel
from frame to frame, in levels of 255. The columns are the narrow filter, the version with 16 to 48 reads (`ccf0e1b`) and the first cheap one (`ff760d3`).

| Place | rms | 8 or more, % | 16 or more, % |
| --- | --- | --- | --- |
| q | 2.81, 1.89, 2.20 | 1.00, 1.38, 1.17 | 0.66, 0.26, 0.54 |
| r | 3.74, 1.52, 2.30 | 1.08, 0.83, 1.63 | 0.70, 0.05, 0.48 |
| j | 5.11, 2.24, 2.86 | 1.38, 2.33, 2.50 | 1.02, 0.29, 0.83 |
| g | 6.67, 2.32, 3.35 | 2.01, 2.50, 3.99 | 1.53, 0.21, 1.17 |
| m | 6.73, 2.50, 3.50 | 2.32, 2.75, 4.34 | 1.71, 0.27, 1.22 |

- The first cheap version has only 18 to 31 % fewer steps of 16 or more than the narrow filter. It has more steps of 8 or more, up to twice as many.
- The floor gets 1.5 % more light with it, and 5.5 % more with `ccf0e1b`.
- In the main pass it takes 0.13 ms more at 1280x720. At 2560x1440 it takes 0.39 ms more in a glade and 0.33 ms more in a walk.
- In a turn of 3 and 6 rad/s, 2.50 and 2.24 % of the pixels are more than 16 levels off a still camera's. With `ccf0e1b` they were 0.34 and 0.66 %.
  They match 2 to 3 frames after the stop, and no shadow is missing.

The version `1b0498d`, with 12 reads at an edge, has 17 to 26 % fewer steps of 16 or more there than the one with 8. Steps of 8 or more fall by 4 to 12 %.
They stay above those of the narrow filter at each of the five places, and are 1.7 to 1.9 times as many at g and m.

### Why the test page missed it

The test page promised 7 to 40 times fewer steps of 16 or more. Its light had 110 levels between sun and shade, and that was too few.
Four maps and eight reads split one step into parts. With 110 levels most parts are below 16. With 200 levels many are above it.
The narrow filter shows how many levels a place has: the more there are, the more of its steps are 32 or more. The five places are like 100 to 240 levels.

With those levels and nothing else changed, the page comes near the forest for three of the five places. The steps of 16 or more still differ there, by up to 0.5. Each number is a part of the narrow filter's:

| Place, levels | `ccf0e1b`: rms, 8, 16 | `ff760d3`: rms, 8, 16 | `1b0498d`, page only |
| --- | --- | --- | --- |
| j, forest | 0.44, 1.69, 0.28 | 0.56, 1.81, 0.81 | |
| j, page, 180 | 0.34, 0.89, 0.05 | 0.48, 1.82, 0.65 | 0.42, 1.74, 0.30 |
| g, forest | 0.35, 1.24, 0.14 | 0.50, 1.99, 0.76 | |
| g, page, 240 | 0.34, 1.64, 0.22 | 0.48, 2.02, 1.19 | 0.42, 2.22, 0.71 |
| m, forest | 0.37, 1.19, 0.16 | 0.52, 1.87, 0.71 | |
| m, page, 200 | 0.34, 1.11, 0.09 | 0.48, 1.90, 0.84 | 0.42, 1.97, 0.43 |

At the places q and r the page still gives too few steps of 16 or more: 0.03 and 0.05 where the forest has 0.82 and 0.69. The cause is not known.
One level for a whole place is too simple, and the plants there move in the picture too.

The page also draws two or four frames while the wind stands, as a tool may do that lets frames go by. That adds steps of 16 or more and does not close the gap at q.

The turn has another cause. At 3 rad/s two of the four maps serve the picture, and at 6 rad/s one.
A calculation compared the light of those maps with that of all four, for both versions. The tight filter differs 4 to 9 times as often with two maps and 2.5 to 4 times with one.
The forest has 7.4 and 3.4 times. So the choice of the maps is right, and the tight filter shows the grid of a single map more.

## The measurement

`bun tools/sun/build.ts`, then `node tools/sun/run.cjs <folder>`. It draws leaves of voxels in the engine's wind over a flat ground, through the
code of `lib-sun.shade.ts` and `near-maps.ts`. Sun and shade are 200 levels apart. With `like=1` as the query it also prints the comparison with the forest.
"Back" counts two changes of 8 or more in a row with opposite signs. With `squares=1` it stops after the squares of the crowns.
On 2026-12-29, with a software GPU and 60 frames, the narrow spline / the soft filter of `1b0498d` / the soft filter:

| Casters | Reads | 8 or more, % | 16 or more, % | 32 or more, % | Mean | Back, % |
| --- | --- | --- | --- | --- | --- | --- |
| Low grass, 0.05 to 0.3 m | 4 / 6.3 / 7.7 | 1.87 / 3.72 / 3.78 | 1.40 / 0.77 / 0.76 | 0.91 / 0.07 / 0.08 | 0.77 / 0.65 / 0.67 | 0.13 / 0.22 / 0.23 |
| Ground plants, 0.2 to 1 m | 4 / 7.2 / 9.2 | 2.42 / 4.91 / 4.97 | 1.80 / 0.89 / 0.89 | 1.15 / 0.05 / 0.05 | 0.96 / 0.84 / 0.86 | 0.13 / 0.29 / 0.29 |
| Low branches, 2 to 5 m | 4 / 7.2 / 9.2 | 2.22 / 4.55 / 4.59 | 1.64 / 0.79 / 0.79 | 1.05 / 0.04 / 0.05 | 0.87 / 0.78 / 0.80 | 0.10 / 0.24 / 0.25 |
| Crowns, 8 to 20 m | 4 / 7.2 / 9.1 | 1.59 / 3.44 / 3.13 | 1.18 / 0.61 / 0.62 | 0.75 / 0.03 / 0.05 | 0.63 / 0.59 / 0.59 | 0.07 / 0.15 / 0.14 |
| Closed leaves, 2 to 20 m | 4 / 8.5 / 11.3 | 2.19 / 4.50 / 4.24 | 1.61 / 0.61 / 0.70 | 1.01 / 0.02 / 0.04 | 0.84 / 0.75 / 0.77 | 0.07 / 0.12 / 0.12 |
| A dense crown, 8 to 20 m | 4 / 11.0 / 14.8 | 4.19 / 8.90 / 8.24 | 3.12 / 1.62 / 1.61 | 1.99 / 0.10 / 0.18 | 1.66 / 1.53 / 1.57 | 0.19 / 0.43 / 0.45 |
| A strong wind, 2 to 20 m | 4 / 7.2 / 9.2 | 5.27 / 9.10 / 9.01 | 3.96 / 2.17 / 2.19 | 2.55 / 0.09 / 0.14 | 2.12 / 1.58 / 1.62 | 0.56 / 0.87 / 0.91 |

"Reads" is the mean for a place on this ground. Leaves and open ground take four.
The page ends with a fault for acne and for a mean light that is off by more than 1 %. A hard line where the first reads agree is a fault too.

So the soft filter flickers about as much as the one before. Steps of 32 or more are up to twice as many below crowns, and are at most 0.18 % of the places.
Against the narrow filter, those of 32 or more are all but gone, and those of 16 or more are about half as many. Those of 8 or more are up to twice as many.
Leaves still take four reads. On the page they have 2 to 10 % fewer steps of 16 or more than with the four reads of the narrow filter.

### What did not help enough

These come from a calculation with 200 levels, for the same scenes and the filter of `1b0498d`. Steps of 8 or more did not fall to the level of the narrow filter with any of them:

- 16 reads at an edge, as tight as now: no fewer steps of 8 or more than with 12.
- 16 reads that lie further apart: 1.6 times the narrow filter's, but small shadows get visibly paler.
- 20 reads with a wide smooth filter: 1.2 times, and as pale.
- Eight maps, with 12 reads at an edge: 1.7 to 2 times, for 67 MB more.

A part of the steps is the wind's own. The exact shadow, with no map, has 0.6 to 0.9 times the narrow filter's steps of 8 or more.

`node tools/sun/flicker.cjs <view>` measures a scene of the shipped build with both filters: the change of the picture and the GPU time.
It draws one frame for each step of the wind. With `TURN={}` it makes a quick turn and a quick walk, and compares each picture with that of a camera that stands there.

## The switch

`shadow=narrow` shows the filters of before, `shadow=soft` the new one. Without it the tier decides: soft on a desktop and a laptop, narrow
on a phone. With `hooks=1`, `__app.setShadowEdge('narrow')` changes it in one page.
