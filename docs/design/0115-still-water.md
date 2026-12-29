---
id: '0115'
title: A scene has still water that mirrors the rock and the beams, and shows its bed through the water
status: accepted
vision: [D9, D12, D13, D16]
touches:
  - engine/src/features/pool/
  - engine/src/engine/open.ts
  - engine/src/store/contract.ts
  - engine/shaders/
  - engine/docs/
  - engine/PROGRESS.md
compiler: []
---

# 0115. Still water

**Document control**

| Field          | Record                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Identity       | Design record `0115`, `status: accepted`. The front matter holds the identity and the lifecycle.                           |
| Date           | Written 2026-12-29 by a coding agent, at the owner's request.                                                              |
| Baseline       | `typeshade/radiance` `main` `1b0498d`.                                                                                     |
| Compiler pin   | `56c6005b` in `engine/package.json`. This record does not move it.                                                         |
| Depends on     | Record 0113. Step 2 here does not wait for its step 4 (the amendment of 2026-12-30).                                       |
| Pull request   | The pull request that adds this file.                                                                                      |
| What is a fact | The state of `main`, the code of the ocean demo, and the arithmetic in "Why". No step is implemented. No time is measured. |

## What changes

The renderer has no water surface. A scene can only stand a plain dark plate in the place of a pool.
Such a plate mirrors nothing, so water in the shade is a flat brown-grey.

After this record, a scene names a pool. The pool mirrors the rock and the beams of the sun. It shows
its bed near the shore, and it gets darker and more coloured with the depth.

### 1. The scene names the pool

`engine-scene/1` gets one optional field, as `sky.air` was added:

```json
"pools": [
  {
    "at": [-2.4, 0, -9.6],
    "size": [20.8, 15.6],
    "absorb": [0.47, 0.06, 0.03],
    "scatter": [0.02, 0.05, 0.05],
    "ripple": { "height": 0.002, "length": 0.4 }
  }
]
```

| Field           | Unit | Meaning                                                          |
| --------------- | ---- | ---------------------------------------------------------------- |
| `at`            | m    | The middle of the surface. Its `y` is the level of the water     |
| `size`          | m    | The sides of the rectangle along x and z                         |
| `absorb`        | 1/m  | Optional. The light that a metre of water takes, for r, g and b  |
| `scatter`       | 1/m  | Optional. The light that a metre of water sends back             |
| `ripple.height` | m    | Optional. The standard deviation of the height. 0: a flat mirror |
| `ripple.length` | m    | Optional. The length of the longest ripple                       |

- The rectangle is larger than the water. The rock and the ground cut it, so the shore needs no outline.
- The default of `absorb` is the value for clear water that the ocean demo uses. The default of
  `scatter` is 0. The numbers of the example are a proposal for the hot spring, and the look decides
  them.
- `checkScene` refuses a negative number, a `size` of 0 and more than four pools, with its text.
- An engine without this field refuses nothing that it accepted before. A scene without `pools` draws
  the picture of today, and its GPU calls do not change.

### 2. The optics are shared, the motion is not

The ocean demo of `typeshade/web` (`apps/typeshade/src/ocean-demo/renderer/`, commit `dc995368` of the
scratch renderer) has tested optics. The functions move to a new module, `shaders/lib-water.shade.ts`:

| From the ocean demo                               | For the pool                                      |
| ------------------------------------------------- | ------------------------------------------------- |
| `fresnel` of `optics.shade.ts`                    | Taken as it is                                    |
| `transmittance`, `inScatter` of `optics.shade.ts` | The same formulas, with the numbers of the scene  |
| `sunGlitter`, `meanFresnel` of `glitter.shade.ts` | Taken, for ripples that are smaller than a pixel  |
| The refracted bed of `water.shade.ts`             | The same idea. The bed is the picture (section 4) |
| The FFT waves, the foam, the surf and the swash   | Not taken. A spring has no wind and no surf       |
| The sky, the terrain and the tone curve           | Not taken. The renderer has its own               |

- `lib-water.shade.ts` holds no binding and no wave. A function takes its numbers as arguments.
- The waterfall of record 0114 can use the same module. A later ocean can use it with the FFT waves.
- The ripples are a sum of a few plane waves, each with the speed of a wave of its length. The normal
  comes from the formula, so nothing is simulated and nothing is stored.

### 3. The passes, and why the water has a depth of its own

| Order | Pass           | What it does                                                                         |
| ----- | -------------- | ------------------------------------------------------------------------------------ |
| 1     | `main`, `late` | As today. They write `light` and `depth` without the water                           |
| 2     | `pool body`    | Draws the surface: the bed and the colour of the water, times the share not mirrored |
| 3     | `air`          | As today, but it reads the depth with the water in it                                |
| 4     | `pool mirror`  | Adds what the surface mirrors, and the glint of the sun                              |
| 5     | `contact`      | As today. It reads `depth` without the water                                         |

- `pool body` reads a copy of `light` and of `depth`. A pass cannot read what it writes.
- `pool body` writes the level of the water into a second depth, `surface`. The air and the temporal
  filter read `surface`, so the haze before the water ends at the water.
- The occlusion culling and `contact` keep `depth`. With the water in it, the culling would hide the
  bed in the next frame, and the water would show a hole.
- The mirror comes after the air, so the beams of the sun are in it. This is an approximation: a
  mirrored point carries the air between the eye and that point. The true air is between the water and
  that point.
- A pool out of the view records no pass. A scene with no pool has no copy and no `surface`.

### 4. The body of the water

- The way through the water is the distance from the surface to the bed along the refracted ray. The
  first guess is the depth behind the pixel.
- The bed is the copy of the picture, read at the place where the refracted ray meets it. When that
  place shows something in front of the water, the straight place takes over.
- The light of the bed crosses the water twice, down and up. `absorb` and `scatter` act on both ways.
- What the water sends back is lit by the sun, through the shadow map, and by the volumes of `gi=1`.
- At the shore the way goes to 0, so the colour and the edge fade out by themselves.

### 5. The mirror

- A ray goes from the surface along the mirrored direction and walks over `depth`. It ends where it
  passes behind a surface that is thinner than a limit.
- The proposal is 24 steps and 4 halvings. Step 3 sets the numbers from measurements.
- The pyramid of `hzb.shade.ts` cannot shorten the walk. It holds the farthest depth, and a walk needs
  the nearest one.
- A ray that leaves the picture, or that finds nothing, takes the light of the volumes of `gi=1` in its
  direction. The two blend near the edge of the picture.
- A pixel of the water is no target of a ray.

### 6. The tiers

| Tier    | Mirror                              | Ripples |
| ------- | ----------------------------------- | ------- |
| desktop | Each pixel, 24 steps                | 6 waves |
| laptop  | Half of the side, 16 steps          | 4 waves |
| phone   | No walk. The light of `gi` or `sky` | 3 waves |

These numbers are proposals. With `aa=msaa` the water has one value for each pixel, and the edge of the
shore has the samples of the rock. This record adds no WebGL2 path (D12), because the renderer has none.

### 7. What is not in this record

- Waves from wind, foam, a flow and water that a body floats on.
- Rings where a waterfall or a drop meets the pool. Record 0114 and a later record join them.
- Caustics on the bed.
- Steam. It is a later record or a part of the air.
- The wet shore. `weather.places` with `damp` makes it today.
- A view from under the water.

## Why

**The mirror is the look.** In the shade, a pool has almost no light of its own. What it shows is the
rock and the beams above it. The share of the mirrored light is arithmetic, for an index of 1.33:

| Eye over the water | Distance along the water | Angle to the surface | Mirrored share |
| ------------------ | ------------------------ | -------------------- | -------------- |
| 4.35 m             | 11.4 m                   | 20.9°                | 12 %           |
| 4.35 m             | 22.6 m                   | 10.9°                | 32 %           |
| 2.5 m              | 14 m                     | 10.1°                | 34 %           |
| 11.5 m             | 4 m                      | 70.8°                | 2 %            |

**The picture holds what the pool mirrors.** The first two rows are the view `passage` of the hot spring
scene. The eye is 4.35 m over the water. Flat geometry says that the water mirrors the back wall of the
cave at heights from 5 m to 15 m. That part of the wall is in the picture. This is a calculation and not a test.

**The water goes red first.** With the numbers for clear water of the demo, light that goes 1 m down and
1 m up keeps 39 % of its red, 89 % of its green and 98 % of its blue. So depth gives the colour, and no
painted colour is needed.

**Alternatives, not taken:**

| Alternative                                | Why not                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------- |
| Draw the scene again from below the water  | It is almost exact for a flat pool, but it culls and draws the scene twice   |
| A cube picture of the cave                 | Near rock stands in the wrong place, and a sun that moves needs a new one    |
| The whole ocean renderer of the demo       | It has its own sky, terrain and picture chain. A spring has no wind waves    |
| The water drawn as a mesh of the main pass | The pass cannot read the bed that it draws, and the air would end at the bed |
| Rays through the volumes of `gi=1` alone   | A voxel is 0.25 m or 1 m. The mirror would be a blur                         |

**The largest risks.** The mirror has no rock that the picture does not show, so its edge can fade while
the camera turns. The temporal filter follows the surface and not the mirrored point, so the mirror can
smear in a walk.

## What it touches

- New: `engine/src/features/pool/`, `engine/shaders/pool.shade.ts`, `engine/shaders/lib-water.shade.ts`,
  `engine/docs/pool.md`.
- Changed: `engine/src/store/contract.ts` and `engine/docs/scene.schema.json` (the field), and the inputs
  of the air and of the picture chain (`surface`).
- Tests owed:
  - `checkScene` takes the example of section 1 and refuses each wrong form of it, with its text.
  - The CPU tier runs `lib-water.shade.ts`. The mirrored share equals the table above. The light that is
    left after 0 m, 1 m and 2 m of water equals the formula.
  - The slope of the ripples equals the difference of their heights.
  - A walk over a depth picture of one wall, given by a function, meets the wall within one pixel.
  - The golden files of the scenes without a pool do not change. A new golden scene has a pool.
  - A test fails when the culling or `contact` reads `surface`.

## Implementation, in steps

Each step is one pull request.

1. **The optics.** `lib-water.shade.ts` and its tests on the CPU tier. No program uses it yet, so no golden
   file changes. This step waits for nothing. Proof: the tests of the optics.
2. **The pool and its body**, now, before step 4 of record 0113 (decision 4). The field, the pass `pool body`, the depth
   `surface` and the ripples. Proof: the tests of the field and of the golden files, and a picture of a shore
   that fades into the water.
3. **The mirror.** Proof: the test of the walk, and a picture beside one that a second drawing of the scene
   from below the water makes. A tool draws that reference. No scene uses it.
4. **The measurement on the owner's desktop.** The numbers of section 6 are set here.

The acceptance of step 4, on the RTX 2080 at 1920 x 1080:

- The passes of the pool, with the copies, take at most 1.0 ms together at the median, in each view of the
  hot spring scene.
- The targets of the pool take at most 32 MB.
- A walk of 10 s round the pool shows no hole in the bed.
- The owner looks at the pictures and says whether the water is real enough.

The hot spring scene is local work on the owner's desktop and not on `main`. Its view `passage` took
10.4 ms of GPU time without this water, at the median of 300 frames, on 2026-12-29 with the engine of
`064a7e9`. The goal for a frame was 10 ms. So the pool alone does not fit, and the frame needs a saving in
another place. This record does not name that saving.

## Decisions for the owner

The owner accepted all five on 2026-12-29.

1. **The mirror comes from the picture**, and not from a second drawing of the scene. It costs less, and it
   does not mirror what is out of the picture.
2. **The optics come from the ocean demo, and the waves do not.** One module serves the pool, the waterfall
   and a later ocean.
3. **The budget of 1.0 ms** on the RTX 2080 at 1920 x 1080. It is a target and not a measurement.
4. **The order.** The optics come first. The pool does not wait for step 4 of record 0113. The owner changed
   this on 2026-12-30: until then the pool waited, because a feature that goes into today's `open()` moves
   twice. The cost that the owner accepted is that second move. The reason is that the hot spring scene is not
   complete without its water.
5. **The water is a picture only.** No game reads it.

## Record

- **Approval.** On 2026-12-29 the owner agreed to the direction of decisions 1 and 2, and to a record as a
  pull request: "네". On the same day the owner accepted the five decisions, and the merge when CI is
  green: "네".
- **Amendment.** On 2026-12-30 the owner agreed that the pool goes into the engine before step 4 of record
  0113: "네". Decision 4 and step 2 changed.
- **Validation.** Does not yet apply.
