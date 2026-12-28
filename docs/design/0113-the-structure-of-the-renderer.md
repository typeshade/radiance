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
- The picture, the order of the passes, the order of the fetches and the budget rules.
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
  plan: (frame) => { ... },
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
| `plan`    | The work of the CPU before a frame                                               |
| `passes`  | Its own passes, as `PassDecl` of `frame/graph.ts`                                |
| `draws`   | Its draws in a pass that it shares, with the names that it follows               |
| `values`  | Its part of the frame's uniform values                                           |
| `after`   | The work after the submit, such as a read-back                                   |
| `atRest`  | Whether it owes the picture nothing                                              |
| `stats`   | Its numbers                                                                      |
| `dispose` | The end                                                                          |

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
- **Join `engine/` with `src/` in the same work.** Left to a later record. It changes the
  contracts of a game.

## What it touches

- Each file of `engine/src/` moves or changes. The files of `engine/tools/` that import them follow.
- Tests owed: the frame record, the scene in the repository, the scan for WebGPU calls, the import
  cycles, the file limit, and one test for each module of section 3.
- `engine/README.md` describes the features. `README.md` lists `engine/`, which it does not today.

## Implementation, in steps

Each step is one pull request. Steps 3 to 8 change no golden file.

1. **The checks.** The CI job, and the format of `engine/` in a commit of its own that changes no
   token. Proof: the job is green, and the WGSL of each program is the same.
2. **The frame record.** The stand-in, the scene and the golden files, for a scene with each
   feature on and for one with each feature off. Proof: a changed count, binding or order fails.
3. **The GPU layer.** Section 5. Proof: the scan, with no file left out.
4. **The features.** `core/feature.ts`, and each feature moves. Proof: `open()` names no feature
   but in one list.
5. **The rest of `open()`.** Section 3. Proof: a test for each module.
6. **The manager and the contract.** Section 6. Proof: the tests of today pass with no change but
   their imports.
7. **The shaders.** Section 6. Proof: the WGSL, compared with that of step 6.
8. **The file limit and the documents.** The list of the files above the limit is empty.
9. **The measurement on the owner's desktop.** The same views before step 1 and after step 8.

Step 9 compares, at 1920 x 1080 on one device:

- The picture. `tools/parity.cjs` and `tools/picdiff.py`: the difference is at most that of two
  runs of the baseline.
- The time. The median time of a frame is at most 3 % above the baseline.
- The memory and the network. The GPU bytes, the requests and the fetched bytes are equal.

The work before step 1: #148, #149 and #150 merge or close, and the work on the owner's desktop
(`engine/src/units/standing.ts`) and the branch `engine` are on `main` or are given up.

## Decisions for the owner

1. **The scope is `engine/`.** Accepted on 2026-12-28.
2. **The work in progress comes first.** Accepted on 2026-12-28.
3. **The frame time may rise by at most 3 %.** Accepted on 2026-12-28. The features add calls between modules. The
   agent expects no change that a clock can see. That is an inference.

## Record

- **Approval.** The owner accepted this record and its three decisions on 2026-12-28, in the
  conversation: "승인".
- **Validation.** Does not yet apply.
