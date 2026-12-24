# Bare ground (`terrain.sand`)

A scene with `terrain.sand` has bare ground: a broken crust, clods, gravel, wind ripples and grain. The shader makes the shapes. One or two scans of real ground can give the finest layer.

The code is `shaders/sand.shade.ts` (the reliefs and the drawn ground) and `src/units/sand.ts` (the unit, the tiles and the defaults).

## Switch

| switch | default | meaning |
|---|---|---|
| `sand` | -1 | -1: on where the scene has a `terrain.sand`. 0: the ground's texture, as before |

`open()` takes the same value as `render.sand`. `engine.setSand(on, look)` switches the ground and changes its look in an engine that was opened with it.

A scene without `terrain.sand` draws with `shaders/terrain.shade.ts` as before, and the unit is not made.

## The fields

A scene with `terrain.sand` has one or two grounds and no `terrain.mix`. "The grounds" below says what each one gives.

| field | default | meaning |
|---|---|---|
| `crust` | 1 | how strong the broken crust and the lumps are, 0 to 2 |
| `gravel` | 1 | how many stones lie on the ground, 0 to 2 |
| `ripples` | 1 | how strong the wind ripples are, 0 to 2 |
| `grain` | 1 | how strong the finest layer is: the fine scan, or the made grain within 6 m of the camera, 0 to 2 |
| `patches` | 0.6 | how far the colour goes from place to place, 0 to 1 |
| `damp` | 0.5 | how dark the damp places are, 0 to 1 |
| `glints` | 0 | single grains near the camera that throw the sun back, 0 to 1 |
| `wind` | [1, 0.35] | the way the wind goes, along x and z. The ripples lie across it |
| `ripple` | 0.075 | from crest to crest of the ripples (m) |
| `seed` | 0 | another number lays the patches of ripples at other places |
| `relief` | 1 | how much of the relief is seen as depth. 0: a flat ground with shading alone |
| `reach` | 9 | how far from the camera the gravel and the ripples are seen as depth (m) |
| `stone` | [0.95, 0.95, 0.98] | the colour of the gravel over the colour of the sand |

## The grounds

| grounds | what the shader takes from them |
|---|---|
| one, without `tall` | the colour of the sand. The shader makes the gravel and the grain |
| one, with `tall` | the gravel and the fine ground between the stones: colour, slope, roughness and height |
| two, both with `tall` | the first is the gravel, the second is the fine ground between the stones |

`tall` is a number of the ground's record in the catalog: the metres from the lowest to the highest point of a scan. The fourth plane of such a ground is its height, not its occlusion.

`tools/ground_scan.py` makes such a ground from the colour, normal, roughness and height images of a scan. It finds `tall` itself: it fits the slopes of the height image to the normals. `--colour` gives the scan the mean colour of the scene's sand.

The scan of the gravel is filled with sand up to a height. Where there is much gravel, the fill is low. Where there is little, only the tops of the largest stones stand out.

## How it is made

1. When the scene opens, a compute pass makes four reliefs that repeat: crust (3.1 m), gravel (1.1 m), ripples (4.8 m) and grain (0.25 m). Each has 1024 x 1024 texels and all its mip levels. They take 22.4 MB of GPU memory.
2. A texel holds the slope, the height and one number of its own: how pale it is, or which stone it belongs to.
3. The ground is drawn in tiles of 1.2 m. A tile has 32, 16, 8 or 4 quads a side, by its distance from the camera. The processor leaves out the tiles outside the view.
4. The vertex shader lifts and lowers the ground by the crust, up to 15 cm from the lowest to the highest point. So a clod has an outline, and it hides what is behind it.
5. The vertex shader also says where each relief lies, from the slope of the ground, its hollows and noise. Ripples lie only on flat ground.
6. Toward the end of its distance, a tile's odd vertices slide onto the even ones. So no gap and no jump shows where two steps meet.
7. The fragment shader reads the crust and the scans in patches of a triangle grid. Each patch reads another part of the picture, so no repeat shows.
8. The ripples are one read, turned into the wind and bent by noise. The relief is a sum of short trains of waves, and the crests follow the phase of the sum. Where two trains meet out of step, a crest forks or ends.
9. Within `reach`, the way of the eye goes on through the gravel and the ripples in six steps until it is under the surface.
10. The sun's light at a place is the shadow map, times the relief's own shadow, times the turn of the slope to the sun. Where the ground itself is turned away from the sun, no crest is lit.
11. The light from around is `gi=1` or the light by rule. The height against the mean height round it says how closed in the place is. With `gi=1` the slopes of the ground have light and dark sides in the shade too (`docs/gi.md`, "Fine relief in the shade"). Most of the finest layer's relief goes there where a pixel spans 1 to 4.5 mm, or it sparkles on a walk.
12. Where the gravel is, the ground between its stones takes the colour `stone` too. Otherwise each gap is a dark speck.

The mip levels are plain means. So a relief that is smaller than a pixel turns into its mean slope and its mean colour.

The measurements stand in `PROGRESS.md`, stage sand.

## Limits

- The ground that is drawn stands up to 10 cm above the height map and up to 5 cm below it. `groundAt` gives the height map. A thin stone that lies flat in the scene can be covered in part.
- The shadow map does not hold the crust. The crust shades itself in the ground shader, over a few centimetres.
- The gravel and the ripples are not geometry. A stone has no outline of its own against the background.
- The shader does not know where the rocks of the scene stand. So no dust and no drift of sand lie at their feet.
- The light by rule (`gi=0`) gives the ground the light of an open sky. Under a roof that is wrong, and shaded sand looks blue there. `gi=1` has the light of the place.
