# Weather over the rocks (`weather`)

A scene with `weather` has rocks that stood outside for a long time: dust, stains, drip streaks, damp feet, a worn painting. It ties scans of different places together, because each part lies over the borders of the pieces.

The code is the function `weathered` in `shaders/mesh.shade.ts`, `shaders/weather.shade.ts` (the noise and the levels of the painting) and `src/units/weather.ts` (the unit).

## Switch

| switch | default | meaning |
|---|---|---|
| `weather` | 1 | 0: the scene draws without its `weather` |

`open()` takes the same value as `render.weather`.

The weather lies on the pieces that have texture tiles (`textures`). A scene without `weather`, or without tiles, draws its rocks with the entry `fsRock` as before, and the unit is not made.

## The fields

Every part is optional. A part that is absent does nothing. Colours are linear light.

| field | default | meaning |
|---|---|---|
| `dust.amount` | | how much dust lies, 0 to 1 |
| `dust.pale` | 1 | how much paler than the ground the dust is, 0.2 to 6 |
| `dust.film` | 0.5 | a thin coat round the thicker dust, 0 to 1 |
| `dust.ragged` | 1 | how far the noise moves the edge of the dust, 0 to 2 |
| `foot.height` | | how high the ground stands up the foot of a rock (m), 0 to 2 |
| `foot.ragged` | 1 | how ragged that line is, 0 to 1 |
| `foot.damp` | 0 | how dark and damp the rock is over that line, 0 to 1 |
| `drips.amount` | | how many dark streaks run down steep rock, 0 to 1 |
| `drips.color` | | the colour of the streaks |
| `places[]` | | stains, twelve at most (below) |
| `relief` | | by asset `[flutes, rings, grain]`, each 0 to 2: finer relief for a dripstone whose scan is smooth |
| `painting` | | one painting (below) |

A place is an ellipsoid in the world:

| field | default | meaning |
|---|---|---|
| `at` | | its middle (m) |
| `size` | | its half sizes (m) |
| `color` | | the colour of the stained rock |
| `strength` | 1 | how strong the stain is, 0 to 1 |
| `streaks` | 0 | how far it runs down in streaks, 0 to 1 |
| `damp` | 0 | 1: a wet place. Its colour is then a factor on the colour of the rock |

A painting is a picture that is laid on through the wall:

| field | default | meaning |
|---|---|---|
| `file` | | the picture, `{ p, n }`. Its alpha says how much paint is there |
| `at` | | its middle (m) |
| `yaw` | | the yaw of a viewer who looks straight at it |
| `size` | | its width and height (m) |
| `depth` | | how deep into the relief it reaches (m) |
| `strength` | 1 | how strong the paint is, 0 to 1 |
| `worn` | 0.5 | how much of it has fallen off, 0 to 1 |

The scene check refuses a field that is not in these tables and a number outside its range. The scene still opens when the picture of the painting does not come. A line in the console says so.

## How it is made

1. When the scene opens, a compute pass makes a volume of 64 x 64 x 64 texels of noise that repeats, with five levels. It takes 1.2 MB of GPU memory. A texel holds the slope and the value.
2. The vertex shader (`vsRockAged`) finds what is smooth: the height over the ground, the wide noise, the stains near by and the mean colour of the ground.
3. The pixel shader reads the volume twice by the place in the world: fine, and stretched along y for what runs down. All parts share these reads, so an edge goes on over the border of two pieces. The relief of a dripstone and thick dust each read it once more.
4. A stain keeps the pattern of the rock under it. It is stronger where the rock is dark or hollow. Where two stains meet, the nearer one counts most.
5. A drip streak lies on steep rock only.
6. The rings of a dripstone stand at uneven heights and break off.
7. The painting is gone where the noise, a hollow or a dark crack says so.
8. The dust lies by the slope of the mesh, the slope of the tile's normal, the hollows and the dark cracks. It takes a quarter of the rock's normal away at the most. On flat rock it is thicker and has a grain of its own.
9. The foot takes the colour of the ground's texture at the same place. It turns the normal by half to the ground's where the ground is bare (`terrain.sand`), else by 85 %.
10. The roughness follows: dust 1, damp 0.42.

The rocks of a scene with weather draw their depth first (`fsRockDepth`), so a rock behind another one is not shaded. That depth lies a hair behind the colour's, so no difference between the two pipelines leaves a hole.

`tools/cloud_painting.py` draws the painting of the cave scene: clouds in the manner of dancheong, from circles and strokes. It reads no picture.

## The price

In the cave scene the weather adds 0.95 ms (view main) and 0.88 ms (passage) of GPU time on an RTX 2080 at 1920x1080 with `gi=1`. Every rock pixel pays for it, so a view full of rock costs the most. A scene without `weather` pays nothing. `PROGRESS.md`, stage weather, has the measurements.

## Limits

- The indirect light (`gi=1`) bounces off the mean colour of a piece. It does not know the stains.
- The dust and the foot are colour, normal and roughness. They have no height of their own.
- The foot does not know the crust of the bare ground (`terrain.sand`), which stands up to 10 cm above the height map.
- `dust.pale` is a factor on the ground's texture and does not know the tints of the rocks (`textures.tint`). Choose it anew when the tints change.
- The weather lies on the triangle levels only. A rock that is far enough for the voxel levels draws without it. The pieces of the cave have no voxel levels.
- `engine.setSand` changes the ground in an open engine. The colour at the feet stays the one that the scene opened with.
