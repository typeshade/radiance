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
- With `gi=1` the share of the open sky under a cover c is `0.01 + 0.99 (1 - c)^6` (`skyShare`). It also cuts the sunlight that comes through the crowns.

**The number 6.** The cover is `1 - exp(-s)`, with s the depth of the crowns above. So the power is the depth for light from all sides, in units of s. Two causes make it larger than 1:

- Light from all sides crosses a layer on longer ways than light from above. For a flat layer the factor is 1.66 (the known diffusivity factor).
- A crown is deeper than the cover map says. The map gives the middle of a canopy tree the depth 0.9.

The power is a fit on the software GPU: 3,852 places on the ground of a dense forest and of a glade in it. The first target was 1.46 times the volumes under closed crowns, and the volumes divided by 1.21 in the glade. These factors came from the desktop, before the volumes got their present light.

**The target now.** The desktop has the volumes at 1.18 and 0.89 times the path tracer under the crowns, and at 1.15 in the glade. The same formula gives 0.98 under the crowns. So the target is the light of the volumes as it is, and the light does not change much when they take over.

| least share, power | under the crowns | darkest tenth | glade |
|---|---|---|---|
| 0.02, 6 (before) | +0.54 stops | +1.20 | -0.15 |
| 0.01, 6 (now) | +0.40 | +1.03 | -0.27 |
| 0.01, 7 | +0.06 | +0.70 | -0.56 |
| 0.02, 7 | +0.24 | +0.92 | -0.41 |

A power of 7 makes the glade too dark. The limit is 0.3 stops.

**The least share, 0.01.** A real crown has holes. The path tracer gives 0.006 in the forest views `deep` and `trunk`, against about 0.3 in the open. The rule adds two lights under closed crowns, that of the sky and the sunlight that comes through. Each has the least share, and there they are about as strong. With 0.02 the two made 0.0126, which is twice the measured light. With 0.01 they make 0.0063.

**What the rule cannot do.** For a cover of more than 0.6 it gives nearly one light to all dense places. After a jump the desktop had 5.9 times the path tracer at 20 m and 2.0 times at 24 m, with the least share of 0.02. The new share can halve this at most. The rest goes when the volumes take over, within 1 s.

## The order of the work

1. `mean` finds the mean colour of each material when its images come.
2. `splat`, `ground` and `resolve` fill blocks of 16 x 16 x 16 voxels, 12 in a frame at most.
3. `trace` finds what the 32 ways of each cell meet, 24 blocks in a frame at most.
4. `relight` gives each voxel its light, one volume in a frame.
5. `gather` and `spread` give each cell its light and one direction for each colour. The cells go into the textures.

Steps 4 and 5 are a round of 4 parts. Under a sun that moves alone, a frame takes one part. In the 8 rounds after a change of the volumes, a frame that fills and traces nothing takes all that is left of the round. 8 rounds follow each change of the sun, of the volumes or of the pages that cast shadows. Then the cells look along other ways one time (see Other ways at rest), and nothing runs any more.

The scene's plants come and go in runs, as the camera moves (`placedVersion` in `src/units/meshes.ts` counts them). The plan reads their records on the GPU. When a run comes or goes, only the blocks round its plants are filled again. The light still goes round for each run, because a plant outside the volumes can throw its shadow into them.

A frame fills or traces, never both. How much it does follows the measured time of the last frames (`Pace`). While blocks wait, every third frame at the latest belongs to the light alone.

**Blocks that are not filled yet.** The engine knows for each block whether it was filled with pages of every model in it.

- The blocks of the coarse volume that nobody has filled go first. Nothing is traced before they are filled. Then their own ways go first.
- The new light shows after that. Until then the picture has the light by rule.
- A block that comes into a volume that shows already has no weight until its ways are traced. The light by rule stands in for it.
- A voxel that was filled after the last round has no light yet. A way that meets it is unknown until the next round, and does not count as black.
- A way that comes to a block that is not filled is unknown. It does not count as the sky. A cell of the coarse volume takes the mean of its known ways.
- A cell of the fine volume with more than a tenth of its ways unknown says nothing. The coarse volume stands in for it.
- A new placement fills only the blocks round the plants that came, went or moved.
- The colour of a material comes with its opacity. Without it the material leaves no wall. When it comes, the blocks that were filled without it are filled again, and the ways round them are traced again.
- The mean colour of a ground fills a block again and traces nothing.
- When an empty block becomes known, every way is traced again after the last fill. The same follows when a block with something in it leaves the volume.

## Other ways at rest

A cell keeps what its 32 ways meet, and the 32 ways are always the same. So the error of a cell stayed at its place in the world, and the ground showed the cells.

- When the rounds are done, each open cell looks along 8 sets of 32 other ways (kernel `finer`). A frame gives a set to 10 blocks at most.
- What these ways find is added up in the buffer `more`, 16 bytes a cell. The ways are not kept.
- When all blocks have all sets, the light goes to what they say in 32 steps, one a frame. So the picture changes with no jump. Then nothing runs.
- The buffer `mend` keeps the difference to the 32 ways, 16 bytes a cell (`shaders/lib-gifine.shade.ts`). `gather` puts it on the light of each round.
- **Another sun.** How much of the sky a cell sees depends on the place alone. That part of the difference stays. The part that belongs to the last light goes away in the 8 rounds that follow a change. Then the cells look again.
- **Another block.** A block that leaves loses its difference. After each fill or trace all cells look again when the rounds are done.
- Nobody waits for the sets, so they take 0.45 of the time that a frame may give to traces (`CALM` in `giplan.shade.ts`). At the full time they took 1.3 ms a frame on an RTX 2080, for 176 to 257 frames.
- `atRest` waits for the other ways. `even` is true as soon as the rounds are done, and the loading box of the page waits for that alone.

The test `src/units/gi-ground.test.ts` runs the shader's own code over a made dense wood, against 1,024 ways a cell. The error is the standard deviation of the ratio.

| cells | 32 ways | 256 ways |
|---|---|---|
| 0.5 m | 9.5 % | 2.8 % |
| 2 m | 14.8 % | 3.1 % |

**The read of the draws.** A draw reads each of the four textures one time, with the linear filter. Its slope breaks at the middle of each cell, and the size of the break follows the error of the cells. With 256 ways the bends at the cells fall from 0.149 to 0.041 for cells of 0.5 m, and from 0.188 to 0.090 for cells of 2 m. So no smoother filter is needed.

Three things were tried and left:

- A mean over a box of half a cell in the draws. It took 2.25 reads of each texture on average. On an RTX 2080 the main pass took 0.6 to 1.3 ms more at 1280 x 720, and 1.5 to 3.1 ms more at 2560 x 1440.
- A smaller share of the cells round a cell in `spread` (1.4 in place of 0.8). It gave more error (3.6 % and 3.9 %) and larger bends (0.092 and 0.153).
- The way of the open part from the depth of the picture (see The shade of what stands close by).

**On the desktop.** An RTX 2080 ran the real forest at `90469ca` against `32d4d70`. The blotches in the dense wood were clearly less. Against a path tracer the light went from 1.35 to 1.18 at 20 m, from 0.91 to 0.89 at 24 m, and from 1.16 to 1.15 in the glade.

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

The search also gave the mean way to what is open for a time, and the draws read the light of the cell in that way. With the true share, the error at a corner fell from 0.11 to 0.17 stops down to 0.06 to 0.11 stops. The share of the search is too open near a corner, and that error is larger. On the desktop the feet of the trunks looked the same as before. So it left.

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

- Under a sun that moves all the time, and while blocks come in, a cell has its 32 ways and what it learned of the sky before.
- When a scene opens, or when the camera jumps out of the coarse volume, the first seconds have the light by rule.
- A cell is two voxels wide (0.5 m). The light of the cells does not show a hollow that is smaller. The shade of what stands close by does, when it is in the picture.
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
