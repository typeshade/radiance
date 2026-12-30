# The sun's shadow near the eye

`shaders/lib-sun.shade.ts` holds the reads of the shadow maps. The ground, the sand and the meshes share it. The near map
reaches 30 m, and a texel of it is 3.1 cm wide.

A desktop uses `shadow=rays` in a scene with crowns: `docs/sun-rays.md`. It takes the four maps and the history from this page, and has a filter of its own.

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

1. Each map gives one read, 0.72 texels from the place along both axes, in a corner of its own. Where the four agree that all is sun or all is shade, that is the result.
2. At an edge each map gives two reads more, to the two sides of the first one. The result is the mean of the twelve.

The filter reaches as far as the narrow one. So a shadow is as dark and as sharp where a low plant touches the ground. It does not get wider below a high caster.
Over the first tenth of the light the further reads come in little by little. Without that the edge has a hard line where the first reads agree.

A leaf takes only one read of each map. It moves itself and is small on the screen. A surface of a mesh that faces away from the sun does the same.
A pixel of the ground that spans more than three texels has its reads all over what it spans.

There is no noise and no pattern that turns from pixel to pixel. So each single frame is smooth, and the filter needs no temporal filter.
Over the last 3 m before 30 m the near maps and the far one are mixed, and both are read there. The far map keeps its narrow filters.

| Reads of the near maps | narrow | soft |
| --- | --- | --- |
| all in the sun, or all in the shade | 4 (8 on far slopes) | 4 |
| a leaf | 4 | 4 |
| the edge of a shadow | 4 | 12 (8 where a pixel of the ground spans many texels) |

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

The version of now, with 12 reads at an edge, has 17 to 26 % fewer steps of 16 or more there than the one with 8. Steps of 8 or more fall by 4 to 12 %.
They stay above those of the narrow filter at each of the five places, and are 1.7 to 1.9 times as many at g and m.

### Why the test page missed it

The test page promised 7 to 40 times fewer steps of 16 or more. Its light had 110 levels between sun and shade, and that was too few.
Four maps and eight reads split one step into parts. With 110 levels most parts are below 16. With 200 levels many are above it.
The narrow filter shows how many levels a place has: the more there are, the more of its steps are 32 or more. The five places are like 100 to 240 levels.

With those levels and nothing else changed, the page comes near the forest for three of the five places. The steps of 16 or more still differ there, by up to 0.5. Each number is a part of the narrow filter's:

| Place, levels | `ccf0e1b`: rms, 8, 16 | `ff760d3`: rms, 8, 16 | Now, page only |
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
"Back" counts two changes of 8 or more in a row with opposite signs. On 2026-12-29, with a software GPU, the narrow spline / the soft filter:

| Casters | Reads, soft | 8 or more | 16 or more | 32 or more | Mean | Back |
| --- | --- | --- | --- | --- | --- | --- |
| Low grass, 0.05 to 0.3 m | 6.3 | 1.87 / 3.72 % | 1.40 / 0.77 % | 0.91 / 0.07 % | 0.77 / 0.65 | 0.13 / 0.22 % |
| Ground plants, 0.2 to 1 m | 7.2 | 2.42 / 4.91 % | 1.80 / 0.89 % | 1.15 / 0.05 % | 0.96 / 0.84 | 0.13 / 0.29 % |
| Low branches, 2 to 5 m | 7.2 | 2.22 / 4.55 % | 1.64 / 0.79 % | 1.05 / 0.04 % | 0.87 / 0.78 | 0.10 / 0.24 % |
| Crowns, 8 to 20 m | 7.2 | 1.59 / 3.44 % | 1.18 / 0.61 % | 0.75 / 0.03 % | 0.63 / 0.59 | 0.07 / 0.15 % |
| Closed leaves, 2 to 20 m | 8.5 | 2.19 / 4.50 % | 1.61 / 0.61 % | 1.01 / 0.02 % | 0.84 / 0.75 | 0.07 / 0.12 % |
| A dense crown, 8 to 20 m | 11.0 | 4.19 / 8.90 % | 3.12 / 1.62 % | 1.99 / 0.10 % | 1.66 / 1.53 | 0.19 / 0.43 % |
| A strong wind, 2 to 20 m | 7.2 | 5.27 / 9.10 % | 3.96 / 2.17 % | 2.55 / 0.09 % | 2.12 / 1.58 | 0.56 / 0.87 % |

"Reads" is the mean for a place on this ground. Leaves and open ground take four.
The page ends with a fault for acne and for a mean light that is off by more than 1 %. A hard line where the first reads agree is a fault too.

So steps of 32 or more are all but gone, and those of 16 or more are about half as many. Those of 8 or more are up to twice as many.
Leaves still take four reads. On the page they have 2 to 10 % fewer steps of 16 or more than with the four reads of the narrow filter.

### What did not help enough

These come from a calculation with 200 levels, for the same scenes. Steps of 8 or more did not fall to the level of the narrow filter with any of them:

- 16 reads at an edge, as tight as now: no fewer steps of 8 or more than with 12.
- 16 reads that lie further apart: 1.6 times the narrow filter's, but small shadows get visibly paler.
- 20 reads with a wide smooth filter: 1.2 times, and as pale.
- Eight maps, with 12 reads at an edge: 1.7 to 2 times, for 67 MB more.

A part of the steps is the wind's own. The exact shadow, with no map, has 0.6 to 0.9 times the narrow filter's steps of 8 or more.

`node tools/sun/flicker.cjs <view>` measures a scene of the shipped build with each way: the change of the picture and the GPU time.
It draws one frame for each step of the wind.
With `TURN={}` it makes quick turns, a quick walk and quick orbits, and compares each picture with that of a camera that stands there.
That was done with the first version in a small scene of crowns, with a turn of 6 rad/s. At most 1.2 % of the pixels differ by 8 levels or more, on the edges of shadows.
The largest difference is 25 levels. From the third picture after the turn there is no difference. A walk of 6 m/s makes none.

## The history

`shadow=history` mixes the value of the sun's shadow with that of earlier frames. It never mixes the picture, so the textures stay as they are.
A desktop uses it in a scene without crowns. Where a mesh has a crown `shadow=rays` takes its place, with the same history and another filter.
A laptop has none, because its time was not measured there.

1. After the picture, `shaders/contact.shade.ts` (`sun`) finds the point and the normal of each texel from the depth. It reads the four maps with the soft filter there.
2. It finds the same point in the history of the last frame. Where that shows the same surface, half of the value comes from it (`keep` in `src/units/contact.ts`).
   A texel holds the root of the share of the sun, the root of the distance and the main axis of the normal. The kernel has two textures of its own, one to read and one to write, in turn.
3. The ground, the sand and the meshes of the next frame read the result (`kept` in `lib-sun.shade.ts`). It takes the place of their reads of the maps.
4. Where the history does not know the surface, they run the soft filter as before. So no shadow is missing at the side that comes in.

The history has 1280 x 720 texels at each size of the picture. Leaves do not use it, because they move themselves. Past 30 m the far map stays as it is.
The shadow comes one frame late. After a sudden change of the casters, 88 to 90 % of the change is there after six frames, and 95 % after seven. The soft filter needs four.

- Memory: 13.8 MB for the history and the two textures of the kernel, and the 50 MB of the four maps. With `hooks=1` it is always there.

### The same surface

The first version compared the distances of two points, within 2 % and 2 cm. In a walk through a forest that was wrong (see below). There are three tests now:

- **The plane.** An old point must lie on the plane of the surface: all of it counts up to 2 mm and 0.06 % of the distance, and nothing at twice that. The temporal filters of light do the same (SVGF, ReBLUR).
- **The normal.** At the foot of a plant, and along the rim of a blade, a point lies on both planes. So the main axis of the old normal must agree with the new normal.
- **A line.** The kernel takes the normal from the depth of three pixels in a line. If they do not lie on one line, across and up, the texel stays empty. A blade as wide as a pixel has no normal there.
  An empty texel does not read the maps.

At least half of the four texels must agree. Else the draw runs the soft filter.

A made scene has 8400 stiff blades of 5 to 30 cm over a bright ground. The camera walks at 8 m/s, and a picture has 640 x 360 pixels. The table has the pixels that differ by 16 or more from a camera that stands there:

| Version | 16 or more | 32 or more |
| --- | --- | --- |
| the first | 3.85 % | 1.36 % |
| the plane alone, 12 mm | 2.62 % | 0.80 % |
| and the line, 6 mm | 0.72 % | 0.28 % |
| and half of the four texels, 2 mm | 0.49 % | 0.17 % |
| and the normal, now | 0.11 % | 0.03 % |

The soft filter has none. The first version was also wrong at rest: 4.2 % of the pixels were 16 or more off the soft filter, on the edges of the blades. Now 0.3 % are.
In the walk the draws run the soft filter for 3.4 % of the ground, and at rest for 1.8 %.
With half the texels a side of the picture, as at 2560 x 1440, the walk has 0.95 % and not 0.11 %. The grid is too coarse there for the shadows of thin blades far off.
Turns, orbits, the lag and the steps of a still camera are as with the first version.
`src/units/sun.test.ts` holds the plane, the normal and the code of a texel.

### In the real forest

These numbers are of the commit `22ed623`, from the RTX 2080 with `gi=1`. A pixel counts when it is 16 levels or more off a still camera's:

| | soft | history |
| --- | --- | --- |
| Walk of 8 m/s, 1280 x 720 | | 0.19 % |
| Walk of 8 m/s, 2560 x 1440 | | 0.09 % |
| Turn of 3 rad/s | 3.22 % | 1.58 % |
| Turn of 6 rad/s | 2.10 % | 1.27 % |
| Still camera, ground, from frame to frame | 0.35 to 0.99 % | 0.05 to 0.23 % |
| Still camera, trunk, from frame to frame | 0.37 % | 0.09 % |

The first version had 2.24 % in the walk. There are no dots round the plants now, and no shadow trails.
The GPU time over the narrow filter, for the same commit:

| | soft | history | limit |
| --- | --- | --- | --- |
| Still, 1280 x 720 | +0.14 ms | +0.34 ms | 0.35 ms |
| Walk of 8 m/s, 1280 x 720 | +0.15 ms | +0.41 ms | 0.35 ms |
| Still, 2560 x 1440 | | +0.85 ms | 1 ms |
| Walk of 8 m/s, 2560 x 1440 | | +0.79 ms | 1 ms |

In the walk at 1280 x 720 the main pass takes 0.30 ms of it, and the contact pass 0.11 ms.

After that commit the work became less:

- No texture is copied. Before, 3.7 MB were copied in each frame.
- The lookup (`kept`) tests the four texels at once. The root of the distance takes the place of its logarithm, so four powers are gone.
  With a software GPU 7.4 million lookups took 0.63 s and not 1.04 s. The kernel and the draws both use it.
- The draws ask the history first. They work out the place in the map only where the history does not know the surface.

On 2026-12-30 the same card measured `de9f427` at 1280 x 720, as the time over the narrow filter:

| | soft | history |
| --- | --- | --- |
| Still | +0.13 ms | +0.30 ms |
| Walk of 8 m/s | +0.18 ms | +0.42 ms |

The walk is 0.07 ms over the limit that the trial had set for itself. Over the soft filter, the default before, it is 0.24 ms.
That is about 2 % of a frame of 13.3 ms, and the record allows 3 %. The walk still has 0.19 %, and the still flicker is as before.

In the made scene the walk has 0.10 % as before, and the draws run the soft filter for 2 to 3.3 % of the picture.
If a quarter of the four texels were enough, that would be 0.4 points less, and the walk would have 0.14 %.

### On the test page

`tools/sun` with `?time=1` compares ways to mix over time. On 2026-12-29, with a software GPU and 200 levels between sun and shade.
The share of the places that change by 8 / 16 or more in a frame:

| Casters | narrow | soft | history | exact |
| --- | --- | --- | --- | --- |
| Like a forest | 2.25 / 1.66 % | 4.38 / 1.41 % | 2.12 / 0.10 % | 1.40 / 0.04 % |

There the history has 14 times fewer steps of 16 or more than the soft filter. With 240 levels it has 9 times fewer, and with a wind three times as strong 4 to 6 times.
With 240 levels it has 1.3 times the steps of 8 or more of the narrow filter. `keep` 0.6 brings them under it, and the shadow comes one frame later still.
These numbers are of a page without a camera. The page shows fewer steps than the forest does, so only a device can tell the rest.

In the engine, a made scene of crowns at rest has no difference of 8 or more from the soft filter, at 1280 x 720.
The next numbers are of pictures of 480 x 270. With a turn of 3 or 6 rad/s, at most 0.9 % of the pixels are 8 or more off a still camera's. The soft filter has up to 5.4 %.
With an orbit of 1 rad/s both have 1.1 %. With one of 3 rad/s they have 2.5 and 2.9 %. With a walk of 6 m/s the history has 0.1 %, and the soft filter none.

## The switch

`shadow=narrow` shows the filters of before, `shadow=soft` the soft one, `shadow=history` the history and `shadow=rays` the cone. Without it the tier decides: rays on a desktop
(history where the scene has no crown), soft on a laptop, narrow on a phone. With `hooks=1`, `__app.setShadowEdge('narrow')` changes it in one page.
