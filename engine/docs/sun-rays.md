# The sun shadow as a cone of few reads

`shadow=rays` makes each edge of a shadow as wide as the way to its caster makes it. It is the default of a desktop,
where the scene has a crown.
A laptop keeps the soft shadow, and a phone the narrow one (`docs/sun-shadow.md`). `shadow=history`, `soft` and `narrow` stay, to compare.

## Where a scene takes it

`edgeOf` (`src/frame/near-maps.ts`) chooses. A scene has crowns when one of its meshes has a `cover` above 0 (`docs/scene.md`). Without one a desktop takes `shadow=history`.
A cave shows no difference between the two, and there the cone takes 5 % of a frame. `shadow=rays` still asks for the cone in every scene, on a desktop and a laptop.

## The question

The sun is a disc, so an edge is as wide as a hundredth of the way to its caster. A leaf at the ground has a sharp shadow, and a crown 25 m up one of 23 cm.
A map of the shadow has one depth in each texel, and its texel is 3.1 cm wide. The filters of `docs/sun-shadow.md` are one or two texels wide at every height.
So the texels of a high crown show as squares and steps on the ground and on trunks. Can one rule serve every caster, and take no more time?

## The map of the casters

A place does not search along rays. It asks how high the casters are, and reads the shadow map over the disc that the sun has at that height.
`shaders/casters.shade.ts` makes a small map of the casters from the four near maps in each frame, with 512 x 512 tiles of 12 cm. `src/units/casters.ts` runs it, only where the picture lies.
A tile looks at the cells of 2 x 2 texels round it. A caster counts where its height lets the disc of the sun reach it: a low plant only close by, and a crown up to 5 texels off. The tile holds:

- the highest caster, and the lowest of the casters where they hide the whole disc
- half way up to the highest: there the casters part in a high group and a low one
- the mean height of the high group, and the highest of the low group
- two heights with no caster over them, and none of the low group. They count one and two texels further, because a place lies between four tiles
- the shares of its own texels that no high caster hides, and that nothing hides from the ground. Each of the four maps tells of four texels.

No tile is made further off than the draws read the near map.

The near map goes with the eye, by whole and half texels. The tiles stand still in the world (`Casters.shift`), so a place keeps its tile in a walk.
With tiles that went with the map the light on the ground rose and fell slowly: a walk changed 0.82 % of the picture by 8 levels or more, and 0.62 % after that one change.

## The light of a place

`sunLight` in `shaders/lib-casters.shade.ts`:

1. No caster of the tile is higher than the place: all the light, with no read of the shadow map.
2. The casters hide the whole disc: no light, with no read.
3. Else eight reads ask for the high group, over its disc.
4. If there is a low group, eight places over its disc are asked twice: for any caster, and for the high group. The first result divided by the second is the share of the low group.
5. A read that a high caster hides does not tell of the low ones. Near the ground the shares of the tile count a little (`GUESS`) in its place.

All reads of a place start together. None waits for the result of another. On the RTX 2080 a loop, or a question that waits, costs twice as much.
The reads go along the surface (`SunPlane`), so a trunk does not shade itself.
The edge of the high group is 0.8 of what its mean height gives. With the full width the light round a gap is too wide.

## Where it runs

`shaders/contact.shade.ts` (`rays`, `raysOne`) runs the cone in the kernel of the history, for 1280 x 720 texels, and not in the draws.
So its cost does not grow with the picture, and does not depend on how many surfaces lie behind each other. It replaces the soft filter of `shadow=history` there.

- **The reads turn.** Eight reads are few for a disc of nine texels. Any 3 x 3 texels turn them in nine ways that lie evenly, and each frame turns them on.
- **The history** (`keepRays`) takes 0.6 of the value from the frame before.
- **`calm`** gives the draws the mean over 3 x 3 texels of the same surface. A texel whose light is far from that of the middle one does not count, so a hard edge keeps its place.
- **The code of a texel** holds the root of the share. A share itself would stop at 1/255 on its way to 0, and beside a deep shade that is a line.

### Where the history does not know the surface

The soft filter gives the same light in the kernel and in the draws. The cone does not: a draw has no map of the casters. So each pixel that changes between the two in a walk would show.

- One texel of the four on the plane of the surface is enough. With `shadow=history` it must be half of them.
- If the four show a blade, the next four round them can still show the ground behind it (`kept`).
- Else the draw takes eight reads of its own, on two rings of 1 and 2.2 texels (`SunSpots.wide`). They go along the surface too. Of the ways that were tried they come nearest to the cone.
- Leaves take the four reads that they take with the other ways.
- A plant lower than 3 m that moves in the wind takes the four reads of a leaf too. It is nearly all rims. Eight reads there are a little calmer in the wind, and take 5 % of a frame.

## The numbers

All on 2026-12-30. Those of the forest and the cave are of the commit `a29b315`. The next commit, `a552c5d`, only gives each near map its own texels of a tile.

### Against the exact light of the page

`node tools/sun/run.cjs "" cone=1`, with a software GPU, no wind. The exact light is that of 64 ways from a place to the disc of the sun, through the leaves themselves.
"Off" is the root of the mean square of the difference, in levels of 200. The cone is the mean of 18 turns. "Reads" are those of the shadow map.

| Casters | Exact | Cone | Off | Reads | Soft | Off |
| --- | --- | --- | --- | --- | --- | --- |
| Low grass, 0.05 to 0.3 m | 0.870 | 0.914 | 50.4 | 4.2 | 0.910 | 50.9 |
| Ground plants, 0.2 to 1 m | 0.834 | 0.833 | 41.2 | 10.2 | 0.833 | 43.3 |
| Low branches, 2 to 5 m | 0.870 | 0.869 | 23.2 | 6.4 | 0.869 | 25.1 |
| Crowns, 8 to 20 m | 0.870 | 0.869 | 8.2 | 8.3 | 0.869 | 13.6 |
| A dense crown, 8 to 20 m | 0.522 | 0.517 | 14.2 | 18.5 | 0.515 | 24.3 |
| Plants under crowns | 0.726 | 0.728 | 39.3 | 21.2 | 0.722 | 40.9 |
| Plants, branches and crowns | 0.706 | 0.706 | 38.9 | 22.2 | 0.701 | 40.6 |
| Plants under a dense crown | 0.428 | 0.425 | 30.6 | 23.0 | 0.419 | 35.2 |

The mean light is within 1 % but for low grass. Its squares are as small as the texels, and both filters lose a third of its shade.

### Against the exact pictures of a forest

Three places of a forest at 640 x 360, msaa, on an RTX 2080, with the wind held. The exact light is the mean over many points of the sun. "Steps" is the share of the smooth places where a pixel
differs from its neighbour by 6 levels of 255 or more: the squares and the noise.

| Place | Light: before, cone | Off: before, cone | Steps: before, cone |
| --- | --- | --- | --- |
| Glade | -1.9 %, -0.2 % | 12.49, 13.99 | 2.25 %, 2.18 % |
| Ground | -2.2 %, +2.7 % | 18.09, 9.24 | 4.70 %, 1.59 % |
| Trunk | 0.0 %, +2.5 % | 11.60, 6.07 | 4.05 %, 2.32 % |

"Before" is `shadow=history` of `9f90ff5`. "Off" is in levels of 255. In the glade the cone is a little further off than before.

### In motion

The share of the sun alone, at 1600 x 900. The numbers are the parts of the picture (%) that change by 8 and by 16 levels or more.
Wind: from frame to frame, with a camera that stands still. Walk: 0.6 m/s with the wind held, against a camera that stands there.

| Place | Wind: history | Wind: cone | Walk: history | Walk: cone |
| --- | --- | --- | --- | --- |
| Glade | 1.71, 0.66 | 1.66, 0.72 | 0.33, 0.06 | 0.87, 0.27 |
| Ground | 0.62, 0.19 | 0.32, 0.13 | 0.09, 0.02 | 0.25, 0.06 |
| Trunk | 0.74, 0.27 | 0.68, 0.26 | 0.17, 0.03 | 0.81, 0.13 |

At the trunk the cone was measured first, while the light in the air still changed, so its walk holds that too. The same measurement of `192dcb3` gave 0.33 and 0.08 %.

A walk is less still than with the history of the soft filter, in the glade the most. The rest is at the rims of plants.
At rest with no wind 0.02 % or less change by 8 levels.

### The time

RTX 2080, 1920 x 1080, against the default before (`shadow=history`), in turns. Milliseconds of the whole frame.

| View | msaa: history | msaa: cone | taa: history | taa: cone |
| --- | --- | --- | --- | --- |
| Trunk | 22.13 | +0.51 (2.3 %) | 18.12 | +0.46 (2.5 %) |
| Deep | 25.69 | +0.49 (1.9 %) | 20.61 | +0.42 (2.0 %) |
| Glade | 7.01 | +0.24 (3.5 %) | 6.93 | +0.26 (3.8 %) |
| Cave, only with `shadow=rays` | | | 7.62 | +0.38 (5.0 %) |

The difference is the median of the pairs. For trunk and deep the page rests 4 s before each measurement. Without that the card reaches 84 degrees, slows down in pulses, and the pairs scatter by 2 ms.
The limit was 3 %. The glade is over it, because its frame is short and a part of the work of the cone is the same in every view.

## What was left out

- **Plain rays** through the near map, with steps: the map knows only the highest caster of a texel. With 1 to 272 reads the ground below a dense crown gets 19 to 69 % too much light.
- **The cone in the draws**, with one near map and the temporal filter: 0.3 to 1.6 ms more in a frame, and a fine hatch. It needed `aa=taa`.
- **A map of the crowns**, for casters more than 8 m up, and the soft filter for the rest: two rules. Branches from 2 to 8 m kept their squares.
- **Noise in place of the 3 x 3 pattern**: the mean over 3 x 3 texels leaves a hatch.
- **Leaves from the history**: a leaf that sways takes the light of the leaf beside it, and a walk changed 4.6 % of a glade by 8 levels.
- **The draws' reads in the kernel at each rim**: the ground beside a leaf then trails that light behind the leaf.

## The limits

- The time in the glade is over the limit of 3 %, and the walk there is less still than with the soft history (0.27 against 0.06 % at 16 levels). Both are open.
- The shadow comes one frame late, as with `shadow=history`.
- A crown whose casters are 8 to 33 m up has two widths for its edges, one for each group.
- The light at the rims of plants comes from another rule than that beside them. That is what moves in a walk.
- A finer or a larger near map would sharpen the contact of low grass. The cone does not help there.
- Past 30 m the far map stays as it is.
