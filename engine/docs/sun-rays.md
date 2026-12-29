# The sun shadow as a cone of few reads

This is a prototype, with the switch `shadow=rays`. The default stays the soft shadow of `docs/sun-shadow.md`, and this way was not measured on a device yet.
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
- the mean height of each group, the highest of the low group, and the share of the places with no low caster.

The light of a place (`shaders/lib-casters.shade.ts` SunCone):

1. No caster of the tile is higher than the place: all the light, with no read of the shadow map.
2. The casters hide the whole disc: no light, with no read.
3. Else four reads ask for the high group, over its disc. Where there is no low group above the place that is all.
4. Four reads ask for any caster, over the disc of the low group. Where they see one, four more ask for the high group at the same places. The first result divided by the second is the share of the low group.
5. Where the high group hides all of these reads, the share in the tile stands in.

The reads lie two by two across the middle. So a light that goes evenly from bright to dark is the same in each frame. They turn from pixel to pixel and from frame to frame (`interleaved`).
A frame reads the newest near map alone. Its grid moves by half a texel from frame to frame, and the temporal filter gathers that too. The other three maps are not read.

`shadow=rays2` has two reads for each question. A leaf always takes two.

## The numbers

On 2026-12-29, with a software GPU, wind off. "Reads" are those of the near map in a pixel, mean and most. Each place also takes one or two reads of the map of the casters.
"Filtered" is a picture of the temporal filter, and "one" a frame alone. All columns but the reads have levels.

| Casters | Off: #194 | Off: 4 reads, filtered (one) | Off: 2 reads, filtered (one) | Reads: #194 | Reads: 4 | Reads: 2 |
| --- | --- | --- | --- | --- | --- | --- |
| Branches 1 to 5 m up below a dense crown | 18.9 | 16.6 (24.9) | 16.9 (34.4) | 9.1 | 9.8, 12 | 4.4, 6 |
| Branches 1 to 5 m up, on a trunk 2 m up | 30.9 | 24.3 (32.7) | 24.3 (33.3) | 12.4 | 3.0, 4 | 1.5, 2 |
| Ground plants below a dense crown | 22.6 | 20.4 (29.8) | 20.8 (41.5) | 8.8 | 8.4, 12 | 3.8, 6 |
| Crowns, 8 to 20 m | 8.8 | 5.3 (14.0) | 6.0 (27.2) | 5.4 | 3.4, 8 | 1.7, 4 |
| Crowns, 8 to 12 m | 10.8 | 5.4 (11.5) | 5.7 (20.3) | 5.2 | 2.8, 4 | 1.4, 2 |
| A dense crown, 8 to 20 m | 15.6 | 13.0 (24.3) | 13.5 (38.3) | 7.7 | 7.8, 12 | 3.5, 6 |
| A crown, 33 m | 4.8 | 3.8 (18.6) | 5.2 (31.7) | 5.2 | 3.4, 4 | 1.7, 2 |
| A dense crown, 15 to 33 m | 13.3 | 11.9 (26.0) | 12.7 (41.4) | 7.8 | 7.2, 12 | 3.3, 6 |
| A closed crown, 15 to 33 m | 3.2 | 3.2 (6.8) | 3.4 (9.8) | 3.1 | 3.4, 12 | 1.6, 6 |
| Squares, 4 to 6 m up | 10.8 | 8.5 (13.6) | 8.6 (15.7) | 7.4 | 2.0, 4 | 1.0, 2 |
| A crown over low grass | 36.7 | 33.5 (38.6) | 33.6 (43.3) | 8.2 | 3.9, 12 | 2.0, 6 |
| A high crown over low grass | 27.9 | 25.9 (36.0) | 26.3 (49.3) | 8.5 | 6.0, 12 | 2.9, 6 |
| Low grass | 47.5 | 47.1 (48.8) | 47.1 (48.9) | 7.7 | 1.1, 8 | 0.5, 4 |
| Ground plants, 0.2 to 1 m | 38.2 | 32.3 (37.0) | 32.3 (37.0) | 9.2 | 2.5, 12 | 1.2, 6 |
| 10 m up a trunk, a dense crown 15 to 33 m over it | 36.4 | 13.3 (27.0) | 14.1 (42.4) | not counted | 4.0, 4 | 2.0, 2 |
| 10 m up, casters from 8 m under it to 20 m over it | 33.5 | 29.6 (34.8) | 29.8 (44.2) | not counted | 5.5, 12 | 2.6, 6 |
| 30 m up, casters from 8 m under it to 6 m over it | 21.7 | 17.1 (23.7) | 17.1 (23.9) | not counted | 3.5, 4 | 1.8, 2 |

The mean light is up to 2.6 % off. In three scenes with many layers it is more, always too bright: by 1.4 levels in the first row, 3.5 in the second from below, and 0.4 below the closed crown.

The filtered pictures change little. Four reads: up to 0.20 % of the places by 8 levels or more in a still picture, up to 0.44 % in the wind and 0.08 % in a slow walk, and none by 16.
Two reads: up to 1.9, 2.1 and 1.8 %, and none by 16. The page's filter has no clamp to the colours round a pixel, so the engine's own filter has to be looked at on a device.

A plane that nothing shades has all its light at six slopes. Here the soft filter of now has 0.96 at one of them.

## What was left out

- One plain ray with a few steps: too noisy, and too much light below a crown.
- Rays that stop where the pyramid says so: the reads fall, and the light below a crown stays wrong.
- A mask at half size: not needed. With two reads the pictures are as calm as the count above says.
- Heights that differ from read to read within a group: 0.1 to 0.4 levels better in a calculation, not worth a number in the map.
- Tiles of 6 cm in place of 12: 3.9 reads in place of 4.8 in a calculation, for four times the tiles.

## The limits

- The test for "all is hidden" looks at the cells within the reach of the highest caster, and 1.5 texels more. At the corner of a tile that is up to a texel too little, so the last dim rim of a shadow may lack.
- The tiles move with the near map, by whole texels of it. Their borders do not show on the page.
- A crown whose casters are 8 to 33 m up has two widths for its edges, one for each group.
- A leaf square of 9 cm that hangs 1 m up stays a square. Only finer casters help: `suntau=2` cuts them half as wide (`src/engine/open.ts`). Its cost is not measured.
- A finer or a larger near map would sharpen the contact of low grass, which is off 47 with each filter. The cone does not need one.
