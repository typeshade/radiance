# Bare ground (`terrain.sand`)

A scene with `terrain.sand` has bare ground: a broken crust, lumps, gravel, wind ripples and grain. The shader makes it. The scene document needs a few bytes for it, and no texture is downloaded.

The code is `shaders/sand.shade.ts` (the reliefs and the drawn ground) and `src/units/sand.ts` (the unit and the defaults).

## Switch

| switch | default | meaning |
|---|---|---|
| `sand` | -1 | -1: on where the scene has a `terrain.sand`. 0: the ground's texture, as before |

`open()` takes the same value as `render.sand`. `engine.setSand(on, look)` switches the ground and changes its look in an engine that was opened with it.

A scene without `terrain.sand` draws with `shaders/terrain.shade.ts` as before, and the unit is not made.

## The fields

A scene with `terrain.sand` has one ground and no `terrain.mix`. The ground's texture gives the colour of the sand. Its own detail is not drawn.

| field | default | meaning |
|---|---|---|
| `crust` | 1 | how strong the broken crust and the lumps are, 0 to 2 |
| `gravel` | 1 | how many stones lie on the ground, 0 to 2 |
| `ripples` | 1 | how strong the wind ripples are, 0 to 2 |
| `grain` | 1 | how strong the grain is within 6 m of the camera, 0 to 2 |
| `patches` | 0.6 | how far the colour goes from place to place, 0 to 1 |
| `damp` | 0.5 | how dark the damp places are, 0 to 1 |
| `glints` | 0 | single grains near the camera that throw the sun back, 0 to 1 |
| `wind` | [1, 0.35] | the way the wind goes, along x and z. The ripples lie across it |
| `ripple` | 0.075 | from crest to crest of the ripples (m) |
| `seed` | 0 | another number lays the patches of ripples at other places |
| `relief` | 1 | how much of the relief is seen as depth. 0: shading alone |
| `reach` | 14 | how far from the camera the relief is seen as depth (m) |
| `stone` | [0.85, 0.84, 0.86] | the colour of the gravel over the colour of the sand |

## How it is made

1. When the scene opens, a compute pass makes four reliefs that repeat: crust (3.1 m), gravel (1.1 m), ripples (4.8 m) and grain (0.25 m). Each has 1024 x 1024 texels and all its mip levels. They take 22.4 MB of GPU memory.
2. A texel holds the slope, the height and one number of its own: how pale it is, or which stone it belongs to.
3. The ground shader reads the crust and the gravel in patches of a triangle grid. Each patch reads another part of the relief, so no repeat shows.
4. The ripples are one read, turned into the wind and bent by noise. The relief is a sum of short trains of waves, and the crests follow the phase of the sum. Where two trains meet out of step, a crest forks or ends.
5. The slope of the ground, its hollows and noise say where each relief lies. Ripples lie only on flat ground.
6. Each stone of the gravel has a number. The share of the gravel at a place says which numbers lie there. So a patch of gravel thins out stone by stone and has no edge.
7. Within `reach`, the way of the eye goes on through the relief in ten steps until it is under the surface.
8. The sun's light at a place is the shadow map, times the relief's own shadow, times the turn of the slope to the sun. Where the ground itself is turned away from the sun, no crest is lit.
9. The light from around is `gi=1` or the light by rule. The height against the mean height round it says how closed in the place is.

The mip levels are plain means. So a relief that is smaller than a pixel turns into its mean slope and its mean colour, and it does not flicker.

The measurements stand in `PROGRESS.md`, stage sand.

## Limits

- The relief is not geometry. The outline of a lump against the background stays the outline of the height grid. A stone in the scene is not covered by the sand that lies before it.
- The depth buffer holds the height grid. So the contact shadow and the depth of the haze belong to the grid, not to a crest.
- The shader does not know where the rocks of the scene stand. So no dust and no drift of sand lie at their feet.
