# Steam over warm water (`steam`)

A scene with `steam` has a warm pool in cooler air. The vapour of the water condenses over it, rises, drifts with the wind and dries up. The engine draws no water with this field.

The code is `shaders/steamair.shade.ts` (the air), `shaders/steam.shade.ts` (the picture), `shaders/lib-steam.shade.ts` (the laws that both need) and `src/units/steam.ts` (what each frame does). The trial of `tools/steam/` runs the same air.

A scene without `steam` has no buffer, texture, pipeline or pass of it.

## Switch

| switch | default | meaning |
|---|---|---|
| `steam` | 1 | 0: the scene is drawn without its steam |
| `steamcell` | 0 | test builds only: the side of a cell in metres. 0: the unit's own choice |

`open()` takes the same values as `render.steam` and `render.steamCell`.

## Fields

Only `pool` is needed. The defaults are an open-air bath on a cold day, with thin steam low over the water.

| field | default | meaning |
|---|---|---|
| `pool.outline` | needed | the shore as 3 to 64 places `[x, z]` in metres, one after another. The middle of the surface must lie in the water. The shader keeps the shore at 24 angles from there |
| `pool.height` | needed | the height of the water (m) |
| `water` | 42 | the temperature of the water (C) |
| `air` | 5 | the temperature of the air over it (C) |
| `humidity` | 0.75 | the share of the vapour that this air could hold, 0 to 1 |
| `wind` | [0.35, 0, -0.2] | the mean wind (m/s), at most 10. It swings slowly about this value |
| `vents` | none | at most three places where steam blows out of the ground: `{ at: [x, z], radius, speed }` in metres and m/s. It blows in puffs, and has 75 C because it mixed with air in the cracks. A vent lies at most 10 m from the shore |
| `churn` | 0 | how strongly the lift of hot steam breaks the air up below the size of a few cells, 0 to 10 |
| `thin` | 0 | how fast a draught high over the water takes the steam away (1/s), 0 to 5 |
| `outside.air`, `outside.humidity` | 0, 0.8 | the air over the roof |
| `outside.hole` | none | a level hole in the roof, `{ at: [x, y, z], size: [x, z] }` with its radii. The cold air of outside falls through it and runs over the ground |

A humid and cold air makes the steam thick, because it can take little vapour. A dry or warm air makes it thin.

## The air

A box covers the pool, the vents and 2.3 m round them. It is at least 7 m high. A cell is 0.175 m wide. A large pool gets wider cells, so that a desktop has at most 460,800 of them, a laptop 163,840 and a phone 65,536.

A step is 1/15 s of the scene's clock. It has four parts, and each part runs when its quarter of the step has passed:

1. The air carries itself, its heat and its water.
2. The water warms it, the lift and the wind drive it, and the vents blow.
3. The pressure keeps it together, in six rounds.
4. The air takes the correction of the pressure. The light in the steam is found again.

So a picture at 60 a second has one part. A slower picture has more parts, at most one whole step. The picture always shows the last whole step, moved on by the time since then.

The steam first rises for 12 s of its own time, with one step in each picture. The scene is not settled before that, so a picture with a held clock shows full steam. After that the steam stands still while its box is out of the picture. It does not see that a rock hides the box.

## The picture

The steam is drawn after the light in the air and before the picture chain, so exposure, bloom, tone and the temporal filter hold for it. There is a ray for each 3 x 3 pixels. A ray ends at the scene's depth.

- The sun comes through the scene's shadow maps, and is weakened by the steam that lies toward it.
- The light from around is that of the indirect light (`gi=1`), or that of the sky by a rule.
- The air between the eye and the steam is the scene's one medium (`docs/air.md`), without its beams and clouds.

## Limits

- The steam casts no shadow on the ground or the rocks.
- The beams of `sky.air` in front of the steam are not drawn over it.
- Rock in the box does not stop the air. Only the ground does.

## Try it

`tools/steam_scene.ts` makes a small cave with a pool from numbers, and `tools/run_steam.cjs` takes pictures and films of it with the engine's page.
