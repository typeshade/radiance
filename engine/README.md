# forest engine (stage B1)

A layered TypeScript WebGPU engine on TypeShade's `createDevice`: scene description in, picture out. Stage B1
adds the scene contract (`docs/scene.md`), the public entry `open()`, generic unit kinds, and the plant mesh
pipeline ported from the live page (`site/main.js`). The forest page is now a thin host over `open()`; a
second host (`orbit.html`) draws a second scene (`scenes/patch.scene.json`) with the same build.

Unmet goals and shortfalls first (measured 2026-12-16, below):
- Far pictures are not ported. Trees are drawn as meshes up to each model's draw distance. Glade and aerial
  draw 2.3x and 6.5x the live page's main-pass triangles; frame time there is 1.5x and 3.1x the live page's.
- Aerial view fetches 17.2 MB against the live page's 24.6 MB (no far pictures to fetch), but the walk fetches
  12.5 MB (115 requests) against 10.4 MB (94).
- The depth pyramid culls the camera's clusters only ("Cluster raster"). The culling kernel of the plants and the shadow
  views do not ask it.
- Compressed images, GI, clouds, light shafts, TAA and bloom are not ported.
- Ground streaks: not fixed (see "Picture").

## Layers

Each layer imports only its own layer and the layers under it. `src/layers.test.ts` holds this map.

```
app       src/app        hosts: main.ts (forest page: free-fly camera, HUD, loading box, switches), orbit.ts (second host),
                         hooks.ts (test hooks, a chunk loaded only with ?hooks=1)
engine    src/engine     open.ts: the public entry (scene in, picture out), frame loop, need feed, passes
metrics   src/metrics    view numbers, HUD line, settle rule (reads the types of resources and gpu: so it sits above them)
units     src/units      unit kinds: catalog of units, the need estimate (need.ts, CPU and kernel read-back),
                         ground texture pairs, meshes.ts (the plant raster: pools, place, cull, draws)
frame     src/frame      pass graph (order from declared reads/writes, leased transient targets), tiers, frame uniforms
scene     src/scene      math, models, camera type, camera paths, canopy cover
resources src/resources  ResourceManager: residency ladders, parents, budget, eviction, cancel, retry
gpu       src/gpu        the one allocator (device.ts) over TypeShade's Device, the ledger, ext.ts (the one WebGPU
                         adapter), pool.ts (sub-allocated ranges), raster.ts (native pipelines by binding name)
                         handles.ts (what a unit holds of the GPU), work.ts (its passes, writes and copies)
store     src/store      contract.ts (the scene contract), catalog and scene tables, plant/height decode, site audit
```
Shaders: `engine/shaders/*.shade.ts`. `bun run programs` compiles them.

`engine/shaders/math/` is the lowest layer of the shaders (design record 0113, section 12). It knows numbers only,
it imports nothing but its own files and TypeShade, and it declares no binding. `src/layers.test.ts` checks that.

| File                  | What it holds                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------- |
| `bits.shade.ts`       | A field, a bit or a byte of a word, and a place in a small cube as one number                |
| `packed.shade.ts`     | Fractions and places that share a word, and the colour formats `Rgb565` and `Rgb9e5`         |
| `octahedral.shade.ts` | `Octahedral`: a direction as two numbers, or as two fields of a word                         |
| `quat.shade.ts`       | `Quat`: a rotation with the methods `rotate`, `times` and `inverse`                          |
| `disc.shade.ts`       | `Disc`: places spread evenly over a disc, a golden angle apart, for the reads of a filter    |
| `quarters.shade.ts`   | `Quarters`: four places round a middle, a quarter turn apart, for the reads of a filter      |
| `random.shade.ts`     | Random numbers from whole numbers and from places                                            |
| `noise.shade.ts`      | Value noise, interleaved gradient noise and the two curves that ease from 0 to 1             |
| `spline.shade.ts`     | The Catmull-Rom weights, and the cubic B-spline of a texture in four reads (`Taps`)          |
| `triangles.shade.ts`  | `Triangle`: the triangle of a grid that holds a place, and the shares of its corners         |

`src/units/shader-math.test.ts` runs each function on the CPU (`tools/shader_cpu.ts`). Two rules for a caller:

- Two hashes give two different sets of numbers, so a change from one to the other changes the picture.
- A function or a method of a `Quat` gets a copy in the WGSL for each kind of memory that its calls pass. Read the
  rotation once, give it a name, and use the name in all calls: `const q = Quat.of(it.q.xyzw)`. An expression without a
  name is one more kind. The cut (`clusters.shade.ts`) grew by a third without this.

`engine/shaders/algorithm/` is the layer above it. It imports its own files and `math/`, and it declares no binding.

| File                | What it holds                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `tiling.shade.ts`   | `Tiling` and `Patch`: a picture that repeats, laid in turned patches so that no repeat shows        |

`Tiling.at(place, seed).each((patch) => ...)` hands over the one to three patches that show. The caller reads its textures
at `patch.uv` with the steps `patch.onto(dx)` and `patch.onto(dy)`, and turns a normal with `patch.back(slope)`.
`src/units/tiling.test.ts` runs it on the CPU.

`src/engine/names.test.ts` fails if any engine layer (all but src/app, tests excluded) names an asset or model
of the forest's catalog, or the words forest, glade, aerial.

Changes from stage A, with reasons:
- `need.ts` moved from scene to units: it scores the units of a scene (`SceneUnits`, `FIRST`), so it belongs to units.
  The camera types it shares with `scene/path.ts` and `frame/uniforms.ts` are in `scene/camera.ts`.
- metrics moved above units/resources/gpu in the map: it formats their numbers.
- The app reads no native limit: `Gpu.limits` is the record of the limits the engine requested.
- A unit holds handles (`gpu/handles.ts`) and gives its work to `gpu/work.ts`. `src/layers.test.ts` fails a type
  or a call of WebGPU outside `gpu/`.
- Only `gpu/ext.ts` calls the WebGPU device to allocate (`createTexture`, `createBuffer`, `createSampler`,
  `requestDevice`); the native `GPUDevice` is no field of `Gpu` (a module-private map), and `EngineGpu` has no
  `device`. Only `gpu/device.ts` takes it (`nativeDevice`). `layers.test.ts` checks both by source scan.

## In this repository (B2 step 0, 2026-12-16)

The engine is its own folder: run `bun install --frozen-lockfile` once in `engine/` (the compiler `typeshade` at
56c6005b, `@typescript/typescript-wasip1-wasm` 7.1.2, the build of TypeScript that the compiler starts under Bun, typescript 5.6.3,
typescript 7.0.2 under the name `typescript7` for the type check, @webgpu/types 0.1.74, `engine/bun.lock`), then `cd engine && bun run check && bun test src`. The root
`bun run check` does not run them. One folder stays outside git, named by one environment variable
(`tools/env.ts`, `tools/env.cjs`):

- `ENGINE_STORE` (default `D:/poc/forest/site`): the scene store, `assets/catalog.json`, `assets/<asset>/...`,
  `scenes/<scene>/...` (57 MB). The tests that read it (`names`, `contract`, `fixtures`, `store`, `replay`)
  run behind `tools/store_guard.ts` `withStore`: without the store each file shows one passing case
  "store absent (<file>): cases not run" and prints the reason. `bun run build` copies the store into
  `engine/out/site` once and writes the scene documents there (`tools/make_scenes.ts`).
- The compiler is the engine's own dependency `typeshade` (`engine/package.json`, pin 56c6005b since 2026-12-29,
  before that 0fa40296, c9197b4a and 49404d93). The root `package.json` keeps its own pin 6d6a979b: the newer compiler refuses seven names
  in the root's shaders (TS8099), and a root install compiles them, so a shared pin made CI red from 159d820 to
  09e71eb. The two pins move apart: `bun install` at the root is not needed for the engine.
  `tools/env.ts` names the sources `TYPESHADE_SRC` = `engine/node_modules/typeshade/src`. No environment
  variable overrides it. The old pin 6d6a979b lacked what the engine calls: `Device.load`, `Device.sampler`,
  `Device.frame`, `Texture.write`, the `TextureView` export, `SamplerOptions.mipmapFilter`, 3D texture sizes,
  `Device.array` typed as `Buffer`, and the `compiler.ts` entry (`compile`, `packModule`).
  `bun run check` (`tools/check.ts`) writes `out/tsconfig.check.json` with `typeshade/runtime` mapped to those
  sources. When `engine/node_modules/typeshade` is absent the check prints "engine check NOT RUN" and the
  reason and exits 1. `bun run programs` and `bun run build` refuse the same way. The build bundles the
  runtime from the same folder (a Bun plugin). No test loads the runtime. CI runs the type check, the tests and the
  programs in the job `engine (typecheck + test + programs)`.
- Outputs: `engine/out/` (git-ignored): `site/` (shipped build, store, scene documents, `programs.json`),
  `site_test/` (test build), `report/` (measurements). `PLAYWRIGHT_CORE` names playwright-core for the browser
  tools (default `D:/poc/vtex/node_modules/playwright-core`).

Commands (run in `engine/`): `bun run check` (tsc), `bun test src`, `bun run programs` then
`bun tools/gen_program_types.ts`, `bun run build`, `bun run audit`, `bun tools/device_bytes.ts`,
`bun tools/make_scenes.ts` (writes the two scene documents), `bun tools/check_scene.ts <scene.json>...`,
`node tools/run_view.cjs <view> <WxH> <out dir> [port] [query]`, `node tools/parity.cjs <engine|live> <out dir>
<views|walk> [--bench]`, `node tools/run_orbit.cjs <out dir>`, `node tools/debug_shots.cjs <out dir> <view> <list>`,
`python tools/picdiff.py a.png b.png [diff.png]`, `node tools/serve.cjs <port> <root>...`. GPU tools run through
the lane wrapper; frame time only through the quiet lane. Every browser tool measures the shipped build
(`out/site`); `?hooks=1` makes the page import `src/app/hooks.ts` as its own chunk (720 B), which a
visitor never fetches.

## Scene contract (docs/scene.md, docs/scene.schema.json, src/store/contract.ts)

1. Format `engine-scene/1`; the store's catalog format 2. Types in one place: `src/store/contract.ts` `SceneDoc`.
2. `store`: the folder of the store's `catalog.json`, relative to the document. Assets are named, never copied.
3. `terrain`: size (m), a 16-bit height file `{file:{p,n,z}, n, min, max}`, four ground assets.
4. `meshes`: `asset/model` ids with placement and draw parameters (scale, lean, sink, draw and shadow distance,
   thinning, wind, light through, a free class label).
5. `instances`: sets of kind `packed` (the store's streamed placement squares), `list` or `scatter` (seeded).
6. `sun` (direction, colour, sky share), `sky.fog`, named `views`, `firstView`.
7. `tools/check_scene.ts`: the schema's shape, then `checkScene`, then `checkAgainstStore` and the stored bytes of
   the scene's own files. `src/store/contract.test.ts` checks both shipped scenes and broken copies.
8. Catalog growth: 0 B (catalog.json unchanged, 203,161 B). The forest's scene document is 32,836 B against
   the live `forest.json` 30,573 B (+2,263 B). No payload is re-encoded.
9. The LOD ladder of a mesh is a parent chain (a finer LOD's file waits for the next coarser one), not a
   manager group: a group would drop coarser LODs that far instances still draw.

## Entry (src/engine/open.ts)

`open(canvas, {scene, store?, budget?, tier?, ...})` returns `Engine {name, views, firstView, groundAt,
setCamera, setTime, setSun, resize, stats(), read(), bench(n), close()}`. Unit kinds (`store/kinds.ts`):
terrain, mesh, instances, images, sky. Needs go to the manager as change lists (`applyNeeds`) every 250 ms.
`freeRun` frees a failed run's bytes by owner. `close()` frees every allocation (`Allocator.freeAll`), clears the
external amounts, disposes the Device, unconfigures the canvas and destroys the WebGPU device, and aborts the
fetches in flight. B2.1: `close()` first waits for every load, frame turn, read and bench in progress (each stops at
its next step), so no engine call reaches the device after it; a device call after close throws `GpuClosed`.
After `close()` the ledger total is 0 B. `stats().settled` is the still camera's settle.
`stats().caughtUp` (B2, `metrics.ts` `CaughtUp`) is the settle of a moving camera: nothing owed for the camera of
this moment and nothing in flight for more than three frames, after the need was ranked for the last change of
the stream. `caughtUpAt` is the first time.

## Ground (B2.1 item 7)

The ground between the height samples is a Catmull-Rom (bicubic) surface with its analytic slope, the same function
on the CPU (`groundAt`, `groundGrad`) and the GPU (`terrainHeightGrad`). Plants lean with that slope.

## Mesh pipeline (src/units/meshes.ts)

- Pools (B2, `gpu/pool.ts`). Vertices and indices are in `ChunkPool`s. A chunk has a fixed size by tier
  (`POOL_SIZES`: 4 MiB desktop, 2 MiB laptop, 1 MiB phone), and at least the store's largest LOD rounded up to
  64 KiB pages. A range is first fit inside one chunk. A new chunk is made only when `canGrow` says the ledger
  stays inside the ceiling. An empty chunk is let go. Instances are in one `SlotPool` buffer of whole steps
  (32,768 slots of 56 B on desktop), resized by a GPU copy. On desktop the first buffer has 262,144 slots, or as
  many as the scene has instances. A resize binds every draw again, so the buffer grows by half, or by what it
  needs where the ceiling refuses that. It gets smaller when it is more than twice as long as the slots in use
  reach. A refusal is `PoolFull`: the manager keeps the
  unit waiting, counts the need against the budget and evicts by its normal rule. A refusal is never the
  device's out-of-memory. Each range is in the ledger under its unit's owner. The slack is the external amount
  `pools`. `PagePool` (fixed 64 KiB slots, O(1) alloc and free, pages of at most half a slot share a slot in 32,
  16 and 8 KiB pieces) is for B3's cluster pages. The meshes do not use it yet (B2.1 item 4: churn 10^5 ops on the
  store's pages, waste 8.4 % mean, 19.8 % worst, alloc 0.4-0.5 us mean).
- Measured (`pool.test.ts`, 10^5 alloc/free, 48 MiB ceiling, 4 MiB chunks): chunk pool 504 refusals with
  enough free space, waste mean 15.6 % (worst 23.1 %), ledger 0 B after all are freed. The B1
  flat buffer 398. Slot pool 0 refusals.
- Place kernel (placement words to instances), cull kernel per view set (camera, 2 shadow cascades): frustum,
  distance, LOD choice, need words read back; finish kernel writes indirect args. Draws are
  `drawIndexedIndirect`, one per model part and LOD.
- Pipelines: opaque, double-sided, alpha-tested leaves and leaf cards (alpha-to-coverage), and the shadow
  casters of each (depth-only, each with a fragment stage `fsShadow` and `targets: []`).
- Native through `ext.ts` `RasterOps` (gap G12); each 'auto' layout gets its own bind group.
- Not ported: far pictures. The culling kernel's depth pyramid is a 1x1 dummy.

## Cluster raster (src/units/clusters.ts, vis.ts, pyramid.ts)

Stage vis (PROGRESS.md "Stage vis" has the figures). The cut (`shaders/clusters.shade.ts`) sorts the clusters of a view into
four kinds of draw: triangles, large voxels, bricks of at most two pixels, and small voxels.

- Compute raster (`shaders/vis.shade.ts`). The camera's bricks and its voxels of at most three pixels go into a visibility
  buffer, one 64-bit key a sample. The high word is the depth, then 8 bits of the voxel's random number, which decide between voxels at one depth. The low word names the cluster and its voxel.
  `atomicStoreMax` keeps the nearest one. The device feature is `atomic-vec2u-min-max` (`caps.atomicVec2u`).
- Resolve (`shaders/mesh.shade.ts` `fsResolve`). It is the first draw of the main pass. It shades each sample once and writes
  its depth. It draws only the 16 x 16 pixel tiles that a voxel cluster reaches.
- Hardware raster. The triangles, the leaf cards and the large voxels stay on the hardware, with their opacity test in the
  fragment stage. Both paths meet in the depth buffer of the main pass. Without the feature, or with `raster=hw`, the
  hardware draws every voxel.
- Antialiasing. The buffer holds the samples of the main pass (4 samples: 66 MB at 1920x1080, `aa=taa` and `aa=none`: a quarter). A voxel's coverage picks its samples
  with the random number of the hardware draw.
- Light. A voxel takes the light of a triangle: the mean roughness and occlusion of its material's images stand in for the
  texel's (`clusters.shade.ts` `mean`, once a material).
- Occlusion culling, in two phases. A cluster behind last frame's depth pyramid waits. After the main pass the engine makes
  this frame's pyramid, asks the waiting clusters again and draws those that show. So no hole appears after a camera cut.
  `occ=auto` keeps the test on only while 6 % or more of the clusters wait. It tries again every 240 frames.
- Shadow cascades. They have a cut of their own: an error of 4 pixels of the picture in the near one, 8 in the far one. An error of 1
  texel (near) or 2 (far) passes at any distance, as in the mesh LOD path. The hardware draws them.
  A voxel is dropped or kept in the vertex stage, so the voxel draws have no fragment stage.
- Room of the lists. The cut's lists have fixed sizes (262,144 clusters for the camera, 131,072 for a cascade). When a view asks
  for more, the same frame measures the cut at 128 steps of a factor and cuts again at the smallest one that fits. The factor
  raises the voxels' bound. The triangles' bound is a quarter of it, and at least 1. It falls by 2 to 10 % a frame while
  under 75 % of the room is in use. Under 25 %, or after a view that no factor fits, it is measured again in the same frame.
  Its largest value is 2^15.9. The stats show it: `rise`, `redone`, `overAsked`, and `dropped`, the clusters or list entries
  that the lists did not hold.
- Switches: `raster=compute|hw`, `occ=auto|1|0`, `tau`, `vtau` (the voxels' bound over `tau`; without it the tier's: 1.5 on desktop, laptop and phone).
  The stats show the value in use: `clusters.vtau`.
- Picture size. The desktop tier draws at most 2560 x 1440 pixels (`TIERS` `maxPixels`) and the browser enlarges the canvas to
  the page. A 4K page drawn whole takes 531 MB of targets and 764 to 944 MB in all, near the tier's 1,024 MB, and 1.7 to 2.2
  times the frame time. The price is a softer picture on a 4K page. `pixels=8.3` (millions; `open()`: `maxPixels`) draws it whole.
- Tools: `tools/vis/views.cjs` (pictures, frame time, GPU temperature), `mad.py` (two folders of pictures), `occlusion.cjs`
  (camera cuts and walks, culled against not culled).

## Texture tiles of the scanned rocks (src/units/tiles.ts, src/store/tiles.ts, shaders/tiles.shade.ts)

- A tile is one manager unit and one layer of two texture arrays (BC3: the colour and the normal's z, BC5: the normal's x and y), 2 B a texel, with four coarser levels. A phone has no BC: there the arrays are ETC2 RGBA and EAC RG11 (`shaders/etcenc.shade.ts`), with the same bytes.
- `fsRock` (`shaders/mesh.shade.ts`) takes the level from the screen derivatives, reads one word of the tile table and then the two arrays, each with 8-fold anisotropy. The word names the finest resident tile over the place, so there is no hole.
- `ask` looks at three drawn triangles of each cluster and adds their pixels to the tile they need, by the same rule. The CPU reads the sums every 6 frames.
- `planTiles` holds the tiles that at least 0.04 % of the picture asks for. The wish for a smaller one goes to the tile above. When the pool is too small, every wish goes up a level.
- A wish is sent after two read-backs in a row. The root of a piece comes first and never leaves. The levels between are not fetched on the way.
- A new tile starts as soft as what it takes over from and gets sharp in 400 ms.
- Debug view 33: the level that shows (red) and the level asked for (green), in sixteenths. Blue has no tile at all.

## Picture chain (src/units/post.ts, shaders/post.shade.ts)

The draws write light. Then come the exposure, the filter that puts the samples together (four samples a pixel, or one with the
temporal filter), the bloom and the tone curve. `docs/picture.md` describes the passes and the switches `aa`, `scale`, `expo` and `bloom`.

Indirect light that follows the sun is the switch `gi` (default 0): `docs/gi.md`.

Dust in the air, with the sun's beams in it, is the field `sky.air` of a scene and the switch `air`: `docs/air.md`.

Bare ground that the shader makes (crust, gravel, wind ripples) is the field `terrain.sand` and the switch `sand`: `docs/sand.md`.

What has come over scanned rocks (dust, stains, streaks, a painting) is the field `weather` and the switch `weather`: `docs/weather.md`.

## Resource model (src/resources)

One manager for every unit kind. A unit has files, an expected GPU byte count, and optionally:
- `group` + `div`: a residency ladder. The steps of a group are one thing at 1/div of full size. The group's
  target is the finest step the view names. At most one step of a group is in flight (`inFlightSteps`). The
  step that goes is the best one that fits now: the target if it fits (a direct jump over the steps between),
  else the finest coarser step, finer than the one shown, that fits (the ladder). A coarser step the ladder has
  in flight gives way to the target as soon as the target fits the free bytes while that step still fetches
  (it is aborted). A step no finer than the finest resident one is spent (computed: it becomes fetchable again
  when the finer step is evicted). When a finer step lands, the coarser non-first steps are let go, except one
  with live children: it stays until its last child goes, then it is let go.
- `parent`: a unit starts only when its parent is resident (the ladder's choice too). A unit of a pool (a cluster page)
  is fetched as soon as its parent is loading. Only its load waits for the parent, and a unit that waits holds no place
  in flight. If the parent stops loading, the unit's fetch is aborted. A parent is ranked at least
  as its most wanted child and before its children at equal score. A unit with live children (resident or
  loading) is never let go: not by eviction, trim, shed, out-of-memory trim, nor a finer step landing. A unit's
  own ancestors are never victims of its admission.

Runs (cancel). A load is a run with an id (`load(unit, bytes, run)` returns a handle; `unload(unit, handle)` gets
that handle back; `landed(unit, handle)` tells the page it may draw it). A run cancelled while its files come is
aborted: its fetches no other waiting unit needs are aborted, its reservation returns at once, no GPU work was
done. One exception: a file of a pool's unit that has 80 % of its bytes here is let finish, and a unit that wants it
again takes it. A run cancelled while its load works is doomed: when the load ends, its handle is unloaded at once
(`stats().drained`) and `landed` is never called; if the unit is wanted again before that, the same run goes on.
A unit never has two runs, so one owner never holds two copies. A load that throws must free what it made (the
app's ground load frees its texture pair; `stats().leaks` counts an owner whose bytes stayed). The handle is
what makes pool sub-allocation fit: `unload` frees the ranges the handle names, not an owner's everything.

Budget (rule D). `budget.high` is a ceiling on everything the ledger holds (the app: the tier's GPU memory). The
streamed units get `min(ceiling, cap) - external`, re-read at every pump: `external` = the ledger's total less the
streamed resident bytes and the bytes loading runs hold. Out of memory: the cap falls to what is held and
reserved. It stays `GRACE` (2 s), then climbs back to the ceiling over `RECOVER` (16 s). B2: a change of the
external bytes counts at once (no grace, `shedAfter` has no effect). At most `uploads` loads work at once. B2.1
(`uploadBytes`, the engine passes 4): more than one load works only while the worst case of the loads that work
(each reservation times the largest real/expected ratio seen for its kind; a kind not seen land works alone) fits
the largest streamed unit's need, and the first picture's units take no slot (src/resources/bound5.test.ts). A unit's `transient` bytes (an image's encode scratch, `ground.ts` `loadScratch`) are reserved with
it while it loads. Bound: the ledger total <= the ceiling + one upload (the largest unit and its scratch). The contract caps that
upload (docs/scene.md Limits: a mesh LOD file 2 MiB, an image 2048 texels a side on desktop, 1024 on laptop and phone). The
smallest workable budget is the fixed bytes + one chunk of each pool + one upload. `open()` refuses a smaller
budget with the figures. When the budget falls below the held bytes, the pump sheds: residents the least kept first, then fetching
runs, then runs whose load works (doomed, `drainingBytes`). Bound: after a pump, budgetBytes - drainingBytes <=
the budget in force. A doomed run is revived only if its reservation fits.

Order (rule E). Wanted units go out by score (then depth, then registration). The first unit that does not fit the
free fetch slots stops the list. The first wanted unit the budget refuses blocks the units behind it, with one
exception: units owed for `patience` (8 s) start in the free bytes without eviction, the smallest first, however
many blocked units rank above them (patience heaps; `skipAhead` has no effect any more). Bound: a wanted unit that
fits the free bytes and a free slot starts at the first pump at or after `patience` from when it became owed
(measured: behind 10,000 blocked units, it started at 8,050 ms). A unit evicts another only when its score exceeds
the other's kept score by `margin` (1.25).

Hold (rule F). A unit that left the view keeps its last score against eviction for W x r ms. W is `holdLatencies`
(4) x the measured run time (fetch + load), between hold/4 and `hold` (2000). r is the share of recent leavers that
came back within W. Measured (20 units, 15 fit, run 150 ms, 60 s): views alternating every 1 s: 25.4 % of wanted
unit-time missing before and after, refetches 0 -> 10; every 3 s: 25.1 % -> 5.6 %, refetches 0 -> 190.

Pools of slots (rule S). A unit with `pool` lives in one slot of a fixed pool (the cluster pages, 64 KiB a slot). The pool
is a budget of its own. Its buffer is made whole, so a page takes nothing of the byte budget and no other unit evicts it.
- A slot is reserved before the fetch. There are never more loads and residents than slots.
- A full pool gives a slot only to a unit that outranks a resident by `margin`. The resident it takes is the least wanted
  one that no resident or loading unit needs (`needs`: every unit it depends on). First units never leave.
- A unit that gets no slot waits with no fetch until a rank or a slot in the pool changes. It holds up no other unit, and
  a unit the byte budget holds back does not hold up a page.
- `src/resources/slots.ts` `SlotPlan` chooses what to want when the view asks for more pages than the slots. It takes the
  pages in the order of the error they would leave on the screen, each with every page it depends on. The largest error
  left out is `stats().clusters.threshold`, in units of `tau`. The GPU cut keeps its own bound and draws the resident parent
  of a page that is not here. So the picture is the cut at the threshold, and the threshold moves with the view.
- The slots: 512 on desktop, 256 on laptop, 128 on phone, at least the scene's root pages, at most its pages. The switch
  `geoslots=<n>` sets another number.
- What the view leaves stops: a page that is still on its way and that the cut does not want for 150 ms is
  cancelled (`SlotPlan` `grace`). A page that is here stays 2 s while there is room (`hold`). A texture tile on its way stops
  when no read-back asked for any tile of its piece for 0.5 s. When the eye leaves the opening view, the files of the opening
  list that nobody took stop after 0.5 s.
- Any other pool that refuses a load (`PoolFull`) gets it again after 250 ms, then after twice the last wait, to 60 s.
- A view is settled only when no unit is left that rule E starts later (`toCome`). `tools/pool_rest.cjs` measures the
  requests of a view at rest.

Damaged files. A load that throws an error with `damaged: true` is fetched once more at once, past the caches. The
second time the unit is given up: `stats().damaged` names it, and a first unit is fatal (docs/scene.md "Cluster
geometry" says which checks a page and an index pass).

Run cleanup (rule C). A load that throws: the manager calls `freeRun(unit, run)` (the engine frees the unit's
owner) and counts `reclaimed`; bytes left after that are `leaks` (measured 0 B left).

Shared files. A file two units hold is fetched once while both wait on it. Its bytes are kept after it lands
only while another holder is wanted and not here (`stats().heldBytes`).

The budget counts the real bytes of resident units (`bytesOf`: the allocator's account of the unit's owner) plus
the reservations of loading ones; a unit's expected bytes become its real bytes after its first load. If a
unit's real bytes exceed its reservation, units it outranks are evicted at once, else the unit itself goes.

Cost (rule G). A unit is an integer (registration index); need, score, depth and place in the queue are typed
arrays; strings only at the edge. `applyNeeds(ids, scores)` takes only the changes (0 = leaves the view); the
queue is a binary heap of the units that can start now (owed, parent resident or, in a pool, loading, not sleeping after a failure,
group not busy), kept up to date one unit at a time; a pump with nothing changed returns at once. `setNeeds(map)`
is the full-map wrapper: it diffs the map against the wanted list (O(named + wanted)). Measured
(`src/resources/scale.test.ts`, 2026-12-16, bun 1.4.2, this machine), 100,000 units, par 6:
first ranking 17-22 ms; applyNeeds+pump standing view 0.000-0.001 ms; 2 % changed 0.85-1.10 ms
(max 1.43); setNeeds+pump standing 6.3-8.7 ms. 16,000 units: 4-10 ms, 0.001 ms, 0.14-0.26 ms. With par 1e9 (every
changed unit starts or aborts a fetch at once): 2 % changed at 100k 4.4-7.4 ms, first ranking 141-147 ms;
the starts and aborts of the runs (a promise chain each, ~5 us) are most of it. Nothing moved to a worker: the
numbers do not ask for it. The engine sends change lists (`applyNeeds`), not full maps. Admission with victims
(B1, victim heaps): 100k units, median 0.008-0.021 ms per admission (7.76-11.98 ms before). Manager memory per
unit: 750 B (792 B before).

Limits, stated: an alternating view faster than the hold keeps the unit it had (test E). A transient overshoot
inside one landing is possible when a unit's real bytes exceed its expected bytes (before the eviction in the
same call). After a pump the budget's bytes less `drainingBytes` are within the budget (randomized test).

## One account (src/gpu)

`gpu/allocator.ts` (pure) enters every handle in the ledger with category and owner and frees it by handle or
by owner. `gpu/device.ts` (`openEngineGpu`) makes every texture, layered texture, buffer, sampler and read-back
buffer through it, each inside an out-of-memory error scope (`ext.ts` `allocScoped`, gap G8); a refusal leaves
the account, lowers the ledger's limit and is thrown by `eg.check()`. `eg.sync()` (each frame) sets the external
amounts: the Device's pools (`device.statistics` liveBytes + pooledBytes, category `pools`) and the canvas
(width x height x 4 x 3 swap images, an estimate, category `canvas`). Samplers hold no counted bytes. Unit
unload is `eg.freeOwner(unit.id)`: the bytes leave the ledger at once (`stats().leaks` counts a unit whose bytes
stayed). Detail records write into the shared detail arrays (owner `detail`, counted once); their units hold 0 bytes.

## Tiers and capabilities

The phone tier draws with one sample, so an edge has no share of a pixel to give. There (B2.1
item 8) a cut-out's sharp edge is tested at 0.5, and a far card's mean opacity is tested against the card's own
random number, as the shadow pass does. The store's per-level opacity gains keep the leaf share of each mip level.
`openGpu` requests the limits in `ext.ts` `WANTED_LIMITS` (maxBufferSize, maxStorageBufferBindingSize, texture
size and layers, storage buffers per stage, workgroup storage and size, ...) up to the adapter's, and the
optional features when present, exposed as `Gpu.caps`: `atomicVec2u` (`atomic-vec2u-min-max`), `bc`, `astc`,
`etc2`, `timestamp`, `f16`, `float32Filterable`, `subgroups`. `frame/graph.ts` `tierOf` decides from the URL switch
`tier`, then the form factor (`userAgentData.mobile`, a mobile user agent) or a fallback adapter (phone), then
`deviceMemory` < 8 GB or an adapter that cannot make a 1 GiB buffer (laptop), else desktop.

## Pass graph

`frame/graph.ts` `runFrame` orders the passes from their declared reads and writes wherever they are declared
(a read of `x@prev` is last frame's), refuses a cycle, leases transient targets from a `TargetPool` from their
first to their last use, keeps them idle for the next frame and drops them when their description changes.
The app runs its passes through it (the scene's targets are leased). A pass that reads `depth@prev` keeps the last frame's target for one more frame. The shadow map clear runs once
outside the graph (no casters in stage A).

## Binding

Binding by name and by value type, checked by the compiler: `tools/gen_program_types.ts` writes
`src/gpu/program-types.ts` from programs.json: each program's entries, their binding names, and each value's type
from the binding's resource kind (`bindings[].resource.resourceKind`), as the Device binds it (typeshade
runtime/program.ts:62-75): texture `Texture | TextureView | GPUTexture | GPUTextureView`; sampler `Sampler |
GPUSampler`; uniform buffer `Buffer | GPUBuffer | object`; storage buffer `Buffer | GPUBuffer | array | ArrayBufferView`.
`EngineGpu.programs` is `Program<E>` of those types (runtime/program.ts:372; `Device.load<E>(Pack<E>)`,
runtime/device/types.ts:182), so a misspelt, missing or extra binding name, an unknown entry, or a value of the
wrong kind (`colorTex: 1`, a sampler for a texture, a number for a struct) does not compile.
`src/gpu/bindings.check.ts` proves each with `@ts-expect-error`. The pass graph's targets are typed
(`PassDecl<C, T>`): the app's `t('msaa')`, `t('depth')` are `Texture`, no cast. Casts left, each justified:
- `ext.ts` `depthLayer`: a host view of one layer of a depth array as a depth target. DepthAttachment takes only
  the Device's Texture/TextureView (typeshade runtime/runtime.ts:133, 140); its TextureView has no layer
  (resources.ts:39-43, `view` takes mip levels only, resources.ts:64).
- `device.ts` `programs`: `Object.keys(packs) as N[]` and the filled record (TypeScript types `Object.keys` as
  `string[]` and cannot type a record filled key by key over a generic key set: a TypeScript limit, not the vendor's).
- `main.ts` `json<...>('programs.json')`: the JSON boundary (`JSON.parse` has no type).
- Host casts in `ext.ts` (`as GPUTexture`, `as GPUCommandEncoder`): the Device hands its native objects out as
  `object` (resources.ts:52 `readonly texture: object`; Frame.encoder); ext.ts is the one WebGPU adapter.

## Map of the old page

| site/main.js lines | what | new place |
|---|---|---|
| 1-50, 23-49 | app object, messages, `newer`, first-file retry (76) | app/main.ts; resources/manager.ts (`#checkNewer`, retry) |
| store.js 1-177 | catalog and scene tables | store/catalog.ts, store/plants.ts, store/ground.ts |
| 169-194 | model, batch and draw tables | scene/models.ts (sizes); draw tables: not ported |
| 195-236, 538-614 | far pictures (capture) | not ported |
| 237-326 | placement, geometry, leaf cards | not ported (stage B: pools) |
| 327-402, 1137-1201 | textures, mip chains, ground pairs | units/ground.ts (ground only) |
| 403-420 | detail records | app/main.ts (`putDetail`) |
| 421-446 | canopy cover | scene/cover.ts |
| 447-460 | first files | units/catalog.ts (`first`), resources (first units) |
| 461-507 | shadow map, uniforms | frame/uniforms.ts; shadow map cleared only |
| 508-537, 627-711 | culling views, HZB, plant pipelines, recorded draws | HZB for the clusters only ("Cluster raster") |
| 615-626 | terrain and sky | app/main.ts render |
| 712-770 | camera, targets, read-backs | app/main.ts; frame/graph.ts (`targetSize`) |
| 771-995 | need estimate (kernel `ns` + CPU) | units/need.ts (CPU estimate only) |
| 1051-1136, 1202-1305 | stream: jobs, failures, pump | resources/manager.ts |
| 1305-1354 | pump, settle, HUD, loop | app/main.ts, metrics/metrics.ts |

## Behaviours kept (and changed)

1. A file is fetched once while the units that want it wait on it. Changed: its bytes are kept afterwards only while another holder is wanted and not here (stage A kept them for good: finding 8).
2. First units: 3 tries, 400 ms x 3^n apart, then a fatal message. First units are never evicted.
3. Streamed units: wait min(2 s x 2^n, 60 s) after a failure. The next try uses cache `reload`.
4. Time-out = 20000 + n x 0.008 x par ms. par = 32, par0 = 48. Prefetch takes at most half of par.
5. The queue runs by need. The first unit that does not fit the free slots stops the list; so does the first wanted unit the budget refuses (stage A let smaller, less wanted units pass it: finding 6).
6. A 404 asks `newer` (at most every 10 s). If newer, the page is stale and asks for no more files.
7. A spent (superseded) step is never fetched.
8. Settled: no owed unit, nothing in flight, needs ranked after the last change, calm for more than 3 frames.
9. File order of the catalog tables is the live order (c, n, first.f, steps, d). Tests check equality with store.js.

Changed on purpose: an image step's need is measured from the first image (div 8), not from the step held now.
The old rule made a held step look unwanted and caused thrash under a budget (replay test).


## Gaps of the Device (found with typeshade at 49404d93)

| # | gap | status | where it belongs | issue | engine now |
|---|---|---|---|---|---|
| G1 | adapter request, optional features, limits request | partial: the Device reports `info`, `limits`, `lost` of the device it is given (runtime/device.ts:62-70) but takes a device, so the request is the host's | runtime/device.ts:83 (createDevice) | #639 | `ext.ts` `openGpu`, `deviceRequest` |
| G2 | typed loss, uncaptured errors | partial: `Device.lost` is a promise; no uncaptured error record | runtime/device.ts | #639 | `openGpu` records both |
| G3 | canvas as a pass colour target | not a gap: PassTargets takes a canvas context (runtime/runtime.ts:119). The engine uses a native view of the canvas in its last pass | - | - | `canvasView` for the pass `resolve` |
| G4 | MSAA resolve target | gap: PassTargets has no resolveTarget | runtime/runtime.ts:118 PassTargets | #1263 | not used now: `post.shade.ts` `gather` reads the four samples |
| G5 | view of one layer, a dimension | gap: `Texture.view` takes mip levels only (resources.ts:64); DepthAttachment takes no host view (runtime.ts:140) | runtime/texture-view.ts:20 | - | `layerView`, `arrayView`, `depthLayer` (the one cast) |
| G6 | copyExternalImageToTexture | gap | runtime texture writes | - | `Layered.putBitmap` |
| G7 | sampler anisotropy | partial: the Device's sampler has filters, address and `compare` (resources.ts:162-174), no anisotropy, one address mode for all axes | runtime/sampler-options.ts | - | `anisoSampler`; the shadow sampler is the Device's (`compare`) |
| G8 | error scope per allocation and pass | gap | runtime/runtime/frame.ts:58 | #639 | `allocScoped`: every allocation, out-of-memory refusals to the ledger |
| G9 | GPU done / timestamp queries | partial: `submit()` resolves when the queue ran the frame; no timestamps | runtime/device.ts:247 | - | `done`; timestamps written by the cull pass start and the frame end (`ext.ts` query set, read back in meshes.ts) |
| G10 | read-back of the canvas | gap | runtime/runtime.ts:118 | #1263 | `readCanvasInto` with a read-back buffer the allocator made |
| G12 | alpha-to-coverage (#632), render bundles, draws of a raw pipeline in a Device pass | gap | runtime render state | #632 | the plant raster is native: `ext.ts` `rasterOps` (modules, pipelines, bind groups, encoder and pass escape hatches, timestamp query set); its buffers still come from the allocator |
| G11 | texture array with mips, compressed formats | gap: the Device refuses arrays with mips (texture-mips.ts:23, Rule 11.11) | runtime/texture-mips.ts:23 | #2313 related | `layeredTexture`: block-compressed formats (no RENDER_ATTACHMENT, rows of blocks, copy size in whole blocks: `ledger.ts` `levelLayout`) |

One texel/block table: `ledger.ts` `FORMATS` (block size, bytes a block, renderable, feature). `ext.ts` and the
ledger read it; the duplicate in stage A's ext.ts is gone.

Other items checked: indirect draws present (`rhi/rhi.ts:284-285`); render bundles absent (not needed); render
state lacks viewport, scissor, alphaToCoverage (#632, needed in stage B); the Device's `statistics` (liveBytes,
pooledBytes of its arrays) is entered in the ledger each frame.

## Script bytes

Measured 2026-12-16 (B2), Bun 1.4.2, minify, gzip -9, the files the page fetched in the parity run of view
deep (commit 159d820 plus the step 8 tools):

| file | raw B | gzip B |
|---|---|---|
| index.html | 573 | 402 |
| main.js | 5,023 | 2,330 |
| the engine chunk | 375,758 | 124,776 |
| a shared chunk | 753 | 462 |
| programs.json | 163,572 | 26,892 |
| total | 545,679 | 154,862 |

The hooks chunk is fetched only with `?hooks=1`. B1 total: 503,961 B raw, 143,406 B gzip. The live page (site/):
314,448 B raw, 85,031 B gzip.

## Measurement (B2, 2026-12-16)

Configuration: commit 159d820 (root compiler pin 49404d93) plus the step 8 tools, this machine, Chrome
(playwright-core `channel: 'chrome'`, headless, `--use-angle=d3d11`), 1920x1080, clock 7.5 s, both pages served
by `tools/serve.cjs` from 127.0.0.1. Frame time: `gpu_quiet.sh` printed `quiet=yes` for each bench. Data:
`out/report/s8`.

Far pictures are not ported. The engine draws meshes where the live page draws far pictures. This costs frame
time at glade and aerial, and it is most of the picture difference at aerial. The live page's far pictures cost
it 2.06 / 4.12 / 9.28 MB of extra fetches at deep / glade / aerial, plus 71.3 MB of textures (figures given
with the task, not measured here).

| view | requests eng / live | bytes eng / live | frame wall median / p95 ms eng | live | engine GPU ms median / p95 | main tris eng / live | MAD |
|---|---|---|---|---|---|---|---|
| deep | 208 / 216 | 35,318,825 / 36,922,858 | 24.7 / 29.7 | 23.6 / 27.2 | 16.78 / 21.56 | 14.99 M / 13.58 M | 3.80 |
| glade | 202 / 209 | 31,298,367 / 34,962,009 | 29.9 / 35.1 | 18.9 / 22.8 | 22.27 / 27.62 | 13.44 M / 5.92 M | 6.10 |
| aerial | 113 / 123 | 17,252,593 / 24,567,184 | 41.0 / 46.5 | 11.8 / 14.6 | 33.77 / 39.58 | 12.16 M / 1.88 M | 10.10 |
| walk (from deep) | +115 / +105 | +12,545,043 / +11,386,794 | - | - | - | - | - |

- No GPU errors and no requests at rest (8 s) in any run. Settled: engine 7.1 / 6.6 / 5.0 s, live 3.5 / 3.1 /
  2.5 s. One load works at a time and images are block-encoded, so the engine settles later.
- Ledger at deep, total / peak 284.6 / 302.1 MB (B1 599.5 / 637.3). By category (MB): images 67.6 (B1 334.4),
  targets 66.4, geometry 36.7, shadow 33.6, culling 29.0, canvas 24.9, pools 14.8 (B1 64.2), terrain 7.7,
  instances 3.9. Glade 277.0 / 302.8, aerial 245.2 / 271.0, after the walk 308.3 / 334.2.
- MAD: the engine with `bc=0` gives 3.64 / 5.75 / 10.08, so block compression is not the cause. The engine at
  commit 7ba3642 (step 0) also gives 3.80 at deep, and today's live picture equals B1's (MAD 0.0). B1's 0.13 was
  measured on a build of 00:53. Inference, not verified: the shaders that came with the move (lib-common, the
  terrain from the height data, 01:25-01:29) make the difference.
- Budget walk (`tools/budget_walk.cjs`, 125 ms samples): 240 / 300 / 350 MB, 168 samples each, 0 samples over the
  ceiling + one upload (28.7 MB). Worst excess over the ceiling 16.4 MB at 300 MB. B1 at 300 MB: 40 samples over,
  1,886 requests. Now 129-142 requests.
- Stress scene (`tools/make_stress_scene.ts`: 142 meshes x 200 instances by rules over the whole terrain), 1280x720,
  flight of 16 s at 12 m/s: smallest budget 171.9 MB, flown at 182 MB. The store's geometry (41.9 MB) is 4.1x the
  10.1 MB above the smallest. 216 samples, 0 over the ceiling + one upload, 379 pool refusals, no GPU errors.
- Open and close 20 times in one page (`tools/open_close.cjs`): the ledger is 0 B after each close. With no pause
  between cycles, Chrome's `requestDevice` failed at cycle 10-12 (D3D12 `CreateDescriptorHeap` out of memory)
  while the page held no GPU object. With 5 s between cycles all 20 open.
- Orbit host (`orbit.html`, 1280x720, a camera that never stops): patch caught up at 3.25 s (52 requests,
  9.27 MB), forest at 7.76 s (327 requests, 47.9 MB), third at 2.51 s (30 requests, 6.85 MB). No GPU errors.
  `settled` stays false while the camera moves, as defined.

## Parity with the live page (B1, 2026-12-16)

Configuration: this machine, Chrome (playwright-core `channel: 'chrome'`, headless, `--use-angle=d3d11`),
1920x1080, clock 7.5 s, both pages served by `tools/serve.cjs` from 127.0.0.1 with no link limit. Engine:
`out/site_engine` shipped build plus `?hooks=1`; live: `site/` plus `?test=1`. Bytes: response bodies the
browser saw (`requestfinished`). Frame time: 300 frames, each waited for on the GPU (engine `bench(300)`, live
`app.bench(1)` x 300), wall clock ms, quiet GPU lane (`gpu_quiet.sh`, "quiet=yes"). Engine GPU ms: timestamp
query from the cull pass start to the frame end. Picture: screenshots with the HUD hidden, mean absolute
difference over all pixels and channels (0-255), `tools/picdiff.py`. Data: out/engine_report/b1/parity.

| view | requests eng / live | bytes eng / live | at rest (8 s) | GPU errors | frame wall median / p95 ms eng | live | engine GPU ms median / p95 | main tris eng / live | MAD |
|---|---|---|---|---|---|---|---|---|---|
| deep | 207 / 216 | 35,268,093 / 36,922,858 | 0 / 0 | 0 / 0 | 23.8 / 29.6 | 23.0 / 27.3 | 15.05 / 21.02 | 14.99 M / 13.58 M | 0.13 |
| glade | 201 / 209 | 31,247,635 / 34,962,009 | 0 / 0 | 0 / 0 | 32.0 / 37.0 | 20.7 / 24.8 | 24.01 / 28.70 | 13.44 M / 5.92 M | 0.64 |
| aerial | 112 / 123 | 17,201,861 / 24,567,184 | 0 / 0 | 0 / 0 | 44.0 / 49.5 | 14.1 / 17.8 | 35.74 / 41.48 | 12.16 M / 1.88 M | 9.71 |
| walk (from deep) | +115 / +94 | +12,545,043 / +10,423,935 | - | 0 / 0 | - | - | - | - | - |

Walk: from deep settled, 3 s still, 6 s at 3.2 m/s, 3 s turning 0.8 rad/s, 4 s still (the replay test's
standard walk), a pose every 250 ms in real time; requests and bytes during the walk; both pages settled 2 ms
after it. GPU memory, engine ledger (total / peak): deep 599.5 / 637.3 MB, glade 603.0 / 641.5 MB, aerial
495.4 / 545.7 MB, after the walk 615.6 / 628.2 MB. By category at deep: images 334.4, pools 64.2, targets
66.4, geometry 36.7, shadow 33.6, culling 29.0, canvas 24.9 (estimate), terrain 6.4, instances 3.9, readback
0.1 MB. The live page has no ledger: its own count at deep (textures 382.7 + far pictures 71.3 + geometry 41.9 +
cards 18.4 + plants 61.3 = 575.6 MB, no targets, shadow or canvas) and 649 MB at deep from
out/lane_mob/RECORD.md (an earlier run, other method). The engine's instance store is per unit (3.9 MB
against the live page's 61.3 MB for all plants of the scene).

Picture difference, explained: deep 0.13 and glade 0.64 (glade: 1.26 in the top half, the far trees, which the
live page draws as far pictures). Aerial 9.71: the whole canopy is far pictures in the live page and meshes in
the engine (diff_aerial.png). Shadow-pass triangles differ for the same reason (engine aerial 4.31 M, live 0.21 M).

Second host: `orbit.html` (no hooks) on `scenes/patch.scene.json` (6 store meshes, 903 instances from two
scatter rules and a list, a low sun): 52 requests, 9,249,071 B, GPU 173.8 MB, 0 GPU errors, 611,705 triangles
(out/engine_report/b1/orbit). No engine change was made for it. Its terrain is the forest's height file and
grounds (the store holds one terrain). `settled` stays false while the orbit camera moves (owed 0, in flight 0).

## Tests (bun test src)

- `resources/manager.test.ts`: queue order, limits, retries, stale catalog, groups, budget (stage A cases kept).
- `resources/adversarial.test.ts`: the first verifier's cases A-G, the ladder, parents, strict order. B2 changed in
  A3 (rule C): the ladder's coarser step in flight is aborted and the target goes, one step in flight (it asserted
  two steps in flight, which rule C forbids).
- `resources/adv2.test.ts`: the second verifier's cases 1-7 (out/ver_engine2/adv2.test.ts), unchanged but for the import path.
- `resources/invariants.test.ts`: 2,500 random steps (chains three deep, ladders, real bytes != expected, loads in
  awaited parts cancelled at random points, loads that fail half way, OOM in loads and from outside, a changing
  external part of the ledger); invariants after every pump and settle (see the file).
- `resources/account.test.ts`: a fake allocator: budget = ledger at every step of a random path; unload frees
  every byte; an out-of-memory refusal lowers the budget and trims.
- `resources/scale.test.ts`: 16k and 100k units, three modes, par 6 and par 1e9 (figures above; asserts
  <= 1 ms standing and <= 3 ms 2 % changed at 100k, par 6).
- `units/replay.test.ts`: the scene and store, camera paths, the budget checked at every load, unload and pose,
  fixed figures (deep: first 48 requests 4,224,711 B; settled 270 requests 44,789,563 B; walk at 120 MB: 192
  requests 25,220,892 B, 15 refetches; deep at 320 MB: 258 requests and 3 deferred at 4 B/texel (rule E lets 18
  units skip ahead after 8 s), 270 and 0 at 1 B/texel).
- `engine/frame-cost.test.ts`: the code of a frame makes no more objects, arrays and functions than `tools/scan/frame_cost.json`
  allows, and has no more loops over the scene. The counts only shrink. After a change that lowers them, or that moves
  code between files, run `bun tools/scan/frame_cost.ts`.
- `frame/frame.test.ts`, `gpu/gpu.test.ts`, `metrics/metrics.test.ts`, `store/*.test.ts`.
- `layers.test.ts`: every import form (static and type imports, re-exports, side-effect imports, single or double
  quotes, dynamic `import()`, `require()`), resolved to its folder, in every file test files included; the one
  adapter; no `as never`.
- `engine/frame-record.test.ts` (design record 0113, step 2): the engine opens two small scenes on a stand-in for the
  device, and each GPU call of the first 15 frames is held to `tools/frame-record/golden/`. One scene has each feature
  on, the other has each feature off. It reads the programs, so run `bun run programs` first. Without them it runs no
  comparison here, and it fails in CI. When a change of the calls is meant, run `bun run bake:frame-record` and say
  why on the pull request.
- `engine/start-order.test.ts` (design record 0113, section 11): the engine opens the same two scenes, and the stand-in
  holds the pipelines. The scene opens after one wait for them, and each file is asked for before that wait ends.
- `gpu/bindings.check.ts`: binding names and value kinds checked at compile time (`bun run check`).

## Picture: ground streaks (B1, 2026-12-16)

The test switch `debug=N` (read by the hooks module, so only with `?hooks=1`) sets `opts.y` of the engine's
copy of shaders/terrain.shade.ts: 4 `macro` (vnoise product), 5 `m1`, 6 `m2`, 7 the interpolated vertex
normal, 8 |vertex normal - per-pixel `terrainNormal(p)`| x 8 (also 1 normal map, 2 detail tiles, 3 shade).
Shots: out/engine_report/b1/streaks (views deep and glade of the forest; view patch of the patch scene, open
ground). Observed: `macro`, `m1`, `m2` are smooth in all three views (no streaks). The vertex normal is smooth.
The difference to the per-pixel normal shows the terrain mesh's grid, small (about 0.02-0.05 at x 48), and a
band along the stream bed's edge (`patch_crop.png`). The detail tiles are 0 in the patch view (debug=2 flat grey).
In the patch view the full picture shows bands in the ground across the view. Inference, not verified: the
vertex normal interpolated across the grid (and its error at the stream bed's edge) is the remaining suspect;
the value noise terms are not the cause. Not fixed: the 25-minute limit ended before a per-pixel normal was
tried and measured.

## Picture, stage A3 (view deep, 1920x1080, tools/run_view.cjs)

- Washed out: cause in engine code, fixed. The eye's adaptation to the shade (`Adapt`, exposure up to 2.6) was
  applied while stage A draws no plants and no shadow casters, so a ground in full sun was exposed for shade.
  The app now adapts only when plants cast shade (`CASTERS`, false in stage A; test switch `adapt`). Canvas mean
  RGB 202.0/221.5/220.9 before, 164.1/180.3/176.7 after.
- Streaks along lines of constant world x and a grid on the far slopes (stage A3, J; 2026-12-16, 1920x1080, real
  GPU). Observed: the switch `detail=0` really reaches the shader (`opts.x`, frame/uniforms.ts:41) and the pixels
  do not change (mean 164.1/180.3/176.7 both): in this view the detail weight `clamp(-rho, 0, 1)` is 0 wherever a
  ground texel is smaller than a pixel, so the detail tiles are not drawn and are not the cause. The live page
  (`site/`, served with its store; tools/serve.cjs now serves `.mjs` as JavaScript, which is why the earlier
  reference shot was black) with its plants skipped (`skip=opaque,double,leaf,cards,imp`) shows the same streaks
  at the same places in the near ground (out/engine_report/a3/site_deep_ground.png vs a3/deep/deep.png). Same
  shader, same ground uniform (`scale`, `det0/1`, `seed`, `mixes`, `dt`: site/main.js:503-505 = app/main.ts
  `groundU`), same texprep mip chain: the cause is in the live page's ground path, not in how the engine feeds it.
  The far-slope grid shows in both; it is stronger in the engine because stage A draws no shade and no canopy
  cover (warmer, brighter ground). Inference, not verified: texprep `unpack` clamps the half-size planes at the
  image edge instead of wrapping (out/lane_mob/src/shaders/texprep.shade.ts:36-37), a seam one texel wide at each
  repeat of the ground images. Not fixed: the shader is not engine code.
