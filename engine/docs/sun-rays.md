# The sun shadow as a cone of few reads

This is a prototype, with the switch `shadow=rays`. The default stays the soft shadow of `docs/sun-shadow.md`.
It needs the temporal filter (`aa=taa`). With another one the soft shadow stands in, and a phone keeps its narrow filter.

## The question

The soft shadow has two rules: a map of the crowns for casters more than 8 m up the light, and one filter for all others. The edge of a low branch is then too wide or too narrow.
High in a tree every caster counts as a low one, so the squares of the crowns stay there. Can one rule serve every caster, and be fast?

## The plain ray

A ray goes from the place to a point on the disc of the sun, in some steps. At each step it asks the depth of the near map there. It is hidden where a caster lies within the step.
`tools/sun` measured it on 2026-12-29 with a software GPU, on the scenes of `docs/sun-shadow.md`. Its temporal filter lets the light of now count 0.07.
"Off" is the root of the mean square of the difference from the exact shadow, in levels of 200. "8 or more" is the share of the places that change so much from one filtered picture to the next.

| Mean of eleven scenes | Reads | Off | One frame alone, off | 8 or more, % |
| --- | --- | --- | --- | --- |
| The crown map (#194) | 8.4 | 24.6 | 24.6 | 0 |
| 1 ray, 4 steps | 4 | 25.9 | 66.6 | 13.8 |
| 4 rays, 6 steps | 24 | 24.3 | 36.6 | 0.3 |
| 16 rays, 17 steps | 272 | 24.4 | 27.6 | 0 |

So more rays than four, or more steps than four, bring little. But the plain ray fails below a dense crown. A texel of the map holds its highest caster alone, and a ray goes on below it.
Nothing tells the ray of the lower leaves there. The ground gets 19 to 69 % too much light, with any number of rays. When a caster hides all that lies under it, the ground is 42 to 58 % too dark.

## The cone

A filter of the shadow map keeps the mean light, for the map knows whether anything hides the middle of the sun. Only its width has to come from the casters. So a place does not search along rays. It asks how high the casters are, and reads the map over the disc that the sun has at that height.

`shaders/casters.shade.ts` makes a small map of the casters after the near map in each frame, with 512 x 512 tiles of 12 cm. `src/units/casters.ts` runs it, only where the picture lies.
A tile looks at the cells of 2 x 2 texels round it. A caster counts where its height lets the disc of the sun reach it: a low plant only close by, and a crown up to 5 texels off. The tile holds:

- the highest caster, and the lowest of the casters where they hide the whole disc
- half way up to the highest: there the casters part in a high group and a low one
- the mean height of each group, and the highest of the low group
- two heights with no caster over them, and none of the low group. They count one and two texels further, because a place lies between four tiles.

The light of a place (`shaders/lib-casters.shade.ts` sunLight):

1. No caster of the tile is higher than the place: all the light, with no read of the shadow map.
2. The casters hide the whole disc: no light, with no read.
3. Else four reads ask for the high group, over its disc. Where there is no low group above the place that is all.
4. Two reads ask for any caster, over the disc of the low group. The same two ask for the high group. The first result divided by the second is the share of the low group.
5. Two of the wide reads ask for any caster too. They stand in where the high group hides all of the reads of step 4.

All reads of a place start together. None waits for the result of another.

`shadow=rays2` has two reads in step 3. A leaf always has two, for any caster, and does not ask for the low group apart.

### The mean light

- Step 5 keeps the mean. The first version took the share of the places with no low caster in the tile, and gave 10 % too much light on the ground of the forest.
- The reads go along the surface, so that a trunk does not shade itself. Without this a crown over a trunk of slope 1 gave 20 % too little light on the page. The spot already lies 1.8 texels over the surface, and the reads begin to rise only past that.
- The edge of the high group is 0.85 of what its mean height gives. Against the exact pictures of the forest the full width made the edges of a gap too wide. A crown at one height alone is then 2 to 3 levels worse.

### The noise

The reads lie two by two across the middle. So a light that goes evenly from bright to dark is the same in each frame.
A pixel has three numbers of its own: the angle of the reads, how far out they lie, and which pair is asked in step 5. Each goes on by an even step from frame to frame (the golden ratio, and 6 and 10 times that).
In a calculation the filtered light then has half the grain that numbers without order leave.
A frame reads the newest near map alone. Its grid moves by half a texel from frame to frame, and the temporal filter gathers that too. The other three maps are not read.

## The numbers

### Against the exact shadow of the page

`tools/sun` on 2026-12-30, with a software GPU, wind off. "Reads" are those of the near map in a pixel, mean and most. Each place also takes two reads of the map of the casters.
"Filtered" is a picture of the temporal filter, and "one" a frame alone. These columns have levels.

| Casters | Off: #194 | Off: 4 reads, filtered (one) | Off: 2 reads, filtered (one) | Mean light, 4 reads, % | Reads: 4 | Reads: 2 |
| --- | --- | --- | --- | --- | --- | --- |
| Branches 1 to 5 m below a dense crown | 19.3 | 15.8 (29.8) | 15.7 (34.3) | -0.1 | 9.8, 10 | 7.8, 8 |
| The same on a trunk 2 m up | 22.9 | 15.8 (28.7) | 15.8 (34.7) | +0.6 | 8.7, 10 | 6.7, 8 |
| Branches 1 to 5 m on a trunk 2 m up | 30.9 | 23.6 (32.5) | 23.6 (32.9) | +0.1 | 3.7, 4 | 1.8, 2 |
| Ground plants below a dense crown | 22.6 | 19.9 (33.2) | 20.0 (40.0) | -2.5 | 8.8, 10 | 6.8, 8 |
| Crown squares, 8 to 20 m | 8.8 | 5.8 (13.5) | 6.0 (24.9) | +0.4 | 3.6, 10 | 1.9, 8 |
| Crown squares, 8 to 12 m | 10.8 | 5.1 (11.1) | 5.2 (18.4) | +0.3 | 2.9, 4 | 1.4, 2 |
| Crown squares, 18 to 22 m | 4.9 | 5.7 (14.8) | 6.0 (28.4) | +0.3 | 3.4, 4 | 1.7, 2 |
| A dense crown of squares | 15.6 | 12.0 (28.1) | 11.9 (36.6) | +1.6 | 8.4, 10 | 6.4, 8 |
| Crown 20 m up the light | 6.4 | 5.6 (12.9) | 5.9 (24.6) | +0.3 | 3.3, 4 | 1.6, 2 |
| Crown 26 m up the light | 4.9 | 5.6 (14.7) | 6.0 (28.3) | +0.2 | 3.4, 4 | 1.7, 2 |
| Crown 33 m up the light | 4.8 | 5.7 (17.6) | 6.1 (30.9) | +0.3 | 3.5, 4 | 1.7, 2 |
| A dense crown, 15 to 33 m up the light | 13.3 | 11.1 (29.5) | 11.1 (40.0) | +1.4 | 7.5, 10 | 5.5, 8 |
| A closed crown, 15 to 33 m up the light | 3.3 | 2.9 (8.1) | 3.0 (9.8) | +11.5 | 4.4, 10 | 3.0, 8 |
| A dim crown, 3 to 20 m | 9.2 | 7.1 (14.8) | 6.9 (17.4) | +3.3 | 8.7, 10 | 6.9, 8 |
| Branches 3 to 7 m below a dim crown | 10.5 | 8.1 (17.5) | 8.0 (20.3) | -2.7 | 9.2, 10 | 7.2, 8 |
| Ground plants below a dim crown | 14.4 | 12.5 (22.5) | 12.6 (26.9) | -2.2 | 8.4, 10 | 6.4, 8 |
| A dim crown, 5 to 25 m | 15.0 | 11.2 (23.0) | 11.1 (27.9) | -0.3 | 9.8, 10 | 7.9, 8 |
| A dim crown from below 8 m to above, 5 to 10 m | 12.0 | 8.5 (14.4) | 8.6 (17.5) | -1.0 | 2.5, 4 | 1.3, 2 |
| Squares 4 to 6 m | 10.8 | 8.1 (13.7) | 8.1 (15.1) | +0.2 | 2.7, 4 | 1.4, 2 |
| A crown over low grass | 36.7 | 33.6 (39.0) | 33.7 (42.3) | +0.3 | 4.9, 10 | 3.1, 8 |
| A high crown over low grass | 27.9 | 25.0 (36.2) | 25.1 (46.9) | +0.1 | 6.8, 10 | 4.8, 8 |
| Low grass | 47.5 | 47.1 (48.8) | 47.1 (48.9) | -0.6 | 1.1, 10 | 0.5, 8 |
| Ground plants, 0.2 to 1 m | 38.2 | 32.6 (37.0) | 32.6 (37.0) | -1.6 | 2.7, 10 | 1.5, 8 |
| Trunk 1, a crown 15 to 33 m | 28.3 | 11.5 (30.7) | 11.6 (40.1) | -0.2 | 7.9, 10 | 5.9, 8 |
| Trunk 1, a crown 5 to 25 m | 21.4 | 12.8 (24.5) | 12.8 (29.8) | +1.7 | 9.6, 10 | 7.7, 8 |
| Trunk 0.5, a crown 15 to 33 m | 30.8 | 13.2 (32.0) | 13.3 (42.9) | +2.6 | 7.4, 10 | 5.4, 8 |
| Trunk 0.5, a crown 5 to 25 m | 22.1 | 13.0 (25.8) | 13.0 (31.0) | +0.6 | 9.3, 10 | 7.4, 8 |
| Trunk -1, a crown 15 to 33 m | 25.6 | 10.8 (23.1) | 11.1 (38.1) | +0.5 | 4.0, 4 | 2.0, 2 |
| Trunk -1, a crown 5 to 25 m | 18.1 | 11.6 (22.8) | 11.6 (28.3) | +0.0 | 8.4, 10 | 6.6, 8 |
| Trunk -3, a crown 15 to 33 m | 19.0 | 7.9 (17.6) | 8.1 (28.2) | +0.2 | 2.6, 10 | 1.4, 8 |
| Trunk -3, a crown 5 to 25 m | 13.8 | 8.6 (17.0) | 8.6 (21.2) | +0.0 | 4.8, 10 | 3.7, 8 |
| 10 m up: a crown 15 to 33 m over it | 36.4 | 12.2 (24.6) | 12.5 (40.2) | +1.4 | 4.0, 4 | 2.0, 2 |
| 10 m up: casters from 8 m under it to 20 m over it | 33.5 | 28.8 (34.6) | 28.8 (41.7) | +3.6 | 6.3, 10 | 4.3, 8 |
| 30 m up: casters from 8 m under it to 6 m over it | 21.7 | 17.1 (23.8) | 17.1 (23.9) | +0.5 | 3.5, 4 | 1.8, 2 |
| Mean of the 34 scenes | 19.5 | 14.0 (24.1) | 14.1 (30.9) | 1.3 | 5.8, 8.1 | 4.0, 6.1 |

The last row has the mean of the sizes of the light errors. The error of 11.5 % below the closed crown is 0.2 levels.

The filtered pictures change little. Four reads: up to 0.52 % of the places by 8 levels or more in a still picture, 0.29 % in the wind and 0.33 % in a slow walk, and none by 16.
Two reads: up to 1.9, 1.5 and 1.4 %, and none by 16. The wind and the walk have four scenes with dense crowns.

A plane that nothing shades has all its light at six slopes. Here the soft filter of now has 0.96 at one of them.

### Against the exact pictures of the forest

Three poses of the forest at 640 x 360 on an RTX 2080, 2026-12-30, with the wind held at one time. "Off" is the root of the mean square in levels of 255. The pictures are those of the temporal filter.
"Steps" is the share of the smooth places where a pixel differs from its neighbour by 6 levels or more.

| Pose | Way | Mean light, % | Off | Steps, % |
| --- | --- | --- | --- | --- |
| Glade | #194 | -1.4 | 11.7 | 1.8 |
| | `rays`, `rays2` | -0.6, -1.0 | 13.7, 16.0 | 2.3, 2.4 |
| Ground | #194 | -3.4 | 6.0 | 1.0 |
| | `rays`, `rays2` | +3.0, +2.7 | 5.9, 6.2 | 7.1, 8.6 |
| Trunk | #194 | +0.4 | 7.2 | 2.7 |
| | `rays`, `rays2` | -1.7, -1.5 | 7.1, 7.2 | 6.5, 9.4 |

The number of the glade changes by 1 to 2 levels from run to run. The steps are a fine hatch, which the filter leaves in wide edges on the ground and on trunks. #194 has none, because its reads stand still.

### The time

RTX 2080, 1920 x 1080, `aa=taa`, 2026-12-30, in turns with the others. Milliseconds of a whole frame, and what each way adds to the default in the same turn.

| View | The default | #194 adds | `rays` adds | `rays2` adds |
| --- | --- | --- | --- | --- |
| Trunk (3 turns) | 17.59 to 17.73 | 0.64, 0.66 | 0.32, 0.36, 0.35 | 0.28 |
| Deep (2 turns) | 20.74, 20.79 | 1.96, 1.95 | 0.98, 1.62 | not measured |

- The map of the casters takes 0.09 ms, and 0.11 in the deep view.
- The rest is in the draws: 0.1 to 0.4 ms in the trunk view, and 0.63 to 0.67 in the deep view.
- The number of reads costs nearly nothing. Two reads of the tiles and one of the shadow map, with no more sums, cost about 0.1 ms.
- The first version added 0.9 to 1.5 ms. Its reads stood in a loop, and each question waited for the one before. Without that the draws take 0.77 ms less. Fewer sums before the reads (the place of the pixel, the matrices) take about 0.3 ms more away.
- The time jumps with small changes of the code. One test with fewer sums than its neighbour took 1.3 ms more, in three runs.

## What was left out

- One plain ray with a few steps: too noisy, and too much light below a crown.
- Rays that stop where the pyramid says so: the reads fall, and the light below a crown stays wrong.
- One question for all casters, with the edge of the high ones: as good on the three pictures of the forest, but 23 levels off in place of 16 for low branches below a dense crown, and no faster.
- Reads of single texels, each for two heights at once: 6 in place of 10. No faster, and twice the noise.
- A mask at half size: not needed. With two reads the pictures are as calm as the count above says.
- Heights that differ from read to read within a group: 0.1 to 0.4 levels better in a calculation, not worth a number in the map.
- Tiles of 6 cm in place of 12: 3.9 reads in place of 4.8 in a calculation, for four times the tiles.

## The limits

- The test for "all is hidden" looks at the cells within the reach of the highest caster, and 1.5 texels more. At the corner of a tile that is up to a texel too little, so the last dim rim of a shadow may lack.
- The tiles move with the near map, by whole texels of it. Their borders do not show on the page.
- A crown whose casters are 8 to 33 m up has two widths for its edges, one for each group.
- A leaf square of 9 cm that hangs 1 m up stays a square. Only finer casters help: `suntau=2` cuts them half as wide (`src/engine/open.ts`). Its cost is not measured.
- A finer or a larger near map would sharpen the contact of low grass, which is off 47 with each filter. The cone does not need one.
