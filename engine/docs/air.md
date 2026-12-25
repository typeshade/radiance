# The light in the air (`sky.air`)

A scene with `sky.air` has dust in its air. The sun is seen in it where it comes through a hole or between crowns, and far things are paler than near ones.

The code is `shaders/air.shade.ts` (the passes), `shaders/lib-air.shade.ts` (the medium and its light) and `src/units/air.ts` (what each frame does).

## Switch

| switch | default | meaning |
|---|---|---|
| `air` | -1 | -1: on where the scene has a `sky.air`. 0: off. 1: on, also for a scene that has `sky.fog` alone |

`open()` takes the same value as `render.air`. `engine.setAir(on, { medium })` switches the light and changes the medium in an engine that was opened with it.

A scene without `sky.air` looks as before, and the unit is not made. With `air=0` a scene with `sky.air` shows its `sky.fog`.

## The medium

There is one medium. `mediumOf` makes it from the scene document. A plain `sky.fog` is the medium with that density, a `falloff` of 0.035, the lowest ground as `base`, and no unevenness. The draws put that one on the surfaces by a rule (`applyFog`), without beams. With `air=1` the passes of this unit light it.

| field of `sky.air` | default | meaning |
|---|---|---|
| `density` | 0.01 | the share of the light that a metre of air takes at `base` (1/m), 0 to 1 |
| `falloff` | 0.035 | how fast the density falls with the height (1/m). 0: the same at every height |
| `base` | the lowest ground | the height where the density is `density` (m) |
| `color` | [0.96, 0.93, 0.88] | the share of the taken light that goes on in another direction (albedo) |
| `forward` | 0.6 | how much of the sun's light goes on forward, 0 to 0.95. High values make the air bright toward the sun and dark across it |
| `uneven` | 0.35 | how much the density varies from place to place, 0 to 1 |
| `size` | 4 | how large the clouds of that unevenness are (m) |
| `drift` | [0.06, 0.015, 0.04] | how the clouds move (m/s) |
| `bodies` | none | at most four bodies of thicker air: `{ at, size, density }`. `size` is how far from the middle a third of the density is left, along each axis |
| `streaks` | 0 | 1 draws the clouds out along the sun's way, so they show as streaks in the beam |
| `around` | 1 | how much of the light from around the air shows |
| `reach` | 64 | how far the beams are followed (m, along the view) |
| `motes` | 0 | single motes of dust near the camera, 0 to 1 |

`density`, `falloff`, `color`, `forward`, `uneven` and `bodies` are quantities of real air. `streaks` and an `around` below 1 are choices of look. `around` below 1 keeps the contrast of rock in the shade.

The phase function has two lobes. 65 % of the light follows Henyey and Greenstein (1941) with `forward`. 35 % goes everywhere, so a beam is also seen from the side.

A beam that is seen from the side is brightest against its surroundings with `forward` 0.

## The passes

The passes run after the scene is drawn and before the picture chain. They add the light before the exposure, in linear light.

1. `deepen` finds the farthest depth in each square of 16 x 16 pixels. A ray ends there.
2. `fill` makes a coarse volume of 80 x 45 columns with 63 slices along the view. A slice far off is thicker than a near one. Each cell holds what the air takes up to there (a half float is fine near 0 and coarse near 1), and the light from around that it adds.
3. `march` sends 320 x 180 rays. Each ray asks the sun's shadow map once in each slice, and the answer is a bit.
4. `gather` counts the lit bits of 4 x 4 rays. The 16 rays ask at 16 different places of a slice. The count times what the slice takes is the sun's part.
5. `air picture` puts the result on each pixel at its own depth. With four samples a pixel, a sample of another surface gets its own value.

The light from around comes from the volumes of `gi=1` (`docs/gi.md`). Where they know nothing, and with `gi=0`, it is the mean of the light by rule.

Past `reach` the haze goes on in closed form, in the mean light of the last three slices. Bodies, clouds and beams end there.

Past the edge of the map nothing stands that lights the air or shades it. The air goes on there, so the edge does not show in thick air. Its light is the haze that the sky has at its horizon (`hazeFar` in `lib-common.shade.ts`), and the sun adds no beam. So the haze under the horizon and the sky over it have one colour at every height of the camera.

The motes are soft specks of 3 mm radius within 7 m of the camera, at most 6,000. They ask the same shadow map, so only motes in the sun shine.

No pass reads an earlier frame. So a moved camera or sun leaves no trail, and a picture at rest with a held clock does not change by a bit.

## Why this way

- The usual volume of this kind has few rays and blurs the noise over 10 to 20 frames. Here the noise is gone within the frame, because the 16 places of a slice are always all asked. The shadow map is cheap to ask: 3.6 million reads take less than 0.1 ms.
- A march at a quarter of the size of the picture, brought up along the edges, is more exact in the cave. In the forest view `trunk` its mean error is four times larger, because a leaf thinner than its pixels has no ray.

The measurements stand in `PROGRESS.md`, stage air.

## Limits

- Past the reach the air is in closed form, in the mean light of the last three slices. Where those hold next to no air (a view up, an eye high over the ground), the mean of the whole way takes their place, and where the whole way holds none, the open sky and the sun. A way down past the edge of the map ends at the lowest ground.
- Over a forest that light comes from above the crowns when the eye is high. So the haze before a shaded place far off is too bright: the walked reference (`steps`) is darker there.
- Far edges of a beam are 24 pixels soft at 1920 x 1080, because 4 x 4 rays make one value.
- A shadow in the air comes from the texel of the shadow map: 3 cm within 30 m, and 19 cm farther off (5.6 cm on 72 m, and up to 33 cm for an eye over 100 m high: `docs/picture.md`).
- The terrain is not in the shadow map, so a hill throws no shadow into the air.
- Outside the shadow map the air counts as lit.
- With `gi=0` the light from around does not know a cave. A cave with `gi=0` has air that is too bright.
- Light is scattered once. A very dense cloud is too dark inside.
