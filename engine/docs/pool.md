# Still water (`pools`)

A scene with `pools` has still water. The water mirrors what the picture shows, and its bed shows through it.

The code is `shaders/pool.shade.ts` (the passes), `shaders/lib-pool.shade.ts` (a ripple and the walk of a mirrored ray), `shaders/lib-water.shade.ts` (the optics) and `src/features/pool/` (what each frame does). Design record 0115 holds the reasons.

A scene without `pools` makes no resource, no pipeline and no pass for it.

## The field

| field | default | meaning |
|---|---|---|
| `at` | required | the middle of the surface (m). Its `y` is the level of the water |
| `size` | required | the sides of the rectangle along x and z (m) |
| `absorb` | [0.465, 0.057, 0.009] | the light that a metre of water takes, for r, g and b (1/m) |
| `scatter` | [0, 0, 0] | the light that a metre of water sends back (1/m) |
| `ripple.height` | 0.002 | the standard deviation of the height (m). 0: a flat mirror |
| `ripple.length` | 0.4 | the length of the longest ripple (m) |

Make the rectangle larger than the water. The rock and the ground cut it, so the shore needs no outline. A scene has at most four pools.

## The passes

1. `pool body` copies `depth` to `surface` and `light` to `under`. Then it draws the bed and the colour of the water over `light`, and the level of the water into `surface`.
2. `air` puts the haze before the water. It reads `surface`.
3. `pool mirror` copies `light` to `under` again. Then it puts what the surface mirrors in the place of its share of the picture, and adds the glint of the sun.

`surface` is the depth of the scene with the water in it. A pass after the water reads `surface`, and it can draw against it. The air and the temporal filter read it. The culling and `contact` read `depth`, which holds the bed. With the water in it, the culling would hide the bed in the next frame.

When no pool is in view, only the copy from `depth` to `surface` runs. So `surface` is right in each frame, also as the picture of the frame before.

## The bed

- The ray of a pixel bends at the surface. Four steps find the place of the bed that it meets.
- When something stands before the water at that place, or the place is out of the picture, the bed straight behind the pixel takes over. So no hole shows.
- The light of the bed crosses the water twice. `absorb` and `scatter` act on both ways.
- The sun reaches the water through the shadow maps. The other light comes from the volumes of `gi=1`, or from the light by rule.
- The mirrored share fades over the last 3 cm of depth. So the shore has no line.

## The mirror

A mirrored ray is a straight line in the picture. It walks over `depth` in 24 steps on a desktop and 16 on a laptop. Four halvings and one line give the place where it meets a surface.

| what the ray does | the light that it takes |
|---|---|
| It meets a surface | the picture there |
| It goes behind a thing and comes out behind the next one | the picture where it comes out |
| It ends before the sky | the picture there |
| It leaves the picture | the volumes of `gi=1`. Without them, the picture nearest to its far end |

A phone does not walk. It takes the volumes of `gi=1`, or the sky by rule.

Limits:

- The water does not mirror what the picture does not show. The underside of a rock that hangs over the water is not in it.
- The mirrored picture carries the air between the eye and the mirrored thing. The true air goes by way of the water. The air before the water counts once, because the mirrored picture takes the place of its share.
- The temporal filter follows the surface and not the mirrored thing. So the mirror can smear while the camera moves.

## Cost

The targets take 16.6 MB for `surface` and `under` with the temporal filter at 1920 x 1080. No time on a GPU is measured. The numbers of steps and waves are proposals until then.

## Pictures

`tools/pool/scene.ts` makes a small cave with a pool. `tools/pool/run.cjs` draws it with the engine. Its command `beside` puts the mirror next to a drawing of the scene from below the water. That drawing is the reference of the mirror, and no scene uses it.

The software GPU has too few storage buffers for the cluster pages. So the cave is a mesh file, and the volumes of `gi=1` do not hold its rock.
