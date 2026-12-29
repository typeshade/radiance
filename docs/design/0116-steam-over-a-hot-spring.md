---
id: '0116'
title: A hot spring gives off steam that rises, curls, leans in the wind and lights up in a beam of the sun
status: draft
vision: [D9, D12, D13, D16]
touches:
  - engine/src/features/steam/
  - engine/src/engine/open.ts
  - engine/src/store/contract.ts
  - engine/shaders/
  - engine/tools/steam/
  - engine/docs/
  - engine/PROGRESS.md
compiler: []
---

# 0116. Steam over a hot spring

**Document control**

| Field          | Record                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------- |
| Identity       | Design record `0116`, `status: draft`. The front matter holds the identity and the lifecycle.                        |
| Date           | Written 2026-12-29 by a coding agent, at the owner's request.                                                        |
| Baseline       | `typeshade/radiance` `main` `1b06205`.                                                                               |
| Compiler pin   | `56c6005b` in `engine/package.json`. This record does not move it.                                                   |
| Depends on     | Record 0113. Step 2 here waits for its step 4 (`core/feature.ts`).                                                   |
| Pull request   | The pull request that adds this file.                                                                                |
| What is a fact | The state of `main`, and the arithmetic in "Why". The trial of step 1 is in work. No time is measured on a real GPU. |

## What changes

The scenes of the renderer look still. Plants sway, and thin dust drifts. No air moves in a way that
a person can see.

The air of `sky.air` holds an even haze and at most four smooth bodies that stand still. It cannot show
a wisp. Its volume has 80 x 45 columns for the whole picture, so a wisp is smaller than a column.

After this record, a scene names a source of steam. The steam leaves the water, rises, curls and leans
in the wind. It fades where it mixes with enough dry air. In a beam of the sun it is bright, and
before dark rock it stands out.

### 1. The scene names the source

`engine-scene/1` gets one optional field, as `sky.air` was added:

```json
"steam": [
  {
    "at": [-2.4, 0, -9.6],
    "size": [20.8, 15.6],
    "water": 65,
    "air": 15,
    "humidity": 0.85,
    "wind": [0.3, 0, 0.1],
    "reach": [24, 14, 24]
  }
]
```

| Field      | Unit | Meaning                                                           |
| ---------- | ---- | ----------------------------------------------------------------- |
| `at`       | m    | The middle of the warm surface. Its `y` is the level of the water |
| `size`     | m    | The sides of the rectangle along x and z                          |
| `water`    | °C   | The temperature of the water                                      |
| `air`      | °C   | The temperature of the air round it                               |
| `humidity` | none | The share of the vapour that this air can hold, 0 to 1            |
| `wind`     | m/s  | The mean wind over the water                                      |
| `reach`    | m    | The box that holds the steam. The water is at its floor           |

- The author gives what a person can measure at a real spring. The author gives no density and no colour.
- `checkScene` refuses a wrong form with its text. A scene without `steam` draws the picture of today.

### 2. The air in the box is simulated

The box stands still in the world. A grid of 96 x 56 x 96 cells of 0.25 m fills it on a desktop. Each cell
holds three things: the velocity, the temperature, and the whole water of its air, vapour and drops
together.

The steam is not a state of its own. The drops are what the air cannot hold as vapour:

`drops = max(water - saturation(temperature), 0)`

So steam appears where warm wet air meets cool air. It goes by itself where it has mixed with enough dry
air. No rule for its life is needed.

One step has these parts:

1. The velocity carries all three fields.
2. The surface of the water warms and wets the air above it. The strength differs from place to place
   and changes slowly.
3. Warm air rises. The wind of the scene and its gusts push it.
4. The pressure takes out what would press the air together.

A fixed step makes the motion the same at each frame rate. The walls of the cave are not in the grid. The
wind of the scene stands for the draught that they make.

The kernels write 3D textures directly with `texture_storage_3d` (typeshade change 0226), as `spread` of the
indirect light does.

### 3. The light in the steam

- The drops take light by a formula from their amount and their size. No number is painted.
- The sun comes through the shadow maps, as the air takes it today. So a beam cuts the steam.
- The steam shades itself. A coarse volume holds how much steam lies between a cell and the sun.
- Drops send most of the light on forward. So steam before the sun has a bright edge.
- Light that is scattered many times makes thick steam white. An approximation adds it.
- The light from around comes from the volumes of `gi=1`.
- The steam throws no shadow on the ground, and it gives no light to the indirect light.

### 4. The steam on the screen

- A ray walks only through the box, from the front to the back. It ends at the depth of the picture.
- The pass runs next to `air`. The haze before the steam lies over it, and the haze behind it lies under it.
- With still water (record 0115), the ray ends at the water, and the mirror does not show the steam at first.
- No pass reads the picture of an earlier frame. The air has the same rule, so a moved camera leaves no trail.

### 5. What moves it

- The wind is one function of the place and the time. The plants use it later too, so that a gust
  crosses the whole scene.
- A walker or a hand pushes the air. It is a moving shape that gives the cells its velocity.

### 6. The tiers

| Tier    | Cells        | Memory of the fields | Steps of the simulation |
| ------- | ------------ | -------------------- | ----------------------- |
| desktop | 96 x 56 x 96 | about 21 MB          | 30 a second             |
| laptop  | 64 x 40 x 64 | about 7 MB           | 30 a second             |
| phone   | 48 x 28 x 48 | about 3 MB           | 20 a second             |

These numbers are proposals. The memory is arithmetic: 40 bytes a cell, for two copies of two
`rgba16float` textures and of one `r32float` texture. The volumes of the light are not in
it. This record adds no WebGL2 path (D12), because the renderer has none.

### 7. One grid for later effects

The mist of the waterfall (record 0114, section 5) uses this grid and this light. Its falling water gives
the air water and speed, in place of a warm surface. Record 0114 then needs no grid of its own. Its text
changes in a pull request of its own, when this record is accepted.

### 8. What is not in this record

- Smoke and fire. They can use the grid later.
- Rock inside the grid that the steam flows round.
- Water that drips from the roof, and wet rock.
- Steam in the mirror of the pool, and steam seen from under the water.

## Why

**Steam needs a volume that moves.** A haze with noise slides through space like a texture. Steam curls,
because it is warm air that rises through cool air.

**The mixing decides the look, and it is arithmetic.** The table takes air that leaves water of 60 °C with
all the vapour that it can hold, and mixes it with air of 15 °C. The drops are in g/m³.

| Humidity of the cool air | Mixed with 1 part | With 4 parts | With 9 parts | With 19 parts | Clear from |
| ------------------------ | ----------------- | ------------ | ------------ | ------------- | ---------- |
| 70 %                     | 24.6              | 11.5         | 4.3          | 0.4           | 21 parts   |
| 85 %                     | 25.6              | 13.0         | 6.0          | 2.2           | 42 parts   |
| 95 %                     | 26.2              | 14.0         | 7.2          | 3.4           | 128 parts  |

So one number, the humidity, says whether the steam ends a few metres over the water or fills the cave.
A real cave is humid, and a draught through the hole dries it. The air right over the water is not as
warm as the water, so the real numbers are lower (inference).

**Thin steam is enough.** With drops of 5 µm radius, 0.5 g/m³ takes half of the light in 4.6 m, and
2 g/m³ takes it in 1.2 m. The formula is `3 * drops / (2 * density of water * radius)`.

**Alternatives, not taken:**

| Alternative                                   | Why not                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| Flat pictures that turn to the camera         | They cut the rock with hard edges, and the beam does not go through them      |
| Noise that moves through the air of `sky.air` | It slides and does not curl, and the volume of the air is too coarse          |
| A recorded simulation that plays in a loop    | It is large to load, and neither the wind nor a hand moves it                 |
| Particles that carry the steam                | Thin steam needs very many of them, and each one needs the light at its place |
| More bodies in `sky.air`                      | They are smooth, and nothing makes them move as a gas moves                   |

**The largest risks.**

- The frame has no room. Record 0115 names 10.4 ms for the view `passage` of the hot spring scene, over the
  goal of 10 ms. The steam alone needs about 1.5 ms. This record names no saving.
- A cell of 0.25 m is larger than a thin wisp. The detail below a cell comes from noise that the flow
  carries, and it can look like a texture.

## What it touches

- New: `engine/src/features/steam/`, `engine/shaders/steam.shade.ts`, `engine/shaders/lib-steam.shade.ts`,
  `engine/tools/steam/` (the trial), `engine/docs/steam.md`.
- Changed: `engine/src/store/contract.ts` and `engine/docs/scene.schema.json` (the field), and the order of the
  passes beside `air`.
- Tests owed:
  - `checkScene` takes the example of section 1 and refuses each wrong form of it, with its text.
  - The saturation equals the values of a table from 0 °C to 100 °C, within 1 %.
  - The drops of a mixture equal the table in "Why".
  - With no source and a closed box, the whole water stays the same within a stated bound.
  - Dry warm air shows no steam.
  - Two frame rates give the same steam after the same time.
  - The golden files of the scenes without steam do not change. A new golden scene has steam.

## Implementation, in steps

Each step is one pull request.

1. **The trial.** `engine/tools/steam/`: the simulation, the light and the drawing over a simple cave that
   formulas give. It is not in the engine, so it waits for nothing. Proof: the tests of the physics, and pictures
   and a film for the owner. The owner's word on them decides whether step 2 begins.
2. **The feature**, after step 4 of record 0113. The field, the passes and the shadow maps. Proof: the tests of
   the field and of the golden files, and a picture of the hot spring scene.
3. **The wind and the hand.** Proof: a film of a gust and of a walker.
4. **The measurement on the owner's desktop.** The numbers of section 6 are set here.

The acceptance of step 4, on the RTX 2080 at 1920 x 1080:

- The simulation, the light and the drawing take at most 1.5 ms together at the median, in each view of the
  hot spring scene.
- The textures take at most 32 MB.
- The owner looks at the film beside films of real springs and says whether the steam is real enough.

## Decisions for the owner

1. **The steam is simulated**, and it is not noise that moves. It costs more, and it curls, fades and answers
   the wind by itself.
2. **The mist of the waterfall uses the same grid.** Record 0114 changes for it.
3. **The budget of 1.5 ms** on the RTX 2080 at 1920 x 1080. It is a target and not a measurement. The frame
   needs a saving in another place.
4. **The order.** The trial comes now. The feature waits for step 4 of record 0113, because a feature that goes
   into today's `open()` moves twice.
5. **The steam is a picture only.** No game reads it.

## Record

- **Approval.** On 2026-12-29 the owner agreed that this record and the trial begin: "네". The five decisions
  above are open.
- **Validation.** Does not yet apply.
