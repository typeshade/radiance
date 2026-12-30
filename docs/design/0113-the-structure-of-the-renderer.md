---
id: '0113'
title: The renderer in engine/ is a set of features that one small core joins, and CI holds it
status: accepted
vision: [D4, D9, D12, D13, D16]
touches:
  - engine/src/
  - engine/shaders/
  - engine/tools/
  - engine/README.md
  - engine/PROGRESS.md
  - .github/workflows/ci.yml
  - .prettierignore
  - README.md
compiler:
  - typeshade/typeshade#632
  - typeshade/typeshade#639
  - typeshade/typeshade#1263
  - typeshade/typeshade#3113
  - typeshade/typeshade#3287
---

# 0113. The structure of the renderer

**Document control**

| Field          | Record                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| Identity       | Design record `0113`, `status: accepted`. The front matter holds the identity and the lifecycle.     |
| Date           | Written 2026-12-28 by the repository's coding agent, at the owner's request.                         |
| Baseline       | `typeshade/radiance` `main` `8becb38`.                                                               |
| Compiler pin   | `0fa40296` in `engine/package.json`. The root's pin `6d6a979` does not change.                       |
| Pull request   | The pull request that adds this file.                                                                |
| What is a fact | The state of `main` in "What changes" and the baseline in "Why". No step is implemented. No GPU ran. |

## What changes

Pull request #144 added the streaming renderer as `engine/`. It draws well, and its parts are
tied to one another. The owner asked on 2026-12-28 for a refactoring from the ground: "제대로요
근본적으로 뜯어고치고 싶어요". The owner then accepted this scope: `engine/` only, after the work
in progress is on `main`.

After this record, each thing that the renderer draws is one feature. A feature is a module that
holds its loading, its needs, its passes, its numbers and its end. `open()` joins the features.

### 1. What does not change

- The signature of `open()`, `OpenOptions`, `Engine` and `EngineStats` of `engine/src/engine/open.ts`.
- The formats `engine-scene/1`, `engine-geo/1`, `engine-geo/2` and `engine-opening/1`, and each
  stored file.
- The picture at rest, the order of the fetches and the budget rules. Sections 8 and 10
  are the exceptions: they change the indirect light and the far shadows, and they add passes.
  Section 12 has one exception: the ground no longer shows the repeat of its pictures.
- The URL switches of the page.
- `src/`, the framework of a game. A later record decides how the framework uses the renderer.

A step that must change one of these stops. The record is amended first.

### 2. A feature

Today the sand is in at least eight places of `open.ts`: the options, the pipelines, the creation, the main
pass, the frame, two members of `Engine` and the statistics. A new effect needs the same places.

Before, in `open()`:

```ts
const sand = sandOn ? new Sand(eg, raw.sand, { ... }) : null;
if (sand) await sand.ready;
// in the main pass
if (sand?.on) sand.draw(p.raw, c.values, { ... }, heightView!);
// in render()
if (sand?.on) sand.plan(cam.pos, viewPl);
// in stats()
ms.tris[0]! + (sand?.on ? sand.triangles : gidx.length / 3);
```

After, in `engine/src/features/sand/`:

```ts
export const sand: FeatureMaker = (host) => ({
  name: 'sand',
  passes: () => [tiles],
  draws: { main: { after: ['meshes'], record: (pass, frame) => { ... } } },
  stats: () => ({ triangles }),
  dispose: () => { ... },
});
```

The contract is one file, `engine/src/core/feature.ts`:

| Member    | What it gives                                                                    |
| --------- | -------------------------------------------------------------------------------- |
| `name`    | The name that the graph, the statistics and an error use                         |
| `ready`   | A promise that ends when the pipelines are here. A failure is the engine's error |
| `units`   | The files that it registers with the resource manager                            |
| `load`    | One run of a unit, which returns a handle                                        |
| `unload`  | The end of a handle                                                              |
| `needs`   | The score of each unit for a camera                                              |
| `passes`  | Its own passes, as `PassDecl` of `frame/graph.ts`                                |
| `draws`   | Its draws in a pass that it shares, with the names that it follows               |
| `values`  | Its part of the frame's uniform values                                           |
| `after`   | The work after the submit, such as a read-back                                   |
| `atRest`  | Whether it owes the picture nothing                                              |
| `stats`   | Its numbers                                                                      |
| `dispose` | The end                                                                          |

- There is no `plan`. No feature decides on the CPU, in a frame, what the GPU does (section 8).
- Each member but `name` and `dispose` is optional.
- The core gives each feature a `Host`: the GPU, the scene, the tier, the frame's shared targets and `held`,
  which holds a promise until the close.
- A feature does not import another feature. What two features share is a named contract in
  `core/`: for example `GiViews`, `InstanceSource` and `ClusterTable`.
- The features are `terrain`, `sky`, `meshes`, `clusters`, `tiles`, `gi`, `contact`, `air`,
  `sand`, `weather` and `post`.

### 3. What becomes of `open()`

`open()` is one function of about 600 lines with about 40 `let` declarations. Its parts become modules:

| Module                | What it holds                                                                    |
| --------------------- | -------------------------------------------------------------------------------- |
| `engine/open.ts`      | The public types and the order of the start                                      |
| `engine/boot.ts`      | The first files, the checks of the document and the store, the tier              |
| `engine/plan.ts`      | The units of a scene, pure: a document, a catalog and the indexes in, a list out |
| `engine/fetching.ts`  | The packed files, the files that come ahead and the early decodes                |
| `engine/streaming.ts` | The feed of the needs, the opening list and the lead of the camera               |
| `engine/frame.ts`     | One frame: the values, the passes and the submit                                 |
| `engine/loop.ts`      | The animation frames, the settle rules and the bench                             |
| `engine/life.ts`      | The states open, lost and closed, and the work in progress                       |
| `engine/stats.ts`     | `EngineStats` from the numbers of the parts                                      |

The states `closed`, `lost` and `error` become one value of `engine/life.ts`. No other module
writes it.

### 4. The layers

```
app > engine > features > core > metrics > frame > scene > resources > gpu > store
```

- `features/` replaces `units/`. Each feature is a directory.
- A layer has no import cycle. `src/layers.test.ts` holds the map today. It also fails a cycle and
  an import from one feature to another. Today `units/meshes.ts` names `gi.ts`, `gi.ts` names
  `clusters.ts`, and `clusters.ts` names `meshes.ts`.

### 5. WebGPU stays in `gpu/`

`CLAUDE.md` says that engine code calls nothing on a WebGPU object. The compiler's Device lacks
what the renderer needs (the gaps G1 to G12 of `engine/README.md`). So `gpu/` holds the calls:

- `gpu/` gives a compute pass, a render pass, a buffer write, a copy and a read-back, each by
  binding name.
- A test fails a call of a WebGPU object, or a `GPU...` type, outside `gpu/`.
- `engine/README.md` keeps the table of the gaps. When the compiler closes a gap, the change is in
  `gpu/` alone.

This is a deviation from `CLAUDE.md`, and it stays open until the gaps close.

### 6. The large files

| File                        | Lines | Its parts                                                                     |
| --------------------------- | ----- | ----------------------------------------------------------------------------- |
| `src/resources/manager.ts`  | 1,074 | The heap, the queue, the runs, the budget and the victims, the pools          |
| `src/store/contract.ts`     | 763   | The types of a scene, its checks, the cluster index, the instances, the pages |
| `src/units/clusters.ts`     | 669   | The assets, the page table, the cut, the draws, the read-back                 |
| `src/units/meshes.ts`       | 514   | The pools, the placement, the culling, the draws, the read-back               |
| `shaders/mesh.shade.ts`     | 1,721 | The vertex forms, the materials, the rock, the leaves, the voxels, the shadow |
| `shaders/clusters.shade.ts` | 1,030 | The walk, the fit of the lists, the sort, the arguments                       |

- A source file of `engine/src/` or `engine/shaders/` has at most 400 lines after the format. A
  test holds the limit, with a list of the files that are still above it. The list only shrinks.
- A shader program keeps its name and its entries. Its parts are `lib-*.shade.ts` modules.

### 7. The checks

- CI runs the type check, the tests and the shader programs of `engine/` in a job of its own,
  `engine (typecheck + test + programs)`.
- Prettier formats `engine/`, with the settings of the root.
- **The frame record.** A test opens the engine on a stand-in for the device, with a small scene
  in the repository. It writes each GPU call of the first frames as text: the pass, the pipeline,
  the bindings by name, the counts and a hash of each write. The text is a golden file.
- A step that moves code leaves each golden file and each program's WGSL as they are. A step that
  must change one says why on its pull request.

### 8. No `plan` on the CPU

`GiLight.plan()` of `src/units/gi.ts` ran before each frame, until step 5 removed it. It placed each plant
again on the CPU, with the arithmetic of `shaders/place.shade.ts`. It chose the clusters of each block and
wrote a list of jobs. The GPU already holds each input: the instances, the part instances, the pages, the
boxes of the clusters, the table of the usable pages and the heights.

After, kernels do that work, and the CPU writes the camera, the sun and two version numbers:

| Today, on the CPU                                     | After, on the GPU                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| The volumes follow the eye                            | `follow`, one thread, keeps the place of each block in a buffer                   |
| The plants stand in columns of the ground             | `reach` tests the ball of each instance against the blocks                        |
| A list of what came and went marks the blocks to fill | `mark` sums a hash of the clusters of each block. A changed sum marks the block   |
| A sort of the blocks, by weight and by distance       | `choose` takes the first blocks, within the work that the frame allows            |
| The jobs of a block                                   | `list` writes them, and `splat`, `resolve` and `trace` start by indirect dispatch |
| The round of the light                                | `choose` also keeps the count of the rounds                                       |

- `reach` and `mark` run only when a version number or the place of a volume changed.
- A block does not go back to coarser clusters when a page leaves. `mark` keeps the error of the
  clusters that a block holds.
- The CPU reads back a few counters, as the clusters do today. `atRest`, `stats` and the pace use
  them, and they are some frames late.
- `Sand.plan()` becomes a kernel that culls the tiles of the ground and writes indirect draws.
- The GPU says which pages the picture needs, now and on the way of the camera. The cut reads each
  plant already, so it also tests the pages for the place where the camera will be. The CPU reads
  the answer, puts it in order and asks the network. `planTiles` and that order then run in a worker
  (section 9).
- No code on the CPU reads each plant in a frame. A look ahead on the CPU did, in #150. It took
  about half of the main thread in the forest, so it came out before the merge.
  `src/scene/plant-loops.test.ts` lists the files that read the plants, and the list only shrinks.
- The code of `GiLight.plan()` left the engine. A small reference stays with the tests
  (`engine/tools/gi/reference.ts`): for one scene, the kernels and the reference give each block the same
  clusters. The Record names the deviation.

The step started with a trial on a scene of the size of the largest one. The rule was: if the light then
costs more GPU time than today, the step stops, and the agent reports the numbers to the owner. It
stopped on 2026-12-29. The measurement was on an RTX 2080 with Chrome 159, in ms:

| In each frame                  | The kernels, GPU, mean / longest | Today's `plan()`, CPU, mean / longest |
| ------------------------------ | -------------------------------: | ------------------------------------: |
| Nothing changes                |                      0.09 / 0.10 |                            0.02 / 0.2 |
| A walk at 8 m/s                |                      0.53 / 2.17 |                            2.8 / 19.4 |
| A page comes or goes           |                      1.58 / 2.04 |                            2.6 / 42.8 |
| A tile of plants comes or goes |                      1.51 / 2.02 |                           12.6 / 31.4 |

The first `plan()` of the scene takes about 2.2 s on the CPU. In a walk in the real forest the light of
today takes about 0.65 ms of the GPU, in the frames that do work. An estimate for the light after the
step is thus about 1.2 ms.

The owner accepted a new limit (decision 12). It holds for the forest on the same desktop:

- In a walk, the kernels of the plan take at most 0.6 ms of GPU time on average.
- No frame runs `GiLight.plan()` on the CPU.
- `plan()` leaves the engine only after a measurement in the forest shows both.

Not proven: the time of the kernels on a phone or a slower GPU, and the number of storage buffers on a
phone.

### 9. Workers and shared memory

- The decode of a page, the choice of what to fetch and the work on an index run in workers.
- The data of these jobs is in flat typed arrays, with no object for each item. So one job reads
  shared memory or a copy with the same code.
- With `crossOriginIsolated`, the arrays are in a `SharedArrayBuffer`. Without it, the engine
  transfers a buffer. Both paths have the same tests.
- A page that wants shared memory sends the headers COOP and COEP. A file of another origin must
  then allow it. No page of this repository sends them today.
- Shared memory in a WebView is not measured (M4 of `docs/vision.md`). So no feature needs it.
- A job stays in TypeScript. It moves to Rust, as WebAssembly, only when a measurement on the
  owner's desktop or a phone shows that it holds up a frame or the load, and Rust then helps.

### 10. The indirect light without a grid, and far shadows that move smoothly

The owner reported on 2026-12-28 that the light of the forest shows a grid and lacks detail, and that
the shadows on the ground move in steps.

**The grid.** A cell looks along 32 ways, and the mean with its neighbours weighs the cell itself the
most. The error of a cell stays at its place in the world, so the picture shows the cells. A
calculation in Python over a simple canopy with holes gave this error of the light on the ground:

| Ways of a cell | Cells of 0.5 m | Cells of 2 m |
| -------------- | -------------- | ------------ |
| 32, as today   | 11 to 12 %     | 12 %         |
| 128            | 5 to 6 %       | 6 %          |
| 256            | 4 to 4.5 %     | 4 %          |

- A cell takes other ways in each round of the light and keeps the mean. At rest it has at least 128.
- The draws read the cells through a smoother filter than the linear one, whose slope breaks at each
  cell.
- A light smaller than a cell comes from the depth of the picture. It holds the direction of what is
  open, not only its share.
- Proof: the same calculation on the shader's own code, with an error of at most 6 %. Then the views
  of the forest on the owner's desktop, against more ways than the engine can afford.

**The far shadows.** Past 30 m a shadow map is drawn in every fourth frame, and its texel is 18.6 cm.

- A third map covers the ground between 30 m and about 80 m, with a finer texel.
- The far maps are drawn in every second frame. A phone keeps two maps and the turns of today.
- The step measures the time and the memory first. The near map is a fix of its own, before step 1.

### 11. The cost of a frame follows the change

Accepted on 2026-12-28. The owner asked for a solution in the structure, not a faster loop, and noted
that other fields have solved the general form of these problems: "업계에서 해결된 방법들은 많아요.
특히 게임이 아니더라도요 문제 자체를 일반화하면". Three faults on the owner's desktop have a general
form that is known elsewhere:

| Fault, measured on an RTX 2080                             | General form                                 | Known answer                                                                         |
| ---------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| A look ahead on the CPU took half of the main thread       | A result is made again from all of the data  | Incremental view maintenance of databases: the work follows the change ([DBSP])      |
| The cave asks for 90 to 150 files after 3.5 s              | Each step names the next one, so steps queue | Web pages name late files at the start ([preload])                                   |
| A walk into a new place stops the picture for 0.3 to 0.5 s | A long job on a thread with a deadline       | The job goes to a worker, or stops at a time budget and goes on later ([long tasks]) |

[DBSP]: https://arxiv.org/abs/2203.16684
[preload]: https://web.dev/articles/preload-critical-assets
[long tasks]: https://web.dev/articles/optimize-long-tasks

A trace of the cave on the same computer adds to the second fault. The main thread is mostly idle at the
start. The shader `sand bake` ends last, and the first picture comes 0.12 to 0.16 s after it, in five
runs of five. So a start with fewer files in a row still waits for that shader.

So these rules hold for each feature. The owner accepted the first three on 2026-12-28 and the fourth on 2026-12-29:

1. **The CPU work of a frame follows what changed.** It does not follow the number of plants, pages or
   blocks of the scene. What must read all of them runs on the GPU. The data that comes or goes is
   the change: a feature takes it once, when it lands.
2. **A file does not wait for a pipeline.** The start knows its files from the scene document, the
   indexes and the opening list. It asks for all of them at once, in the order of need. A pipeline
   holds up only the draw that uses it.
3. **A job that lands data has a budget.** It runs in a worker, or in parts of at most 2 ms on the
   main thread. The next part waits for the next frame.
4. **The code of a frame makes nothing and has no loop over the scene.** It makes no object, array or
   function: the start makes them, and each frame uses them again. A loop has a number of turns that the
   code names, such as the two shadow maps. WebGPU itself makes an encoder and its passes in each frame, so
   `gpu/` is the one place for those. The start of the engine and the build of a scene are outside this rule.

The owner asked for rule 4: "애초에 엔진 런타임에서 new 는 막아야하지 않을까요 그리고 루프도요". A CPU profile on the
owner's desktop supports it. In 20 frames of more than 50 ms during a sudden zoom, 22 % of the time went to the
places of new plants, whose function `turn()` makes a new array in each call. The collection of garbage took 6 %.

Tests hold the rules, so that a new feature cannot break them:

- Rule 1: the frame record runs a scene with N plants and with 10 N plants. It counts the reads of the
  plant data on the CPU in a frame with no change. Both counts are zero.
- Rule 2: a stand-in network and pipelines that never finish. Each first file is asked for.
- Rule 4: `engine/tools/scan/frame_cost.ts` starts at the frame and follows the calls. It counts the places that
  make something, and the loops whose number of turns the code does not name. `frame_cost.json` holds the
  counts of each file. A move between files can change a file's count, but the sums only go down. The scan does not follow a call through an interface.
- Rule 3: the landing of the largest file of the test scene. No part does more than its share of the work,
  counted in items and not in time, so that a slow computer does not fail it.

Rule 1 lands with steps 5 and 6. Rule 2 is a fix of its own, before step 3. Rule 3 starts with the
landing of the plants, and the rest comes with step 11. Rule 4 starts with the scan. Each step that moves or
rewrites a feature lowers its counts, and step 12 ends with none outside `gpu/`.

### 12. The shaders are TypeShade

The owner said on 2026-12-24 that the shaders do not use the strengths of TypeShade, that no class
has a method, a static function or a parent, and that the code should be generic: "너무 목적성이라던가
눈에 띄는 코드들이랑 반복되는것도 많고 구조적으로 만들 수 있는 알고리즘이라던가 그런게 부족하네요".

A count over `engine/shaders/` at `a68a2c1`, without the generated files:

| Fact                                                         | Value           |
| ------------------------------------------------------------ | --------------- |
| Classes, and those with a method                             | 35, and 0       |
| Uses of `this`, `static`, `constructor`, `new` and `extends` | 0               |
| Generic functions, enums, `for-of`, `map` and `reduce`       | 0               |
| Copies of `sunShadow`, each a little different               | 3               |
| Places that take bits out of a word by hand                  | 127 in 11 files |
| Loops over the cells round a place, written out              | 19 in 9 files   |
| Places that read the debug number `frame.opts.y`             | 160 in 7 files  |
| Test files that run a function of a shader on the CPU        | 1               |

After, the modules of `engine/shaders/` lie in four layers. A module imports from its own layer and
from those below it. `src/layers.test.ts` holds this too. From the lowest:

| Layer        | What it holds                                                             | What it knows  |
| ------------ | ------------------------------------------------------------------------- | -------------- |
| `math/`      | A rotation, packed words, random numbers, the octahedral normal, a spline | Numbers        |
| `algorithm/` | A filter round a place, a mean, a reduction, a main axis, a ray march     | Its parameters |
| `render/`    | The frame, the sun's shadow, the indirect light, the air, a surface       | The renderer   |
| `scene/`     | The sand, the rock, the leaf, the ground, and their named numbers         | This content   |

Before, in three files:

```ts
const texel = select(frame.shadowInfo.y, frame.shadowInfo.z, far);
let s = t.w.x * textureSampleCompareLevel(shadowMap, shadowSmp, t.p.xy, layer, ref);
```

After, in the class of a surface, which each kind of surface extends:

```ts
export abstract class Surface {
  protected abstract sunShare(spot: SunSpot): f32;

  shade(): vec3 {
    const spot = SunSpot.at(this.world, this.normal);
    const sun = spot.lit(this.sunShare(spot)) * this.facing;
    return this.albedo * (frame.sunCol.xyz * sun + Surface.AMBIENT);
  }
}
```

The rules:

- A step that more than one surface takes is a method of `Surface`. A surface writes only what differs.
- An algorithm takes what it reads and how it weighs as parameters: `filterAround(radius, own, read, weigh)`.
- Code goes down to `algorithm/` when two places use it. Code with one use stays where it is.
- The bindings of a group are declared once, with `export declare const`.
- A field of `Frame` has a name that says what it is. One name does not stand for four numbers with
  different meanings. The bytes of the buffer do not change.
- The debug pictures are an `enum`. One module makes them.
- Each function of `math/` and `algorithm/` has a test that runs the shader's own code on the CPU.

The three copies of `sunShadow` differ on purpose, and the difference stays. `SunSpot` holds what is
the same: the choice of the map, the place in it and one read. `sunShare` of each surface holds its own
way to read:

| Surface                     | Its reads today                                                          |
| --------------------------- | ------------------------------------------------------------------------ |
| The ground                  | Eight reads over the pixel where it spans many texels, else the spline   |
| The sand                    | The spline                                                               |
| The meshes and the clusters | The spline where a texel is wide on the screen, else four reads close by |

This section changes the WGSL, so step 10 has another proof than the steps that only move code:

- A program keeps its name and its entries.
- A golden file of the frame record may change in its binding numbers alone, and the pull request says
  so. The number of a binding can change when its declaration moves to another module.
- The golden files do not hold the text of a shader. So they are no proof of the WGSL. The proof is the
  tests on the CPU, the picture at rest and the GPU time.

Steps 5 to 7 write shaders too. So step 10 takes a file after those steps are done with it. The module
`math/` comes before step 5, so that the new kernels take their arithmetic from it.

Trials compile at the pin `0fa40296`: a parent class with an abstract method, `super`, `static`, a
getter, a generic function over an interface, and the filter for a number and for a colour. A trial
with the shadow of the sand alone has 2,618 characters of WGSL, against 2,644. **The picture and the
GPU time of real programs are not measured.**

**The ground without a repeat.** This is an exception to section 1, because the ground looks different. Each picture of
the ground covers 1.5 m to 3.2 m and repeats, and the repeat shows as a grid from each height. A second read of the
same picture at a larger scale hid a part of it, only past 25 m.

`algorithm/tiling.shade.ts` holds the class `Tiling`. It lays a picture in patches on a grid of triangles. Each
patch is another piece of the picture, turned by its own angle. The rules:

- A patch that would hardly show gives no read. The mean is 1.26 patches at a place.
- In a seam, a colour counts for more the farther it lies from the mean of its picture. So most leaves
  stay whole, and the contrast stays. A few leaves are cut.
- A slope that a patch reads is turned back.
- The ground reads only the layers that show, and not the larger scale any more.
- `Tiling` is in `algorithm/` with one use, the ground. Proposal: the patches of the sand use it later.

The proof is a test on the CPU, `engine/src/units/tiling.test.ts`: the likeness of two places one repeat apart, the mean
and the contrast. The GPU time of the main pass must not rise. **The GPU time and the picture on a device are not
measured in this text.** The pull request that adds this paragraph records them.

Two faults of the compiler have a workaround: a generic function cannot build a generic class from
its own type parameter (typeshade/typeshade#3287), and some callbacks need written types
(typeshade/typeshade#3113).

## Why

The baseline, on 2026-12-28, in a cloud container with no GPU and no scene store:

| Fact                                               | Value                                   |
| -------------------------------------------------- | --------------------------------------- |
| `bun run check` in `engine/` at `94dfc37`          | passes                                  |
| `bun test src` in `engine/` at `94dfc37`           | 295 pass, 0 fail                        |
| `bun run programs` at `94dfc37`                    | 18 programs compile                     |
| `engine/src/engine/open.ts` at `94dfc37`           | 857 lines, the longest 1,212 characters |
| Calls of `setBindGroup` in `src/units/clusters.ts` | 17                                      |
| Checks of `engine/` in CI                          | none                                    |

- **Parallel work collides in one file.** Pull requests #147, #149 and #150 each change
  `open.ts`. #147 and #150 wrote the same feature twice, and their merge needed a decision.
- **A closure hides the state.** A test cannot reach one part of `open()`. The tests of today
  hold the modules around it.
- **A picture alone is a late check.** A container has no GPU of the owner's kind. The frame
  record finds a changed call before a person looks at a picture.

Alternatives:

- **Write the renderer again from nothing.** Rejected. The figures of `engine/PROGRESS.md` are
  measured on this code, and a new one owes each of them again.
- **Split `open()` into files that share one context object.** Rejected. Each file still reads
  and writes the state of all the others.
- **Write the engine again in Rust.** The owner raised it on 2026-12-28. The agent advises against
  it. The GPU does most of the work of a frame, and the shaders stay as they are. In a browser each
  GPU call of Rust still goes through JavaScript. It is the better choice for a game with no WebView.
- **Move `plan` to a worker.** Rejected. It keeps two copies of the placement and a list that is a
  frame late.
- **Join `engine/` with `src/` in the same work.** Left to a later record. It changes the
  contracts of a game.

## What it touches

- Each file of `engine/src/` moves or changes. The files of `engine/tools/` that import them follow.
- Tests owed: the frame record, the scene in the repository, the scan for WebGPU calls, the import
  cycles, the file limit, and one test for each module of section 3.
- `engine/README.md` describes the features. `README.md` lists `engine/`, which it does not today.

## Implementation, in steps

Each step is one pull request. Steps 3, 4, 8, 9 and 11 change no golden file. Step 10 changes binding numbers alone. Steps 5 to 7 change
what the GPU does, and each says on its pull request which calls changed.

1. **The checks.** The CI job, and the format of `engine/` in a commit of its own that changes no
   token. Proof: the job is green, and the WGSL of each program is the same.
2. **The frame record.** The stand-in, the scene and the golden files, for a scene with each
   feature on and for one with each feature off. Proof: a changed count, binding or order fails.
3. **The GPU layer.** Section 5. Proof: the scan, with no file left out.
4. **The features.** `core/feature.ts`, and each feature moves. The two `plan` functions stay
   private to their features until steps 5 and 6. Proof: `open()` names no feature but in one list.
5. **The light with no `plan`.** Section 8, with the trial first. Proof: the reference test, and the
   light at rest on the owner's desktop. The grid and the detail of section 10 are a second pull
   request of this step, after the first one shows the light of today.
6. **The sand with no `plan`.** Section 8. Proof: a test of the tiles against today's function.
7. **The far shadows.** Section 10. Proof: a test of the turns and of the edges between the maps, and
   the time on the owner's desktop.
8. **The rest of `open()`.** Section 3. Proof: a test for each module.
9. **The manager and the contract.** Section 6. Proof: the tests of today pass with no change but
   their imports.
10. **The shaders.** Sections 6 and 12, in pull requests of their own. The first one, `math/`, comes
    before step 5. The others come after step 7: `algorithm/`, then `render/` with the ground, then the
    sand, then the meshes, then the rest. Proof of each: the tests on the CPU, the picture at rest, a
    GPU time within the limit of step 13, and golden files that change in binding numbers alone. The
    ground is the trial, because it is the shortest. If it fails, the step stops, and the agent reports
    the numbers to the owner.
11. **The workers.** Section 9. Proof: the same tests with shared memory and with a copy.
12. **The file limit and the documents.** The list of the files above the limit is empty.
13. **The measurement on the owner's desktop.** The same views before step 1 and after step 12.

Step 13 compares, at 1920 x 1080 on one device:

- The picture at rest. `tools/parity.cjs` and `tools/picdiff.py`: the difference is at most that of
  two runs of the baseline, but for the indirect light and the far shadows, which section 10 changes.
- The time. The median time of a frame is at most 3 % above the baseline. The baseline holds the fix of
  the near shadow map, which is drawn in every frame. Section 10 names its own time on its pull requests. The longest frame of a
  walk with `gi=1` is shorter than that of the baseline.
- The memory and the network. The requests and the fetched bytes are equal. The pull request of
  step 5 names the GPU bytes that its buffers add.

The work before step 1: #148, #149 and #150 merge or close. #148 fixes `plan` until step 5, and
its test is the start of the reference. Also, the work on the owner's desktop
(`engine/src/units/standing.ts`) and the branch `engine` are on `main` or are given up.

## Decisions for the owner

1. **The scope is `engine/`.** Accepted on 2026-12-28.
2. **The work in progress comes first.** Accepted on 2026-12-28.
3. **The frame time may rise by at most 3 %.** Accepted on 2026-12-28. The features add calls between modules. The
   agent expects no change that a clock can see. That is an inference.
4. **No `plan` on the CPU** (section 8). The owner asked for it on 2026-12-28: "구조적으로 지금 있는
   plan 함수도 아예 없애버릴 수 있는 방법으로". Accepted on 2026-12-28.
5. **Workers and shared memory** (section 9). The owner asked for shared memory on 2026-12-28. Accepted
   on 2026-12-28.
6. **The engine stays in TypeScript.** Rust is for a job that a measurement names. Accepted on
   2026-12-28.
7. **The grid, the detail and the far shadows are in this work** (section 10). Accepted on 2026-12-28.
8. **The near shadow map and the lines in the cave are fixes of their own**, before step 1. Accepted
   on 2026-12-28.
9. **The three rules of section 11**, and the fix of the start before step 3. Accepted on
   2026-12-28.
10. **The structure of the shaders** (section 12), and the proof of step 10 that follows from it. Accepted on 2026-12-29.
11. **Rule 4 of section 11**: the code of a frame makes nothing and has no loop over the scene. Accepted on 2026-12-29: "네".
12. **The plan of the light may take 0.6 ms of GPU time in a walk** (section 8), for the time of the CPU
    that goes. Accepted on 2026-12-29: "계속해줘". The limit of step 13 for the whole frame stays.

## Record

- **Approval.** The owner accepted sections 1 to 7 on 2026-12-28: "승인". On the same day the owner
  accepted sections 8 to 10 and the merge of this record: "네". Later that day the owner accepted
  section 11: "네, #160 승인하고 데스크탑 작업도 백업해주세요". On 2026-12-29 the owner accepted section 12 and its merge: "네".
- **Amendment, 2026-12-29.** Section 12 names the ground without a repeat, and section 1 names it as an exception.
  The owner reported the fault on 2026-12-29: "그리고 숲 데모에서 바닥에 패턴이 보여요". Later that day the owner asked for the
  delivery of the change: "다 고쳐지면 바로 배포해주세요".
- **Deviation, 2026-12-29, closed.** The amendment on the ground and its code are one pull request, not two. The change
  is one shader, and the amendment names no other change.
- **Deviation, closed on 2026-12-29.** Step 3 took five pull requests: #168, #170, #171, #172, and one for
  `units/gi.ts` after #166 had changed the indirect light. A change of each unit at once was too large to review.
  No file is left out of the scan in `engine/src/layers.test.ts`.
- **Step 5, the plan of the light, done on 2026-12-29.** The kernels make the plan by default since #183. The
  measurement was on an RTX 2080: the same picture, the same total GPU time, and about 0.13 ms on average for the
  plan. The longest frame of a zoom went from 146 ms to 34 ms. Then `GiLight.plan()` and the switch `giplan`
  left the engine. The grid and the detail of section 10 are still open.
- **Deviation, closed on 2026-12-29.** Section 8 said that a test keeps `GiLight.plan()` as the reference. The
  tests keep a smaller one, with no state from frame to frame. It says what each block holds. The order of
  the blocks and the work of a frame are rules of their own (`engine/tools/gi/rules.ts`). The same tests run the
  kernels on the CPU, and the page `proof` runs them on a device.
- **Step 5, the grid of section 10, built on 2026-12-29.** At rest a cell that the picture reads looks along up to 128
  other ways (cells of 0.5 m) or 256 (2 m). What they say of the sky is kept. On the shader's own code the error of
  the light on the ground falls. It goes from 8.3 % to 4.4 % for cells of 0.5 m, and from 9.2 % to 4.9 % for cells of
  2 m. Under a low sun, with no new ways, it is 4.7 % and 6.8 %.
- **The cost of the version before, `fc6ed9c`.** All cells took 256 ways again after each step of the sun, the bounced
  light too. The error was 2.8 % and 3.1 %. On an RTX 2080 the pass took 1.25 ms at the middle and 2.4 ms at the
  highest 5 %, over 415 frames. The page was at rest after 15 to 19 s. The blotches in the dense wood fell from 4.95
  to 3.84. No later version takes new ways after a step of the sun.
- **A defect of `a2dcd96`, found on the RTX 2080 and closed on 2026-12-30.** That version gave other ways to each block
  near a wall. In the real forest the light found no rest in 26 s, and the blotches in the dense wood were 4.91 against
  4.95 on `main`. A barrier was missing between the threads of the kernel `choose`, so most blocks never took other
  ways. The tests ran that kernel with one thread. Now they run the work of each thread, and that version fails them.
- **The other ways follow the picture, built on 2026-12-30.** A frame of `a2dcd96` with other ways took 0.79 to 0.92 ms
  at the middle, over the limit of 0.6 ms. Now only the cells that the picture reads take other ways, the most read
  first. A view takes 90 such frames at most, whatever the scene holds. On the software GPU the whole engine comes to
  rest, and the blotches in its picture are half of those on `main`.
- **The version `0494bca` on the RTX 2080, 2026-12-30.** In the forest at 1280 x 720 it rests 2.2 to 2.3 s after `even`.
  The blotches fell from 5.08 on `main` to 4.36 to 4.38, which is 14 %. The version `fc6ed9c` had 22 %. The pass of the
  other ways took 1.31 to 1.38 ms at the median, over the limit of 0.6 ms, with about 80 cells a frame. A look took 0.46 ms.
- **Open: the cost of a frame with few cells.** One thread cast the 32 ways of a cell. Now each way has a thread. The
  hook `giCurve` measures the time against the number of cells. The pace and the end of a view follow its numbers.
- **Deviation, open.** Section 10 asks for a smoother filter in the draws. A mean over half a cell was measured
  on the RTX 2080 at `90469ca`. The main pass took 0.59 to 1.25 ms more at 1280 x 720, and 1.51 to 3.14 ms more at
  2560 x 1440. The limits were 0.3 and 0.8 ms. The draws read each texture one time again. The other ways alone
  make the bends at the cells 0.47 and 0.55 times as large.
- **Deviation, open.** Section 10 asks for the direction of what is open from the depth of the picture. It was
  built and measured. The shade at the feet of trunks looked nearly the same, so it left. The share that the
  search finds near a corner is too open, and that is the larger error.
- **Deviation, open.** Section 10 says that a cell takes other ways in each round. It takes them one time, in the
  frames that fill and trace nothing. A cell takes them again only when something comes or goes next to its block.
- **Validation.** Does not yet apply.
