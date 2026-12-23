# Indirect light that follows the sun (`gi`)

With `gi=1` the light of the sky and of the bounces comes from two volumes round the camera. With `gi=0` (the default)
the engine uses the constant light of the sky and the cover map, as before.

The code is `shaders/gi.shade.ts` (the kernels), `shaders/lib-gi.shade.ts` (the read in the draws) and `src/units/gi.ts` (what each frame does).

## Switches

| switch | default | meaning |
|---|---|---|
| `gi` | 0 | 1: the light of the volumes |
| `givox` | 0.25 | metres a voxel of the fine volume |
| `giratio` | 3 | how many times larger the voxels of the coarse volume are |
| `debug=30` | | the indirect light alone, as 16 stops from 2^-14 to 2^2 |

`open()` takes the same values as `render.gi`, `render.giVoxel` and `render.giRatio`. `engine.setGi(on)` switches the light in an engine that was opened with it.

## What a voxel holds

A voxel is one word: a colour (5, 6 and 5 bits, square root), a normal (5 and 5 bits) and its kind.

- A wall has a plane: 4 bits say where the plane lies along the normal. A way that stays in front of the plane goes on. So an opening keeps its size.
- A wall with no one normal (a thin plate, a corner of many pieces) fills its voxel. It gives half of its light to each side.
- A mist (leaves, a sliver of a wall) has an optical depth.
- A rough wall gives less light than a flat one: its colour is made darker by the share of its area that shows.
- Rock and leaves under the terrain are left out. The terrain is not in the shadow map, so the sun would light them.

## The order of the work

1. `mean` finds the mean colour of each material when its images come.
2. `splat`, `ground` and `resolve` fill blocks of 16 x 16 x 16 voxels, 8 in a frame at most.
3. `trace` finds what the 32 ways of each cell meet, 6 blocks in a frame at most.
4. `relight` gives each voxel its light, one volume in a frame.
5. `gather` and `spread` give each cell its light, and the cells go into the textures.

Steps 4 and 5 are a round of 4 frames. 8 rounds follow each change of the sun or of the volumes. Then nothing runs.

## Limits

- A cell is two voxels wide (0.5 m). The light does not show a hollow that is smaller.
- The sun on the voxels comes from the far shadow map (0.19 m a texel). It is not there past its edge.
- A model that is not drawn from cluster pages is not in the volumes.
- There are no reflections.
- A cell with nothing within about four voxels holds no light. A later pass that lights the air has to turn such cells on.
