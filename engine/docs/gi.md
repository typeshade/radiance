# Indirect light that follows the sun (`gi`)

With `gi=1` the light of the sky and of the bounces comes from two volumes round the camera. With `gi=0` (the default)
the engine uses the constant light of the sky and the cover map, as before.

The code is `shaders/gi.shade.ts` (the kernels), `shaders/lib-gi.shade.ts` (the read in the draws) and `src/units/gi.ts` (what each frame does).
In `src/units/`, each of these files has one part:

- `gi-cells.ts`: the textures of the cells, and what the draws bind.
- `gi-focus.ts`: the place that the volumes lie round, and how they follow it.
- `gi-look.ts`: what changed since the last frame, and whether the light is at rest.
- `gi-means.ts`: the mean colours of the materials and the grounds.
- `gi-pace.ts`: the work that a frame may do.
- `gi-work.ts`: the kernels of the plan (see The plan on the GPU).

## Switches

| switch | default | meaning |
|---|---|---|
| `gi` | 0 | 1: the light of the volumes |
| `givox` | 0.25 | metres a voxel of the fine volume |
| `giratio` | 4 | how many times larger the voxels of the coarse volume are |
| `debug=30` | | the indirect light alone, as 16 stops from 2^-14 to 2^2 |
| `debug=31` | | the light of the picture before the lens and the tone curve, coded the same way |
| `debug=32` | | what one unit of indirect light adds to a pixel, coded the same way |

`gi=1` also brings in the leaf cards (`geocards=1`). A forest without its cards lets too much light through.

`open()` takes the same values as `render.gi`, `render.giVoxel` and `render.giRatio`. `engine.setGi(on)` switches the light in an engine that was opened with it.

## What a voxel holds

A voxel is one word: a colour (5, 6 and 5 bits, square root), a normal (5 and 5 bits) and its kind.

- A wall has a plane: 4 bits say where the plane lies along the normal. A way that stays in front of the plane goes on. So an opening keeps its size.
- A wall with no one normal (a thin plate, a corner of many pieces) fills its voxel. It gives half of its light to each side.
- A mist (leaves, a sliver of a wall) has an optical depth.
- A rough wall gives less light than a flat one: its colour is made darker by the share of its area that shows.
- Rock and leaves under the terrain are left out. The terrain is not in the shadow map, so the sun would light them.

- In the coarse volume a wall that ends in a voxel counts when it covers half of the voxel. Without this rule each opening is a voxel too small.
- The pieces of an assembly stand in the volumes one by one.
- A leaf also lets light through. Its share is kept for each cell.

The mean colour of a material is read in one place: the buffer `mats` of `src/units/gi-means.ts`. It holds the mean of the material's images (kernel `mean`). For a rock with texture tiles it holds the mean of the tile index with the tint of the scene (`rockMean`).

## Where the volumes lie

The volumes lie round one place, `lookedAt` in `src/units/gi-focus.ts`. The plan takes it for the eye.

- An eye up to 7 m over the ground is that place. The coarse volume always reaches 7.2 m below its place, so the ground is in it.
- For a higher eye the place is where the middle of the view comes down to 7 m over the ground. It is 40 m ahead at the most.
- An eye that comes down toward a point leaves the volumes where they are. So a zoom fills and traces almost nothing.

The sides of the coarse volume fade over 8 m, about the width of a crown. Its floor fades over 4 m, as before.

## The light by rule

Outside the volumes, and in a block that waits for its ways, the draws take the light by rule (`shadeLight` in `lib-common.shade.ts`). It reads the cover map.

- With `gi=0` it has the numbers that were chosen for a picture without volumes. Under crowns these are far brighter than the volumes.
- With `gi=1` the share of the open sky under a cover c is `0.02 + 0.98 (1 - c)^6` (`skyShare`). It also cuts the sunlight that comes through the crowns.
- The numbers for `gi=1` hold from the first frame on. The engine writes them into `GiPlace` when the light is switched on. Before, the frames before the first plan had the numbers of `gi=0`.

**The number 6.** The cover is `1 - exp(-s)`, with s the depth of the crowns above. So the power is the depth for light from all sides, in units of s. Two causes make it larger than 1:

- Light from all sides crosses a layer on longer ways than light from above. For a flat layer the factor is 1.66 (the known diffusivity factor).
- A crown is deeper than the cover map says. The map gives the middle of a canopy tree the depth 0.9.

The power is a fit on the software GPU: 3,852 places on the ground of a dense forest and of a glade in it. The target is the light of the settled volumes, corrected toward the path tracer:

- Under closed crowns the target is 1.46 times the volumes. On the desktop the volumes had 0.85 and 0.55 times the light of the path tracer, from 24 m and from 20 m.
- In the glade the target is the volumes divided by 1.21, from the same comparison.

At 6 the mean error is 0.0 stops under the crowns and +0.1 stops in the glade. The root mean square of all errors falls from 2.9 stops to 0.4 stops. The fit took the mean depth of the crowns within some metres of each place.

**The height of a plant.** The cover map holds the crowns above the ground. A place in a crown has only a part of them above it. So the cover fades out with the height above the foot of the plant (`underCrowns`).

- With `gi=0` the fade goes from 3 m to 14 m, for each plant.
- With `gi=1` it goes from 0.3 of the plant's height to its top. The two ends are never lower than 3 m and 14 m, because a low plant stands under the crowns of others.
- The sun beyond the shadow maps and the fog keep the fade of 3 m to 14 m.

The two shares are a fit on the software GPU, in two made forests. In the first each tree is 17 m high. The second has the heights of the real forest: 62 % large trees of 13.7 m to 34.6 m (median 22 m), and small trees of 4.1 m to 17.2 m (median 8.2 m). The eye looks down from 20 m and from 24 m. The table gives the light by rule on the plants over the light of the settled volumes.

| forest | eye | 3 m to 14 m | 0.3 to 1 of the height |
|---|---|---|---|
| 17 m | 24 m | 1.41 | 1.07 |
| 17 m | 20 m | 1.45 | 0.99 |
| real heights | 24 m | 1.60 | 1.12 |
| real heights | 20 m | 2.21 | 1.07 |

Beyond the volumes the light by rule is all there is. There the lower parts of tall trees are darker than before.

**The crowns round a gap.** The fit took the depth of the crowns as a mean over some metres round each place. The draws read the cover at the place alone, so the ground in a small gap had almost the open sky. Now the ground takes the mean depth of five places: its own and four at 4 m from it (`coverAround`). The leaves still read one place.

| the 3,852 places of the fit | one place | five places |
|---|---|---|
| root mean square of the errors under the crowns, in stops | 1.22 | 0.50 |
| the same in the glade | 1.24 | 0.66 |

In the made forests above, the light by rule on the bare ground over that of the settled volumes changes so:

| forest | eye | one place | five places |
|---|---|---|---|
| 17 m | 24 m | 4.18 | 1.84 |
| 17 m | 20 m | 4.46 | 1.81 |
| real heights | 24 m | 2.81 | 1.76 |
| real heights | 20 m | 2.51 | 1.83 |

What is left has two known parts. The target of the fit lies 1.46 times above the volumes. The volumes also take the shade of what stands close by (0.64 on this ground), and the rule does not know it.

**In the real forest.** An RTX 2080 measured `9138725` on 2026-12-30. The table gives the light about 0.3 s after a jump over that of the path tracer.

| view | before | now |
|---|---|---|
| from 24 m | 2.01 | 0.99 |
| from 20 m | 5.92 | 1.62 |
| glade | 1.27 | 1.11 |

From 20 m the bark still has 3.34 times the light. It has 1.94 times at rest too, so a part of that is not from the jump. In the glade the trees beyond 40 m went from 1.69 to 1.05 at rest.

**The number 0.02.** A real crown has holes. The path tracer gives 0.006 in the forest views `deep` and `trunk`, against about 0.3 in the open.

## The order of the work

1. `mean` finds the mean colour of each material when its images come.
2. `splat`, `ground` and `resolve` fill blocks of 16 x 16 x 16 voxels, 12 in a frame at most.
3. `trace` finds what the 32 ways of each cell meet, 24 blocks in a frame at most.
4. `relight` gives each voxel its light, one volume in a frame.
5. `gather` and `spread` give each cell its light and one direction for each colour. The cells go into the textures.

Steps 4 and 5 are a round of 4 parts. Under a sun that moves alone, a frame takes one part. In the 8 rounds after a change of the volumes, a frame that fills and traces nothing takes all that is left of the round. 8 rounds follow each change of the sun, of the volumes or of the pages that cast shadows. Then nothing runs.

The scene's plants come and go in runs, as the camera moves (`placedVersion` in `src/units/meshes.ts` counts them). The plan reads their records on the GPU. When a run comes or goes, only the blocks round its plants are filled again. The light still goes round for each run, because a plant outside the volumes can throw its shadow into them.

A frame fills or traces, never both. How much it does follows the measured time of the last frames (`Pace`). While blocks wait, every third frame at the latest belongs to the light alone.

**Blocks that are not filled yet.** The engine knows for each block whether it was filled with pages of every model in it.

- The blocks of the coarse volume that nobody has filled go first. Nothing is traced before they are filled. Then their own ways go first.
- The new light shows after that. Until then the picture has the light by rule.
- A block that comes into a volume that shows already has no weight until its ways are traced. The light by rule stands in for it.
- Such a block takes the storage of one that left at the other end of the volume. The kernel `wipe` clears the light of its cells too. A round may gather the light, then the volume moves, then `spread` writes the textures.
- A voxel that was filled after the last round has no light yet. A way that meets it is unknown until the next round, and does not count as black.
- A way that comes to a block that is not filled is unknown. It does not count as the sky. A cell of the coarse volume takes the mean of its known ways.
- A cell of the fine volume with more than a tenth of its ways unknown says nothing. The coarse volume stands in for it.
- The same holds for what a cell of the fine volume takes from the cells round it. The first cells that know their light lie in narrow places
  and seldom see the sky, so their light alone is too dark.
- A new placement fills only the blocks round the plants that came, went or moved.
- The colour of a material comes with its opacity. Without it the material leaves no wall. When it comes, the blocks that were filled without it are filled again, and the ways round them are traced again.
- The mean colour of a ground fills a block again and traces nothing.
- When an empty block becomes known, every way is traced again after the last fill. The same follows when a block with something in it leaves the volume.

## The textures of the cells

The draws and the air read four 3D textures of 64 x 32 x 132 texels. The kernel `spread` writes them, one time a round. A round that does not
reach `spread` changes no texel.

| texture | format | a texel holds |
|---|---|---|
| the light | `rgba16float` | a colour that has passed through `Rgb9e5`. So it is 0 or more, at most 65408, and each number is exact |
| the way of red, of green, of blue | `rgba8snorm` | a direction and a share. They have passed through `pack4x8snorm` |

The values go through the packed forms before `textureStore`, so that the device does not choose the rounding. The four textures take 5.2 MiB
of GPU memory. `spread` binds 4 storage textures, which is the default limit of WebGPU for a stage.

## The shade of what stands close by

`shaders/contact.shade.ts` looks along the depth buffer, 0.5 m around each point, at half the size of the picture. The result multiplies the indirect light alone. A place outside the picture counts as open. Leaves do not take part.

## Fine relief in the shade

A cell knows one direction, and its light changes softly with the normal. So the bumps of a texture had almost no light and dark sides in the shade. `giRelief` (`shaders/lib-gi.shade.ts`) lights rocks and bare ground in four steps:

1. It takes the light on the plain surface, without the bumps.
2. It takes how much more or less light the cell gives to the normal of the bump, as a ratio, and raises the ratio to the power 1.8 (`TURN`).
3. It reads the occlusion of the texture as a hollow. The hollow counts twice, and a fifth of the light is the least that stays.
4. A bump that leans away from its surface sees more of that surface. That share of the light comes back in the colour of the surface.

The power comes from a comparison with a path tracer on a grey copy of a cave. There the tops of low stones get 2.06 times the light of their sides, and the cells give 1.64 times. That is a power of 1.46. The rest makes up for the slopes that the coding of the texture tiles loses (`PROGRESS.md`, stage shade).

`giShine` adds the light that a rough surface throws back toward the eye. It is 3 % of the light from the mirrored side, and more at a low angle.

Leaves keep their own light, `giLeaf`.

## Limits

- When a scene opens, or when the camera jumps out of the coarse volume, the first seconds have the light by rule.
- A cell is two voxels wide (0.5 m). The light does not show a hollow that is smaller.
- The sun on the voxels comes from the far shadow map (0.19 m a texel, up to 0.33 m for an eye over 100 m high). It is not there past its edge. A scene smaller than 237 m has a map that stands still over it, with finer texels (0.056 m on 72 m).
- The fine volume reaches 16 m from its place and the coarse one 64 m. Farther off the light by rule counts. It knows the cover alone: it is too dark at the edge of a glade, where light comes in from the side, and too bright in a very dense stand.
- A cell keeps one direction for each colour. So a wall in a strong light from one side is 15 to 40 % too dark, and a gap between two stones is up to four times too bright.
- A wall of 0.3 m lets 2.3 % of the light outside through, a wall of 0.5 m 0.9 %, and a wall of 1 m 0.01 %.
- The reads in the draws cost the most where leaves lie over leaves many times (see `PROGRESS.md`).
- A model that is not drawn from cluster pages is not in the volumes.
- There are no mirror reflections. `giShine` knows the light of a cell and shows no picture of the room.
- A cell with nothing within about four voxels holds no light. The air (`docs/air.md`) takes the light by rule there.

## The plan on the GPU

Compute kernels choose the blocks that a frame fills and traces (design record 0113, step 5). The CPU makes no
plan. It looks whether something changed (`src/units/gi-look.ts`), and records the passes.

- `shaders/giplan.shade.ts` holds the kernels, and `shaders/lib-giplan.shade.ts` their arithmetic. `src/units/gi-work.ts` records them.
- They read what the GPU holds already: the page slots, the cluster boxes, the instances and the part instances. The CPU sends the eye, the
  work that the frame may do and five version numbers.
- The number of groups of each later pass comes from the kernels. The kernel `wipe` of `shaders/gi.shade.ts` clears the blocks that left.
- **Where the volumes lie.** `GiPlace` (`shaders/lib-gi.shade.ts`) holds the middles, the lowest voxels, the known blocks and whether the light
  shows. The kernels write it before the passes and the draws of the same frame read it. Nothing that is drawn waits for the CPU.
- **The texels.** `spread` writes the four textures of the cells itself (see The textures of the cells). No buffer and no copy stand between.
- **At rest.** The CPU reads the state of the light some frames late. When it tells that nothing is left to do, and nothing changed since, the
  frame records nothing. `atRest` waits for the state of the last frame that ran.
- **The pace.** The time of a frame and its state meet by the number of the frame. The pace takes the time without the plan, which
  `stats().gi.ms.plan` holds.
- **Pages.** A page that comes waits 12 frames at most for others. A page that leaves counts at once.
- A list that is full drops what does not fit. `stats().gi.over` counts it.

`bun tools/gi/build.ts` builds two pages. `node tools/gi/run.cjs <page> <query>` opens one in Chrome and prints its result.

- `proof` runs the kernels on the device. It holds each block to the reference, and each frame to the rules. The query names
  the part: `part=frames`, `part=histories` or `part=scenes`. `seed=1&n=10` takes ten random scenes from the first on.
- `time` measures each kernel with the clock of the GPU, on one synthetic scene. `tools/gi/time_entry.ts` lists the
  numbers of the scene that the query can change. It takes less than a minute.

Two files say what is right:

- `tools/gi/reference.ts` finds the clusters of each block from the scene alone, on the CPU and with 64 bits a number. It keeps nothing from
  frame to frame.
- `tools/gi/rules.ts` holds what is true in each frame: the order of the blocks, the work of a frame, the ways and the round of the light.

`src/units/gi-plan.test.ts` uses both with no device. `tools/gi/cpu.ts` runs the kernels on the CPU, through the compiler of TypeShade, under
the engine's own `GiLight`. There `choose` has one thread. The page `proof` runs it with its 128 threads.
Run `proof` after a change of `shaders/giplan.shade.ts`.
