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

- Memory: three more maps, 50 MB (2048 x 2048 texels of 4 bytes each), and the crown map, 17 MB. `shadow=narrow` and a phone have two layers and do not pay it. With `hooks=1` the
  layers are always there, because `setShadowEdge` may ask for them.
- The draw: one near map and one far map a frame, as before. The voxels, the triangles and the cut are the same as with the narrow filter.

A first version gave each voxel a whole number of texels by a random number. That opened gaps between the voxels of a closed leaf, and
the ground got up to 7 % too much light. The four maps are as calm without it. So a voxel is drawn as before.

## The squares of the crowns

The sun is 0.53 degrees wide. So the edge of a shadow is as wide as 0.0093 of the way from the caster to the ground.
That is 28 cm for a crown 30 m up the light, 14 cm for one 15 m up, and 2 mm for low grass.
Crowns lie in the near map as squares of about 9 cm. A filter of one width for all casters shows them as squares, and an edge of the right width does not.

An edge of 28 cm is 9 texels wide. That is too many reads for each pixel. So the light of the high crowns is made once for all pixels, in a map of its own.

### The crown map

`shaders/crowns.shade.ts` makes it after the near map in each frame, and `src/units/crowns.ts` runs it. It lies over the near map, with 1024 x 1024 texels of 6 cm.
It is made from the four near maps of the frame and holds nothing of an earlier frame. Only the part that the picture may show is made.

For each texel the pass does this:

1. It finds the ground: the place where the light through the texel meets the height map.
2. It looks at 16 depths over the disc of the sun. They tell how high the casters are that lie more than 6 m up the light.
3. It takes 24 reads over the disc that the sun has at that height, for those casters alone. The reads weigh less toward the rim, down to nothing.
4. It writes the share of the sun, where the ground lies along the light, and how high those casters hang on average.
5. It writes a second layer. Of the looks and reads that no high caster hides, it holds the share with no caster above 0.12, 1.5, 3 and 4.5 m.

The way to the caster comes from its depth. This is the way of percentage closer soft shadows (Fernando 2005).

The texels of the map stand still in the world. The near map moves by half a texel from frame to frame. With a crown map that moves with it, five times as many places change by 8 levels or more.

### The light of a place

The light is the product of two shares: the crown map's, and that of the casters below 6 m. The second one comes from the near maps:

1. A place with 8 % of the sun or less past the crowns takes no reads. The second layer gives the share of the low casters there.
2. Each map gives one read, 1.2 texels from the place, in a corner of its own. Where all four see the sun, the light is that of the crown map.
3. Else the same four places are read for the casters above 6 m alone. The share of low casters is the first result divided by this one, mixed with that of the second layer.
4. At the edge of a low caster each map gives two reads more, 0.4 and 0.7 texels from the place. The result is the mean of the twelve.

At 8 % of the sun the share comes from the second layer alone. With more sun that layer counts for less, and from 60 % on for nothing (`Crown.told`).
Four reads tell little of what the disc of the sun sees past a crown. In the version da74b41 they counted alone, down to the dimmest light.
Beside each square of a crown a read found a lower caster, and the light fell to nothing there. So a dim patch of light showed the squares as tiles with dark seams.
The price is that a low plant in such a dim light has a shadow without an outline.

The filter of the low casters is as wide as the edge of a caster 9 m up. Where the casters above 6 m hang at 7 m on average, the reads of the near maps serve for them too.
From there to 12 m the crown map takes over.

At a low plant the filter is as wide as before (`1b0498d`), so a contact shadow is as dark and as sharp. A narrower one shows the texels.
The further reads come in little by little over the first 12 % of the light. Without that the edge has a hard line where the first reads agree.
The four places of a step are a quarter turn apart (`shaders/math/quarters.shade.ts`), so the filter is as wide along each axis of the map.

A near map holds one depth for each texel, that of the caster nearest the sun. Where a crown hides all the reads, the maps do not know the low casters.
There the second layer of the crown map stands in. Without it a trunk 2 m up, below a dense crown, gets 23 % too much light.
On the ground and on a trunk it gives the share a little above the place. On a leaf it gives the share between the two heights round it.
The reads of step 3 count in that layer. The lower part of a crown closes many of the holes that its upper part has.
The first version left those reads out, and a rock in deep shade got light that is not there.

The crown map holds for places near the ground. From 4.8 to 5.8 m up the light it fades out, and higher up all casters count as low ones.
So a leaf or a branch high in a crown has the filter of low casters. The squares of the crowns above it stay there.

Light up to 0.4 % of the sun counts as none, so a place in deep shade takes no reads. From there the light rises with no step (`Crown.lightOf`), and at 4 % of the sun it lacks a hundredth of itself.
The first version cut the light off. The ground then had a hard rim one pixel wide where the light begins. The next one took 0.4 % of the sun off all light, and the dim floor got darker by that.

A leaf takes two maps. It moves itself and is small on the screen. A surface of a mesh that faces away from the sun does the same.
A pixel of the ground that spans more than three texels has its reads all over what it spans, and a little beyond.

There is no noise and no pattern that turns from pixel to pixel. So each single frame is smooth, and the filter needs no temporal filter.
Over the last 3 m before 30 m the near maps and the far one are mixed, and both are read there. The far map keeps its narrow filters. Its texels are wider than the soft edge.

| Reads of the near maps | narrow | soft of `1b0498d` | soft |
| --- | --- | --- | --- |
| 8 % of the sun or less past the crowns | 4 (8 on far slopes) | 4 | 0 |
| all in the sun | 4 (8 on far slopes) | 4 | 4 |
| a low caster hides all, or a crown hides a part | 4 | 4 to 12 | 8 |
| the edge of a low caster | 4 | 12 | 16 |
| high in a crown: no edge, and an edge | 4 | 4, 12 | 4, 12 |
| no crown there: a low caster hides all, and the edge of one | 4 | 4, 12 | 4, 12 |
| a leaf | 4 | 4 | 0 or 4 |

A place with the soft filter also takes one read of the crown map. It takes a second one where the crowns let less than 60 % of the sun through.
A pixel of the ground that spans many texels took 8 reads at an edge. It has the numbers of the last column now.

`node tools/sun/run.cjs` prints how many reads of the near maps a place takes on average. The narrow filter takes 4. The first number is that of da74b41:

| Casters | Reads, ground and trunks | Reads, a leaf |
| --- | --- | --- |
| Crowns, 8 to 20 m up the light | 5.4, 5.4 | 4.0, 4.0 |
| A dense crown, 8 to 20 m | 7.7, 5.8 | 3.9, 3.0 |
| A closed crown, 15 to 33 m | 3.1, 0.2 | 1.6, 0.1 |
| A dim crown, 5 to 25 m | 7.9, 3.8 | 3.7, 1.9 |
| Ground plants below a dim crown | 6.9, 3.6 | 3.3, 1.7 |
| Branches 1 to 5 m up below a dense crown | 9.1, 7.1 | 4.0, 3.1 |
| Branches 1 to 5 m up, seen on a trunk with no crown | 12.4, 10.1 | 4.0, 4.0 |
| Low grass | 7.7, 6.3 | 4.0, 4.0 |
| Ground plants, 0.2 to 1 m | 9.2, 7.2 | 4.0, 4.0 |

The GPU time is measured for the version da74b41 only: RTX 2080, 1920x1080, 2026-12-29, five rounds in turns, medians in ms.

| View | `b4`, main as of that day | da74b41, soft | da74b41, narrow | Main pass, in that order | Crown pass |
| --- | --- | --- | --- | --- | --- |
| deep | 25.27 | 26.18 | 24.85 | 10.39, 11.21, 10.25 | 0.14 |
| trunk | 21.24 | 21.93 | 21.00 | 8.52, 8.68, 7.79 | 0.13 |
| glade | 20.07 | 20.20 | 19.72 | 8.36, 8.06, 7.55 | 0.08 |

One view varies by 1 to 2 ms between the rounds. The phone has no cost in the main pass. The version of now takes fewer reads, and its time is not measured yet.

### The numbers

`tools/sun` draws crowns of 9 cm squares and holds the light against an exact shadow. That one has no map: 256 rays over the disc of the sun, and round leaves of the same area.
On 2026-12-29, with a software GPU, wind off, and 200 levels between sun and shade. "Off" is the root of the mean square of the difference, in levels.
"Steepest" is the mean of the steepest hundredth of the picture, in levels a centimetre. All columns but the last three have the order narrow, `1b0498d`, now.

| Casters | Off | Steepest | Steepest, exact | Mean light, now | Mean light, exact |
| --- | --- | --- | --- | --- | --- |
| Crowns, 8 to 12 m up the light | 17.6, 10.0, 10.8 | 46.9, 37.0, 20.4 | 24.9 | 0.883 | 0.882 |
| Crowns, 8 to 20 m | 27.9, 21.0, 8.8 | 47.0, 37.5, 18.2 | 21.6 | 0.852 | 0.850 |
| A crown, 20 m | 28.9, 22.7, 6.3 | 46.9, 37.0, 13.0 | 14.7 | 0.884 | 0.882 |
| A crown, 26 m | 35.5, 30.0, 4.8 | 46.9, 37.0, 9.9 | 11.2 | 0.884 | 0.882 |
| A crown, 33 m | 39.9, 35.0, 4.7 | 46.9, 37.0, 8.4 | 9.5 | 0.885 | 0.881 |
| A dense crown, 8 to 20 m | 39.0, 29.8, 15.6 | 47.0, 41.3, 15.8 | 22.9 | 0.258 | 0.253 |
| A dense crown, 15 to 33 m | 44.8, 36.6, 13.2 | 47.0, 41.3, 12.0 | 16.0 | 0.260 | 0.253 |
| Branches 1 to 5 m up below that crown | 34.8, 28.0, 19.2 | 46.6, 39.4, 26.4 | 62.2 | 0.151 | 0.148 |
| The same on a trunk, 2 m up | 34.8, 28.0, 22.8 | 46.6, 39.4, 19.2 | 62.2 | 0.149 | 0.148 |
| Ground plants below that crown | 41.1, 34.8, 22.5 | 46.5, 41.4, 23.1 | 105.5 | 0.216 | 0.218 |
| A high crown over low grass | 50.8, 43.5, 27.8 | 72.3, 68.3, 55.2 | 163.4 | 0.508 | 0.507 |
| Squares, 4 to 6 m up | 13.2, 11.0, 10.8 | 46.9, 37.0, 35.3 | 50.3 | 0.883 | 0.882 |
| Low grass | 47.7, 47.9, 47.5 | 102.2, 94.0, 93.6 | 212.9 | 0.910 | 0.926 |
| Ground plants, 0.2 to 1 m | 37.6, 39.0, 38.2 | 45.3, 35.7, 36.9 | 219.2 | 0.869 | 0.883 |

The next table counts the borders of squares in a dim light. A border is a step of 6 levels of 255 or more between two places. The exact light has a step of less than 3 there.
The numbers are shares of all places. The page ends with a fault if one of the first four rows is over 1.5 %.

| Casters | narrow, % | da74b41, % | now, % |
| --- | --- | --- | --- |
| A dim crown, 3 to 20 m | 4.19 | 1.09 | 0.51 |
| Branches 3 to 7 m up below a dim crown | 5.54 | 0.86 | 0.10 |
| Ground plants below a dim crown | 8.40 | 2.12 | 0.84 |
| A dim crown, 5 to 25 m | 4.99 | 2.85 | 1.34 |
| A dim crown, 5 to 10 m | 2.42 | 4.84 | 4.32 |

The limits:

- The edge of a crown 8 to 12 m up is a little too soft. The weights of the disc make it wider than the sun.
- Casters less than 6 m up the light keep the filter of before. Squares that hang 4 to 6 m up still show as squares.
- The narrow filter leaves less light in full shade: 0.00 to 0.02 levels of 255, not 0.06 to 0.12 (da74b41 below).
- Where the sun stands under 30 degrees, the light may meet a slope at no sure place. The crown map does without those places, and they have the filter of the low casters.
  A calculation gives 0.4 % of the forest at 30 degrees and 4 % at 15.
- The crown map takes 16.8 MB, and the ground shader has 15 of the 16 sampled textures that a device must allow.
- The map knows one ground, that of the height map. A rock or a log has the crown map's light up to 4.8 m up the light, and it fades out above.
- The low shade under a full crown is a guess from the places round it.

What was tried on the way:

- A filter in each pixel, whose reads lie up to 1.9 texels out below a crown (commit 104c4fda). The dense crown was off 21.5, and in a real forest the squares stayed.
- Depths from `textureGather`: not possible with this compiler. Its runtime gives a plain sampler the type "filtering", and WebGPU refuses that for a depth texture.
- `textureLoad` of a depth texture: the compiler refuses it. The pass binds the same map a second time, as a texture of numbers.

A phone has one map and the narrow filter, also with `shadow=soft`. It has no crown map, so the squares do show there. A near map with half the texels a side is a cheap cure.
With it the same page gives 29.3 for the dense crown, not 39.0. But the shadow of low grass gets weaker (mean light 0.950, not 0.914). It is not done.

### The filters that cost too much

The first version took 16 reads for a place, and 32 or 48 at an edge. On an RTX 2080 the main pass took 40 to 50 % more time in a glade and a walk.
A version with 24 reads at an edge, wider below high casters, had half as many steps of 8 levels or more as this one. Its cost on a device was not measured.
The version with 8 reads at an edge (`ff760d3`) is the one that the tables below call the first cheap one.
One read of each map splits a large step into smaller ones. More reads split it further.

## In a real forest

### The light against the sun's disc

The narrow filter was drawn for 48 directions of the sun, spread over its disc. The mean of the 48 pictures is the reference. It holds the squares of the crowns too, but blurred by the sun.
The pictures show the share of the sun, from 0 to 255, on an RTX 2080 on 2026-12-29. The ground and the glade are seen from 1.7 m up. The trunk is seen from near.
The columns are the version da74b41 and the narrow filter. The version of now is not measured there yet.

| | da74b41 | narrow |
| --- | --- | --- |
| Ground: mean light against the reference | -3.4 % | -0.9 % |
| Ground: root mean square of the difference | 5.61 | 20.58 |
| Trunk: mean light | +0.2 % | +0.3 % |
| Trunk: root mean square | 4.28 | 11.94 |
| Glade: mean light | -1.3 % | -2.2 % |
| Glade: root mean square | 10.37 | 17.25 |
| Light where the reference has none: ground, trunk, glade | 0.109, 0.056, 0.123 | 0.010, 0.020, 0.000 |
| Glade: borders of squares, as above | 1.94 % | 1.77 % |

So the root mean square is 3.7, 2.8 and 1.7 times smaller than with the narrow filter. The ground and the trunk show no squares. The glade shows faint tiles of 9 cm in its dim patches of light.
The version of now is made against these tiles.

The ground lacks light mostly in the deep shade. 57 % of it has no light in da74b41, and the reference has 0.32 levels there on average. That is 2.2 % of the light of the view.
A part of it is the light below 0.4 % of the sun, which counts as none. That is the price of a shade that takes no reads.

On a trunk the narrow filter shows sharp bands, and the soft one does not. Their casters hang more than 8 m up the light, so their edges are wide in the sun too.

### The change from frame to frame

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

| Casters | 8 or more, % | 16 or more, % | 32 or more, % | Mean | Back, % |
| --- | --- | --- | --- | --- | --- |
| Low grass, 0.05 to 0.3 m | 1.87 / 3.72 / 3.79 | 1.40 / 0.77 / 0.77 | 0.91 / 0.07 / 0.09 | 0.77 / 0.65 / 0.67 | 0.13 / 0.22 / 0.23 |
| Ground plants, 0.2 to 1 m | 2.42 / 4.91 / 4.98 | 1.80 / 0.89 / 0.89 | 1.15 / 0.05 / 0.05 | 0.96 / 0.84 / 0.86 | 0.13 / 0.29 / 0.29 |
| Low branches, 2 to 5 m | 2.22 / 4.55 / 4.61 | 1.64 / 0.79 / 0.79 | 1.05 / 0.04 / 0.06 | 0.87 / 0.78 / 0.80 | 0.10 / 0.24 / 0.25 |
| Crowns, 8 to 20 m | 1.59 / 3.44 / 1.42 | 1.18 / 0.61 / 0.14 | 0.75 / 0.03 / 0.02 | 0.63 / 0.59 / 0.59 | 0.07 / 0.15 / 0.04 |
| Closed leaves, 2 to 20 m | 2.19 / 4.50 / 2.70 | 1.61 / 0.61 / 0.36 | 1.01 / 0.02 / 0.02 | 0.84 / 0.75 / 0.79 | 0.07 / 0.12 / 0.06 |
| A dense crown, 8 to 20 m | 4.19 / 8.90 / 2.54 | 3.12 / 1.62 / 0.07 | 1.99 / 0.10 / 0.00 | 1.66 / 1.53 / 1.38 | 0.19 / 0.43 / 0.05 |
| A strong wind, 2 to 20 m | 5.27 / 9.10 / 7.24 | 3.96 / 2.17 / 1.55 | 2.55 / 0.09 / 0.13 | 2.12 / 1.58 / 1.61 | 0.56 / 0.87 / 0.64 |

The page ends with a fault for acne and for a mean light that is off by more than 1 %. A hard line where the first reads agree is a fault too, and so are the borders of squares in a dim light. This run had no fault.

So crowns flicker less than with the narrow filter: steps of 8 or more are 11 to 39 % fewer. Low plants flicker as before.
There, against the narrow filter, steps of 32 or more are all but gone, and those of 16 or more are about half as many. Those of 8 or more are up to twice as many.
In a strong wind steps of 32 or more are 1.4 times as many as with `1b0498d`, at 0.13 % of the places.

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

`shadow=narrow` shows the filters of before, `shadow=soft` the new one, but on a phone. Without it the tier decides: soft on a desktop and a laptop, narrow
on a phone. With `hooks=1`, `__app.setShadowEdge('narrow')` changes it in one page.
