# The picture chain

The draws write light. Everything after them is in `src/units/post.ts` and `shaders/post.shade.ts`. This page says what each
pass does, which switches there are, and what a scene document can fix. The measurements are in `PROGRESS.md`, stage picture-chain.

## The passes

1. The scene's passes write linear light, not exposed, into `light`. The format is `rg11b10ufloat` (4 bytes a sample), or
   `rgba16float` (8 bytes) on a device that cannot draw into it. Sky, fog and far trees go the same way. No material holds a tone curve.
2. `exposure` (compute) reads the light at 160 x 96 places and sets the exposure of this frame.
3. `filter` puts the samples of a pixel together and writes a picture of 4 bytes a pixel (`rgb10a2unorm`). It holds exposed light, pressed under 1.
   The press leaves light up to 0.6 as it is, near to what the screen shows. So a pixel that is half sun and half shade comes out half as bright, and the edge has no steps.
4. `bloom` makes five smaller pictures, the first with a quarter of the side, and gathers them back up.
5. `local` (compute) makes the coarse light that the local exposure reads, from the second of those smaller pictures.
6. `resolve` sharpens the picture a little (with the temporal filter only), adds the bloom, applies the local exposure and the tone
   curve, and writes the canvas.

A debug view (`debug`) writes the screen's colours and skips passes 2 to 5.

## The edges: `aa`

| `aa` | samples a pixel in a frame | pass `filter` |
| --- | --- | --- |
| `msaa` | 4 | their mean. The default of a tier that draws four samples |
| `taa` | 1, moved by a part of a pixel each frame | the temporal filter |
| `none` | 1 | a copy. The default of a tier that draws one sample |

The temporal filter reads the last result where each point was.

- The camera's part of the motion comes from the depth. Only the wind's part is written by the draws, into `moved` (4 bytes a
  pixel). Past 60 m the draws write none.
- A point that a nearer thing hid in the last frame starts anew. The test needs the last frame's depth.
- A point that lay one or two pixels beside such a thing keeps its old colour, but closer to the colours round the pixel (`beside`, 1 standard
  deviation, no `calm`). The pixels of an edge hold a mix of both sides. Without this rule a walk left thin lines along the edges of near rocks.
- The old colour is held to the colours round the pixel (3 standard deviations).
- Where nothing near a pixel moves, the old colour may lie a quarter of the range further off (`calm`). A leaf thinner than a pixel is
  in some frames and not in others, and without this it came and went. A walk of the camera and the wind's motion end it. A turn does not.
- Near white one step of the pressed scale is far more light. At 4 times white, 0.01 of the scale is 23 % of the light. So where an edge went by a
  few frames ago, the distance that the old colour may lie off shrinks with what is left up to 1 (`room`). There the strongest channel of the old
  colour is also held to those of the nine pixels. Without these two rules a walk left a line in the sky for each frame, along the edge of a near rock.
- Before a bright place an edge of two motions holds no more than 4 frames, and that marks the pixels which an edge went by. New pixels carry the
  same mark. Elsewhere `calm` stays whole. So a twig that goes less than 0.1 pixel a frame against the sky behind it flickers no more than before.
  A rock that is as slow keeps its lines. A place with a plant that can sway has no such mark, because its leaves come and go in every pixel of an edge.
  The filter knows a plant by its motion, which is never quite zero (`PLANT_MOVES`). So swaying grass on the edge of a rock keeps a part of the lines.
  A plant has this motion only if its asset has a `sway` of 1 or 2. Grass with `sway` 0 counts as a rock, and thin blades of it flicker more in a walk.
- The mean of the strongest channel is made on its own, near white only (`whole`). In light that is almost white, the rounding of `rg11b10ufloat`
  makes now red and now green the strongest. The mean of such colours alone is 15 % too dark at 4.2 times white and 20 % at 8.2 (simulated), and the
  sky of a cave had dark bands.
- A pixel that has only one or two frames takes a part of its neighbours while the camera turns (`young`). A turn brings new places in at one side of the picture.
- A jump of the camera, of the clock or of the sun, and a new size, drop the history (`isCut`).
- A picture in which nothing moves gathers up to 40 frames and comes to rest. After 8 frames the old colour is no longer held to those of now (`rest`).
  This begins again when a file comes in, the cut of the clusters changes or a switch is set.
- The random cover of voxels and leaves takes another number in each frame. The filter gathers its mean.

`scale=0.75` or `scale=0.67` with `aa=taa` draws a smaller picture, and the filter enlarges it. It is an option for a heavy view or a weak device.
The picture is softer, above all while the camera walks.

## The exposure

The engine counts the light in quarter stops, with up to three times the weight in the middle of the picture. It takes the
mean of the middle 80 % of the counts. The exposure takes up 55 % of a change of that light, so a dark wood stays darker than an
open field. It stays between 0.65 and 16. A difference under 0.12 stops changes nothing. Toward a brighter picture it takes 1.2 seconds, toward a
darker one 0.5 seconds. A cut sets it at once.

A scene document can set it: `"exposure": { "fixed": 1.5 }`, or `{ "min": 1, "max": 3, "stops": -0.5, "share": 0.7 }`. The order is the
switch `expo`, then `open()`'s `render.exposure`, then the document. `engine.exposure()` reads back the exposure of now and the light it was set for.

`share` is the part of a change of the light that the exposure takes up (0.55 without it). With more of it a dark wood comes nearer to an open field.
`stops` moves both. To keep one place as it is, change `stops` too, by `(share - 0.55) * m`, where m is the mean light there (`light` of `engine.exposure()`).

## The local exposure

A dark passage and the sunlit hall behind it do not fit into one exposure. So each pixel also gets brighter or darker by the light of what surrounds it.

- What surrounds it is a mean of the picture near it, of the pixels about as bright as it is (a bilateral grid, 32 x 18 places and 16
  layers of a stop). So a dark wall beside a bright opening takes no part of its light, and there is no halo.
- Deep shade, more than 2.4 stops under the middle, loses 85 % of its further depth (`shade`).
- In a picture of normal range, what lies under the middle gets darker by 40 % of its distance from it (`contrast`). This keeps the depth of a forest. It
  ends as the exposure goes from 4 to 9.
- In a picture as dark as that, light more than 1.5 stops over the middle loses 60 % of its further height (`light`). In a forest it stays.
- The detail of a pixel against its surroundings is 1.15 times as strong (`detail`).
- Where shade and sun meet, brighter light never comes out darker than less light beside it. The change of each layer of the grid is
  held to that (`shaders/lib-local.shade.ts`, `level`), so an edge has no line along it.

A scene document can set the four numbers: `"exposure": { "local": { "shade": 0.5, "contrast": 0.2, "light": 0.6, "detail": 1 } }`. `{ "contrast": 0, "shade": 0, "light": 0, "detail": 1 }` turns it off.

## The tone curve

Light under 0.76 is shown as it is, down to the darkest shade. Over that it nears white slowly, as the Khronos PBR neutral curve does.
So a green leaf keeps its green, and a blue sky stays blue.

The Khronos curve also takes up to 0.04 off every colour, for the light that a glossy surface throws back. The engine left that out
on 2026-12-24. Our shade holds no such light, so the curve showed 0.01 as 0.0006. The colours are 1.2 times as strong in its place.

## The far shadow map

Two shadow maps follow the camera (`src/frame/uniforms.ts`, `cascades.ts`). The near one goes 32 m round the eye. The far one goes 190 m round the eye while the camera is near the ground.

A camera that rises leaves the ground, but the shadows stay on it. So from 10 m up the middle of the far map stays near the ground (`farMap`). From 30 m up the map grows by 1.5 m for each metre, in steps of a quarter of a doubling, up to 340 m. Over a scene of 425 m or less the grown map stands still and has the whole scene. Its texel is then 0.33 m in place of 0.19 m on the forest of 420 m. The shadow distances of the plants grow by the same factor.

Past the map the shade cover of the crowns stands in for the shadow. It takes over by the edge of the map itself (`shadowEnd` in `lib-common.shade.ts`), not by the distance to the eye.

## Switches

| switch | value | what |
| --- | --- | --- |
| `aa` | `msaa`, `taa`, `none` | the edges (empty: the tier's) |
| `scale` | 0.5 to 1 | with `aa=taa`: the side of the drawn picture over the side of the screen's |
| `expo` | number | a fixed exposure (0: measured) |
| `bloom` | 0 to 1 | the share of the bloom (-1: the engine's 0.05) |

`engine.setPost({ tune, test })` changes the filter's numbers in one page, for an A/B. `tune: { old: 1, bloom: 0 }` shows the tone curve and the
exposure rule of before. `tune: { rest: 0, calm: 0, young: 0 }` is the temporal filter without its three rules for thin leaves. `test: 'alone'` shows each frame's own samples. Their mean over 64 frames is the reference of the measurements.
