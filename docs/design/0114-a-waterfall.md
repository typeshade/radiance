---
id: '0114'
title: A scene has a waterfall whose water falls, breaks on the scanned rock, makes mist and wets the rock, on the GPU
status: accepted
vision: [D8, D9, D12, D13, D16, U3, U4]
touches:
  - engine/src/features/water/
  - engine/src/core/
  - engine/src/store/contract.ts
  - engine/shaders/
  - engine/docs/
  - engine/README.md
  - engine/PROGRESS.md
compiler:
  - typeshade/typeshade#3341
---

# 0114. A waterfall

**Document control**

| Field          | Record                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| Identity       | Design record `0114`, `status: accepted`. The front matter holds the identity and the lifecycle.                 |
| Date           | Written 2026-12-28 by a coding agent, at the owner's request.                                                    |
| Baseline       | `typeshade/radiance` `main` `c8601e4`.                                                                           |
| Compiler pin   | `0fa40296` in `engine/package.json`. This record does not move it.                                               |
| Depends on     | Record 0113. Step 1 here waits for its step 4 (`core/feature.ts`). Step 2 here waits for its step 5 (the light). |
| Pull request   | The pull request that adds this file.                                                                            |
| What is a fact | The state of `main`, and the arithmetic in "Why". No step is implemented. No GPU ran, and no time is proven.     |

## What changes

The renderer draws rock, plants, bare ground, dust in the air and indirect light. Nothing in it
flows. `engine/` has no particle system and no fluid. The motes of the air do not collide.

After this record, a scene names a waterfall. Water leaves a lip, falls, breaks on the rock below,
makes mist and wets the rock. The parts are made for later effects too: smoke, fire, rain and
snow use the same particles and the same bed.

### 1. The scene names the water, in physical units

`engine-scene/1` gets one optional field, as `sky.air` was added:

```json
"waterfalls": [
  { "from": [12.0, 18.5, -4.0], "to": [15.0, 18.5, -4.2], "flow": 2.0, "speed": [0, 0, 1.5], "reach": [14, 20, 12] }
]
```

| Field        | Unit | Meaning                                                         |
| ------------ | ---- | --------------------------------------------------------------- |
| `from`, `to` | m    | The two ends of the lip                                         |
| `flow`       | m³/s | The volume of water that leaves the lip                         |
| `speed`      | m/s  | The velocity of the water at the lip                            |
| `reach`      | m    | The size of the box that holds the water. The lip is at its top |
| `seed`       | none | Optional. Another number gives other drops                      |

- The author gives what a person can measure at a real waterfall. The author gives no particle
  count and no size of a drop on the screen.
- `checkScene` refuses a negative flow, a lip of no length and a lip outside the box.
- A scene without `waterfalls` makes no unit, no pass and no buffer. Its golden files do not change.
  The entries that it runs keep their WGSL and their bindings. The entries that read the water are
  new ones beside them, as `fsRockAged` is beside `fsRock`. Only a scene with water picks them.

### 2. The water is a feature

The feature is `water`, in `engine/src/features/water/`, through the contract of record 0113.

- `open()` gets one entry in its list of features and nothing else.
- The feature does not import another feature. What it shares is a named contract in `core/`
  (sections 4, 5 and 6).
- There is no `plan`. Kernels decide the counts, and the GPU writes the arguments of each
  dispatch and draw.
- `atRest` is false while water is in view. A picture test holds the clock.

### 3. The particles

A particle is a parcel of water. It carries a volume, so the flow of the scene is the flow of the
picture.

```ts
class Drop {
  at: vec3; // m
  age: f32; // s
  going: vec3; // m/s
  volume: f32; // m³
}
```

The record is 32 bytes. The kernels of a step are:

1. `emit` gives free slots to the new parcels of this step: `flow * dt / volume` of them.
2. `move` adds gravity and the drag of the air, and then moves the parcel.
3. `hit` reads the bed (section 4). A parcel that meets rock loses speed along the normal, keeps a
   part of its speed along the rock and can break into smaller parcels. The kernel walks the way of
   the step in parts of at most half a voxel. At 14.0 m/s a step is 0.117 m, which is more than a
   voxel, so a test at the end of the step alone lets water through a thin wall.
4. `sort` counts the living parcels and writes the indirect arguments.

- The step is fixed at 1/120 s. A slow frame runs at most four steps, and the water then slows.
- The drag follows the size of the parcel, so a large parcel falls fast and a small one hangs.
- A parcel that breaks keeps its volume: the children together hold the volume of the parent.
- A parcel dies when it leaves the box or when it is smaller than a drop of mist. Its volume then
  goes to the mist (section 5).
- The water is a picture. No game reads it, and it is in no table and no save. So the
  deterministic tick of U3 does not cover it. This is not the rigid-body dynamics of D8.

### 4. The bed: where the rock is

The bed is a volume of signed distance to the rock, one for each waterfall, fixed in the world.

- The volume covers `reach`. The voxel is 0.10 m on the desktop tier, or larger so that the volume
  has at most 192 voxels on its longest side.
- A kernel fills it from the cluster pages that are resident, with the code that fills the volumes
  of the indirect light. A jump flood then makes the distance.
- The bed is made when the pages of the box come, and again when finer pages replace them. Nothing
  is stored and nothing is downloaded for it.
- The volumes of the indirect light cannot be the bed. They follow the eye, and a voxel is 0.25 m.
  The water would change its way when the camera moves.

The code that fills the volumes is in `gi.shade.ts` today. Step 5 of record 0113 changes its input.
That step also moves the shared part to a `lib-*.shade.ts` module, as the session of record 0113
proposes. The contract for the resident clusters is `ClusterTable` in `core/`.

`splat` writes the area, the mean normal and the mean place of the rock in each voxel. It does not
say which voxels are inside the rock. So the sign of the distance comes from the plane of the nearest
voxel that has rock. This has two limits:

- Two sides of a thin wall in one voxel cancel their normals. Such a voxel is solid with no
  direction, and a parcel goes back the way it came.
- Far from the surface, inside the rock, the sign has no proof. The walk of `hit` stops a parcel at
  the surface, so no parcel needs it there.

This is a reading of the code and not a test. Step 2 proves it on the cave.

### 5. The mist goes into the air

The air already takes light from the sun, the shadow map and the indirect light. So the mist is
density in the air, and it needs no light of its own.

- The feature keeps a grid of mist over the box. The volume of the dead parcels goes into it, with
  integer atomics. The grid moves with a simple wind, spreads and fades.
- A contract in `core/`, `AirDensity`, gives the air a texture and its box. A second entry beside
  `fill` adds it to the medium.
- The four `bodies` of `sky.air` do not change. They stand still and are smooth, so they cannot
  carry the mist.
- A scene with a waterfall and no `sky.air` gets the medium with a `density` of 0.

### 6. The water on the screen, and the wet rock

- Falling water is drawn as streaks: a parcel is stretched along its way during the exposure.
  Many streaks together read as a white sheet, as they do in a photograph.
- The water scatters the light of the sun and of the indirect light. Foam is not a texture. It is
  water with much air in it, so its brightness follows the number of the parcels in a pixel.
- The rock gets wet where parcels hit it. The bed holds a wetness that a hit raises and that dries
  slowly. The material of the rock reads it: a darker colour and a smoother surface.
- The material stays in the mesh program. The weather keeps its own damp. The water gives the wetness
  through a contract in `core/`, and no feature writes into the buffer of another one.

### 7. The tiers

| Tier    | Parcels | Bed, longest side | Mist grid    |
| ------- | ------- | ----------------- | ------------ |
| desktop | 131,072 | 192               | 64 x 64 x 64 |
| laptop  | 65,536  | 128               | 48 x 48 x 48 |
| phone   | 16,384  | 96                | 32 x 32 x 32 |

These numbers are proposals. Step 6 sets them from measurements. The renderer needs WebGPU today, so
the waterfall does too. This record adds no WebGL2 path (D12).

### 8. What is not in this record

- A river, a pool with waves, and water that a body floats on.
- A fluid on a 3D grid, with pressure. Smoke and fire need it, and a later record holds it.
- Sound.

## Why

**The renderer has the hard surroundings.** The scanned rock, the indirect light, the beams in the
air and the weather are here. A waterfall uses each of them, so it shows them together. It also
needs the most parts of any natural effect: particles, a collision with the scene, mist, and a
change of the material.

**The size of the numbers.** Facts of arithmetic, for a fall of 10 m and a flow of 2 m³/s with no
drag:

| Quantity                                            | Value    |
| --------------------------------------------------- | -------- |
| Time to fall, `sqrt(2 h / g)`                       | 1.43 s   |
| Speed at the bottom, `sqrt(2 g h)`                  | 14.0 m/s |
| Water in the air, `flow * time`                     | 2.86 m³  |
| Volume of a parcel, with 65,536 parcels in the fall | 43.6 cm³ |
| Diameter of a ball of that volume                   | 4.4 cm   |

A real fall has far more drops, and they are smaller. So a parcel stands for a clump of water, and
the streaks and the mist carry the fine look. This is the largest risk of the design.

**Checked with the compiler.** On 2026-12-28, at compiler commit `468999b94`, a loop that adds
integers into cells of another array became a GPU kernel. The mist grid needs that. A compute entry
could not write a `texture_storage_3d` (`TS8099`). The issue is typeshade/typeshade#3341. Until it
closes, the bed and the mist are buffers that the engine copies into 3D textures, as
`units/gi.ts` does today.

**Alternatives, not taken:**

| Alternative                             | Why not                                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------------------- |
| A mesh with a moving texture            | It is cheap, but the water does not follow the rock, and a near view shows it           |
| A full fluid of particles (SPH, FLIP)   | The search for neighbours and the pressure cost much. Falling water is mostly free fall |
| Collision with the depth of the picture | It costs no volume, but the water falls through rock that the camera does not see       |
| The indirect light's volumes as the bed | They move with the eye, and a voxel is 0.25 m (section 4)                               |

## What it touches

- New: `engine/src/features/water/`, `engine/shaders/water.shade.ts`, `engine/shaders/lib-bed.shade.ts`,
  `engine/docs/water.md`.
- Changed: `engine/src/store/contract.ts` and `engine/docs/scene.schema.json` (the field), the pass
  `fill` of the air (the mist), and the material of the rock (the wetness).
- Tests owed:
  - `checkScene` takes the example of section 1 and refuses each wrong form of it, with its text.
  - The CPU tier runs the kernels on a flat bed. The volume of the living parcels, of the mist and
    of the water that left the box equals the volume that came in.
  - A parcel with no drag falls 10 m in 1.43 s, within one step.
  - No parcel ends a step inside the rock of a test bed.
  - The frame record of 0113 gets a scene with a waterfall. The golden files of the other scenes do
    not change. The frame record leaves out the shader code, so a second test compares the WGSL of
    the entries that a scene without water runs.

## Implementation, in steps

Each step is one pull request.

1. **The water falls and breaks**, after step 4 of record 0113. The field of the scene, the particles
   and plain streaks, on a test bed that a function gives. Proof: the tests of volume, time and rock,
   and a picture of a fall that parts around a stone.
2. **The bed**, after step 5 of record 0113. The distance to the scanned rock, from the shared code
   that fills a volume. Proof: a slice of the bed against the triangles, with an error of at most one
   voxel, and no parcel through the rock of the cave. The indirect light's golden files do not change.
3. **The mist.** The grid and the contract with the air. Proof: the volume test with the mist, and a
   picture with a beam of the sun in the mist.
4. **The look of the water.** The light in the streaks and the foam. Proof: a sheet of pictures
   beside photographs of real falls that are in the public domain or under CC0 or CC BY.
5. **The wet rock.** Proof: the same rock dry and wet, beside a photograph.
6. **The measurement on the owner's desktop.** The numbers of section 7 are set here.

The acceptance of step 6, on the RTX 2080 at 1920 x 1080:

- The passes of the water take at most 4 ms together, at the median, with the fall over half of the
  picture. The part that the mist adds to the air counts.
- The memory of a waterfall is at most 64 MB.
- A camera that moves does not change the way of the water.
- The owner looks at the picture beside the photographs and says whether it is real enough.

A run on the owner's desktop keeps each submission short and leaves gaps between runs, so that the
desktop stays usable.

## Decisions for the owner

The owner accepted all five on 2026-12-28.

1. **The order.** The code waits for step 4 of record 0113, because a feature that goes into today's
   `open()` moves twice. The water comes first, on a test bed. The bed of the real rock waits for
   step 5 of record 0113, which changes the code that it shares. Accepted in this form.
2. **The budget of 4 ms** on the RTX 2080 at 1920 x 1080. Accepted. It is a target and not a
   measurement.
3. **The water is a picture only.** No game reads it. A game that needs the water, for example to
   push a body, needs another record. Accepted.
4. **The desktop comes first**, and a phone runs it before the record is `implemented`. D16 says that
   the first game is for a phone. The phone row of section 7 is a proposal with no measurement.
   Accepted.
5. **The scene is the cave.** It has the rock, the beams and the weather. A public page with it needs
   a check of the licences of its scans first. Accepted.

## Record

- **Approval.** The owner accepted the five decisions on 2026-12-28: "네 다섯 가지 모두 추천대로 해주세요".
  The answers of record 0113 then changed the order of the steps. The owner accepted the new order and
  the merge on the same day: "네 바뀐 순서로 승인합니다, CI 통과하면 병합해주세요".
- **Coordination.** The owner asked on 2026-12-28 that this work and the work on record 0113 go
  together. The session that implements 0113 answered four questions on that day. Its answers on the
  shared volume code, the mist, the wet rock and the golden scene are in sections 1, 4, 5 and 6, and in
  the steps.
- **Validation.** Does not yet apply.
