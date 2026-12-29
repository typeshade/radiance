# Progress of stage B2 (one line per step)

- 2026-12-16 step 0: stands in this repository. ENGINE_STORE and TYPESHADE_SRC (tools/env.ts), outputs in engine/out/, store-absent guard; engine check pass, bun test src 109 pass 0 fail (store present), 11 pass with the store absent; root tshc sync scoped to src test examples.
- 2026-12-16 step 4: terrain from scene data. GPU height = CPU groundAt, read back from the drawn ground (debug 13/14/15): third scene v1/v2 median 0.004 m, p99 0.008 m, 99.9 % of ground pixels within 0.05 m; forest deep/glade median 0.004 m (96 % within 0.05 m, the rest mixed with plant pixels). Third scene's height file re-encoded in the contract's encoding (the verifier wrote plain u16le). Grid at least 257 vertices a side (rough 64x64 field: median 0.26 m -> 0.012 m off groundAt). Out: engine/out/report/b2_step4.
- 2026-12-16 step 5: contract and checker. docs/scene.md: axes and camera (y up, yaw 0 along -z, vertical fov pi/3, near 0.15 m, far 3000 m), height encoding and placement, weight map, mix rules, limits table. check_scene: schema and rule faults together (b6: 3 faults), off-terrain items, scatter count over 1,048,576, meshes over 1024, a nearest-form message for a oneOf miss, a non-string ground; the verifier's 7 broken scenes as fixtures (fixtures.test.ts, checkFile). bun test src 111 pass (HEAD + steps 4, 5 alone).
- 2026-12-16 step 7 (partial, 20-minute box): ground streaks not fixed. Patch view: the ground streams only the 128-px first images (need rule: texel <= 1 px), repeating every 1.5 m; the tile phase explains 53 % of the near albedo's luminance variance (mid 9 %, far 1 %). Ruled out: seams at the repeat edges at mip levels 0-5, darker coarse mips (mean rgb 119-121/93-94/67-69 at all levels), compression (bc=0 the same). Debug views 16-23 added. Out: engine/out/report/b2_step7.
- 2026-12-16 step 3: runtime texture compression. Images at deep 334.4 MB rgba8 -> 67.6 MB (BC1 opaque colour, BC3 alpha-tested colour, BC7 mode 6 nra), glade 337.9 -> 68.5, canopy 119.8 -> 26.1; stored bytes unchanged (images 15.53 MB WebP). Encoder pipelines compiled async (first encode 1.35 s -> 0.09-0.15 s); encode median 9-11 ms an image, 1.7-4.1 s total for 109-113 images; scratch under the unit's owner, at most 2 encodes (26.6 MB peak with one upload at a time; loadScratch). PSNR vs rgba8 (deep, 222 checks): colour opaque 39.1 dB, ground colour 35.1, alpha-tested rgb 37.6 / alpha 37.3, nra normal xy 30.1 (ground 26.6), roughness 44.0, occlusion 36.8. Picture MAD bc on vs off: deep 0.83, glade 1.36, trunk 1.15, canopy 0.62, floor 3.10 (noise floor 0.01). Ledger peak deep 302 MB vs 556 rgba8. bc=0 is the rgba8 fallback and draws (5 views). ASTC/ETC2 not written (no such adapter here). Out: engine/out/report/b2s3.
- 2026-12-16 step 1: fixed-size evictable GPU pools. Meshes in ChunkPool (4 MiB chunks on desktop, 2 laptop, 1 phone; a chunk is at least the largest LOD rounded up to 64 KiB pages; first fit inside a chunk, an empty chunk is let go), instances in SlotPool (32768-slot steps of 56 B, grown and shrunk by GPU copy). A refusal is PoolFull: the manager waits and evicts by its rule, never the device's out-of-memory. Churn 10^5 ops at 48 MiB: chunk pool 504 refusals with room, waste mean 15.6 % worst 23.1 %, ledger 0 after all freed (64 KiB page pool 9663, B1 flat buffer 398); slot pool 0 refusals. Deep 1920x1080 settled: geometry + pools 100.9 MB (B1 36.7 + 64.2) -> 51.5 MB (36.7 + 14.8). Stress scene (142 meshes x 200 over the whole terrain, store geometry 41.9 MB = 4.1x the 10.1 MB above the smallest budget) flies at 182 MB, 1280x720: 216 samples, 0 over ceiling + one upload, poolFull 379, no GPU errors. Out: engine/out/report/s1, s1b.
- 2026-12-16 step 2: the budget is a hard bound. No grace for external bytes, at most one load works at a time (manager option uploads, the engine passes 1), an image's encode scratch is reserved with it (UnitSpec.transient), images estimated at 1 B a texel with BC. Invariant ledger <= ceiling + one upload (the largest unit + its scratch, 28.7 MB at forest 1080p): bound.test 0 B excess over 1200 samples (B1 3.0x); walks at 240/300/300/350 MB: 0 violations in 168 samples each, worst excess 16.4 MB at 300 (B1 at 300: 40 of 168 over, 1886 requests; now 129-142 requests). Fixed bytes at 1920x1080 desktop 194.6 MB, smallest workable budget 233.5 MB; below it open() refuses with the figures. Out: engine/out/report/s2d.
- 2026-12-16 step 6: close() releases everything. Allocator.freeAll, Ledger.clearExternal, Device.dispose, the canvas unconfigured and the WebGPU device destroyed, in-flight fetches aborted. 20 open/close cycles in one page: ledger after each close 0 B (20 of 20). Without a pause between cycles Chrome's requestDevice failed at cycle 10-12 (D3D12 CreateDescriptorHeap out of memory) while the page held no GPU object (queryObjects: 0 devices, 0 buffers); with 5 s between cycles all 20 open. A bare loop of 40 devices does not fail. Out: engine/out/report/s6.
- 2026-12-16 pin move (owner's change of instruction): root typeshade pin 6d6a979b -> 49404d93 (commit f156858, package.json + bun.lock); engine/tools/env.ts names the root node_modules/typeshade/src, the TYPESHADE_SRC environment variable and the vendor default are gone. Root sources equal the vendor copy (diff ignoring line ends: none). Engine check pass, bun test src 116 pass 0 fail, programs built with the root compiler, deep 1920x1080 draws with 0 GPU errors (settled 6.8 s). Root checks at f156858: prose and ste pass; format:check fails (75 files, CRLF working copy, as before the move); typecheck fails (TS8099 "already has a name ... change 0142" in test/fixtures/kinds.shade.ts:23, sim.shade.ts, examples/dungeon and factory systems); vitest 27 failed 81 passed in 15 files, first error "test/fixtures/kinds.shade.ts does not compile" (the same TS8099). Not repaired, by instruction.
- 2026-12-16 step 8: measurement (commit 159d820 + step 8 tools, 1920x1080, quiet=yes for every bench). Engine / live: deep 208 / 216 requests, 35.32 / 36.92 MB, frame 24.7 / 23.6 ms median (p95 29.7 / 27.2), engine GPU 16.78 ms; glade 31.30 / 34.96 MB, 29.9 / 18.9 ms; aerial 17.25 / 24.57 MB, 41.0 / 11.8 ms (far pictures not ported: the engine draws 12.16 M main triangles, live 1.88 M). Walk +115 / +105 requests, +12.55 / +11.39 MB. Ledger deep 284.6 MB, peak 302.1 (B1 599.5 / 637.3). MAD 3.80 / 6.10 / 10.10, the same with bc=0 and at step 0 (7ba3642). Orbit host: new stats().caughtUp, the settle of a moving camera; patch 3.25 s, forest 7.76 s, third 2.51 s. Out: engine/out/report/s8.
- 2026-12-16 step 9: README: pools, the hard budget, close(), caughtUp, script bytes per file (545,679 B raw, 154,862 B gzip), the B2 measurement section with date and configuration.
- 2026-12-16 phone tier: alpha to coverage only with more than one sample (WebGPU refused the pipeline with one sample, "Invalid RenderPipeline" at the first frame, present since the move). Deep 1280x720 tier=phone: settled 6.3 s, 0 GPU errors, GPU 192.3 MB. Out: engine/out/report/phone.

# Stage B2.1 (fixes after the fifth verifier's review of 714360a)

- 2026-12-16 B2.1 item 1: close path. close() holds every load, frame turn, read and bench in one set and waits for all of them (each stops at its next step once closed; a load the manager starts meanwhile throws at once), then the queue, then frees, disposes and destroys; no fixed 1 s wait. ext.ts throws GpuClosed for a device call after close. Open/close in one page, no pause (tools/open_close.cjs and out/report/b21_item1/exp.cjs, 1280x720, Chrome d3d11, RTX 2080): page errors 9 -> 0 in every run; ledger 0 B after each close; after GC 0 live GPU objects of any kind. Cycles passed: forest closed 1.5 s after ready 11 of 40 (bc=0: 9 or 10, tier=phone fails too), forest closed at ready (hold=0) 40 of 40, patch scene 40 of 40. Not closed: D3D12 CreateDescriptorHeap in requestDevice at cycle 9-11 when the forest streams 1.5 s; ruled out by a minimal page (out/report/b21_item1/heap, 40 of 40 each): 18,000 fresh bind groups a device, 180 copyExternalImageToTexture, timestamp queries, async compute pipelines, a map pending at destroy; no growth of dedicated GPU memory (nvidia-smi). Out: engine/out/report/b21_item1.
- 2026-12-16 B2.1 item 4 (sub-agent): PagePool = fixed 64 KiB slots, O(1) alloc/free, 3 sub-slot classes; verifier page.test.ts: 64 KiB page at align 4 and 65,532 B at align 12 now 64/64 slots in a 4 MiB chunk (was 32); churn 10^5 ops on the store's cluster pages: waste 8.4 % mean / 19.8 % worst (whole slots 15.3 % / 22.8 %, ChunkPool 11.9 % / 17.9 %), alloc 0.4-0.5 us mean, p99 1.1-1.3 us; 10^5 pages live: 1.1-1.4 us per op. Commit 0f4051d.
- 2026-12-16 B2.1 item 6 (sub-agent): check_scene decodes the height file (contract.ts checkHeightField): the verifier's plain-LE third_h.bin is refused (mean step 33.5 % of range, 2nd-diff ratio 1.75; bounds 5 % and 1.2); forest 0.32 %/0.13 and third 1.0 %/0.11 hold. Commit 8920bbb.
- 2026-12-16 B2.1 item 5 (sub-agent): contract limits meshFileBytes 2 MiB (store max 1,207,224 B, p99 1,196,688, median 147,792) and imageSide desktop 2048 / laptop 1024 / phone 1024 (store max = p99 = median 1024); checkAgainstStore refuses past them; slack the limits allow: 117.5 / 29.4 / 29.4 MB with BC, 179.0 / 44.7 / 44.7 MB rgba8 (was unbounded; the forest's own 28.7 MB). Commit 07b5128.
- 2026-12-16 B2.1 item 7 (sub-agent): ground from the height samples is a Catmull-Rom surface with its analytic slope, the same function on the GPU (terrainHeightGrad) and the CPU (groundGrad/groundAt). Drawn against groundAt, third scene p99 0.0116/0.0138 m -> 0.0084/0.0084 m (v1/v2, the read-back floor); forest median 0.004 m, 96 % within 0.05 m, before and after. Grid triangles within 4.0 mm p99 of the surface (forest), 0.3 mm (third): GRID unchanged. Plant lean changes median 0.06 deg, max 1.6 deg. The old normal was already continuous in value; both versions have curvature steps, visible only at x12 contrast of the normal view (a C2 B-spline would need a host prefilter: not done). Test: height.test.ts. Commit d4997d3. Out: engine/out/report/b21_item7.
- 2026-12-16 B2.1 item 8 (sub-agent): one-sample cut-outs. The store's per-level opacity gains already keep the leaf share (26 materials: level 4 median 0.4 %, max 7.0 %; with no gain up to 100 % lost), so texprep is unchanged. mesh fs on a one-sample tier (frame.ground.z, set by open() when samples = 1): the sharp edge tested at 0.5, a far card's share against the card's random number. Phone vs desktop picture MAD 7.2-9.6 -> 5.4-7.9 at 0-80 m, mean level 60.8 -> 64.3 (desktop 65.5); edge noise 9.4 -> 10.6 (desktop 8.9); desktop 0 pixels changed. Commits e1d164b, 183e386 and the host change. Out: engine/out/report/b21_item8.
- 2026-12-16 B2.1 host changes for items 5, 6, 8: open() checks the store with the device's tier (checkAgainstStore(doc, cat, tier)) and closes the GPU when it refuses; the decoded height field goes through checkHeightField (a scene with a height file in another encoding is refused with the figures); frame.ground.z = 1 on a one-sample tier.
- 2026-12-16 B2.1 item 3 (sub-agent): the normal and roughness/occlusion planes are two BC5 images on the GPU (nra and ro, roTex in mesh and terrain), in place of one BC7 (BC7 kept as the NraCodec option). PSNR mean/min, 4 views, 1280x720: ground normal xy 26.6/22.2 -> 38.8/34.5 dB, ground roughness 38.6 -> 55.0, ground occlusion 31.4 -> 47.8; opaque normal 30.1 -> 42.1; alpha-tested normal 32.9 -> 43.5; colour unchanged. Images at deep 61.0 -> 98.0 MB (rgba8 299.5), total GPU +37 MB (+17 %). MAD vs bc=0: deep 0.80 -> 0.71, glade 1.36 -> 1.12, trunk 1.09 -> 0.96, floor 2.95 -> 2.07 (pixels over 8: 12.7 % -> 6.4 %). Rule kept: >= 0.25 dB of ground normal per extra MB and a visible step toward rgba8 (0.33 dB/MB). Unit estimate raised to 1.5 B a texel an image. Commit 27b4736 and the host change (open.ts showPair, terrain roTex). Out: engine/out/report/b21_item3.
- 2026-12-16 B2.1 item 2: first picture and settle (tools/timeline.cjs, the fifth verifier's timeline method, 1920x1080, time=7.5, same machine; before = a build of 714360a). The manager starts at once and fetches while the device opens; image decodes start with the fetch; first units put in parallel; up to 4 uploads at once while the bytes they may hold stay under the largest single need seen (manager uploadBytes, bound5.test.ts A-F pass with 1 and 4 uploads); terrain, sky and the nine plant pipelines compile asynchronously while the first units come; the texprep pipelines compile in parallel. First picture deep 2.91 -> 1.99 s, glade 3.01 -> 1.97 s, aerial 3.05 -> 1.99 s; settle deep 7.11 -> 3.76-3.99 s, glade 7.23 -> 3.72-3.99 s, aerial 5.68 -> 3.47-3.50 s (live: deep 4.37, glade 3.36, aerial 3.08 s). Shortfall: the 1.0 s target is not met. Marks (deep): GPU adapter and device 0.56 s, TypeShade createDevice and program load 0.32 s, first units 0.55 s, first three frames 0.45 s (frame 1 alone 0.26 s). Settle is under live at deep, over live at glade (+0.4-0.6 s) and aerial (+0.4 s). stats().marks gives the steps.
- 2026-12-16 B2.1 item 9: new parity baseline at 48e7340 (out/report/b21/now, 1920x1080, time=7.5, tools/parity.cjs through gpu_par.sh; MAD by tools/picdiff.py against the live page out/report/b21/live and against 714360a out/report/b21/ref714; frame median by --bench through gpu_quiet.sh, quiet=yes). view: requests / MB (live) | ledger / peak MB | triangles main, cascade 1, cascade 2 | first / settle s (live, 714360a) | frame wall / GPU median ms | MAD live (over32) / MAD 714360a (over32). deep 208 / 35.3 (216 / 36.9) | 326.0 / 357.6 | 15.0M, 4.6M, 2.4M | 1.94 / 4.05 (4.37, 10.79) | 22.6 / 14.4 | 3.79 (0.017) / 1.62 (0.005). glade 202 / 31.3 (209 / 35.0) | 318.9 / 351.7 | 13.4M, 1.8M, 5.9M | 1.33 / 3.57 (3.36, 11.46) | 31.5 / 23.9 | 5.73 (0.046) / 3.98 (0.033). aerial 113 / 17.3 (123 / 24.6) | 273.5 / 300.8 | 12.2M, 0.02M, 4.3M | 1.29 / 2.58 (3.08, 7.50) | 44.5 / 37.5 | 9.97 (0.129) / 1.90 (0.005). trunk 210 / 34.5 (214 / 35.3) | 323.0 / 365.2 | 14.0M, 6.7M, 1.3M | 1.28 / 3.59 (3.22, 9.54) | 26.4 / 19.0 | 5.58 (0.033) / 1.88 (0.005). floor 210 / 35.3 (219 / 38.0) | 325.9 / 344.8 | 14.5M, 3.2M, 4.7M | 1.30 / 3.38 (3.38, 9.45) | 32.7 / 25.1 | 10.66 (0.132) / 6.47 (0.061). canopy 131 / 22.7 (139 / 24.3) | 255.8 / 273.7 | 16.1M, 5.1M, 1.1M | 1.24 / 2.28 (2.69, 7.26) | 35.1 / 27.4 | 2.87 (0.021) / 2.20 (0.018). Ledger by category at deep (MB): images 109.0, targets 66.4, geometry 36.7, shadow 33.6, culling 29.0, canvas 24.9, pools 14.8, terrain 7.7, instances 3.9. 0 GPU errors and 0 requests at rest in every view. The first view of a run (deep) pays the cold shader cache: 1.94 s against 1.24-1.33 s warm. The floor view moved most against 714360a (Catmull-Rom ground and BC5 planes); table: out/report/b21/table.json.

# Stage B3 (cluster pages, voxel levels)

- 2026-12-16 B3 part 0a: the ground unit (`ground:<div>`, units/catalog.ts) declares its load scratch (`transient` = one layer's `loadScratch`), and its load encodes the four layers one at a time (open.ts), so it holds one scratch, not two. Bound = ceiling + one upload; the upload figure rises 31.5 -> 44.1 MB at 1920x1080 (the ground at div 1 and its scratch, now counted). Check: tools/budget_walk.cjs reads the ledger's own peak (raised at every allocation) against the bound. 4 walks (deep, glade, aerial at 300 MB; deep at 260 MB): peak 308.5 / 300.0 / 302.6 / 263.8 MB, bound 344.1 / 344.1 / 344.1 / 304.1, 0 over; 0 sample violations; before (the sixth verifier, deep 300 MB) peak 350.1. Out: engine/out/report/b3/p0a.
- 2026-12-16 B3 part 0b: a mesh file is checked at load against its own bytes (units/meshes.ts `meshFileFaults`): its length against the catalog's record, each piece's range inside it, the GPU bytes its LODs decode to against LIMITS.meshFileBytes; a decode that does not give the catalog's counts is refused with the figures. Test: src/units/meshfile.test.ts (4 cases).
- 2026-12-16 B3 part 0c: first picture. The device opens while programs.json, the scene and the catalog come; the first frame waits only for the terrain's first units (height, weight map, the ground's first images) and the terrain and sky pipelines; plants, their pipelines and the far placement land into the frames that follow (MeshRaster draws nothing until its pipelines exist); the ground's first pair is rgba8 (no block encode on the first picture's path, +0.5 MB); streamed needs go out once every first unit is in. tools/timeline.cjs, 1920x1080, cold browser each run: first picture deep 2.03 / 2.10 s -> 1.76 / 1.66 s, glade 1.66 s, aerial 1.79 s; settle deep 3.76 / 3.65 -> 3.85 / 3.84 s (+0.1-0.2 s), glade 4.15, aerial 3.40. Marks after (deep): gpu 0.55, programs 0.90, terrain 1.29-1.36, pipes 1.41-1.49, plant pipes 1.48-1.55, frame 1 1.61-1.69, every first unit 2.03-2.06 s. Shortfall: the first picture is 1.7 s against a bare WebGPU page's 0.71-0.82 s; what is left is the device request (0.55 s), TypeShade's device and program load (0.33-0.41 s), pipeline compiles (0.4-0.5 s) and the first frame (0.2 s). Not done: the cheaper roughness/occlusion encoding (time box). Out: engine/out/report/b3/p0c.
- 2026-12-16 B3 part 2 (first step): runtime hardware raster of cluster cuts with page streaming. Contract: `geometry.index` in scene.schema.json and docs/scene.md "Cluster geometry"; `checkGeoIndex` / `pageFaults` (src/store/contract.ts) run in tools/check_scene.ts and on each page before upload (test: src/store/geo.test.ts, 10 cases). Runtime: shaders/clusters.shade.ts (prep, choose, sort, scatter: the cut per visible plant on the GPU, indirect dispatch and indirect draws), mesh.shade.ts `vsCluster` (vertex pulling from the page pool), src/units/clusters.ts `ClusterRaster` (one PagePool buffer of 64 KiB slots; usable pages by fixed point; the cut's want words read back every 8 frames; a want whose dependencies are missing passes to them; a page keeps its score 3 s). Opt-in by switch `geoindex=<path>` (no default store on the site yet). Models with leaf cards stay on the LOD path; no voxel cluster is drawn yet (a triangle cluster under a voxel group is a root). Observed, view=stream 1280x720, store out/geo_snap (46 assets, 650 pages, 39 MB raw, checkGeoIndex 0 faults): 119 scene models clustered, 3046 plants in the cut, 21,849 clusters drawn (camera) + 2,947 / 4,156 (cascades), 191 of 304 pages resident after 14 s; picture matches the LOD path (out/report/b3/stream_clusters.jpg against stream_old.jpg). Costs against the LOD path at the same view: requests 198 -> 384, bytes 33.0 -> 44.9 MB, GPU 269.4 -> 322.4 MB (the 33.5 MB pool is made whole at open), GPU frame 10.8 -> 11.0-12.4 ms (gpu_par lane, not quiet).
- 2026-12-16 B3 part 2: debug views of the cluster draws, `debug=clusters|pages|levels` (opts.y 7, 8, 9; test build): vsCluster marks its fragments and colours them by cluster, page slot or level; every other mesh grey. Pictures: out/report/b3/debug_clusters.jpg, debug_pages.jpg, debug_levels.jpg (view=stream, 1280x720).
- 2026-12-16 B3 part 3 (partial): views at 1920x1080, time=7.5, tools/run_view.cjs through the gpu_par lane (frame time NOT measured: no gpu_quiet run), LOD path (as 1f61d30 numbers: deep 208 req / 35.4 MB, table out/report/b21/table.json) against the cluster path (`geoindex=geo_snap/geo.json`, store snapshot taken before the builder's last rewrite). Cluster path is worse on every figure the owner ranks: requests deep 208 -> 381, glade 202 -> 387, aerial 113 -> 223, trunk 210 -> 366, floor 210 -> 378, canopy 131 -> 161, stream 224 -> 422; MB 35.4 -> 46.7, 31.4 -> 43.4, 17.3 -> 24.3, 34.5 -> 45.0, 35.3 -> 46.4, 22.7 -> 24.8, 37.4 -> 50.4; GPU 326 -> 371, 319 -> 372, 274 -> 327, 324 -> 368, 326 -> 371, 256 -> 301, 332 -> 377 MB; settle 4.5 -> 29.1 s (deep), 26.9-29.0 s elsewhere, canopy 18.3 s; requests at rest (8 s hold) 0 -> 12 (glade), 5 (aerial), 14 (floor), 4 (stream). Causes (inference): pages store about 2x the bytes of the meshopt LOD files (builder bytes.json ratioStored 1.3-2.2); the pool is made whole (33.5 MB) at open; the cut descends one level per read-back round (every 8 frames) and per fetch; the 3 s score hold lets pages drop and come back at rest. Table: out/report/b3/table.json; per view out/report/b3/views/{lod,clusters}.
- 2026-12-16 B3 part 2 tuning: the want read-back every 2 frames (was 8) and a page's score held 10 s (was 3 s). Same runs (gpu_par lane): requests at rest glade 12 -> 0, deep 0 -> 0; settle deep 29.1 -> 28.3 s, glade 26.9 -> 29.0 s (no gain: the settle limit is not the read-back interval; not found in the time box); requests and bytes unchanged (381 / 46.7 MB deep, 387 / 43.4 MB glade). Out: out/report/b3/views/clusters2.
- 2026-12-16 B3 part 1: offline builder tools/b3 (build.ts, check.ts, voxel.ts, report.ts, lib.ts; out/store_b3, out/report/b3/builder). Clusters of at most 128 triangles grown by adjacency, groups of 4-8 simplified by a quadric edge collapse with locked group borders and uv seams, monotone absolute errors (metres); 64 KiB pages B3P1 with vertices shared in a page; voxel levels (4x4x4 bricks, 64-bit mask, 4 B voxels with coverage) for alpha and card parts and for stalled opaque groups, in the same DAG and pages; all roots in page 0. Whole store, 46 assets: 29,870 clusters (3,787 voxel), 7,073 groups, 615 pages, 36,765,908 B raw, fill 91.2 % (waste 8.8 %); 385 of 615 pages have 2 or more dependencies. Bytes: brotli 21,843,269 B = 1.63x today's stored mesh LOD bytes (per asset 1.28x fir to 2.16x bark debris), 0.84x today's GPU bytes; no reference figure met; far-picture comparison not measured (the store holds none). Checker (64 random cuts per asset, residency closed under dependencies): 45 assets PASS, pine_tree_01 1 crack cut in 64 (cause not found); 0 holes, 0 overlaps, 0 monotonicity faults; boulder_01 Hausdorff L1 7.7 / 8.3 mm at error 14.8 mm (IoU 0.996), L3 58.7 / 55.7 mm at 56.9 mm; thin branch parts jump to about 0.5 m at level 1 (IoU 0.03-0.4). Negative tests (boulder_01): 4 of 4 fail as they should. The runtime reads the final store with checkGeoIndex 0 faults (out/report/b3/stream_clusters_final_store.jpg). Not done: assemblies (phase D).

# Stage B3b (cluster path: settle, voxels drawn, requests, bytes)

- 2026-12-16 B3b part 1: settle. Cause found by the marks of the earlier runs: on the cluster path `programs` came at 14.4-15.3 s (LOD path 0.99-1.06 s). open.ts ordered the page units by `depthOf`, a walk over every path of the page graph without a memo, called O(n log n) times by the sort (pine_tree_01: 73 pages, 63 deep; the old walk did not end in 120 s on out/store_b3). Fixes: `depthsOf` memoised (2 ms for the whole index); `ClusterRaster.needs` asks for a wanted page and every ancestor that is not usable at once, from the index (was: only the missing dependencies, one level per read-back round); the host pumps the needs 30 ms after a read-back that brings a new unusable want (was: every 250 ms); a timeline of the streaming per pump (`stats().clusters.timeline`: ms, pages the cut wants, pages asked, resident, usable, read-back ms, loads in flight). Measured (tools/run_view.cjs, 1920x1080, time=7.5, gpu_par lane, two lanes at once; LOD and cluster path in the same window; store out/store_b3): settle LOD / cluster s: deep 5.56 / 6.67 (was 29.1), glade 5.08 / 5.92 (26.9), aerial 4.71 / 5.55 (27.1), trunk 5.23 / 5.99, floor 4.79 / 6.06, canopy 3.92 / 4.19 (18.3), stream 5.55 / 6.52; 0 requests at rest, 0 GPU errors. Deep timeline: first units 2.2 s, every page usable at 4.46 s, read-back 0-48 ms. Shortfall: the target (settle at or under the LOD path's) is not met: +0.3 to +1.3 s, with 1.6-1.8x the requests (deep 357 vs 204) through the same 6 fetch slots (part 3) and page chains (next: the builder's level order). Out: engine/out/report/b3b/p1 (summary.json).

- 2026-12-16 B3b part 2: voxel clusters drawn; geo=lod|auto|mesh|voxel; card clusters. Done in part, with shortfalls. Builder (tools/b3/build.ts, voxel.ts): pages packed in level order (B3_ORDER=dfs keeps the old order; pine_tree_01 graph 63 -> 9 deep); solid parts get voxel levels over their roots (up to 6 rounds of groups of 8); leaf cards are card clusters (flag 8: up to 64 cards of 24 B, word 11 their offset, word 12 the largest half size), and their far levels are voxels; flags 2 (a triangle or card cluster under a voxel group) and 4 (the first voxel level) let the cut treat both kinds with one error rule; the old rule "a triangle cluster under a voxel group is a root" is gone. Runtime (shaders/clusters.shade.ts, mesh.shade.ts, src/units/clusters.ts): `choose` reads `Sel.mode` (auto 0, mesh 1, voxel 2); voxel clusters draw as one camera-facing quad per voxel with a ray-box test in the fragment stage and alpha-to-coverage (one stable stochastic test at 1 sample), 2 reads per shaded pixel (brick, voxel word); a brick that projects to 2 px or less is one splat (`vsBrick`); the voxels draw in the cutout and shadow passes. Switches: `geo=lod|mesh|voxel` (else auto), `geocards=1` puts models with leaf cards on the cluster path (default off: deep wanted 922 pages and filled the 512-slot pool, because cards have no level between the source cards and the voxels). Store out/store_b3b (build 349 s). Stored bytes (tools/b3/report.ts): pages 74.0 MB raw, 52.8 MB gzip, 47.5 MB brotli against today's 13.4 MB mesh LOD ranges + 12.5 MB cards stored (1.83x); pine_tree_01 8.07 MB brotli against 1.93 + 2.87 MB (1.68x); boulder_01 0.30 against 0.135 MB (2.2x). Seven views (1920x1080, time=7.5, two lanes at once, cards off; LOD / cluster): settle s deep 5.29 / 6.75, glade 5.10 / 7.85, aerial 4.70 / 7.16, trunk 6.49 / 7.07, floor 5.87 / 7.53, canopy 4.32 / 4.87, stream 5.26 / 8.52; requests deep 204 / 335, stream 220 / 364; MB deep 35.0 / 43.6; GPU MB peak deep 349.5 / 398.5; 0 GPU errors. Pictures (1280x720, scene b3b_cmp, mesh left, forced voxels right): tree (cards on) IoU 0.93 MAD 72.9: the finest voxel level of the thin branches is 1.27-2.5 m of error, so forced voxels near are blocks; rock IoU 0.54 MAD 30.6; grass IoU 0.56 MAD 19.3. At the automatic transition (voxel vs mesh): tree 55 m IoU 0.51 MAD 60.6, grass 18 m IoU 0.43 MAD 19.1, rock 120 m IoU 0.988 MAD 0.15; auto vs mesh: tree 55 m IoU 0.983 MAD 1.1, the others identical. Shortfalls: the cluster path is over the LOD path on settle, requests, bytes and GPU memory in all seven views; the stored bytes are 1.8x; voxels of thin parts (branches, grass) do not hold to the eye at the switch distance, and their aggregate coverage reads translucent. Out: engine/out/report/b3b/p2 (summary.json, try3 pictures), engine/out/report/b3b/*.jpg, out/report/b3b/builder/bytes.json.

- 2026-12-16 B3b part 7: frame time on the quiet lane (gpu_quiet.sh printed quiet=yes for all seven holds; tools/run_view.cjs, 1920x1080, time=7.5, 300 frames, store out/store_b3b, cards off on the cluster path; LOD / cluster, medians). Wall ms: deep 32.5 / 40.6, glade 37.9 / 51.5, aerial 50.3 / 52.0, trunk 29.2 / 37.7, floor 37.4 / 45.6, canopy 40.7 / 42.4, stream 41.7 / 52.2. GPU ms: deep 24.6 / 32.0, glade 30.3 / 43.2, aerial 43.1 / 44.2, trunk 21.6 / 29.3, floor 28.8 / 36.9, canopy 30.6 / 30.9, stream 28.8 / 41.1. Settle s (quiet): deep 4.18 / 4.97, glade 3.99 / 5.30, aerial 3.49 / 4.10, trunk 3.91 / 4.69, floor 4.04 / 5.11, canopy 3.83 / 5.99, stream 6.24 / 8.44. Triangles (main pass) deep 15.0 M / 14.1 M. MAD LOD vs cluster 0.001-2.17. Shortfall: the cluster path is slower in every view (+1 to +14 ms GPU); the cut scans every resident cluster each frame (no hierarchy, no occlusion: part 6 not done). Out: engine/out/report/b3b/p7, engine/out/report/b3b/table.json.

# Stage hero (one tree built from parts, from the full source)

- 2026-12-16 hero part 1: the source twigs of fir_tree_01 (Poly Haven glTF, 4k, read only) analysed by tools/hero/analyse_twigs.py (gltf.py reads the .bin through numpy). The twig primitive is modelled needles, not cards: 1,341,483 connected components in the three variants, of which 1,327,896 are needles (6 vertices, 4 triangles each: a bent strip of 3 segments, length p10/p50/p90 62/90/99 mm, width 6.1/7.9/8.7 mm, alpha-shaped: 64 % of the strip's uv quad is opaque at p50) and 13,587 are stem tubes (35-205 triangles, radius about 1-4 mm). The uv use only u <= 0.263 of the twig texture (a bark strip and a needle strip); the card sprigs painted on the rest of the texture are not used by any triangle. Unique twigs: 7 (a run of stem tubes and the needles after them, equal uv arrays); instances: 3,158 (1,716 / 1,024 / 418 in variants a / b / c); every instance is its twig under a rotation, a uniform scale (0.63-1.71) and a translation, with a residual of at most 3e-6 of the twig's size (exact instancing, no clustering to K representatives needed). Twig triangles: 6,719,489 in the source against 11,200 in the 7 unique twigs (600x). Pictures: engine/out/report/hero/p1/twig_{0,1,2}_{wire,tex}.jpg; figures: twigs.json.
- 2026-12-16 hero parts 2 and 3 (offline): format engine-geo/2 (docs/scene.md "Assemblies", src/store/contract.ts: library parts `lib`, `assembly.models[]`, the part-instance file HIN1 and `decodeInstances`, flags 16 "children are part instances" and 32 "error is one voxel edge"; checkGeoIndex reads both formats and decodes each instance file; tests src/store/geo.test.ts +2). Builder tools/hero/export_source.py (source glTF to plain arrays: skeleton parts at full resolution, the 7 unique twigs in their own frame, 3,158 instances as rotation + uniform scale + position) and tools/hero/build.ts (bun, 252 s): skeleton (bark, trunk, dead branches of 3 variants, 263,448 source triangles) through the B3 builder (tools/b3/build.ts packing now `packAsset`, unchanged output); library: each twig once, level 0 = its source triangles, then voxel levels 9.2 / 18.5 / 37.0 mm (error = one voxel edge), 403,172 B for all 7; instance table 16 B an instance (position 3 x 16 bit over the table's box, scale 16-bit log, smallest-three quaternion 32 bit, cell 24 bit + part 8 bit): 32,752 / 19,504 / 8,912 B for variants a / b / c with their cell records; aggregate voxel levels over the placed twigs by crown cells (165 / 97 / 69 cells), 73.9 / 147.9 / 295.7 / 591.4 / 1,182.8 mm, starting above the largest instance root error (53.9 mm), built from the real placed twig geometry (each twig's samples reduced to its 18.5 mm grid, then placed): variant a 92,784 / 19,847 / 4,258 / 796 / 160 voxels, 5.3-5.7 B a voxel (16 B brick with a 64-bit mask + 4 B voxel: rgb565, 12-bit normal, 4-bit coverage), 1,078,540 B for the three variants. Whole asset: 124 pages, 7,909,004 B (fill 97.3 %), with instance files and index 7,985,193 B raw, 6,472,973 gzip, 5,696,529 brotli; the skeleton is 7.03 MB of the cluster bytes (the full-resolution trunks). Scenes: tools/hero/make_scenes.ts writes out/store_hero/hero.scene.json and hero200.scene.json (check_scene: both hold, the index and its instance files included). Not done in this part: the runtime (part 5).
- 2026-12-22 hero part 4 (needle geometry in place of cards): not applicable. Part 1 found that the source twigs are modelled needles, so nothing was built.
- 2026-12-22 hero part 5 (runtime): commits 1186c3e, 0157af4, b1ed25d, 2abf47c, 6847405, c91f178. One compute cut runs over (plant, part instance) pairs: triangle clusters near, twig voxels, then aggregate voxels of a crown cell. Fixes made on measurement: the store's leaf cards no longer draw beside clusters. Coverage uses sample masks per triangle or voxel, not alpha to coverage. A cut-out part names the coarsest texture level that holds its opacity (`cut`). The draw list holds 2,097,152 entries (262,144 overflowed at 9 m: 752,286 were asked, and the crown lost a quarter of its cover). Voxel draws count voxels, not brick slots, and a voxel of a pixel is one triangle. `stats.clusters.listed` and `drawn` show entries asked and held, triangles and voxels.
- 2026-12-22 hero builder changes: twig voxels start at 18.5 mm (9.2 mm voxels were more than the source triangles). Triangle levels under 0.5 mm error are left out (`HERO_FLOOR_MM`, 508,136 B). Pages are stored in the order of `src/store/page-codec.ts` and deflated: 7,262,128 B to 4,776,659 B, undone in 21 ms for all 114 pages (bun). Stored asset: 118 files, 4,853,982 B (inflated 7,339,451 B). Today's bake: 4,161,511 B. B3b pages: 11,223,720 B raw, 7,622,145 B gzip. Source glTF: 478,462,204 B.
- 2026-12-22 hero part 6, one tree (commit c91f178, 1920x1080, quiet=yes, 300 frames, fresh load per row; parts / geo=lod). GPU median ms: 2 m 3.46 / 1.49, 8 m 3.63 / 1.48, 25 m 4.02 / 1.45, 80 m 2.04 / 1.63, 300 m 1.10 / 0.95. Mesh bytes MB: 3.99 / 1.78, 3.99 / 1.78, 3.67 / 0.46, 2.85 / 0.46, 1.70 / 0.46. Requests: 105 / 22, 102 / 19, 103 / 26, 80 / 24, 52 / 22. GPU memory MB: 208.7 / 162.4, 208.7 / 162.4, 222.7 / 176.4, 218.3 / 172.0, 214.8 / 168.5. Pages resident: 83, 83, 75, 54, 28. Triangles and voxels drawn: 427,425 and 0; 1,170,707 and 55,990; 34,441 and 2,009,111; 16,960 and 87,024; 6,815 and 3,979.
- 2026-12-22 hero part 6, 200 trees (same configuration, parts / geo=lod). GPU median ms: in200 40.09 / 2.90, 25 m 39.64 / 2.77, 80 m 24.64 / 2.32, 300 m 3.89 / not run. Voxels drawn: 14.6 M, 15.5 M, 10.1 M, 1.09 M. Mesh MB: 4.12 / 3.21, 4.16 / 3.17, 3.78 / 2.02, 2.35 / not run. Settle 2.7 to 2.8 s / 2.0 to 2.1 s. The cut itself is about 1 ms (tau=500: 2.9 ms in all), and lighting is not the cost (debug=mask: 29.2 against 25.6 to 32.8). The cost is vertex and raster work on voxels of about one pixel, with about 40 layers and no occlusion culling.
- 2026-12-22 hero part 6, crown cover against a supersampled reference of all source triangles (tools/hero/silhouette.py, debug=mask): cover ratio 0.997 at 9 m, 0.998 at 17 m, 0.999 at 25 m, 0.998 at 35 m, 1.045 at 69 m, 1.007 at 80 m, 1.009 at 138 m, 0.904 at 277 m, 0.929 at 300 m, 0.81 at 553 m. Mesh against auto, silhouette IoU per pixel (soft): 0.955, 0.891, 0.869, 0.855, 0.835, 0.829, 0.821, 0.794, 0.788, 0.821. After a 3x3 mean: 0.975, 0.948, 0.940, 0.933, 0.911, 0.918, 0.912, 0.893, 0.910, 0.903. The target of 0.9 per pixel is met at 9 m only. The brute-force mesh at 4 samples reaches 0.917 to 0.692 against the same reference, so the 4-sample noise sets most of that limit.
- 2026-12-22 hero part 6, pictures: tools/hero/sheets.py writes out/report/hero/*.jpg from the captures of tools/hero/shots.cjs. Voxel crowns are brighter than mesh crowns by 8 % at 25 m (83.5 against 77.0 of the reference). MAD of mesh against auto in the crown's frame: 1.6 to 2.2 of 255 at the switch distances. Two loads of one view differ by MAD 0.29 at 8 m, because the random sample numbers use the page slot.
- 2026-12-22 hero regression: views deep and aerial against the B3b captures: cluster path (store_b3b) MAD 0.366 and 0.030, GPU 31.6 and 43.7 ms (32.0 and 44.2 before). LOD path MAD 0.009 and 0.005, 24.9 and 44.0 ms. `bun run check` pass, `bun test src` 162 pass, 0 fail (22 December, 23:05).
- Open: occlusion culling and a compute rasteriser for pixel-size voxels; aggregate levels under 74 mm; voxel brightness; the trunks' share (6.52 of 7.81 MB of cluster bytes); the library takes one material (`part` of a model), and tools/hero/build.ts names the fir's materials.

# Stage fix (CI, the page pool, damaged data)

- 2026-12-23 fix part 1: the engine has its own compiler pin. `engine/package.json` names `typeshade` at c9197b4a, `typescript` 5.6.3 (the compiler imports it) and `typescript7` (npm:typescript@7.0.2, the type check). `tools/env.ts` reads `engine/node_modules/typeshade/src`. The root `package.json` and `bun.lock` are those of 0c5e4cf (pin 6d6a979b). Cause of the red CI since 159d820: the newer compiler refuses seven names in the root's shaders (TS8099), and the root's install compiles them. After you pull this commit, run `bun install --frozen-lockfile` in `engine/`.
  - `programs.json` (ten modules) is byte-identical before and after (sha256 ad54d089). Engine check pass, `bun test src` 162 pass, 0 fail. Fresh `bun install --frozen-lockfile` passes at the root and in `engine/`.
  - Root on this Windows machine: format:check (a checkout with LF line ends), check:prose, check:ste and typecheck pass. The root's vitest: 177 pass, 2 fail (a path with a backslash in test/project.test.ts, a 5 s time limit in test/store.test.ts). CI on Linux decides those two.
- 2026-12-23 fix part 2: the page pool comes to rest. Rule S (`src/resources/manager.ts`) makes the pool a budget of its own: a slot is reserved before the fetch, a page takes the slot of a resident it outranks, and a page with no slot waits with no fetch. `src/resources/slots.ts` chooses the pages when the view wants more than the slots: the largest projected errors first, each with its dependencies. The largest error left out is the threshold the picture stands for. The shaders did not change (`programs.json` is byte-identical).
  - Cause found: the refusal of the full pool put the page back in the queue 250 ms later, for ever. Also found and fixed: a unit the byte budget held back stopped all pages behind it (plain, phone: not settled in 25 s with the first fix), and a view counted as settled while rule E still had units to start (cards, phone: 14 requests after the settle).
  - Requests in 8 s at rest and settle time (from the page's start), view deep, 1920x1080, Chrome 159, RTX 2080, store_b3b, commit 8fa8eab before and 44735a4 after. One run each. Other work shared the machine, so read a settle time to about 2 s.

    | row | slots | pages wanted | requests at rest, before | after | settled, before | after | requests in all, before | after | evictions, after | threshold |
    | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
    | cards, desktop | 512 | 879 | 5,273 | 0 | never (25 s) | 6.1 s | 16,888 | 687 | 0 | 23 |
    | cards, laptop | 256 | 703 | 3,521 | 0 | never (25 s) | 5.9 s | 13,295 | 465 | 28 | 65 |
    | cards, phone | 128 | 442 | 4,215 | 0 | never (25 s) | 11.5 s | 15,216 | 336 | 40 | 211 |
    | plain, desktop | 286 | 138 | 0 | 0 | 8.9 s | 5.9 s | 339 | 339 | 0 | 1 |
    | plain, laptop | 256 | 138 | 0 | 0 | 8.5 s | 6.0 s | 339 | 339 | 0 | 1 |
    | plain, phone | 128 | 138 | 13 | 0 | 14.8 s | 11.9 s | 342 | 316 | 7 | 1.6 |

  - Pool sizes at rest, 0 requests each: forest with cards at 1024, 512, 128, 60 and 42 slots (42 are its roots). Hero tree at 114, 60, 20 and 1 slots (threshold at d25: 1, 2.2, 68, 1535; at tip2: 1, 12, and no bound at 20 and 1, where the eye is inside a sphere that is left out).
  - Growth in steps: not built. The buffer is bound whole, so a step needs a new buffer beside the old one (33.5 + 67.1 MB for a moment on desktop), a copy and new bind groups. `slotCount` gives most of the gain with one line: a scene with fewer pages gets a slot for each. The hero scene takes 7.5 MB in place of 33.5 MB. The forest with cards wants 960 pages at threshold 1, so 1024 slots (67.1 MB, +33.6 MB) hold all of them. That is a decision on the tier's size, not on growth.
  - Open, not of this change: the forest with cards loses parts of trees at 128 slots and more, before and after this change. The camera's cut finds 1,409,019 clusters at 512 slots (before), 1,600,711 at 1024 and 461,701 at 128, and its list holds 262,144 (`src/units/clusters.ts`, `capacity`). The clusters past the list are not drawn. At 60 slots it finds 133,529: the picture has all its trees and is coarser. So a picture of this row at 512 slots judges nothing about the pool.
  - Pictures looked at: the forest without cards at 286, 60 and 31 slots (threshold 1, 6.8, 152) shows no difference at a glance at the first two. The hero tree at 114 and 60 slots differs in the softness of its near twigs. At 20 slots its near crown is partly blocks, at 1 slot it is blocks.
  - Tests: `src/resources/slots.test.ts` (N slots, M > N pages, a moving camera, random orders, every size down to the root).
- 2026-12-23 fix part 3: damaged data is refused. Checksums (XXH32 of each stored file, and of the index itself) in the geometry index, stricter field checks, and a rule for what the engine does with a damaged file (docs/scene.md "Cluster geometry"). An index without checksums is read as before.
  - Refused now by file, field and figure: an instance scale of 1/16 or 16 (an encoder's clamp), a skeleton part in an instance, an instance box that is no box in 0 to 10,000 m, a sphere or an error that is no number or under 0, a parent error under the cluster's own, a triangle index past the cluster's vertices, brick voxels past the page, a dependency cycle, a page record whose figures are no page. The verifier's 17 damaged stores are all refused, without checksums. `store_hero` and `store_b3b` have 0 faults.
  - Single-bit flips, 3,000 in each kind of file with a fixed seed (`tools/flip_check.ts`). With checksums: pages, instance files and index 3,000 of 3,000 refused on both stores. Without: pages 1,222, instance files 513, index 2,036 of 3,000 (store_hero). The same test runs on a store in memory in `src/store/damage.test.ts`.
  - Cost for the 114 hero pages (4,776,659 B): 1.7 ms in V8 (Node 24.14, the median of 21 passes), 17 ms in a first pass, 0.9 ms in Bun. The field checks take 2.9 ms, the inflate 39 ms (Bun). All 1,185 pages of store_b3b (74.0 MB): 27 ms in V8. The index grows from 16,155 to 17,927 B (hero) and from 208,671 to 226,463 B (b3b).
  - In Chrome, files damaged on their way (`tools/damage_check.cjs`): a page or an index damaged once is fetched again and the scene settles. A page damaged always: two fetches, the parent stays, one warning. A root always: an error that names the file. An instance file or the index always: `open()` stops with the file and the figures.
  - `tools/add_checksums.ts` made `store_hero_sum` and `store_b3b_sum` from the two stores, which stay as they were. `tools/b3/build.ts` and `tools/hero/build.ts` write the checksums. A new build of the hero tree from its source gives the pages, instance files and index of `store_hero_sum` byte for byte.
  - `decodeInstances` takes the asset's parts as its third argument, not their count. `scaleEncode` throws for a scale it cannot store.

# Stage vis (visibility buffer, occlusion culling)

- 2026-12-22 vis step 1: compiler pin 49404d93 to c9197b4a (commit 34eae71; change 0194). The WGSL of all nine engine programs is byte-identical. Views deep and aerial (store_b3b, 1920x1080) before and after: MAD 0.132 and 0.000 of 255. Two loads of the old build: 0.137 and 0.000. Engine check pass, `bun test src` 162 pass. The root checks fail alike before and after the move: format:check (75 files), typecheck (seven TS8099 diagnostics, same text), test (27 failed, 81 passed). The newest compiler main (aacee256) was tried and not taken: its `tshc` needs a TypeScript native or wasm binary that the root does not install (TS8081).
- 2026-12-22 vis step 2: the compiler's native `atomic<vec2u>` output is right on this device. shaders/atomicproof.shade.ts makes 4,194,304 `atomicStoreMax` stores of 64-bit keys into 4,099 cells (the high word takes eight values, so the low word decides most stores). 0 mismatches against a CPU reference, through a native pipeline over the pack's WGSL and through the compiler's runtime. 0 GPU errors. NVIDIA Turing (RTX 2080, driver 610.88), Chrome 159.0.8154.112, typeshade c9197b4a, 2026-12-22 23:27 local. Tools: tools/vis/atomic_proof.ts (build) and atomic_proof.cjs (run). No compiler fault found.
- 2026-12-22 vis step 3: what costs the time of 200 trees (store_hero/hero200, 1920x1080, 4 samples, Chrome 159.0.8154.112, commit 23cbe6b, `gpu_quiet: lane empty after 2 s, GPU use 0 %, quiet=yes`, 100 frames, GPU median ms of in200 / d25 / d80):
  - All: 24.93 / 33.63 / 22.73. The LOD path: 2.94 / 2.79 / 2.34.
  - Without the camera's cluster draws (the cut, the shadows and the rest): 4.03 / 3.50 / 3.29. Without the cluster shadows: 29.47 / 34.02 / 22.07, so the shadows cost less than the spread between two runs.
  - Vertex work only (a scissor of 1 x 1): 10.49 / 10.04 / 6.76. So the vertex stage costs about 6.5 ms and the rasteriser with the fragments 14 to 24 ms.
  - One flat colour (debug=mask): 28.23 / 30.63 / 19.39. The light is not the cost. Voxels only: 26.45 / 34.64 / 22.62. The triangles are not the cost.
  - Voxels drawn 14.6 / 15.5 / 10.1 million, visible (an id buffer of 4 samples) 1.09 / 1.03 / 0.75 million: 12 to 15 drawn for each visible one. Mean layers in a sample: 16.6 / 12.0 / 15.4.
  - What an ideal occlusion cull leaves: 38 / 35 / 26 % of the runs of 64 voxels, 72 / 69 / 67 % of the voxel clusters, 69 / 66 / 59 % of the part instances.
  - Each covered pixel shows 3 different voxels in its 4 samples. So a share of the light between the samples of a pixel gains nothing.
  - Decision: the compute raster (step 5) comes before the culling (step 4). The cost is the hardware's fixed work for each triangle of a pixel. An ideal cull leaves 67 % or more of the clusters, so culling alone cannot meet 8 ms.
- 2026-12-22 vis step 5a and 6: the compute raster of the voxels and bricks of about a pixel. shaders/vis.shade.ts writes one 64-bit key a sample (depth above, cluster and voxel below), mesh.shade.ts fsResolve shades each sample once and writes its depth, units/vis.ts owns the buffers. The switch `raster=hw|compute` chooses the path. Compute is the default where the device has `atomic-vec2u-min-max`.
  - Antialiasing: the buffer keeps the 4 samples of today. A voxel's coverage selects its samples with the same random number as the hardware draw, so no quality is traded. The cost is 66 MB at 1920x1080.
  - Picture against the hardware path in one page (same pages, same slots): MAD 1.42 / 1.21 / 0.74 of 255 in in200 / d25 / d80, 0.30 / 0.24 / 0.16 after an 8 x 8 mean, the same mean colour. Two loads of the old build differ by 0.96 and 0.42. Forest views: 0.003 or less.
  - Two frames of a still camera: 95 / 72 / 133 pixels differ (hardware path: 1572 / 1192 / 823).
  - `without=atomicVec2u` (hooks only) does not ask for the feature: the hardware path draws, 0 GPU errors.
- 2026-12-23 vis step 4 (commits 09e71eb, 36d8bea): occlusion culling in two phases. What the last frame saw is drawn first. A depth pyramid (shaders/hzb.shade.ts, src/units/pyramid.ts) is made from that depth. The clusters that the last pyramid hid are tested against the new one, and those that appear are drawn in the same frame. It needs no atomic feature. The switch is `occ=auto|1|0`.
  - Fault found, older than this step: a stored cluster sphere does not hold its cluster. 11,479 of 12,361 finest triangle clusters of store_b3b and 2,142 of 2,232 of the hero reach past it (median 2.9 times the radius). `src/store/cluster-box.ts` makes a box for each cluster when its page loads. The frustum and occlusion tests use the boxes.
  - No hole found: tools/vis/occlusion.cjs compares each frame culled and not culled, for cuts between views and for a walk (0.35 m and 2 degrees a frame). Pixels over 40 of 255, culled / noise of two frames not culled: forest 78 frames 1 / 1, forest with no atomic feature 50 frames 0 / 0, 200 trees 50 frames 0 / 827.
  - Gain: 200 trees 50 to 520 of 100,000 clusters wait, and the test costs 0.35 to 0.5 ms. Forest (hot GPU): glade 35.0 to 32.5 ms, aerial 41.6 to 40.0, stream 39.2 to 38.6, deep 0.6 ms slower. So `auto` tries the test for 12 frames of each 240 and keeps it while over 6 % of the clusters wait (off below 4.8 %).
- 2026-12-23 vis step 5 (commits d6d8806, 36d8bea, 69564a3, d2bc1cf): what the compute path draws and what it does not.
  - Voxels and bricks up to 3 pixels wide go to the compute raster. Wider voxels and all triangles go to the hardware. One resolve lights each visible sample once, only in the 16-pixel tiles that a voxel cluster's box reaches.
  - Deviation, open: small triangles stay on the hardware. A compute raster of their geometry alone (no opacity test, no resolve, 32 bits) adds 2.53 / 1.96 / 1.78 / 0.90 ms in in200 / tip8 / d25 / d80. The complete hardware draw costs 3.44 / 2.70 / 1.95 / 0.86 ms. The opacity test needs three texture reads for each material and takes the rest of the gain.
  - Cut-out opacity: triangles test it in the hardware fragment stage. Voxels carry a coverage that selects samples.
  - One lighting rule. The hero's voxels took a wrapped light with an occlusion of 1, its triangles did not. Voxels now take the triangles' rule, with the mean roughness and occlusion of their material (kernel `mean`). Crown brightness against the mesh at 25 m, front / back: 1.080 / 1.080 before, 0.994 / 1.014 now.
  - Shadow cascades: each has its own cut at a threshold of 1, 4 and 8 texels (before: 1, 4 and 16) and draws on the hardware with no fragment stage. Cost 1.3 / 1.5 / 1.1 / 0.6 ms. Fault found: the cut's test of a small brick left out the threshold, so at 16 texels a brick up to 32 texels wide became one square. That made the boxes. Shadow area against the mesh at 15 / 40 / 80 m: 1.033 / 1.118 / 1.594 before, 1.036 / 1.098 / 1.104 now. The frame is not slower for it (9.52 against 9.82 ms in in200).
  - Split of a frame (quiet, 68 to 80 C, in200 / tip8 / d25 / d80): all 9.52 / 9.05 / 7.96 / 6.03. Triangles 2.8 / 2.2 / 1.7 / 0.7, voxel raster 2.3 / 2.3 / 2.3 / 1.4, shadows 1.3 / 1.5 / 1.1 / 0.6, resolve 1.0 / 0.8 / 0.9 / 0.7. The cut with everything else is 2.8 to 3.2, of which an empty scene is 2.05.
  - Correction to step 3: "The light is not the cost" rested on debug=mask, which did not skip the light. A fragment stage that skips it and 15 varyings in place of 24 gained about 0.6 ms in in200.
  - Tried and dropped. An occlusion test for each run of 64 voxels: 0.8 to 2.8 % of the runs wait, 0.5 ms slower. A bound for any test of single voxels against the buffer (no atomic write at all): 0.65 to 0.87 ms at most. A cull of single triangles: 25 % of the hero's go, it costs what it saves (0.35 to 0.9 ms) and 27 MB. A compute raster of the shadow voxels: 0.2 ms slower.
  - The verifier's perfect visibility keeps 88 % of the clusters and 90 % of the voxels. The bound of step 3 keeps 72 % of the voxel clusters in in200. The two count differently (all clusters against voxel clusters) and lead to the same order. Layers: step 3 counts all layers a sample (mean 16.6), the verifier counts a median of 4.
- 2026-12-23 vis acceptance, commit bb3c507 against 23cbe6b. 1920x1080, 4 samples, RTX 2080, driver 610.88, Chrome 159.0.8154.112, `quiet=yes`, 60 frames, GPU median ms (GPU temperature, clock 1950 to 2010 MHz where the load holds it up).

  | view | target | before | now | now, vtau=1.5 | LOD path |
  | --- | --- | --- | --- | --- | --- |
  | 200 trees in200 | 8 | 24.84 (76 C) | 9.46 (67 C) | 7.04 (63 C) | 3.31 |
  | 200 trees tip8 | 8 | 33.48 (81 C) | 9.09 (71 C) | 7.50 (69 C) | 2.66 |
  | 200 trees d25 | 8 | 22.89 (78 C) | 7.76 (64 C) | 6.78 (66 C) | 2.58 |
  | 200 trees d80 | 8 | 17.85 (81 C) | 5.85 (67 C) | 5.25 (67 C) | 2.33 |
  | one tree tip2 | before | 3.58, 3.43 | 3.57, 3.58 | | 1.78 |
  | one tree tip8 | before | 3.67, 3.65, 3.64, 3.79 | 3.89, 3.90, 3.66, 3.80 | | 1.77 |
  | one tree d25 | before | 4.01, 4.04 | 2.62, 2.60 | | 1.74 |
  | one tree d80 | before | 2.33, 2.10, 2.20, 2.32 | 2.54, 2.36, 2.38, 2.32 | | 1.86 |
  | forest deep | before | 21.30 (73 C) | 21.32 (73 C) | | |
  | forest glade | before | 28.06 (81 C) | 27.78 (79 C) | | |
  | forest aerial | before | 26.86, 26.95, 26.97 | 27.55, 27.53, 27.65 | | |
  | forest stream | before | 24.52 (80 C) | 24.62 (79 C) | | |

  - Hot figure (74 to 82 C): 9.52 / 9.15 / 7.86 / 5.96.
  - Missed: in200 by 1.5 ms and tip8 by 1.1 ms. `vtau=1.5` (a voxel of 1.5 pixels in place of 1) meets the target in all four views. It is a change of a switch distance, so it is an option and not the default.
  - Missed: aerial is 0.6 ms (2.4 %) slower. `raster=hw` gives 27.00 there, so it is the fixed cost of the compute path for 245,000 voxels. One tree d80 is about 0.15 ms slower and tip8 0.1 ms, near the spread of the runs.
  - One tree against the supersampled reference, before / now / vtau=1.5. Cover: s9 0.997 / 0.997 / 0.995, s17 0.998 / 0.998 / 0.998, d25 0.999 / 1.000 / 0.999, s35 0.999 / 1.000 / 1.001, s69 1.045 / 1.043 / 1.008, d80 1.005 / 1.004 / 1.005. MAD in the crown: 9.95 / 9.65 / 10.76, 11.86 / 10.38 / 10.68, 12.38 / 10.44 / 10.63, 11.47 / 9.84 / 9.96, 7.32 / 7.25 / 7.54, 7.80 / 7.76 / 7.64.
  - 200 trees against 23cbe6b: MAD 3.23 / 3.44 / 2.89 / 2.32 (the new light and shadows). Against the hardware path of the same build: 1.81 / 2.23 / 1.65 / 1.79. Two loads of one build differ by 0.7 to 1.0. Forest against 23cbe6b: 0.13 / 0.28 / 0.02 / 0.14.
  - Two frames of a still camera, pixels that differ: 165 / 42 / 81 / 157 (before 1393 / 1254 / 1283 / 719).
  - GPU memory: 200 trees 228.9 to 290.7 MB (296.3 after two views), forest deep 373.3 to 447.3. The visibility buffer is 66 MB. Requests are equal (123 in d25). The compiled programs grow by 87,466 B, 11,226 B with gzip.
  - `without=atomicVec2u`: the hardware path draws, 0 GPU errors, 207.5 MB for 200 trees.
- 2026-12-23 vis, library parts: a library part draws with the material that its `matPart` names, or without it with that of the assembly's part (commit 4dac9ba). Checked with the hero's index and three library parts set to the bark part: they draw opaque in the hardware path and in the compute path, and in the shadow cascades. The fir differs from the build before by the noise of two loads (MAD 0.32 and 0.07). Test: `src/units/library-part.test.ts`.
- 2026-12-23 vis, the found-cluster list (commits 5a50e9e, cc6b9b8, 72f52da, 0c61946): no cluster is dropped any more. View deep, store_b3b, `geocards=1`, 512 page slots.
  - Before: the cut asked for 1,425,013 clusters (glade 4,769,302), the list holds 262,144. The rest was not drawn, and which ones changed from frame to frame: 618,188 pixels of a still picture differed. Now: 0 dropped, 5,094 pixels differ (glade 34,358 before, 11,433 now).
  - Rule: README "Cluster raster". `judge` sees that the lists do not hold the cut, a second pass counts for each of 128 steps of the factor the clusters that it would draw, `pick` takes the smallest that fits in 90 % of the room, and the cut runs again. All of it is in one frame, so a camera cut loses nothing either. The factor stays from frame to frame, so in a view at rest the first cut fits.
  - tools/vis/overflow.cjs: the first frame after a cut to deep, glade, aerial, floor differs from the settled picture in 3.8 / 4.1 / 0.8 / 0.7 % of the pixels (over 40 of 255), its mean by -0.6 / -0.7 / -2.0 / -0.1. 0 dropped in each. After 60 still frames the factors are the same.
  - Factors at rest: deep 12.3 for the voxels and 3.1 for the triangles, glade 17.5 and 4.4.
  - Why the view asks for so many (the store's index and pages, read): a pine draws 1,793 clusters at 5 m and 1,727 at 60 m. 1,621 of its leaf-card clusters have no coarser level but voxels. The first voxel level's error is 0.080 m, four of its edges, so it is drawn from 75 m on. At 80 to 120 m the tree still draws 1,616 to 1,626 clusters, with voxel edges of 0.16 to 0.23 pixels. The cause is in the store. It needs levels between the source cards and the voxels, and an error of one voxel edge as the hero's builder writes. The store was not built again.
  - `vtau=4` gives this store the hero's rule (a voxel edge is a pixel). Its factor is 3.7 in deep, the triangles stay at 1, and near voxels show as blocks at the picture's left edge.
  - Time, quiet, deep / glade with cards: 21.2 / 28.4 ms before with the trees missing, 29.6 / 32.4 ms now (75 and 81 C).
  - Fault made and closed: cc6b9b8 cost 18 ms with 200 trees (9.4 to 27.6 ms), because each thread of the cut read the factor with an atomic load beside the counters. 72f52da reads a copy in a plain buffer (9.55 ms). The indirect dispatches of the check cost 0.7 to 1.3 ms of wall time, so 0c61946 leaves the check out while the view is calm and under half of the room is in use. A step past the room in such a frame is dropped until the next read-back, and `dropped` shows it. None was seen.
- 2026-12-23 vis acceptance again, commit 0c61946 against 23cbe6b, Chrome 159.0.8154.113, quiet, 60 frames. 200 trees in200 / tip8 / d25 / d80: 9.51 / 9.13 / 7.80 / 5.87 ms (65 to 70 C). `vtau=1.5` (commit 72f52da): 7.17 / 7.58 / 6.87 / 5.32 (63 to 68 C). One tree tip2 / tip8 / d25 / d80: 3.45, 3.44 / 3.66, 3.66 / 4.01, 4.03 / 1.98, 2.08 before and 3.80, 3.82 / 3.69, 3.85 / 2.69, 2.86 / 2.55, 2.56 now. So tip2 is 0.37 ms slower and d80 0.5 ms (at 1530 to 1710 MHz, the clock of a GPU with little to do). Forest aerial 26.85 before and 27.48 after (72f52da), stream 24.57 and 24.63, deep 21.35 and 21.36, glade 28.11 and 27.61.
  - The picture did not change: 200 trees against bb3c507 MAD 0.74 / 1.10 / 0.74 / 1.14, the noise of two loads. Still camera: 162 / 44 / 113 / 136 pixels. Culled against not culled: 0 pixels over 40 in 128 frames. The compiled programs grew by 91,819 B since 23cbe6b (12,204 B with gzip).
- 2026-12-23 vtau by device tier (owner's decision): desktop 1, laptop 1.5, phone 1.5 (`TIERS`, src/frame/graph.ts). A `vtau=` switch or `geometry.vtau` wins. Check, view glade 1280x720, store_b3b without cards: `stats.clusters.vtau` 1 / 1.5 / 1.5, and 1 with `tier=phone&vtau=1`. The camera's clusters: 58,079 / 53,189 / 53,189 / 54,708. 0 GPU errors.
- 2026-12-23 vtau 1.5 on desktop too (owner's decision; it replaces the 1 of the line above). All three tiers use 1.5. `vtau=1` gives the old bound. Reason, from an independent check of commit a39a2ac (200 trees, 1920x1080, in200 / tip8 / d25 / d80): 7.10 / 7.53 / 6.82 / 5.29 ms with 1.5 against 9.52 / 9.12 / 7.82 / 5.89 with 1. The target of 8 ms is met in all four views. There is less flicker. No difference shows at 17 and 25 m. At 9 m and 4x zoom the needles are slightly clumpier. Check, view glade 1280x720, store_b3b_sum without cards: `stats.clusters.vtau` 1.5 / 1.5 / 1.5 on the three tiers and 1 with `tier=desktop&vtau=1` (camera's clusters 53,189 and 58,079). 0 GPU errors. `bun test src` 214 pass, 0 fail.

# Stage trees (broad-leaved trees from USD: maple, beech, oak)

Measured on 2026-12-23, RTX 2080, 1920x1080, 4 samples. The page is commit e82afc3 where no other commit is named. The maple's store is built by efd18bb. Sources, stores and pictures are not in git.

- Tools: `tools/hero/trees.json` holds one entry for each tree. `export_usd.py` writes plain arrays from USD, `check_export.py` compares them with the USD, `build.ts` builds, `standins.py` writes flat materials, `make_scenes.ts` writes the scenes, `cover.py` and `tree_bytes.py` measure. Steps: docs/scene.md "Trees from USD".
- Export of 12 trees: triangles equal the source, bounds within 0.19 mm, sampled points within 0.85 mm of USD's own transforms. No transform is mirrored. The scales of the three axes differ by 0.13 % at most, so one scale is stored.
- The fir is byte-identical (118 files by SHA-256) after each change of the builder. Four forest assets too (94 files).
- Leaves: each connected surface is simplified alone, with its outline and area kept. A maple leaf of 570 triangles has 237 / 135 / 69 / 41 / 30 / 26 / 19 at 0.5 / 1 / 2 / 4 / 8 / 16 / 32 mm. A part of 325,428 B at the source has 65,312 B at 2 mm and 9,620 B at 32 mm. The crown's voxels start at 61 mm. Voxels from 30 mm cost 49 % more stored bytes at about the same GPU time (-0.2 to +0.25 ms).
- Cover fit (`cover.ts`): without it the maple's voxels cover 0.88 of the true outline at 69 and 80 m.
- Shelves: all trees of an asset stand on one spot, so a page held clusters of several trunks. `packAsset` takes an optional shelf (one a tree, one a library part). Requests and mesh MB, before / after, page efd18bb:

  | view | maple | beech | oak |
  | --- | --- | --- | --- |
  | one tree tip2 | 109 / 91, 3.71 / 3.01 | 142 / 120, 5.12 / 4.17 | 368 / 229, 14.30 / 8.46 |
  | one tree tip8 | 77 / 63, 2.46 / 1.87 | 127 / 104, 4.52 / 3.54 | 302 / 180, 11.59 / 6.52 |
  | one tree d25 | 65 / 57, 1.56 / 1.21 | 169 / 128, 5.90 / 4.18 | 217 / 145, 7.73 / 4.74 |
  | one tree d80 | 60 / 53, 1.43 / 1.13 | 158 / 119, 5.46 / 3.84 | 173 / 125, 5.99 / 4.01 |
  | 200 trees in200 | 76 / 74, 1.79 / 1.69 | 198 / 192, 6.95 / 6.68 | 286 / 276, 10.42 / 9.99 |
  | 200 trees tip8 | 91 / 74, 2.79 / 2.07 | 192 / 188, 7.07 / 6.89 | 324 / 284, 12.37 / 10.68 |
  | 200 trees d25 | 77 / 77, 1.83 / 1.82 | 206 / 197, 7.30 / 6.90 | 337 / 298, 12.49 / 10.88 |
  | 200 trees d80 | 73 / 73, 1.56 / 1.56 | 193 / 188, 6.66 / 6.43 | 239 / 223, 8.42 / 7.74 |

- Stored bytes (pages deflated, with instance files and index):

  | asset | source files | source triangles drawn, A to D | pages | stored | build |
  | --- | --- | --- | --- | --- | --- |
  | fir (3 trees) | | | 114 | 4,855,754 B | 195 s |
  | maple (4) | 31,250,175 B | 5.90 M, 6.57 M, 0.27 M, 0.06 M | 108 | 4,417,839 B | 338 s |
  | beech (4) | 53,674,393 B | 46.1 M, 52.5 M, 3.8 M, 3.6 M | 295 | 11,878,761 B | 921 s |
  | oak (4) | 443,829,969 B | 14.2 M, 21.6 M, 16.6 M, 3.7 M | 1,327 | 51,733,764 B | 2,375 s |

- Crown cover over a reference of source triangles at 3840x2160 (s9 / s17 / d25 / s35 / s69 / d80, limit 0.02):
  - Maple: 1.005 / 1.003 / 1.000 / 0.999 / 1.011 / 1.007. At efd18bb with `vtau=1`: 1.005 / 1.003 / 1.000 / 0.999 / 1.007 / 1.003. At 300 m, outside the limit's range: 0.87.
  - Oak, efd18bb, `vtau=1`, reference of triangles at 0.5 mm: 0.991 / 0.987 / 0.984 / 0.981 / 1.001 / 0.992.
  - Beech, the same: 0.991 / 0.981 / 0.976 / 0.972 / 1.055 / 1.056. Missed from 25 m on. The triangle levels alone give 0.969 at 69 and 80 m, so its small leaves lose about 3 % of their cover. The voxels are 5.6 % too dense in this direction, on both raster paths, while their mean over the fit's 12 directions is 1.000.
- GPU time, median of 100 frames in ms, `quiet=yes`, in200 / tip8 / d25 / d80 (GPU 52 to 57 C before, 57 to 77 C after a run):

  | 200 trees | e82afc3 (`vtau` 1.5) | efd18bb (`vtau` 1) |
  | --- | --- | --- |
  | maple | 4.37 / 5.20 / 4.37 / 3.65 | 5.07 / 5.85 / 4.94 / 4.42 |
  | 100 firs, 100 maples | 4.54 / 5.35 / 5.39 / 4.40 | 5.10 / 6.29 / 6.27 / 5.01 |
  | fir | 7.00 / 7.46 / 6.92 / 4.93 | 9.92 / 9.96 / 8.52 / 5.95 |
  | oak | 9.42 / 10.63 / 9.70 / 7.17 | 12.60 / 14.07 / 12.37 / 10.97 |
  | beech | 12.28 / 16.53 / 17.75 / 6.40 | 22.02 / 25.21 / 25.89 / 15.67 |

  One maple tip2 / tip8 / d25 / d80: 2.74 / 2.76 / 2.69 / 2.50.
- Requests, mesh MB and GPU MB: one maple tip2 91, 3.01, 263.5, and d80 45, 0.80, 277.0. 200 maples in200 / tip8 / d25 / d80: 74 / 74 / 77 / 73, 1.69 / 2.07 / 1.82 / 1.56, 278 / 264 / 278 / 278. Mixed: 154 / 154 / 161 / 158, 5.00 / 5.38 / 5.12 / 5.06, 305 / 291 / 305 / 305. 0 requests at rest and 0 GPU errors in each. `check_scene` holds.
- Beech and oak, limits: 24 and 44 of 256 parts, 295 and 1,327 pages (512 slots, at most 305 in use). 200 beeches at 25 m ask for 291,170 clusters with `vtau=1`. The list holds 262,144, so the engine made their voxels 1.19 times coarser. They draw 20.6 million voxels, 200 maples 1.4 million.
- Oak, open: 81.4 of its 85.3 MB (inflated) are trunks, 0.6 to 1.0 million triangles each. 37 MB are the finest level alone. A larger `floor_mm` leaves the finest levels out. Computed from the built pages, not built:

  | `floor_mm` | store about | a pixel at 1080 lines from |
  | --- | --- | --- |
  | 0.5 (now) | 51.5 MB | 0.47 m |
  | 1 | 43.3 MB | 0.94 m |
  | 2 | 28.8 MB | 1.87 m |
  | 3 | 20.4 MB | 2.81 m |
  | 4 | 16.5 MB | 3.74 m |

  Other options, on 144 of the pages: brotli 11 in place of deflate -8.4 %. Positions of 0.54 mm, uv of 12 bits and normals of 6 bits together -11.4 %. No stored uv -22 %. No stored normals -19 %.
- `tools/b3/check.ts` on the maple: 0 format errors, 0 overlaps, 0 holes, 0 cracks in 20 cuts. It reports FAIL for two columns. "Swap" counts 164 groups whose open edges change: a leaf's free outline is simplified. "Outside their cell" counts 92 of 1,185 instances: it tests a sphere about each part. Tested by their vertices, 0 instances of the four assets leave their cell.
- The leaves and the bark have flat colours, because the USD files name no texture. They are stand-ins. The median leaf of maple A is 438 cm2 in the source, 1.5 to 2 times as wide as a real one. The wind skeleton of the USD files is not read.
- Seen in the pictures, open: at 80 m the maple's crown is softer than the reference. Shadow edges under the beeches show square voxel steps.

# Stage vis-fix (the error factor, voxels at one depth, 4K)

Configuration: RTX 2080, Chrome headless, 4 samples, `store_b3b_sum` and `store_hero_sum`. "Before" is commit efd18bb, "after" is 321d870. Pixels and factors ran beside other jobs. Frame times ran through `gpu_quiet.sh` (`quiet=yes`), before and after in turns, GPU median.

- 2026-12-23 part 1, the error factor (commits 8181b86, 321d870). Cause: when no step of the factor fitted, `pick` multiplied the kept factor by 2^15.9 in every frame until it was Infinity, and `judge` lowers it by a division only.
  - Rule now: the measure counts from a factor of 1, so its answer is the view's alone and ends at 2^15.9. When no step fits, `pick` takes the smallest one whose cut is as small as the coarsest one's. A still view keeps it. The factor falls by 2 to 10 % a frame under 75 % use. Under 25 % use, or after a view that no factor fits, the measure runs again in the same frame.
  - Reproduced with cards, `geo=mesh`, deep, 9 s of sky, trunk, vtau 1.5 (camera / near / far cascade). Before: Infinity in all three in every view. After: 38,968 / 9,742 / 4,871 in deep, 1 / 1 / 1 at the first read-back in the sky (0.1 s), 17,867 / 60,097 / 30,048 in trunk.
  - `geo=auto`, still camera, 400 frames of deep: one factor and no redo. After a turn from deep to the sky the camera's factor goes from 8.7 to 1 in one frame (before, at vtau 1: 12.3 to 4.2 in 5 s).
  - `geo=auto` does not reach the state in this scene: its coarsest cut asks for 36,427 clusters of 262,144 (glade with cards) and 18,042 of 131,072 for a cascade. A scene with about seven times the plants in one view would reach it.
  - An overflow of the second list now counts in `dropped`, also in frames that skip the check. Tested with a throwaway build (a list of 16,384 entries, no check): 155,269 counted and the warning shown.
  - Open: `geo=mesh` still does not draw 150,000 to 750,000 clusters in deep and trunk. The lists cannot hold them, `dropped` shows it. A cascade whose use stays near 75 % needs up to 2 s to come down.
- 2026-12-23 part 2, voxels at one depth (commit e82afc3). Cause: the low word of a key is a place in `found`, whose order changes in every frame. The high word now holds 23 bits of 1 / w, 8 bits of the voxel's random number, and the phase. The buffer keeps its size. In the hardware draws the same number sets a voxel up to 63 depth steps back.
  - Pixels that differ between two still frames (the largest of five pairs), vtau 1.5, before / after. Compute: 200 trees in200 39 / 45, tip8 45 / 49, d25 55 / 48, d80 50 / 55, forest deep 16 / 19, cards deep 3,190 / 199. Hardware: 6,650 / 297, 4,231 / 204, 3,464 / 206, 3,124 / 213, 54 / 17, 12,395 / 461.
  - So the compute path gains only where voxels lie at one depth (the cards). About 50 pixels change in 200 trees from another cause, not found. Two voxels at one depth still agree in the 8 bits once in 256.
  - Time of parts 1 and 2 alone, vtau 1, in200 / tip8 / d25 / d80: 9.94 / 9.63 / 8.29 / 5.85 before and 9.99 / 9.65 / 8.29 / 5.83 ms after (61 to 75 C).
  - Side effect in the hardware path: 63 steps are 0.25 m at 100 m and 2.3 m at 300 m, so far voxels of one crown change places in depth.
- 2026-12-23 part 3, 4K (commit 7100a9e). The desktop tier draws at most 2560 x 1440 pixels (`TIERS` `maxPixels`), and the browser enlarges the canvas. `pixels=8.3` draws a 4K page whole. A page of 1920x1080 at a pixel ratio of 2 falls under the cap too.
  - Options at 3840x2160, vtau 1.5, commit eab0557 (68 to 78 C). Memory in MB for 200 trees in200 / forest deep; then the difference to the whole 4K picture (MAD of 255) and the mean step between neighbour pixels, in in200:

    | option | memory | ms, in200 | MAD | step |
    | --- | --- | --- | --- | --- |
    | whole, as before | 764 / 921 | 28.9 | | 5.96 |
    | 2 samples in the visibility buffer | 631 / 788 | 26.9 | 2.34 | 6.32 |
    | lists of 1,048,576 clusters | 890 / 1,001 | 29.4 | | |
    | 3200x1800, enlarged | 571 / 728 | 18.3 | 4.38 | 3.65 |
    | 2560x1440, enlarged (chosen) | 413 / 570 | 13.0 | 5.36 | 3.01 |

  - Longer lists push the forest to the ceiling: in glade its images fall from 115 to 52 MB and the view does not settle. WebGPU has no 2-sample targets, so 2 samples save the visibility buffer's half only. Drawing in tiles was not built: it repeats the voxel raster for each tile and saves the same buffer.
  - On a 4K page at 321d870, vtau 1.5: whole / capped, with the temperature. 200 trees in200 24.45 (73 C) / 10.91 ms (68 C), d25 19.52 (76 C) / 9.45 (70 C), 766 / 415 to 427 MB. Forest deep 57.4 (82 C) / 29.5 (74 C), glade 61.1 (82 C) / 36.3 (80 C), 921 to 944 / 570 to 579 MB. Factor 1 in all but the whole glade (2.38). With vtau 1 the whole 200 trees need 1.30 and glade 3.36.
  - Price: the enlarged picture is softer. It keeps 50 to 53 % of the mean step between neighbour pixels of the whole 4K picture.
  - Open: `pixels=8.3` holds 944 MB of 1,024 MB in glade.
- 2026-12-23 acceptance at 321d870 (it holds 9517c4f, which makes the cut faster), vtau 1.5, in200 / tip8 / d25 / d80: 7.02 / 7.45 / 6.83 / 4.88 ms before, 6.41 / 6.79 / 6.31 / 4.55 after (60 to 73 C).
  - One tree's cover against the reference, s9 / s17 / d25 / s35 / s69 / d80 (commit 7100a9e). vtau 1.5: 0.995 / 0.998 / 1.000 / 1.002 / 1.010 / 1.005 before, 0.995 / 0.998 / 1.000 / 1.002 / 1.009 / 1.004 after. vtau 1: the same but s69 1.044 and 1.045, d80 1.005 and 1.008.
  - 0 GPU errors in `raster=compute`, `raster=hw` and `without=atomicVec2u`. `occlusion.cjs` (forest, 50 frames, 7100a9e): 1 pixel over 40 culled, 1 in the noise. `overflow.cjs`: 0 dropped. Engine check pass, `bun test src` 217 pass, 0 fail.

# Stage f1 (one geometry path for all 46 assets)

Configuration: RTX 2080, Chrome headless, 1920x1080, 4 samples, scene forest, desktop tier, `vtau` 1.5 where nothing else is named. The new store is `out/store_f1` (not in git). "LOD" is `geo=lod`: today's mesh ranges and cards.

- 2026-12-23 step 1, where the cost lies (store_b3b with cards, `vtau` 1). Clusters asked for / pages wanted / inflated MB: deep 1,583,930 / 963 / 60.9, glade 5,133,392 / 988 / 62.5, aerial 6,005,172 / 841 / 53.5, stream 3,613,792 / 1,028 / 65.1. In deep, `tools/b3/cost.ts`:

  | asset | plants | clusters | pages | MB inflated |
  | --- | --- | --- | --- | --- |
  | pine_tree_01 | 540 | 580,990 | 204 | 13.07 |
  | pine_sapling_medium | 154 | 155,062 | 184 | 11.71 |
  | fir_tree_01 | 551 | 514,731 | 175 | 11.22 |
  | fir_sapling_medium | 164 | 101,050 | 118 | 7.53 |
  | fir_sapling | 400 | 59,974 | 37 | 2.36 |
  | pine_sapling_small | 471 | 59,199 | 35 | 2.19 |
  | island_tree_01 | 26 | 11,930 | 30 | 1.88 |
  | bark_debris_01 | 128 | 1,979 | 30 | 1.87 |
  | tree_small_02 | 22 | 8,573 | 23 | 1.45 |
  | shrub_sorrel_01 | 268 | 21,936 | 12 | 0.77 |

  Four conifers hold 85 % of the clusters and 71 % of the bytes. The jacaranda is in no tree of deep. It costs 48 pages (2.91 MB) in glade, aerial and stream.
- Step 2, levels between the leaf cards and the far voxels. The full glTF sources of all assets are on disk. Every tree repeats its sprays, so all eleven trees are now built from parts (`tools/b3/forest_trees.json`, `tools/b3/export_parts.py`, `tools/hero/build.ts`).
  - Parts and their placed copies, by variant: pine_tree_01 7 parts, 1,795 / 1,085 / 1,555. fir_tree_01 7, 1,716 / 1,024 / 418. The medium saplings 7 each. Island trees 42 / 25 / 29 parts, 2,452 / 1,512 / 3,129 copies. tree_small_02 4, 2,437. jacaranda_tree 11, 47,393.
  - Deviation, open: fir_sapling and pine_sapling_small have 12 parts each, and some copies are not exact. The parts stand in for them.
  - A leaf's quads go down in pieces (`tools/hero/pieces.ts`). One pine spray: 4,721 source triangles, 4,001 at 1 mm, 1,732 at 4 mm, 911 at 10 mm.
  - Bark had no level between 0 and 80 to 186 mm. This was the main cause of 21 ms in the main pass. The builder's option `better` gives it levels.
  - The error of a voxel level is one edge (record flag 32), as for the fir.
- Step 3, the other plants (`tools/b3/forest.ts`). Voxels start at 7.8 to 31 mm, where they cost half of the triangles. Before, they started at 1.27 to 2.5 m of error. Each level's coverage is fitted to the alpha-tested source.
- Step 3, solid parts. A trunk's or branch's voxel counted as covered whole, so far trunks covered 1.3 to 4.9 times too much. Its coverage is now the share that the surface covers, fitted for each group of voxels to the outline of its source triangles (`PartOpts.share`, `voxelGroup`). The figures are in step 6. The option is off for the hero trees.
- Step 4, the crack in `pine_tree_01` and the 11,479 spheres. Both were wrong readings by the checker. It took a border of triangles beside a voxel group for a crack. It measured a cluster's sphere with vertices of its neighbour in the shared window. `tools/b3/check.ts` now reads both right. One real fault came up later: a leaf polygon reached 1.4 to 1.6 mm out of its group's sphere. `pieceLevels` lets the sphere hold it.
- Step 4, bytes. All pages use the codec of the hero store. The instance tables are stored as byte planes and deflated (-0.415 MB). Texture coordinates are rounded to a quarter of a texel (-0.505 MB). A voxel's normal keeps 4 of its 6 bits a component. A voxel cell belongs to one cluster only (`own_cells`): cells in two or more clusters fell from 6.54 % to 0.37 %.
- Step 4, trial: voxels as a refinement of their parent (pine_tree_01, fir_tree_01, island_tree_01, 52 pages have no parent). Bytes of the voxel part after deflate:

  | way to store | bytes | against the present |
  | --- | --- | --- |
  | present codec | 3,028,887 | |
  | byte planes, no differences | 2,543,736 | -16.0 % |
  | differences to the voxel before | 2,808,021 | -7.3 % |
  | refinement of the parent | 2,550,263 | -15.8 % |

  The parent halves the occupancy (207 to 103 KB for pine and fir). Colours, normals and coverages as differences to the parent are no smaller than plain byte planes. So prediction gains nothing over the planes, and a page would need its parent to decode. The trial is dropped. The coarse levels are 21 % of the voxels, so no scheme that only drops duplicates saves more than that share. The decode time of a refinement was not measured, because no decoder was written. The present decode of all pages takes 0.29 to 0.31 s in bun, 0.64 ms a page.
- Step 5, requests. A page's place in the store follows its reach: the largest parent error in it. Runs of 256 KB are one file. Root pages are in runs of 1 MB. Requests / MB summed over the seven views, simulated from the pages that each view wants: level order at 256 KB 524 / 102.8, reach order at 128 KB 836 / 92.0, at 256 KB 440 / 97.7 (chosen), at 512 KB 269 / 104.7, at 1 MB 198 / 115.6.
  - The first images of all materials are one file (index field `first`). A view saves 43 to 47 requests and 3.4 MB, because the base file of an asset also holds its mesh ranges and cards.
  - Trial: groups sorted by variant (`shelf`) on the four conifers. Deep 14.05 against 14.11 MB of pages, 442 against 440 requests. No gain, dropped. In a forest all variants show.
- Step 6, the new store. All 46 assets, 757 pages. Commit 643dae6 built it. Bytes stored: pages 24,774,331, instance tables 723,817, together 25,498,148. Today's mesh ranges and cards: 25,918,702 (13,435,092 and 12,483,610). The file of first images adds 474,996 B, a copy of images that the store holds. The index is 180,506 B inflated.
  - `tools/b3/check.ts`: 46 of 46 assets pass (without the likeness and negative tests, which ran on the pack of 12:03: 46 of 46). `tools/flip_check.ts`: 3,000 of 3,000 flips refused in the pages, the tables and the index. Checksums 12.2 ms, page rules 21.1 ms. The hero fir, built again with these tools, has the same index and pages, byte for byte.
  - Cover of trunks and branches against their finest triangles, on whole cuts at each error from the first voxels on, lowest and highest:

    | asset | before `share` | after |
    | --- | --- | --- |
    | pine_tree_01 | 1.02 to 4.85 | 0.82 to 1.07 |
    | fir_tree_01 | 0.91 to 3.90 | 0.76 to 1.08 |
    | tree_small_02 | 1.02 to 3.61 | 0.79 to 1.15 |
    | island_tree_03 | 1.12 to 3.31 | 0.74 to 1.06 |
    | island_tree_02 | 1.30 to 2.75 | 1.00 to 1.22 |
    | island_tree_01 | 1.33 to 2.26 | 1.00 to 1.08 |
    | bark_debris_01 | 1.72 to 4.12 | 0.99 to 1.34 |
    | boulder_01 | 1.65 to 2.20 | 0.98 to 1.03 |
    | jacaranda_tree | 0.44 to 2.73 | 0.05 to 1.24 |

  - Open: the thin branches of the jacaranda (part 1) cover 0.05 between errors of 306 and 763 mm. A group collapses to 15 triangles there, because the error is a distance and does not see lost area. The fault is older than this stage. A rule on the lost area is the likely remedy. It was not built.
- Step 6, still views, LOD / clusters. The cluster path drops 0 clusters and asks for nothing at rest in each view. The factor of the bound is 1.00, but 1.09 for the camera in stream and for the near cascade in trunk.

  | view | requests | MB | GPU MB |
  | --- | --- | --- | --- |
  | deep | 208 / 204 | 35.5 / 39.6 | 326 / 453 |
  | glade | 202 / 203 | 31.5 / 40.1 | 319 / 455 |
  | aerial | 113 / 113 | 17.5 / 26.6 | 274 / 423 |
  | trunk | 210 / 207 | 34.7 / 40.2 | 323 / 450 |
  | floor | 210 / 207 | 35.5 / 40.4 | 326 / 453 |
  | canopy | 131 / 112 | 22.9 / 21.7 | 256 / 383 |
  | stream | 224 / 221 | 37.6 / 41.6 | 332 / 459 |

  - Missed: bytes in six of seven views. Deep fetches 17.9 MB of packs, where the LOD path takes 10.6 MB of ranges and cards. About a fifth of a view's pack bytes are pages that the view does not want. The rest is detail: the crowns here are the real sprays, the LOD path draws merged cards.
  - With `vtau` 1 the factors are 1.54 in deep, 1.54 in glade and 1.30 in aerial. So the target of 1.0 at `vtau` 1 is missed there.
- Step 6, GPU median ms on the quiet lane, 81 to 85 C at the end of each view. Deep in turns: LOD 18.03, clusters 42.21, LOD 20.46, clusters 39.54 (pack of 13:06, before the jacaranda's rebuild. Deep holds none). The others on the final pack:

  | view | LOD | clusters |
  | --- | --- | --- |
  | deep | 18.0 to 20.5 | 39.5 to 42.2 |
  | glade, fresh page | 18.2, 22.3 | 26.3, 26.3 |
  | glade, after deep in the same page | 31.9 to 32.4 | 25.2 to 26.2 |
  | aerial | 40.0 | 15.4 |
  | trunk | 21.9 | 42.1 |
  | floor | 29.3 | 34.6 |
  | canopy | 32.2 | 59.2 |
  | stream | 31.5 | 35.5 |

  - So the clusters win in aerial (2.6 times faster) and miss in the other six views. The LOD path's glade gets slower by 10 to 14 ms after deep. Cause not looked for. Aerial to stream were drawn one after the other in one page, once for each path.
  - Cause in deep: 78.5 million voxels are drawn for 2.1 million pixels of 4 samples. Porous crowns lie behind each other, and the occlusion test holds back too few clusters to pay (`occ=1`: 12 %, -1.4 ms, measured before this store). In glade after deep it holds back 76,000 of 250,000. On a fresh page `occ=auto` leaves it off there. Deep by pass, at 53 to 65 C on an earlier pack: voxels 10.1, main 9.9, shadows 8.7 of 31.8 ms.
  - The cut of a shadow cascade now stops at errors of 1 and 2 texels, as the LOD path's does. That took the far cascade from 3.68 to 1.60 ms.
- Step 6, a moving camera, 30 s, desktop tier. LOD and clusters, 512 slots of pages; then clusters with `geoslots=768`:

  | move | LOD | 512 slots | 768 slots |
  | --- | --- | --- | --- |
  | sway, 20 s: requests | 1 | 1 | 1 |
  | 3.2 m/s: requests, MB | 113, 12.5 | 57, 5.7 | 53, 5.6 |
  | 3.2 m/s: files fetched twice or more, pages evicted | 0, 0 | 3, 151 | 0, 0 |
  | 16 m/s: requests, MB | 152, 14.5 | 123, 10.2 | 88, 9.2 |
  | 16 m/s: files fetched twice or more, pages evicted | 0, 0 | 7, 916 | 0, 0 |

  - store_b3b at the same moves: 1,658 and 4,645 page fetches, 132 and 322 MB, 50 requests in a sway.
  - The pool of 512 slots is the cause of the repeats: a view wants up to 486 pages. 768 slots cost 16.8 MB of GPU memory more. `PAGE_SLOTS` is unchanged, for the owner to decide.
  - Laptop (256 slots, pack of 12:03): 44 requests, 4.4 MB, 3 repeats at 3.2 m/s, and 76, 6.7 MB, 1 at 16 m/s. Phone (128 slots, the same pack): 216 requests, 36.1 MB, 86 repeats, and 844, 96.4 MB, 166. With 256 slots the phone still repeats 203 files at 16 m/s. The LOD path on the phone tier: 113, 12.5 MB, 0, and 154, 15.3 MB, 2. So the cluster path misses on the phone. Cause not found.
- Step 6, a camera cut from glade to deep. The first frame at 243 to 287 ms (0.5 to 1.0 MB) shows whole trees and no cubes, but the small ground plants and a rock are missing. The picture reaches its final state, up to the wind and the exposure, after 435 to 612 ms and 2.1 to 2.6 MB. The LOD path: 499 ms and 5.8 MB.
- Step 6, picture. Cover against the mesh drawn at 16 times the pixels, at the distances just past each switch: tree 1.02 / 1.04 / 1.08 / 1.08 (before `share` 1.02 / 1.04 / 1.12 / 1.16), grass 1.06 / 1.07 / 1.07, fern 1.06 / 1.09, shrub 1.19 / 1.30 / 1.55, rock 1.23 (before 1.74).
  - The reference of thin leaves is itself too small: its alpha test loses cover in the smaller texture levels. Against 256 times the pixels, in the middle of the view: grass 1.01 / 1.05 / 1.03, fern 1.05 / 1.04, shrub 1.14 / 1.17 / 1.15.
  - The target of 0.97 to 1.03 is met at the first switch of the tree only, and for grass at two of three distances against the finer reference. Cause of the shrub's surplus not found: its levels are fitted to 1.00 to 1.02 offline.
  - Mean colour of the pixels that the plant covers whole, mesh / automatic: pine at 30 m 54, 57, 56 / 61, 63, 56, at 79 m 85, 92, 95 / 98, 104, 103. Grass 71, 76, 68 / 80, 85, 69. Rock 150, 157, 162 / 151, 157, 162. So far crowns are no longer grey, but 8 to 13 levels brighter than the mesh.
- Step 7: the cluster path stays behind `geocards=1` and is not the default. It wins on stored bytes, on requests in five of seven views (aerial is equal, glade asks for one more), on bytes while the camera moves, and on time in aerial. It loses on bytes of a still view, on time in the other six views, on GPU memory and on the phone tier.

# Stage tree-fix (faults that an independent check of the trees found)

Configuration: RTX 2080, Chrome headless, 1920x1080, 4 samples. "Base" is commit 6ebb0dd with the stores store_maple, store_beech and store_oak.

- 2026-12-23 fault 5, the count of what the lists drop. `openRuns` keeps half as many runs of part instances as `found` keeps clusters. A run past that room was one unknown, not a number of clusters. Now its clusters are counted by the rule of the cut (`tally`), into a counter of their own and into the steps of the measure. `sort` writes the count of the last cut.
  - hero200, view in200, `geo=mesh&tau=1000000`, 8,192 clusters of room. The cut asks for 2,247,753 clusters. Before: 740,267 reported as dropped. Now: 2,239,561, which is 2,247,753 less 8,192.
  - The same with 65,536 and 2,097,152 of room: 2,182,217 and 150,601, as before. maple200 with 1,024 to 1,048,576: 0 dropped, the factor of the bound 32 to 1.
  - At the shipped room no run is past it, so the frame does the work of before. Lowest of three in ms, base and new: beech200 11.04 and 11.19 (in200), 11.23 and 11.30 (d25). maple200 3.78 and 3.80, 3.86 and 3.88.
- 2026-12-23 fault 1, the triangles of the beech. Commit "Trees: levels down to one triangle a leaf and three sides a branch".
  - Leaves (`tools/hero/coarse.ts`): after the levels of the edge collapse come four, two and one triangles. Before, the coarsest leaf kept about 19. A search places the corners, and the mean cover over 16 directions stays that of the source. The corners take the uv of the nearest vertex of the source leaf.
  - Branch tubes of the library: a prism of three sides, and one open sheet where a tube is narrower than half of the level's error.
  - The skeleton (`tools/hero/skeleton.ts`): the builder of the forest assets keeps the borders of its groups, so a thin tube never lost its last triangles. The large beech kept 309 clusters at an error of 32 mm and 245 at 64 mm. Now each tube is simplified alone, and a group is a box of space: 52 and 34 clusters.
  - hero200, camera cut, base 9b5271c with the old pages and the images, then this stage:

    | view | clusters | triangles | voxels |
    | --- | --- | --- | --- |
    | d25 | 124,535 to 44,465 | 8.93 M to 1.17 M | 6.78 M, 6.78 M |
    | in200 | 117,629 to 40,544 | 8.53 M to 1.00 M | 6.16 M, 6.16 M |
    | tip8 | 122,915 to 35,870 | 9.75 M to 1.24 M | 4.41 M, 4.41 M |
    | d80 | 47,284 to 33,252 | 1.21 M to 0.24 M | 7.44 M, 7.44 M |

  - GPU ms, base 3c0b0bf with the old pages and the images, then this stage. Medians of three (beech) and four (maple) runs in turn, each from 70 C, quiet lane:

    | view | beech | maple |
    | --- | --- | --- |
    | d25 | 10.13 to 6.25 | 3.61 to 3.52 |
    | in200 | 9.45 to 6.16 | 3.40 to 3.30 |
    | tip8 | 9.64 to 5.60 | 3.57 to 3.60 |
    | d80 | 4.93 to 4.45 | 3.05 to 2.99 |

  - The two directions on the beech, same build and place (bytes are pages, tables and index). Library voxels start at 26 mm, in two levels:

    | store | d25 | in200 | tip8 | d80 | clusters d25 | triangles d25 | bytes |
    | --- | --- | --- | --- | --- | --- | --- | --- |
    | neither | 10.30 | 9.68 | 9.96 | 4.45 | 114,990 | 8.21 M | 11,458,215 |
    | coarse triangles | 6.25 | 6.16 | 5.60 | 4.45 | 44,465 | 1.17 M | 11,234,780 |
    | library voxels | 7.14 | 6.50 | 6.90 | 4.99 | 72,142 | 0.82 M | 9,635,922 |
    | both | 7.39 | 6.52 | 6.36 | 4.87 | 69,007 | 0.73 M | 9,409,050 |

  - The coarse triangles alone are kept. Library voxels save 1.8 MB, but every view is slower. Their cover is off too: 1.12 at 25 m from the side and 0.91 at 35 m from 40 degrees. The likely cause: the cover of a library part is fitted alone, not in the crown.
  - `tools/hero/pieces.ts`: the queue of the collapses is in plain arrays. With an object for each entry the oak's trunk (966,000 triangles) took more than 6 GB. The levels are the same for all 115 tubes of two maple skeletons, triangle by triangle. The Rust converter later gave the same pages for the whole beech and the whole maple (stage convert-rust).
- 2026-12-23 fault 2, a cover that depends on the direction. Commit "Voxels: a cover for each axis of a cluster".
  - Each voxel cluster holds a factor for each axis of its grid, in the three free bytes of word 14 of its record. The page keeps its size. The factors come from how the leaves of the cluster lie. One correction for each axis of a whole level is fitted to the true cover from 12 directions (0, 20, 40 and 60 degrees).
  - The factor of a direction is `(h^p + (fy |vy|)^p)^(1/p)`. A sum of squares alone (p = 2) is 6 % too low between the axes for leaves that all lie level.
  - The eye's direction is taken once for a cluster, in `setup` of `shaders/vis.shade.ts`. The shadow map takes the sun's. Code 0 means no factor, so the pages of the fir and of the forest assets draw as before.
  - Offline, at four elevations that the fit did not see (8, 30, 50 and 75 degrees), the levels of the large trees are within 0.01.
  - Cover against all source triangles, 6 azimuths, 9, 17, 25, 35, 69 and 80 m. The range over the distances, before and after:

    | tree | 8 degrees | 40 degrees |
    | --- | --- | --- |
    | beech, large (a) | 0.977 to 1.071, now 0.994 to 0.998 | 0.925 to 0.997, now 0.993 to 0.999 |
    | beech b | now 0.991 to 1.000 | now 0.990 to 0.999 |
    | beech c | now 0.987 to 1.000 | now 0.989 to 0.997 |
    | beech, small (d) | now 0.981 to 0.995 | now 0.993 to 1.000 |
    | maple, large (a) | to 1.031, now 0.995 to 1.002 | now 0.993 to 1.001 |
    | maple b | now 0.986 to 1.001 | now 0.991 to 1.001 |
    | maple c | now 0.978 to 0.995 | now 0.964 to 0.999 |
    | maple, small (d) | now 0.946 to 1.013 | now 0.930 to 0.998 |

    The two smallest maples and beeches were 11 to 19 % too dense from the side and 9 to 20 % too thin from above.
  - Open: the smallest trees far away. The random numbers depend on the place of a cluster in memory, so each cover has a draw in it. Over three seeds and the repeated runs the small beech (d, 700 to 1,000 pixels at 69 and 80 m) gives 0.968 to 0.995 from the side. The small maple (d, 64 pixels at 80 m from the side, 95 from 40 degrees) gives 0.930 to 0.978 from 40 degrees and 0.946 to 0.986 from the side at 80 m. The maple c (366 pixels) gives 0.964 to 1.004. The means are under 1, so there is a small loss as well as the draw.
  - A sequence of low discrepancy in place of the random number took the noise away, and gave 2 to 2.7 % too much, because voxels behind each other then no longer cover independently. It is not used.
- 2026-12-23 fault 3, the places of the branches. Commit "Trees: a branch keeps its point of attachment".
  - The rotation has 10 bits a component, and the frame of a part lies up to 16 m from the part. A turn of 2 mrad then moved a branch 30 mm. Now the builder works the position out from the stored rotation and scale, so that the point where the branch leaves the trunk lands exactly. The table keeps its size.
  - Error at that point, the largest median and the largest error over the four models: maple 10.1 and 23.1 mm, now 0.12 and 0.20 mm. Beech 17.5 and 51.9 mm, now 0.20 and 0.34 mm. The farthest vertex of a branch is off by 6.6 mm at most, from the turn alone.
  - The fir has the same fault, 3.3 mm at most. Its store is not built again.
- 2026-12-24 fault 4, the size of the oak. Commit "Oak: the finest trunk level at 2 mm". In `tools/hero/trees.json` the trunks have `floor_mm` 2 and `skeleton_stretch` 2. The library keeps its floor of 0.5 mm.
  - Pages, instances and index: 51,733,764 bytes, now 7,619,665. Pages: 1,327, now 203. It is under the estimate of 28.8 MB because each tube is now simplified whole.
  - The Rust converter built the store (`convert`, commit b5dee14): 382 s and 1.48 GB at most, with the library from the cache. The TypeScript converter did not finish a whole build of the oak with this file: the free memory of the machine ran out. A store was packed from parts that were built apart, with a different rule for tubes of more than 300,000 triangles. That rule is not taken. All its clusters without such a tube are the same as those of the Rust store: the library, the crowns and the skeletons b and c.
  - Stretch of the bark's uv by area, median, 90th and 99th percentile: source 1.13, 1.53 and 3.02. Old store 1.15, 1.55 and 3.27. Now 1.16, 1.62 and 2.91. Without `skeleton_stretch` the 99th percentile was 12.64.
  - Pictures of the trunk at 1 m, of a fork and of the middle of the trunk, and of the tree at 25 and 80 m: no loss is seen. Energy of the detail at 1, 2, 4 and 8 pixels, new over old: 0.98, 0.94, 0.92 and 0.94 at 1 m. The fork has 0.90, 0.93, 1.01 and 1.00. The middle of the trunk has 0.94, 0.89, 0.99 and 1.03. So up to 11 % of the finest relief is gone.
  - 200 oaks, GPU ms, medians of interleaved runs, old store and new store: d25 7.59 and 4.59, in200 7.26 and 4.30, tip8 8.13 and 4.62, d80 5.23 and 3.58. At d25 the clusters go from 105,683 to 35,410 and the triangles from 2.90 M to 0.89 M.
  - Error at the attachment of a branch (fault 3), the largest median and the largest error: 13.7 and 40.5 mm, now 0.20 and 0.34 mm.
  - Cover against the source (fault 2), 6 azimuths, the means at 9, 17, 25, 35, 69 and 80 m. Large oak (a): 0.988 to 1.000 at 8 degrees, 0.992 to 1.000 at 40. Small oak (d): 0.991 to 1.003 and 0.996 to 1.005. Oaks b and c, on the store packed from parts, whose clusters are the same: 0.991 to 1.001. One azimuth alone goes down to 0.965 and up to 1.020 for the small oak at 69 and 80 m.
- 2026-12-23 fault 6, the shadows. Commit "Shadows: a smooth read near the eye and an even one on far slopes".
  - Dots on far slopes: a pixel of a slope seen from low spans many texels of the map, and four reads in its middle miss most of them. The ground now takes eight reads over what the pixel spans, where that is more than 1.4 texels.
  - Steps on near trunks: a texel of the near map is 20 mm, 9 pixels at 2 m, and four fixed reads show it as a square. Now the four reads go through a cubic B-spline. The coarse leaf levels of fault 1 also take the place of voxels in the shadow cut.
  - Neither the voxels nor the bias cause them. With triangles alone in the maps (`geo=mesh`, where the lists drop clusters) and with five times the bias, the dots and the squares stay.
  - Cost: 0.36 ms at most on 200 beeches. In the forest scene it was 0.5 ms, so only a material with a look asks for the smooth read, and the forest pays about 0.1 ms.
  - The forest scene, base 9b5271c and now, GPU ms: trunk 19.53 and 19.66, aerial 12.90 and 12.95, glade 17.75 and 17.83, deep 23.73 and 25.61 (its lowest of four runs: 23.04 and 23.44). A picture of the forest differs from the base by 5.3 of 255 in the mean, and two pictures of the base differ by 6.1: the order in which the pages arrive sets the random numbers.
- Checks on store_beech_g, store_maple_g and store_oak_r2: `tools/b3/check.ts` 0 format errors, 0 overlaps, 0 holes and 0 cracks in 20 cuts. `tools/flip_check.ts`: 3,000 of 3,000 (beech and oak) and 1,500 of 1,500 (maple) flips refused in the pages, the tables and the index. `tools/damage_check.cjs` on the beech and the oak: a damaged page is left out, and a damaged root, table or index stops the open. 0 GPU errors with `raster=compute`, `raster=hw` and `without=atomicVec2u`. 0 requests at rest, 0 dropped.
- `bun test src` on 2026-12-24, on this machine beside other jobs: no failure in 3 of 5 runs (239 pass). `src/resources/scale.test.ts` failed in one run on its limit of time (3.15 ms, the limit is 3 ms). One failure was not identified. The root `bun run check` fails on Windows: `test/project.test.ts` expects `systems/notes.md` and gets `systems\notes.md`. No file of this stage is in either test.
- The covers, the pictures, the cost of the shadows and the forest times are from the base 9b5271c. On 3c0b0bf the cover of the large beech was taken again (3 azimuths, all distances): 0.993 to 1.000. The forest times were not.
- On 8e7cea5 the beech was timed again, old store and new store, GPU ms: d25 10.63 and 6.57, in200 9.87 and 6.27, tip8 10.96 and 6.18, d80 5.08 and 5.04. At d80 the runs of the new store spread from 4.50 to 5.54.
- Not recorded before: stage f1 above holds the shadow cut (step 6) and the store format (steps 4 to 6) of commit 1899366, but does not name the commit.

# Stage tex-trees (bark and leaf images of beech, oak and maple)

Configuration: RTX 2080, Chrome headless, 1920x1080, 4 samples. "Base" is commit 09ed54b with the flat stand-ins. The pages are those of store_beech, store_oak and store_maple. All figures are of 2026-12-23.

- The sources, proved from the data. The normal is in R and G everywhere. Oak and beech bark: B is the occlusion, A the height. Maple bark: B is the normal's z, A the occlusion, and there is no height. Leaves: B is the translucency.
- The uv fit. Share of the leaf area with an alpha over 0.5: beech 0.9985, maple 0.9694. The oak's alpha is constant, so its check is the overlay: each outline lies on its leaf. The leaf alpha is not stored.
- Stored bytes, all images of a tree: beech 988,460, oak 1,176,906, maple 928,910. The aim was 1.5 MB for each.
- The format, at 0.5 m against the 4096 source. F is the mean FLIP, the angle is of the normal. Bytes of the oak's bark, then F of the oak and the beech:

  | form of the bark | oak KB | F oak | F beech | angle oak |
  | --- | --- | --- | --- | --- |
  | WebP 4096, quality 82 | 13,320 | 0.063 | 0.079 | 1.7 |
  | AVIF 4096, quality 50 | 5,208 | 0.090 | 0.102 | 3.5 |
  | AVIF 4096, quality 35 | 2,436 | 0.123 | 0.133 | 5.5 |
  | ETC1S 2048, level 255 | 2,264 | 0.149 | 0.146 | 7.3 |
  | AVIF 2048, quality 50 | 1,379 | 0.150 | 0.157 | 7.5 |
  | AVIF 2048, quality 35 | 672 | 0.190 | 0.188 | 9.6 |
  | AVIF 1024, quality 50 | 393 | 0.233 | 0.214 | 12.6 |

  - UASTC with rate-distortion and zstd takes 5,581 to 6,953 KB for the beech at 2048, F 0.095 to 0.120. ETC1S on the maple and UASTC on the oak did not run.
  - Chosen: AVIF 2048 and a detail tile of 29 to 34 KB. The tile brings the energy of the fine detail at 0.3 to 1 m from 0.33 to 0.60 of the source to 0.91 to 0.96. F gets worse by 0.03 to 0.04, because the detail is of the same kind and not in the same place.
  - Leaves: 2048 at a low quality beats 1024 at equal bytes. F 0.026 to 0.042 at 229 to 287 KB.
- Decode in Chrome, one image: 45 to 73 ms for a colour of 2048, 99 to 179 ms for its planes. All eight of a tree at once: 118 to 129 ms.
- Requests and bytes of the tree's own images. The stand-ins took 6 requests and 492 B:

  | view | beech | oak | maple |
  | --- | --- | --- | --- |
  | 2 m | 6, 932,768 | 8, 1,120,328 | 6, 869,207 |
  | 8 m | 6, 691,371 | 3, 77,918 | 3, 50,897 |
  | 25 m | 1, 15,507 | 1, 21,340 | 1, 16,596 |
  | 80 m | 1, 15,507 | 1, 21,340 | 1, 16,596 |
  | in 200 trees | 6, 932,768 | 6, 1,096,611 | 8, 903,508 |

  - The beech at 8 m asks for the full bark, because a branch hangs over the camera.
  - 0 requests at rest in every view.
- GPU ms, medians of 200 frames, the builds in turn, quiet lane. Base with flat colours, this build with flat colours, this build with images: beech200 in200 11.05 and 11.15, 11.14 and 11.15, 11.10 and 11.08 (82 C). oak200 8.78 and 8.79, 8.81 and 8.82, 8.72 and 8.73. hero200 (fir) 6.27 and 6.27, 6.27 and 6.28. At 0.5 m of the leaves, before the entry of its own: beech 3.34 and 3.04, maple 2.68 and 2.42.
  - A first form had the look in the entry of every material. It cost the others 0.1 ms (fir) to 0.33 ms (flat beech). So a look has its own entry, `fsClusterLook`.
  - The leaves are opaque now, not cut out. That pays for the images.
- GPU memory: 14 MB for each full pair, 1.5 MB for a tile, so 29.4 MB for a tree at 2 m. The peak while an image loads is 412 to 427 MB, 90 to 98 MB over the stand-ins'.
- Voxels: the mean albedo of the pixels of the crown at 80 m, triangles and voxels forced: beech 114, 125, 102 and 118, 121, 99. Oak 121, 128, 107 and 118, 120, 102. Maple 88, 99, 70 and 91, 95, 72. No page was built again.
- Checks: 0 errors with `raster=compute`, `raster=hw`, `without=atomicVec2u`, on the laptop and the phone tier. A flipped bit in a colour image and in a tile: the file is refused by its checksum, and the coarse step stays. In the first file: the engine stops with the file's name. Forest scene, deep and trunk: equal to the base in each pixel. Fir at 25 m: 0.15 of 255 from the base, and the base differs from itself by 0.15.
- The material values. The first form was a plain reading. The formulas are now those of the source's own material graphs, read in Unreal 5.8:
  - The controls are saturation, factor and power, and the tint is an overlay. The mean colours moved little, but the beech's bark got darker: (131, 128, 109) before, (122, 119, 101) now.
  - The roughness comes from the red channel and the occlusion. Wanted mean, spread, and error of the fit: beech bark 0.94, 0.07, 0.02. Oak bark 0.86, 0.13, 0.07. Maple bark 0.77, 0.09, 0.09. Beech leaves 0.53, 0.07, 0.03. Oak leaves 0.49, 0.09, 0.02. Maple leaves 0.65, 0.16, 0.06. So on the maple's bark the fit is no better than one constant.
  - The transmission is the leaf's colour times the B channel, with its own controls and tint.
  - The season and the health of a leaf do nothing at the source's default values.
  - Known differences. The source varies the oak's leaf colour with a noise that we have not read, so we take half of it everywhere. The maple's back of the leaf has a tint of about 5 percent in the source, and we leave it out.
- Open:
  - The sunlit leaves are still darker than the reference at `in200` and `d25`. See the stage leaf-light.
  - The oak's trunk shows stretched texels on the walls of its relief. The source's uv is stretched there: 1.29 in the median, 4.34 at the 99th percentile.
  - The voxels are still shaded once a sample (`fsResolve`). They fetch no image of the material, so the images do not add to it.

# Stage leaf-light (the light of a thin leaf, against a path tracer)
Configuration: RTX 2080, Chrome headless, 1920x1080, 4 samples, 200 beeches. The colours of the base are those of commit 9b5271c with the images of stage tex-trees. The times of the base are those of commit 30f19e4. The reference is the source's own materials in a path tracer, with the same camera, sun and sky, no fog and no tone curve. Date 2026-12-23.

- Why the crowns were dark and grey-green from 25 m. There are four causes. The first two are corrected.
  - Dark: the light of the leaf. A flat stand-in with a known colour gives the reference's sunlit leaf to 7 percent in red and green, with the lobe below. The colour of the textured leaf fits the reference too: green less blue is 0.065 in the store and 0.070 in the reference. So the light that passes through and the highlight were too weak.
  - Olive: the wood. A twig in the crown got the whole sky, as if it stood alone. That is 0.009 of the 0.0115 blue in a crown at 40 m, where the reference has 0.006 in all.
  - Grey: the fog of the test scene (0.006). The mean saturation of the crown is 0.63 at 25 m without it and 0.18 with it. At 80 m it is 0.52 and 0.07.
  - Dark on the screen: the lower end of the tone curve (`tonemap`, `toe` 0.03 in the open). It shows the reference's own crown at 25 m, (44, 47, 19) in sRGB, as (30, 33, 13). With 0.09, the value for the shade, it is (40, 42, 19). The curve is that of every scene, so this stage did not change it.
- What the light of a leaf is now (`look.leaf`, `lightOf`). A material without the field keeps its light.
  - Sun through the leaf: the leaf's transmission times the cosine. The reference shows 0.072, 0.053 and 0.040 at a cosine of 0.95, 0.65 and 0.45, for three ways of the sun. Its transmission is 0.076. A wrapped lobe gives 0.80 to 0.89 of it at each angle, and a lobe with a forward peak depends on the way of the sun. So both were tried and left out.
  - Sky and ground light through the leaf, from its back.
  - Highlight: a microfacet lobe. The reflectance straight on is 0.027 for the beech, 0.044 for the oak and 0.026 for the maple, from the source's material. The wood takes the same lobe with 0.04. So a material with a look has one path in the shader. With both paths in it, the pass was 0.2 ms slower.
  - The light around is weaker inside a crown. The share is computed from the mesh: 0.473 for the beech, 0.496 for the oak, 0.438 for the maple. It is one number for a tree, not one for a place.
  - The wood has a share of its own (`look.wood`, `woodOpen`), a line over the height: from 0.84 at the foot to 0.25 at the top for the beech, 0.89 to 0.40 for the oak, 1 to 0.18 for the maple. The leaves have no such line. Height and radius bring the spread of their share from 0.15 to 0.13 only.
  - A light for voxels whose leaves face every way was tried and left out. It made voxels brighter than triangles: 2.91 of the reference against 2.23 for a low sun at 25 m, in red.
  - A reflection of the surroundings was tried and left out. The shade got bluer, and farther from the reference.
- The whole crown, all its pixels, the sky between the leaves taken out. Mean linear light over the reference, red, green, blue:

  | crown | before | now |
  | --- | --- | --- |
  | `in200`, right | 1.18 1.08 1.35 | 0.97 0.91 1.20 |
  | `in200`, middle | 1.09 1.07 1.34 | 0.96 0.98 1.28 |
  | `d25`, left | 1.24 1.14 1.42 | 1.02 0.99 1.35 |
  | `d80`, all | 1.11 1.11 1.33 | 1.10 1.09 1.45 |

- By class. A class holds only pixels that are one material in full, and that is 9 to 13 percent of a crown at `in200` and `d25`. "Lit in both" are the pixels that both renderers light or shade in full.

  | view, class | before | now | lit in both, before | lit in both, now |
  | --- | --- | --- | --- | --- |
  | `in200`, leaf in the sun | 0.47 0.52 0.47 | 0.67 0.72 0.76 | 0.49 0.55 0.47 | 0.75 0.80 0.81 |
  | `d25`, leaf in the sun | 0.45 0.50 0.32 | 0.61 0.66 0.67 | 0.48 0.55 0.33 | 0.67 0.71 0.73 |
  | `d80`, leaf in the sun | 0.58 0.56 0.70 | 0.73 0.70 1.09 | 0.68 0.69 0.71 | 0.99 0.96 1.22 |
  | `in200`, leaf in the shade | 1.42 1.60 1.16 | 1.22 1.42 1.21 | 1.32 1.54 1.01 | 0.88 1.17 0.71 |
  | `d25`, leaf in the shade | 1.05 1.18 0.85 | 1.08 1.20 1.23 | 0.89 1.05 0.72 | 0.62 0.83 0.54 |
  | `d80`, leaf in the shade | 1.66 1.64 1.75 | 1.54 1.52 1.81 | 1.56 1.59 1.72 | 1.04 1.15 1.05 |
  | `in200`, wood in the shade | 1.51 1.64 1.55 | 1.15 1.29 1.21 | |  |
  | `d25`, wood in the shade | 1.11 1.31 1.35 | 0.81 0.97 0.99 | | |
  | `d80`, wood in the shade | 1.02 1.16 1.07 | 0.80 0.92 0.84 | |  |
  | `in200`, wood in the sun (139 pixels) | 0.99 1.03 0.97 | 1.09 1.14 1.07 | |  |

  The aim was 10 percent in each channel for the leaves in the sun at the three distances. It is met only at `d80`, and only for the pixels lit in both, in red and green.

- What is left of the sunlit leaves, by term.
  - Shadow: in the pixels that the reference lights, our shadow maps let 0.62 to 0.68 of the sun through. The edge of our shadow is soft, and the leaves of the two pictures do not cover the same pixels.
  - Transmission: the reference passes 0.041, 0.063, 0.005. The formula of the source's graph gives 0.034, 0.053, 0.005. The factor of about 1.2 is not explained, so it is not in the store.
  - Bounced light: not measured apart.
  - Blue of the crown: 20 to 45 percent too much. The highlight has the sun's colour, and bark is a larger share of our crown at `d80`. Not split further.
- Energy: reflection and transmission together are at most 0.47 in a channel for 99.9 percent of the leaf area of each tree.
- GPU ms, median of 200 frames, the builds in turn (A B B A A B), base and now. The aim was at most 0.2 ms more. The GPU was at 64 to 83 C, over the wanted 80 C in the first two rows.

  | view of 200 trees | base | now | more |
  | --- | --- | --- | --- |
  | beech `in200` | 9.65 | 9.85 | 0.20 |
  | beech `d25` | 10.50 | 10.68 | 0.17 |
  | beech `d80` | 4.96 | 5.02 | 0.06 |
  | oak `in200` | 7.17 | 7.30 | 0.13 |
  | maple `in200` | 3.58 | 3.63 | 0.05 |

  Steps at `in200`, each taken out alone: the light from the back 0.08, the highlight 0.09 over the old one, the rest (the lobe, the shares, the voxels) 0.03 to 0.07.
  At `d80` some pages of both builds stay in a slower state: 5.4 to 5.5 ms for the base in three of ten, 5.7 to 6.0 for this build in two of ten, and 6.8 in all three of an earlier run. The cause is not known.
  The forest scene has no material with a look. Its times move by 3 ms from run to run with the heat (GPU at 84 C), so they show no difference and no equality.
- First frame: a material with a look asks for no image until the culling kernel has answered (`needs`, `heard`). A fresh page at `d80` fetched the full images of a tree before, because a plant may stand in the camera's own cell. Bytes of the tree's images there: beech 932,768 before and 15,507 now, oak 1,096,611 and 21,340, maple 869,207 and 16,596.
- Oak and maple take the same formulas. No reference picture of them exists.
- Triangles against the normal cut, which takes voxels where they are fine enough: one tree, no fog, at 25, 80, 138 and 277 m. The mean over the tree moves by at most 4.3 of 255 for the three trees (4.8 of the base for the beech). In the inner pixels it is at most 5.5, but 13 in red for the beech at 277 m, where the measure finds 1,098 pixels.
  - `geo=voxel` is no measure of this. It draws blocks of a metre that the normal cut never takes. There the crown is 20 darker, and the base 14 to 25.
- Pictures of the forest, deep and trunk: 499 to 568 and 407 to 558 of 2 million pixels differ from the base. The base differs from itself in 459 and 442.
- Modes: 0 errors and 0 requests at rest with `raster=hw`, `without=atomicVec2u`, on the laptop and the phone tier, and in all views of the three trees.
- Requests of a fresh page with 200 beeches: 192 at `in200` as before, 195 at `d25` (197 before), 183 at `d80` (188 before). Stored bytes of the images: no change.
- Checks: `bun run check` pass. `bun test src` 237 pass, 0 fail. One run before had one failure, whose name was not kept. Seven runs after it had none.
- Not run: a full bake with the changed tool. The catalogs were changed in place with its functions. Real phones. A low sun against the source's own materials, because that reference exists for noon only.
- Open:
  - The leaves in the sun at `in200` and `d25`. Next: one path-traced picture of a flat card with the source's leaf material, lit from behind, to settle the factor of 1.2.
  - The slower state of some pages at `d80`. Next: the time of each pass, for a page in that state.
  - The share of the light around is one number for the leaves of a tree. A share for each place needs a value in the page, and that belongs to the builder.
  - The lower end of the tone curve. Next: a decision of the owner, with a picture of the forest for each value.

# Stage forest-fast (the cluster path of the whole forest against the LOD path)
Configuration: RTX 2080, Chrome headless, 1920x1080, 4 samples, scene forest, store `out/store_f1` (not in git, unchanged by this stage), desktop tier, `vtau` 1.5. Times are GPU milliseconds of the exclusive lane, with the GPU temperature. Date 2026-12-23. The base is commit e89589f.
- Step 1 and 2, voxels of a pixel (`shaders/vis.shade.ts` `voxels`). The unit of the list is now a run of 64 bricks, not of 64 voxels. A brick is the page's own record of 4x4x4 voxels, so no byte of the store changes.
  - A workgroup tests its bricks against the picture's edge and the depth pyramid, with the wind that moves the brick in this frame. It then reads the voxels of the bricks that are left, drops those whose sample mask is empty, and draws the rest from a packed table.
  - The empty masks are 48 % of the voxels. The mask is a random choice by coverage (1 of 15 for 30 % of the voxels), so no brick or cluster can know it. What can be saved is the work after it.
  - Clusters are tested at their real displacement (`windOf`), with no margin in phase 1. Phase 2 adds a bound of the slope of the wind over the box.
  - Deep, voxel pass: 10.6 ms before, 9.2 ms with no occlusion, 6.5 ms with it (4.8 + 1.7).
- Step 3, shadows (`src/frame/cascades.ts`). The near map is drawn every second frame, the far one every fourth. A turn over 0.09 rad, a move over 0.5 m or another lens draws both at once.
  - A caster whose shadow cannot fall into the picture is left out (`throws`): 41,693 clusters of the near map in place of 55,002.
  - The voxels of a map go through a compute raster into the memory of the visibility buffer. A picture whose visibility buffer is under 16.8 MB (the phone tier) keeps the hardware draws, so no memory is added.
  - Deep: 8.3 ms a frame before. A frame that draws the near map now takes 1.6 ms, the far one 0.5 ms, and one frame in four draws none.
  - The level of the shadow voxels was right already: an edge is 1.3 to 1.7 texels.
- Step 4, the main pass (`shaders/clusters.shade.ts` `trim`). The cut's triangle clusters go through a test of single triangles: the picture's edge, the back side, a sample place inside the box, the depth pyramid.
  - A list entry is now 32 triangles, not a cluster of 128. A mask of 128 bits names those to draw, a second one those that wait for phase 2.
  - Deep: 8.86 M triangles before, 3.28 M drawn. Main pass 11.4 to 8.2 ms, the test costs 2.6 ms in its two phases.
  - Room for 131,072 clusters: 4.7 MB. The phone tier does not have it. A cluster past the room is drawn whole.
  - The memory of a workgroup is set to 0 before it runs. 2 KB less of it made the voxel passes of deep 1.1 ms faster.
  - The occlusion culling now pays in all seven views, so `occ=auto` starts with it. It is switched off only in a calm view, under 3.2 % of hidden clusters. The canopy hides 5.1 % and gains 4.6 ms. The trees of 200 copies hide at most 2.9 %, and there it costs 0.1 to 1 ms.
- Pictures. `tools/vis/occlusion.cjs`, 78 frames of deep, canopy and glade: culled against not culled is the noise of two frames (under 15 pixels over 8 of 255) in 74 frames. In the four others the first frame after a move differs from the second. The base does the same in the same four frames with no culling, when the views are visited in the same order (deep, canopy, glade). With and without the triangle test: 8 and 13 pixels over 8 in deep and glade, noise 4 and 6.
- Step 5, leaves (`shaders/mesh.shade.ts` `fsCutDepth`, `fsCutLit`). With more than one sample a pixel, the cut-out clusters are drawn twice: their depth and samples first, then their colour where the depth is equal. A leaf behind another is not shaded.
  - The leaves of canopy: 9.4 ms before, 6.4 ms after. Deep: 3.9 and 3.1 ms. Trunk: 3.1 and 2.4 ms. One-sample tiers draw as before.
- Result against the base. Canopy, the trees and the sun ran on commit e36aa91, the other rows on 68e4c49 (they differ only in when `occ=auto` switches off). The runs are interleaved, three rounds each, mean GPU ms. LOD is the path without clusters. (cool): 62 to 75 C for all three. In the other rows the slower paths heated the GPU to 80 to 85 C, so their gain is overstated by the heat.

| view | LOD | clusters, base | clusters, now | GPU temperature (LOD / base / now) |
|---|---|---|---|---|
| deep (cool) | 14.8 | 33.7 | 19.4 | 66-77 / 67-76 / 64-71 |
| canopy (cool) | 17.6 | 39.5 | 24.1 | 65-71 / 67-74 / 64-72 |
| trunk (cool, base hot) | 12.9 | 38.2 | 15.7 | 64-70 / 82-84 / 62-66 |
| aerial | 27.4 | 15.1 | 12.5 | 69-82 / 62-69 / 61-66 |
| glade | 28.1 | 26.6 | 15.7 | 80-84 / 71-80 / 65-72 |
| floor | 29.6 | 26.6 | 14.9 | 83-84 / 78-83 / 68-75 |
| stream | 32.3 | 28.9 | 15.5 | 84-85 / 82-84 / 73-81 |

- Trees of 200 copies, base and now, ms (in200, tip8, d25, d80): beech 10.9, 11.5, 12.5, 6.0 and 9.2, 9.3, 10.0, 4.8. Oak 8.7, 9.7, 8.9, 6.6 and 6.7, 7.5, 7.1, 5.0. Maple 4.4, 4.3, 4.0, 3.8 and 3.9, 3.8, 3.6, 3.5.
- A sun that moves, ms (still, 0.6 degrees a second, 6 degrees a second), one page, temperature rises from 60 to 84 C over the row: deep 18.7, 18.8, 19.2. Glade 16.3, 16.4, 17.8.
- Memory: 4.7 MB more in deep, 10.6 MB more in canopy, where the base had not made the depth pyramid. Phone tier: the fixed budget is 12 KB smaller. The memory in use is 2.8 MB more, because the pyramid (already in that budget) is now made at the start.
- Network: 0 requests at rest, 0 dropped clusters in the seven views. The page's own programs are 45 KB more (not compressed). The store is the same.
- Open: deep, canopy and trunk are slower than the LOD path by 4.6, 6.5 and 2.8 ms. In deep the main pass is 7.3 ms, the voxels 5.3 ms and the triangle test 2.7 ms.

# Stage frame-gap (three shadow defects, and the time of a frame outside the GPU timer)
Configuration: RTX 2080, Chrome headless, 1920x1080, 4 samples, scene forest, store `out/store_f1`, desktop tier, `vtau` 1.5, 2026-12-23. The base is commit 3c0b0bf.
- Defect 1, far trees without a shadow, on both paths. The far map's casters were chosen for receivers up to 190 m from the eye. The shaders ask the map at every point inside it, and its corner is 374 m away. `CascadeTurns.reach` now gives that corner.
  - Chosen casters against all casters, pixels over 8 of 255. View aerial, nine suns (heights 5, 15, 48 degrees, sides 150, 210, 270):

    | path | before, worst sun | before, sum of nine | after, sum of nine | two equal frames, sum of nine |
    | --- | --- | --- | --- | --- |
    | clusters | 73,855 | 279,867 | 26 | 31 |
    | LOD | 58,978 | 200,609 | 22 | 27 |

  - After, all seven views, 318 suns. Clusters: 1,141 pixels in the sum, two equal frames differ in 1,159. LOD: 79 and 70. No row passes 33 pixels, and none is over 40 of 255.
  - Casters of the far map, clusters: aerial 12,183 and 12,738 with the scene's sun, 13,001 and 21,519 with the sun at height 48, side 210. Glade 17,225 and 20,471. Deep 13,387 and 13,387.
  - Cost of a frame that draws the far map (one in four), sun at 48 and 210, aerial: 0.43 to 0.77 ms (clusters), 1.26 to 2.01 ms (LOD).
- Defect 2, a sun that jumps. A map whose sun is more than 0.1 degrees away from the sun of now is drawn again at once. The shadow of a crown 30 m up is then at most 5 cm off under a high sun. A sun of 0.6 degrees a second at 60 frames a second draws no map before its turn, so it costs nothing more (`cascades.test.ts`).
- Defect 3. `tools/vis/occlusion.cjs` draws both maps in every frame, as the recorded numbers did. It gives them again: 78 frames, 74 in the noise, and the four frames named above.
- The time outside the GPU timer. The earlier intervals (17.3 and 13.4 ms) counted `getCurrentTexture`. The engine calls it twice a frame, so they are about half the truth. `tools/vis/pace.cjs` counts a frame once, at its pass `resolve`.
  - Cause: the loop drew one frame at a time. It waited for the GPU, then for the next animation frame, then recorded. The GPU stood still in that time, 15 to 16 ms a frame with clusters and 8.5 to 10.5 ms with LOD (measured, canopy 11 to 12).
  - Parts of a glade frame before (34.2 ms clusters, 27.8 ms LOD): the page's own work 2.9 and 1.8 ms, GPU timer 18.1 and 17.2 ms, the rest of submit to done 11.2 and 6.0 ms, done to the next frame 2.0 and 2.75 ms. The rest of submit to done is the browser's GPU process: it takes 2,910 indirect draws a frame with clusters and 1,414 draws with LOD.
  - Change 1: two frames may be in flight (`FLIGHT` in `engine/open.ts`). The next frame is recorded while the GPU draws the last one.
  - Change 2: the cluster draws are recorded once in render bundles (`units/clusters.ts`) and made again when the resident pages or the bind groups change. The page's own work falls from 2.4 to 1.0 ms and the GPU process's time by 2 to 3 ms a frame. The interval gains nothing measurable from it where the GPU is the limit.
  - `stats().frame.ms` is the interval, `cpuMs` is now the page's own work alone, and the HUD shows the interval.
  - Interval in ms, base fd2974e against this change, two rounds of 2 s in opposite order, clock running. Start at 62 to 76 C. The runs after the change end at 80 to 83 C, so the change's own numbers are not flattered:

    | view | clusters before | clusters after | LOD before | LOD after | clusters less LOD, after |
    | --- | --- | --- | --- | --- | --- |
    | deep | 35.1 | 21.2 | 23.8 | 15.2 | +5.9 |
    | canopy | 40.6 | 30.1 | 25.6 | 19.3 | +10.8 |
    | glade | 32.9 | 18.2 | 26.0 | 18.8 | -0.6 |
    | floor | 32.1 | 17.5 | 24.2 | 17.9 | -0.4 |
    | stream | 33.1 | 18.2 | 25.1 | 17.8 | +0.4 |

  - The GPU now stands still for less than 0.7 ms a frame. The interval is the GPU timer plus that.
  - The goal, clusters at or below LOD, is met in glade and floor, level in stream, and missed in deep and canopy. That gap is work inside the GPU timer. Canopy with the clock held, clusters 24.3 ms: main pass 10.9 (cut-out leaves 3.5 and their depth 2.9, resolve of the voxels 3.1, opaque 1.5), voxels 6.0, triangle test 3.4, the voxels of the maps 1.5, choice of instances and clusters 1.6. LOD 17.5 ms: main pass 15.6, maps 2.2. With the clock running canopy takes about 5 ms more, and the cause of that is open.
  - Cost: a frame is done later after its submit. Clusters: deep 30 to 39 ms, canopy 37 to 57, glade 28 to 33, floor 27 to 32, stream 28 to 33. LOD: 20 to 27 in deep, 21 to 22 before and 32 to 35 after in the others.
  - Picture: LOD, seven views, base against change: 1 pixel over 8 of 255. Clusters, in one page, bundles on against off: 6 to 16 pixels, as many as two equal frames (deep, glade and aerial, also `raster=hw`, `occ=0` and the phone tier). The GPU memory and the requests are equal.
  - Found and open: with clusters, two loads of one build give two pictures (deep 214,306 pixels over 8, glade 260,223, commit ff31e8e against itself). In one page the picture is stable. The base does it too. A comparison of two builds in two pages says nothing on this path. The cause is not found. The order in which the pages arrive is a guess.
  - Not run: a phone, a display with its own refresh (all runs are headless), the time to settle with two frames in flight.

# Stage convert-rust (the offline converter in Rust)
Configuration: `tools/convert`, Rust 1.97.1, bun 1.4.2, Ryzen 7 2700X (8 cores, 16 threads), 2026-12-24. The reference is the TypeScript converter of commit 8e7cea5. How to run the tool: `docs/convert.md`.
- Result: all 49 assets match, that is the beech, the maple, the oak and the 46 assets of the forest. A page, once inflated, is equal byte for byte. So are the part instances and the records of the index.
  - The levels, their errors, the clusters, the cover and the cut are then those of the reference. They were not measured again.
  - The forest's store: the TypeScript chain (`build.ts`, `forest.ts`, `store.ts`) and the Rust chain write the same 125 files and the same index.
- The gain comes from flat arrays, a tree of boxes for the distances, and threads. A large trunk tests its next collapses on several threads and accepts them in the order of one thread.
- Time and peak committed memory, from an empty cache, at below-normal priority. Other agents used 5 to 15 of the 16 threads, so the times spread.

  | input | TypeScript | Rust, 8 threads | factor | threads of others (TypeScript, Rust) |
  | --- | --- | --- | --- | --- |
  | beech | 936 s, 3.68 GB | 46 s, 0.37 GB | 20 | 8.1, 8.2 |
  | maple | 335 s, 1.48 GB | 11 s, 0.10 GB | 29 | 8.8, 7.8 |
  | oak, trunks at 2 mm, no bound of the stretch | 1,775 s (an earlier record) | 214 s, 1.17 GB | 8 | not known, 7.4 |
  | 11 trees of the forest | 924 s, 3.52 GB | 54 s, 0.38 GB | 17 | 10 to 15, 5 to 12 |
  | 35 other assets of the forest | 200 s, 1.05 GB | 21 s, 0.10 GB | 9 | 11.1, 6.5 |

  - The TypeScript time of the oak is that of its `build.json`. A run of this stage was stopped after 891 s, because the free memory of the machine fell to 4 GB. The Rust oak was compared with the store of that record.
  - The shipped oak (`skeleton_stretch` 2): 255 s and 1.17 GB with 8 threads, while others used 7 threads. The TypeScript converter did not finish it. The store is equal byte for byte to that of commit b5dee14, which stage tree-fix checked.
  - The oak's trunk of 724,142 triangles: 378 s in the first version, 56 s now.
  - Beech with 1 thread: 291 s in the first version.
- The threads change nothing. These stores were made with two or three numbers of threads and are equal byte for byte: beech (1, 8, 16), maple (1, 8), oak (8, 16), 35 assets (1, 6, 16). Only `build.json` differs, which holds the seconds.
- A stop: the oak was stopped inside its trunk, after the first level. The next run went on from there and gave the same store.
- Bytes of a tree's pages, TypeScript against Rust. Raw bytes are equal. The stored bytes are less because the tool deflates with libdeflate at level 12.

  | input | raw | stored, TypeScript | stored, Rust |
  | --- | --- | --- | --- |
  | beech | 17,685,800 | 11,097,982 | 10,671,843 |
  | maple | 6,135,100 | 4,015,250 | 3,858,445 |
  | oak | 11,261,588 | 7,375,918 | 7,075,404 |

- Pictures of 200 trees (three loads of each store, `d25`, `in200`, `tip8`, `d80`), mean difference of 255. The differences between two loads are the open item of stage frame-gap.

  | tree | two loads of one store | TypeScript store and Rust store |
  | --- | --- | --- |
  | beech | 2.2 to 4.6 | 2.5 to 4.1 |
  | maple | 0.05 to 0.20 | 0.06 to 0.16 |
  | oak | 0.3 to 2.7 | 0.9 to 1.7 |

  The forest's demo (three views, two loads of each store): 5.4 to 7.7 between two loads, 5.5 to 9.1 between the stores. Its frame time was not measured.

- GPU ms, mean of three medians, the stores in turn, TypeScript and Rust:

  | tree | `d25` | `in200` | `tip8` | `d80` |
  | --- | --- | --- | --- | --- |
  | beech | 6.80, 6.93 | 6.44, 6.50 | 6.09, 6.45 | 4.93, 5.09 |
  | maple | 4.11, 4.10 | 3.97, 3.90 | 4.32, 4.34 | 3.43, 3.54 |
  | oak | 4.50, 4.50 | 4.18, 4.19 | 4.59, 4.62 | 3.60, 3.71 |

  The beech ran at 63 to 85 C, the maple at 61 to 84 C, the oak at 55 to 82 C. The rows over 80 C are not comparable. The two stores hold the same pages, so no difference is expected.
- Checks: `cargo test` 44 pass. `convert check` finds no fault in the stores of the three trees and of the forest. `tools/b3/check.ts` gives PASS for the beech, the maple, the oak and the 46 assets.
- 2026-12-24: the tool refuses a damaged export (`src/input.rs`). Before, a position or an instance that is no number, an infinite uv and an index file cut by 7 bytes gave a store and exit code 0. Four other faults ended in a panic.
  - The ten damaged maples of the verifier now end with exit code 1 and one line that names the file and the element. No index is written.
  - The check takes 46 ms of the beech's 34 s. The beech, the maple, `boulder_01` and `celandine_01` are equal byte for byte to the stores of before.
- Not ported: the exports (Python and Blender), the textures, the scenes. The images are read with Python and PIL, as before.
- Open:
  - The TypeScript converter stays. It can go when the owner agrees, because all assets match.
  - 50 s of the oak and 20 s of the beech go into the coarsest shapes of the leaves (`coarse.rs`). Next: fewer steps of the search, which changes the result.

# Stage loss (a lost GPU device, and a test without a clock)
Configuration: Chrome headless with D3D12 on an RTX card, bun 1.4.2, 2026-12-24.
- The engine kept its frame loop after the browser took the GPU device away. `stats().error` was null and `stats().gpuErrors` was empty.
- Now `stats().error` and one line of `stats().gpuErrors` name the reason and the message of the loss. The frame loop and the fetches stop, `read()` and `bench()` refuse with that line, and `close()` ends.
- `node tools/device_loss.cjs` tests two losses in a browser: the page destroys the device, and the browser's GPU process ends. Seven checks each, all pass. The build before the change fails.
- Not done: the engine does not open a new device by itself. The page must close the engine and open it again.
- `src/resources/scale.test.ts` compared the time of an update with 3 ms and failed on a busy machine. It now compares the least time of one update on 16,000 and on 128,000 units.
  - The ratio is 1.0 to 1.2, also with 12 busy threads beside it (5 runs, no failure). A scan of all units, put into the manager on purpose, gives 6.9 to 8.0. The limit is 3.
  - The test still prints the times in ms. It asserts them no longer.
  - Open: the eviction test in the same file keeps its limit of 0.1 ms. It measured 0.02 to 0.03 ms.

# Stage picture-chain (temporal filter, light, exposure, tone curve, bloom)
Configuration: RTX 2080, Chrome headless, 1920x1080, scene forest with store `out/store_f1` and `vtau` 1.5, 200 beeches, 2026-12-24. The base is commit 8e7cea5. How the chain works: `docs/picture.md`. Pictures and tools: `out/post_taa`.
- Decision: four samples stay the default. One sample with the temporal filter is `aa=taa`. The rule was: switch only if it is faster in every view and not worse than four samples in error and in flicker. It is faster in every view. It is worse in the rows named under "Where the filter loses".
- What changed for every picture: the draws write light, the exposure is measured, the tone curve is the Khronos neutral one, and there is a small bloom.
- Reference: 64 shifted frames of one sample, the wind held, averaged in linear light. Error and flicker are rms of the brightness, of 255. Flicker is the change of the error from frame to frame. Sharpness is the fine detail over the reference's. Four columns: error / flicker / sharpness.

  | motion, mean | one sample and filter | four samples, same build | base |
  | --- | --- | --- | --- |
  | forest (7 views), still | 4.70 / 0.22 / 0.86 | 8.09 / 0.10 / 0.98 | 11.77 / 0 / 0.86 |
  | forest, wind | 5.60 / 1.43 / 0.79 | 8.13 / 1.63 / 0.99 | 11.76 / 1.63 / 0.86 |
  | forest, walk 1.4 m/s | 7.87 / 5.88 / 0.69 | 8.17 / 5.88 / 0.99 | 11.93 / 7.13 / 0.87 |
  | forest, turn 30 degrees/s | 6.45 / 5.48 / 0.72 | 8.14 / 6.89 / 0.99 | 11.68 / 9.05 / 0.86 |
  | beeches (4 views), still | 5.38 / 0.20 / 0.86 | 7.38 / 0.09 / 1.03 | 10.03 / 0 / 0.93 |
  | beeches, wind | 6.09 / 1.09 / 0.85 | 7.36 / 0.89 / 1.04 | 10.02 / 0.83 / 0.93 |
  | beeches, walk | 7.59 / 3.70 / 0.76 | 7.40 / 3.48 / 1.03 | 10.08 / 3.91 / 0.93 |
  | beeches, turn | 7.79 / 5.36 / 0.74 | 7.73 / 5.40 / 1.03 | 10.42 / 7.77 / 0.93 |

  The base's error holds other shadows and other covers too (the fault below), so the same build with four samples is the strict measure.
- Where the filter loses against four samples of the same build. Error, walk: floor 9.91 against 8.35, trunk 6.80 / 6.54, in200 7.88 / 7.71, d25 8.27 / 7.57, tip8 7.92 / 6.92. Error, turn: d25 8.47 / 8.17, tip8 6.93 / 6.64. Flicker, wind: aerial 1.65 / 1.56, the beeches 1.1 / 0.9. Flicker, walk: floor 8.59 / 6.92, trunk 5.65 / 5.34, in200, d25 and tip8. A still picture changes by 0.2 of 255 a frame. The picture is softer in every motion.
- Against the base the error is lower in all 44 rows. The flicker is higher in still views, in the wind (aerial 1.65 / 1.53, the beeches 1.1 / 0.8) and in the walk of d25 (4.36 / 3.93).
- Lag behind leaves in the wind (the error laid over the reference of 1 to 3 frames before, an estimate made before the last change of three numbers): 0.4 to 0.8 frames more than four samples.
- GPU timer in ms, clock held, lowest quarter, two rounds in opposite order:

  | view | base | four samples | filter | filter, 75 % | filter, 67 % |
  | --- | --- | --- | --- | --- | --- |
  | deep | 19.1 | 19.4 | 16.1 | 9.2 | 7.7 |
  | canopy | 24.2 | 24.4 | 19.7 | 9.6 | 7.6 |
  | glade | 16.1 | 16.3 | 14.2 | 9.1 | 7.5 |
  | floor | 14.8 | 15.0 | 14.5 | 9.3 | 7.9 |
  | aerial | 12.6 | 12.7 | 7.8 | 5.1 | 4.5 |

  An earlier build of the same day with the same filter passes: stream 15.6 / 15.8 / 13.6, trunk 15.3 / 15.6 / 13.0, beeches in200 5.9 / 5.9 / 3.4, d25 6.3 / 6.4 / 3.7, tip8 5.5 / 5.5 / 3.5, d80 4.4 / 4.5 / 2.6.
- Interval in ms (`tools/vis/pace.cjs`, clock running, each run from 52 to 60 C, two rounds in opposite order), base / four samples / filter: deep 21.3 / 21.3 / 16.7, canopy 37.8 / 38.5 / 27.0, glade 24.3 / 26.1 / 19.3, floor 27.3 / 27.8 / 23.3, stream 27.0 / 28.0 / 22.4, trunk 27.5 / 28.1 / 21.8, aerial 17.7 / 18.3 / 13.4. The base is slower here than in stage frame-gap except in deep. The cause was not looked for.
- Cost of the chain, floor: exposure 0.02, filter 0.32, bloom 0.04, resolve 0.07, together 0.45 ms (the limit was 1.5). With four samples 0.19 ms.
- The filter costs more than its passes. One sample without it takes 11.9 ms in floor, with it 14.5. The shift opens other holes in the leaves each frame, and behind each hole the second phase of the occlusion culling draws again: 56,085 of the 87,818 clusters that wait, against 9,927 of 90,311 with four samples. The first phase asks a depth that keeps the far values of the last frames (`hzb.shade.ts` `keep`), which takes back 0.5 to 0.8 ms. The rest is open. The wind's motion in the resolve of the voxels is the next part.
- The upscaler, mean error of floor, canopy, glade and aerial. Still 5.5 at full size, 8.3 at 75 %, 11.2 at 67 %, four samples 8.9. Walk 8.8, 11.8, 14.0 and 9.1. Sharpness in the walk 0.68, 0.45, 0.32. It is an option, not a default.
- GPU memory in deep, MB in all (targets): base 463.9 (138.4), four samples 472.9 (147.4), filter 402.6 (77.1), filter at 75 % 375.9 (57.6). Phone tier, targets: base 30.5, now 47.8, with the filter 76.9. The phone draws into light and then to the canvas, where it drew to the canvas before.
- Fault of stage frame-gap closed: two loads of one build gave two pictures, because the random numbers came from the place of a page in memory and from the number of an instance. They now come from the plant's place and the cluster's own bytes (`seedOf`). Two loads of the 64-frame reference differ by 0.76 rms, 1,235 pixels over 8 of 255.
- Leaf cards of the LOD files with four samples take their opacity as samples (`fsCover`), not by alpha to coverage, so the light needs no alpha and half the bytes (-33 MB). Error against the reference, glade and floor: 9.3, before 9.7.
- Format of the light: `rg11b10ufloat`. Against `rgba16float` its mean is 0.1 to 0.6 % lower in red and green and 0.6 to 1.1 % in blue. Its steps in a clear sky added 0.6 to 0.9 % of noise and bands. A noise of one step in the sky's shader brings that to about 0.3 %.
- Tone curve, on the light of eight views at one exposure rule, in Lab. The path-traced beeches gave the same order for a sunlit leaf against a shaded one.

  | curve | beeches: lightness, chroma, hue error | forest: lightness, chroma, hue error |
  | --- | --- | --- |
  | before (fitted ACES, raised toe) | 59, 8.8, 6.6 degrees | 47, 20.8, 1.8 |
  | ACES | 51, 8.2, 3.7 | 38, 17.8, 1.2 |
  | AgX | 60, 6.7, 3.6 | 51, 15.9, 1.0 |
  | AgX, more contrast | 51, 10.5, 2.2 | 41, 22.5, 1.2 |
  | Khronos neutral (chosen) | 56, 11.7, 0.7 | 43, 23.3, 1.3 |

- Exposure in real time over 10 seconds. Standing in the wind it moves by at most 0.01 stops. Walking under crowns (canopy, deep, glade, trunk) by at most 0.1 stops with no turn back. The walk in floor ends at a trunk and opens by 0.9 stops at 0.74 stops a second at most. A turn moves it by 0.5 stops at most.
- First frame after a cut, a sun jump, a clock set back or a new size: its error against the settled picture is 49 to 70 % of that of a lone frame of one sample. So nothing old shows.
- `read()` right after `resize()` failed with a destroyed canvas texture, in the base too. It fits the canvas first now.
- Checks: `bun run check` pass, `bun test src` 247 pass on the rebased branch, 0 GPU errors in all runs. Also run once on the rebased build: the LOD files, no `rg11b10`, no 64-bit atomics, the phone tier, a debug view.
- Not run: a phone, a display with its own refresh, a laptop GPU, a film of the walk judged by eye.

# Stage rocks (solid scanned meshes in the converter)
Configuration: `convert solid` at commit 1ffbe6e, meshopt 0.6.2, 8 threads at low priority with other jobs beside it, RTX 2080, Chrome headless, 1920x1080, 2026-12-24. How to run it: `docs/convert.md`.
- Three pieces: a column (1,000,000 triangles, 2.65 m), a cliff (4,336,687 triangles, 60.5 m) and the cave wall `SM_Wall6R` (2,058,071 triangles, three materials, 3 m).
- Cost and size, measured. Bytes are stored bytes of all levels. The result is the same file by file with 3 and with 8 threads, and `convert check` finds no fault.

  | piece | s | peak GB | B a source triangle | root triangles, borders held | root triangles, `--free-borders` |
  | --- | --- | --- | --- | --- | --- |
  | column | 9 to 12 | 0.25 | 12.15 | 318 | 120 |
  | cliff | 33 | 1.09 | 11.71 | 3,633 | 64 |
  | wall | 14 | 0.53 | 16.68 | 17,834 | 1,772 |
- Triangles for the same measured p99 distance to the source, borders free, against the clusterlod scheme with the same meter:

  | p99 distance | ours | clusterlod scheme |
  | --- | --- | --- |
  | column 0.65 mm | 93,503 | 181,729 |
  | column 2.6 mm | 5,918 | 17,995 |
  | cliff 15 mm | 410,533 | 815,815 |
  | cliff 59 mm | 42,313 | 104,653 |
  | wall 2.9 mm | 361,087 | 458,238 |
  | wall 11.7 mm | 54,615 | 106,127 |
- The largest distance stays within 4 % of the error that the store names. In the very first step it is up to 11 % above it.
- Voxel levels are not useful for the column and the cliff. The triangles need fewer bytes at every size that covers more than about 200 pixels, and at most two triangles a pixel.
- The wall is different. It has 18.7 m2 of rough surface in 3 m, so at 15.6 mm a pixel it draws 9 triangles a pixel, and voxels would take a twelfth of the bytes. No voxel level is built for it.
- The uvs: the grid adds at most 0.0625 texel of an 8K texture along u and v. The slide of the texture along the surface is 0.3 to 2 texels at the median while the error is a pixel, and one pixel then covers more texels than that.
- Pictures: near, middle and far, the cut at 1 px against level 0 and against a render of the file. 0 GPU errors in 18 views. The outline differs in 1 to 1,611 pixels, the last on the cliff at 15 m that fills the screen.
- Shortfalls:
  - The far cut loses the fine relief, because a coarse triangle has smooth normals. The cliff at 900 m is brighter than level 0: 143 against 120 of 255. A normal map must carry the relief.
  - The wall's texture lies in a wrong place on more than 5 % of the surface from an error of about 23 mm. Part of this can come from the meter, where two sheets lie together. Its atlas has many small pieces, and the coarse levels cross them.
  - Held borders keep 15,456 of 15,560 border edges of the wall at every level.
  - A build takes 3 to 6 times as long in the hierarchy as the clusterlod scheme.
- Next: all pieces, with a decision on the borders and on voxels for the cave walls.

# Stage cave-store (all rocks and cave walls, and a scene from a layout)
Configuration: the converter at commit 1ffbe6e with free borders, engine built from 6838978 with this stage's changes, 8 threads at low priority with other jobs beside it, RTX 2080, Chrome headless, 1920x1080, 4 samples, 2026-12-24. How to run it: `docs/convert.md`.
- Decision: a border of a piece is free for every piece, and `--hold-borders` is the option. The layout buries the borders in the neighbours.
- Decision: a group's error stays the largest distance. The p99 of the distance by area, with the maximum over 2 or over 4 as a floor, was tried on `SM_Wall6R` and is not kept.

  | wall, mm a pixel | largest distance, `tau` 2: clusters, mean difference, outline pixels | p99 and maximum over 4, `tau` 1 |
  | --- | --- | --- |
  | 3.9 | 3,541, 11.3, 660 | 4,132, 10.2, 575 |
  | 7.8 | 1,855, 14.2, 260 | 2,074, 13.5, 263 |
  | 15.6 | 650, 19.1, 146 | 810, 16.8, 160 |
- Both kinds lie on one curve of difference against clusters, so neither is better at the same number of triangles. The largest distance builds the levels in 11 s, the other in 29 to 33 s.
- An asset of the index may name `tau`, its own factor of the error bound. The pieces `khs_*` take 2. In the main view this draws 42,624 clusters in place of 50,529, and 34,079 in place of 41,391 in the passage.
- The store: 123 pieces, 63,826,715 source triangles, 1,015,629,172 B, 15.9 B a triangle. The builds took 702 s one after another, and the largest peak is 0.88 GB. `convert check` finds no fault.

  | source | pieces | triangles | s | B a triangle |
  | --- | --- | --- | --- | --- |
  | Fab library | 19 | 25,821,518 | 266 | 15.1 |
  | lava tube | 104 | 38,005,197 | 435 | 16.5 |
- The worst by bytes a triangle: `ruin_arch` 36.6, `ruin_wall` 36.2, `ruin_pillar` 35.3, `khs_Floor05C` 29.1 and `khs_Floor05E` 26.1. The worst roots: `khs_Cupola03` 23,488 triangles, `khs_Ceiling06D` 11,287, `khs_Cupola01` 4,475, `khs_Ceiling03D` 4,252 and `khs_Wall6Q` 3,379. The median root has 79.
- The scene: 33 pieces at 1,328 places. A corner of a piece moves by at most 35 mm, because a part instance holds a rounded rotation. The plain walls that keep the light out show in no pixel of the two views.
- The two views, 1,024 page slots, from an empty cache. The bytes include 1.6 MB of index and 0.45 MB of programs. The GPU time is the median of 300 frames, at 61 to 77 C.

  | view | clusters | requests | MB | GPU ms, `occ=auto` | GPU ms, `occ=1` | GPU memory, MB |
  | --- | --- | --- | --- | --- | --- | --- |
  | main | 42,392 | 287 | 62.4 | 9.5 | 7.3 | 352 |
  | passage | 33,772 | 276 | 59.7 | 8.8 | 6.9 | 352 |
- The cut of the main view holds 4.35 M triangles. With `occ=1` the test of single triangles leaves 0.61 M of them.
- With `tau=2` for every piece the main view takes 27.7 MB, 145 requests and 6.2 ms.
- The next layout, still in work, has 4,063 places. The same store serves it: 54,412 clusters in the main view, 308 requests, 67.6 MB, 0 GPU errors.
- Shortfalls:
  - The default pool of 512 slots is too small for this scene. It leaves out 360 of 861 wanted pages in the main view, and an error of 2.0 pixels stays (2.9 in the passage). With 1,024 slots 32 pages stay out, with 1,536 none.
  - `occ=auto` turns the occlusion test off here. It counts the clusters that wait for the second phase. With the test of single triangles no opaque cluster waits, so the count is 0.
  - The error bounds the distance and not the normal. At `tau` 1 the columns lose their fine relief, because a coarse triangle has smooth normals. A normal map must carry it.
  - The light is the engine's plain sky light, so the shaded parts are too bright and too blue for a cave.

## Stage gi (2026-12-24): indirect light that follows the sun, the structure

One method for the forest and the cave. The switch is `gi=1` (default 0). The parameters are the voxel size and the ratio of the two volumes.

- The scene stand-in: two nested volumes round the eye, 128 x 64 x 128 voxels each. The coarse one has voxels 3 to 4 times larger.
- The GPU fills the volumes from the cluster pages that are resident and from the terrain. No byte is stored or fetched for this.
- Rock is a surface: a voxel is solid and has a colour and a normal. Leaves are a volume: a voxel has an optical depth, and a way through it ends by chance.
- Lit radiance lies on the voxels (`rgb9e5`). The sun comes from the far shadow map, the rest from the cells of the last round.
- The probes are cells of two voxels, 64 x 32 x 64 in each volume. A cell holds the mean light and its main direction, in two 3D textures.
- A cell looks 32 ways through the voxels. The ways of 27 neighbours differ, so together they look 864 ways.
- What a way meets is traced once and kept as the address of a voxel. A moving sun changes the light of the voxels, not the ways, so nothing is traced again.
- Bounces come by feedback: a round relights the voxels from the cells and gathers the cells from the voxels. Each round adds one bounce.
- Leaks: a cell with a wall in it starts in the open voxels in front of the wall. A cell inside rock has the weight 0, and a read takes the open cells alone. A cell takes light from a neighbour only when no solid voxel lies between them. The back of a wall gives no light.
- Work over frames: a round takes 4 frames. 8 rounds follow each change. At most 8 blocks of 16 voxels a side are filled and 6 traced in a frame. A scene at rest runs nothing but the reads.
- Not taken: probes with depth moments (more bytes a probe, and still a leak at a corner), and a surface cache on the meshes (it needs a second unwrap in the store).

### First errors against a reference (2026-12-24)

The scene is the grey cave (proxies of the pieces, one opening). The reference is a path tracer on the triangles, 16 bounces, 512 ways a pixel at 480 x 270. Its noise a pixel is 0.0072 in the main view (mean 0.0695) and 0.0040 in the passage (mean 0.0218). The engine ran at 960 x 540 in Chrome on an RTX 2080. The numbers compare the indirect light alone (`debug=30`).

| view | light | bias | mean absolute error | median error | p95 |
|---|---|---|---|---|---|
| main | `gi=0` | +277 % | 281 % | 371 % | 2042 % |
| main | `gi=1` | +12 % | 27 % | 20 % | 179 % |
| passage | `gi=0` | +1153 % | 1155 % | 5533 % | 44020 % |
| passage | `gi=1` | +21 % | 39 % | 67 % | 702 % |

- The error is in the dark places: +139 % in the darkest class of the main view and +604 % in that of the passage. The light of one cell differs from the reference by 1.7 % in the mean (3000 cells, one bounce of the sun).
- What is left comes from the size of a cell (0.5 m) and the mean over 27 cells. A hollow between rocks is too bright.
- Four causes of an earlier bias of +34 % were found and removed: rock under the terrain that the sun lit, openings that lost half a voxel a side, the colour of rough walls, and an offset of the sun's test across the wall.
- With `gi=0` the picture is that of commit efac2fa. The views `main` of the cave, `tip2` of the 200 beeches and `deep` of the forest differ between the two builds by no more than between two runs of one build. The engine is not exact from frame to frame (the dither of the last pass, and the order of equal depths), so a comparison bit for bit is not possible.
- In the forest view `deep` the shade of `gi=1` is nearly black. This is not yet compared with a reference, and it looks too dark.
- Open: frame times at 1920 x 1080, the time after a jump of the sun, flicker, leaks through a wall, and every forest view.

## Stage: rocks, textures (2026-12-24)

- The occlusion test's `auto` also counts the clusters of which the test of single triangles draws nothing. `stats.clusters.occluded` holds that count as its third number. Such a cluster counts a quarter of one that waits, so 16 % of the clusters must be hidden for the test to turn on.
- GPU ms at 1920x1080, the median of 120 frames. The cave ran at 68 to 83 C, the forest at 83 to 85 C and the beeches at 52 to 85 C. The card slows down above 80 C. So compare "off", "on" and "now" of one line, and take "before" for the cave alone.

  | scene, view | off | on | `auto` before | `auto` now | clusters: waiting, hidden by triangle, all |
  | --- | --- | --- | --- | --- | --- |
  | cave, main | 11.7 | 9.0 | 9.8 | 8.8 | 0, 28,108, 42,624 |
  | cave, passage | 9.7 | 7.3 | 9.3 | 7.3 | 0, 24,155, 34,079 |
  | forest, glade | 27.1 to 28.9 | 20.4 to 23.8 | 22.3 | 20.7 to 21.6 | 76,396, 20,701, 173,586 |
  | forest, deep | 34.3 to 38.8 | 30.5 to 31.7 | 25.9 | 29.4 to 29.5 | 35,115, 31,553, 215,141 |
  | beech, s9 | 5.8 to 6.0 | 5.7 to 5.8 | - | 5.7 | 4, 3,413, 30,882 |
  | beech, s553 | 1.6 | 1.9 to 2.0 | - | 1.6 to 1.8 | 0, 159, 3,675 |
- In the forest at least 5 % of the clusters wait in each of the seven views, so `auto` was on before and stays on.
- With the full count in place of a quarter, `auto` turned the test on in three of the twelve beech views and lost 0.1 to 0.6 ms there. The quarter follows from these counts.
- A scene may ask for its page slots (`geometry.slots`). The cave scenes ask for 1,536.
- The normal of a scan, two forms compared with a cut at 0.2 to 0.25 px that carries the scan's normal map (2026-12-24, 1920x1080, `tau=1`). Degrees between the two normals:

  | view | median, p99, mean: mesh alone | the scan's map on the mesh | normal of the source in the model's space |
  | --- | --- | --- | --- |
  | cave, main | 7.4, 41, 9.7 | 5.4, 38.2, 7.8 | 2.8, 34.2, 4.8 |
  | cave, passage | 5.8, 32.7, 7.4 | 3.3, 31.1, 5.1 | 1.4, 37.3, 3.8 |
  | texels of level 0 on the screen | - | 0 to 0.7 mean | 0.5 to 2.7 mean |
- So the finest level keeps the scan's map, and each coarser level holds the normal in the model's space. Where that normal is more than 80 degrees off the mesh, the texture coordinates of the coarse mesh are wrong and the mesh's normal counts. This lowers the rms error of both views from 12.1 to 7.5 degrees.
- At `tau=1` the texture is more than 8 of its shown texels off its place in 0.89 % of the pixels of `main` and in 0.43 % of `passage`.
- `convert solid --drift 0.125` removes this and gives a cave wall 11 to 19 times the triangles at the same error. The stored bytes stay equal, 34.2 and 34.3 MB. The option is off.
- The vertex normals take 16.5 to 16.9 % of the stored bytes of the geometry pages (three pieces, about 60 pages of each). The page format did not change.

Steps 3 and 4: the tiles in the engine. Configuration unless a line says otherwise: branch `engine` at 15cf4c2, scene `cave_v3`, RTX 2080, Chrome headless, 1920x1080, `gi=1`, 256 slots, 2026-12-24. The tools and pictures lie in `out/rock_tex`.

- One file holds one tile: a colour picture and a normal picture of 528 x 528 texels, 512 and a border of 8. The accepted plan was a file of 2x2 tiles of 256 texels. One picture takes 8 to 12 % fewer bytes and has half the seams. This is a deviation, and it is made part of the design here.
- Groups of 2x2 of these tiles take 56 % of the tile requests away and add 36 to 38 % to the tile bytes. They were not taken, because the bytes rank first.
- The store holds 6,859 tiles in 147.2 MB for all pieces. The roots of all pieces are one file of 1.8 MB (`roots.bin`), and the tables of the places are one file (`places.bin`).
- The pool is BC3 and BC5 with 5 mip levels a slot, 0.744 MB a slot.
- The finest level keeps the scan's normal map. Each coarser level holds the source surface's normal in the model's space, and its length holds the occlusion, taken against the piece's mean. Coarse normals carry no film grain.
- The bakery takes 118 to 156 s for a piece of 8K, 36 to 42 s for 4K and 12 to 23 s for 2K (5 processes, Ryzen 7 2700X).
- A cave with tiles is cut at `geometry.tau` 2. Its GPU time without tiles is 6.05 (main) and 6.17 ms (passage), against 8.58 and 8.63 ms at 1.

Bytes and requests, the sum of all requests of a fresh load until rest:

| load | before (d368a65, 384 slots) | now, 384 slots | now, 256 slots | tiles of it, 256 slots |
| --- | --- | --- | --- | --- |
| main | 374 to 384, 39.4 to 39.9 MB | 327 to 329, 37.9 to 38.0 MB | 312 to 315, 37.4 MB | 188 to 191, 6.5 to 6.6 MB |
| passage, opened directly | 541, 53.4 MB | 484, 51.1 MB | 382, 47.8 MB | 217, 7.1 MB |
| main until rest, then passage | 656, 63.1 MB | 581, 60.4 MB | 489, 57.2 MB | 298, 10.1 MB |

- The document as it stands now opens on passage, with `gi=0` and with the air: 363 requests and 47.3 MB until rest. The main view after it brings the sum to 505 requests and 58.0 MB.
- Each surface has a colour after 14 requests and 5.85 MB. The first picture came after 4.0 to 5.5 s on this machine.
- Tiles that no pixel reads: main 35 of 211 (1.1 MB), passage 17 of 309 (0.45 MB) at 384 slots. Before: 49 of 258 and 31. About 26 of main are wishes of the time when the pages still came. The others belong to triangles that the occlusion test lets pass.

Pool size. Normal error in degrees (median, mean, p90) against a cut at 0.25 px with 768 slots:

| slots | pool, MB | GPU memory, MB | main | passage |
| --- | --- | --- | --- | --- |
| 384 | 286 | 739 | 1.3, 3.3, 7.8 | 2.3, 4.2, 9.5 |
| 256 (chosen) | 190 | 644 | 1.3, 3.3, 7.8 | 2.3, 4.2, 9.5 |
| 128 | 95 | 548 | 1.4, 3.4, 8.1 | 2.5, 4.3, 9.7 |

- When more than 0.9 of the slots are asked for, the plan drops the tiles that the fewest pixels see, by half-octave steps of area. Before, it dropped a whole level, and passage lost a level with 256 slots.

Against tiles made without loss from the 8K source, the same geometry, frames of the engine:

| view | FLIP mean | FLIP p95 | SSIM |
| --- | --- | --- | --- |
| main | 0.043 | 0.150 | 0.961 |
| passage | 0.039 | 0.129 | 0.964 |
| column, close | 0.066 | 0.205 | 0.866 |
| arch, close | 0.064 | 0.203 | 0.943 |
| cliff, close | 0.048 | 0.150 | 0.961 |
| lava wall, close | 0.047 | 0.150 | 0.960 |

- The same frame taken twice differs by a FLIP of 0.008 to 0.018. The close views are of the scene `cave`. The column is the weakest: its finest pattern is softer than the source.

A walk of 26.7 s from passage to the chamber and back, 59 looks, 0 GPU errors, no pixel without a tile in any look:

| slots | tile files | tile MB | evictions | fetched again | share of the pixels 0, 1, 2, 3 levels short |
| --- | --- | --- | --- | --- | --- |
| 384 | 863 to 904 | 31.7 to 33.0 | 493 to 543 | 113 to 122 | 85.6, 9.8, 2.9, 1.8 % |
| 256 | 658 to 718 | 24.8 to 27.0 | 474 to 485 | 82 to 83 | 80.5, 15.1, 3.0, 1.4 % |
| 128 | 264 | 11.9 | not noted | not noted | 64.8, 23.9, 8.5, 2.7 % |

- The walk with 256 slots has a median frame of 6.0 ms with tiles and without. Its 95th and 99th percentiles are 70 to 81 ms with tiles and 70 to 79 ms without (54 to 62 C). So the tiles do not cause them. The cause is open.

The repeating detail (`textures.detail`, `docs/scene.md`), 52 KB for the scene:

- It is read by the place in the world from three sides, never by the texture coordinates. It is read over 1.75 pixels.
- Its strength a piece follows from the contrast that the piece lacks. The lava pieces take 0.5 to 0.6, and the cliffs 0.5.
- Contrast in stops, `gi=0`, the exposure held. Left lava ledge: source 0.676, before 0.859, now 0.740, without detail 0.727. Right lava wall: 0.591, 0.787, 0.643, 0.615. So it is 9 % above the source.
- With `gi=1` the contrast is about 20 % and 14 % below the source, because the light is softer.
- Flicker on a walk (ledge) without, before and now: 0.336, 0.488, 0.361 with four samples, 0.321, 0.461, 0.347 with `aa=taa`. The strengths of that run were 1 and 0.6, above the final ones.
- The GPU time of a frame is 5.79 to 6.05 ms with it and 5.74 to 5.93 ms without it (384 slots, 71 to 81 C).

A tile that does not come (test server, 384 slots, tests in `src/resources/manager.test.ts`):

| case | time until settled |
| --- | --- |
| no fault | 9.4 s |
| one tile gives 404 | 9.1 s, asked 3 times |
| one tile never answers | 9.7 s |
| a whole level gives 404 | 12.2 s |
| a whole level never answers | between 60 and 100 s |

- The coarser tile stands in each time, and the other tiles are not held up.

Open:

- The scans of the lava walls are streaked themselves (16 % of the windows, cliffs 4 %). Their normal maps are 2K.
- Chrome gives the same film grain at each decode. What other browsers do is unknown. A picture without grain keeps 0.48 of the fine detail, against 0.86.
- `tier=phone` does not open `cave_v3` at 1920x1080: its budget of 320.0 MB is below the 337.4 MB that the scene needs.
- The turn of a place is stored rounded and moves the corner of the largest piece by up to 35 mm.

# Stage picture-2 (the shade, a wide range of light, the filter at rest)
Configuration: RTX 2080, Chrome headless, 1920x1080, 2026-12-24. Pictures and tools: `out/post_taa/r2`.
- The tone curve takes nothing off the dark. The Khronos curve showed light of 0.01 as 2 of 255. Now it is 22. In the cave view `main` the share of the picture under L 4 goes from 24 % to 1 %, in `passage` from 81 % to 65 %.
- The Khronos curve also made the colours stronger. Now the strength is a number of its own: 1.2. The key of the exposure goes from -0.7 to -1 stops, so that the forest stays as bright as it was.
- Change of the midtones (L 25 to 75): floor +0.6, glade +0.1, aerial +0.5, beeches +0.8 and +0.7, canopy +2.4. Their colour strength falls by 0.4 to 0.9, in canopy by 1.8. The forest's darkest 5 % is 4 to 8 L brighter.
- Compared, each with one extra scale of the exposure so that the forest's median stays, over seven views. Mean difference (dE) from the picture of before / light of 0.01 on the screen / hue error: no toe 5.1 / 22 / 0.0 degrees, no toe and colours 1.2 (chosen) 3.4 / 22, ACES 4.3 / 5 / 2.0, punchy AgX 4.3 / 13 / 1.7, Uchimura 3.7 / 9 / 3.5, Hable 7.9 / 23 / 1.9. The filmic curves also turn the blue sky of the beeches grey or cyan.
- Local exposure (`docs/picture.md`): a bilateral grid of 32 x 18 places and 16 layers of a stop, made from the bloom's second picture. In the cave view `passage` the median of the picture goes from L 0 to 20, the share under L 4 from 81 % to 0 %, and the sunlit hall keeps its form.
- The metering keeps its rule. Only its limit was in the way: `passage` asks for an exposure of 15, and the limit was 5. It is 16 now. The forest views ask for at most 3.6.
- The forest has its depth back. Darkest 5 % in L, before this stage / after the curve / now: canopy 16 / 24 / 19, floor 21 / 27 / 23, glade 27 / 31 / 28, aerial 34 / 38 / 35, beeches 30 / 35 / 32 and 23 / 29 / 25. Midtones against before this stage: -0.05 to +0.4. The colours of canopy stay 2.3 weaker.
- Cost: 0.08 to 0.09 ms of the GPU's time, on against off in turn in one page (passage, 200 beeches; 58 to 85 C). In floor the voxels' own spread (0.4 ms) hides it. Two textures of 74 KB.
- No halo: beside the opening the dark wall is shown at -5.0 stops at 17 to 33 pixels from the edge and at -5.4 stops at 65 to 513 pixels, and its own light falls the same way.
- In motion (exposure held, 60 frames of a walk of 1.4 m/s and of a turn of 30 degrees a second): the mean gain changes by at most 0.011 stops a frame, that of a place that stays as bright by 0.03 (walk) and 0.07 (turn) at the 99th percentile.
- The temporal filter at rest. Cause of the flicker and of the clumps of far leaves: a leaf thinner than a pixel is missed by all nine samples round a pixel in some frames. Their spread is then nothing, and the old colour was pulled to pure sky or pure leaf. Now the old colour is free after 8 frames of rest, and may lie further off where nothing near moves.
- From frame to frame at rest, frames 90 to 100, pixels that change by more than 8 of 255 / more than 32, before and after: d25 1907 / 792 and 0 / 0, in200 1849 / 787 and 0 / 0, tip8 765 / 263 and 0 / 0, aerial 1294 / 413 and 0 / 0, canopy 565 / 85 and 0 / 0, deep 468 / 63 and 0 / 0, floor 192 / 32 and 0 / 0.
- Error against 64 averaged frames (rms of 255, mean of seven views), before / after / four samples: rest 5.29 / 3.55 / 7.98, wind 5.64 / 4.11 / 7.96, turn 6.98 / 6.63 / 7.97, walk 8.00 / 7.89 / 8.03. Beside a near floor a walk stays worse than four samples (9.7 before, 9.9 now, 8.4).
- The band at the incoming edge of a turn: a turn of 30 degrees a second brings 16 pixels a frame in, and these have one sample. They take a part of their neighbours now. In d25 the fine noise there falls from 0.91 to 0.66 of the reference's detail, but the error stays (15.0 and 15.3 in the first 16 pixels, 8.0 inside the picture). Only a picture drawn wider than the screen would end it. This is open.
- Edges of sun against shade: the samples of a pixel were averaged as x / (1 + x), and half sun and half shade came out at 0.83. The press now leaves light up to 0.6 as it is. In the cave view `passage`, error at the edges before and after: four samples 10.3 and 9.7, temporal filter 6.4 and 5.0. Four samples keep visible steps.
- The dotted light rims on dark stones do not come from the contact pass: without it there are as many. They are a real rim of light, narrower than a pixel, on surfaces that turn away. A pixel shades it once, so it breaks up. One sample a pixel shows more of them, the temporal filter as many as the reference.
- Cost of the filter pass: 0.35 to 0.38 ms with `aa=taa` (57 to 74 C, in turn), 0.07 to 0.08 ms with four samples. The frame of 200 beeches takes 4.1 to 4.3 ms with `aa=taa` and 6.9 ms with four samples.

## Stage gi, the end (2026-12-24): measured, and why it stays a switch

Configuration: branch `engine` at 3e5a4e3 unless a line says otherwise, RTX 2080, Chrome headless, 2026-12-24. The reference is the path tracer of the stage above. The tools and pictures lie in `out/gi_engine`. An "a / b" gives bias and mean absolute error of the indirect light.

**Decision.** `gi` stays 0. The light is closer to the reference than `gi=0` in each of the ten views. In the cave it costs 0.6 to 0.7 ms of a frame. In the forest it costs 5 to 7 ms, and the budget is 3 ms.

| view | `gi=1` | `gi=0` | dark class, error as a share of the view's mean light | picture, dE00 mean and p95: `gi=1` | `gi=0` |
| --- | --- | --- | --- | --- | --- |
| cave_v3 main, rock colours | -1 % / 29 % | - | 20.9 % | 2.6, 5.8 | 24.4, 42.7 |
| cave_v3 passage, rock colours | -7 % / 37 % | - | 9.9 % | 2.7, 6.7 | 58.4, 84.1 |
| cave_v2 main, grey | -2 % / 29 % | +455 % | 22.8 % | 2.7, 5.5 | 27.6, 44.5 |
| cave_v2 passage, grey | -8 % / 38 % | +1528 % | 8.3 % | 2.6, 6.4 | 67.3, 89.8 |
| in200 | +11 % / 22 % | +77 % / 75 % | 33 % | 0.6, 1.8 | 2.0, 4.9 |
| d25 | +15 % / 18 % | +50 % / 48 % | 49 % | 0.6, 1.8 | 1.5, 3.4 |
| deep | +134 % / 143 % | +3439 % | 193 % | 0.4, 1.2 | 10.5, 23.2 |
| glade | +23 % / 33 % | +61 % / 63 % | 56 % | 0.7, 1.7 | 2.1, 4.5 |
| floor | +2 % / 14 % | +39 % / 48 % | 21 % | 0.5, 1.3 | 2.1, 4.8 |
| trunk | +113 % / 129 % | +4109 % | 100 % | 0.4, 1.0 | 12.4, 28.9 |

- The mean indirect light of `deep` and `trunk` is 0.006 of a unit, against 0.14 to 0.19 in the other forest views. The large relative errors there are small in the picture.
- The rows of the forest and the beeches are from the state before aa4e69e, the pictures' dE00 from aa4e69e. The dE00 leaves out the local exposure.

GPU ms at 1920x1080 with 4 samples, median / p95 / most, 49 to 82 C:

| work | cave_v3 | in200 | deep | glade |
| --- | --- | --- | --- | --- |
| at rest: contact alone | 0.19 / 0.19 / 0.40 | 0.29 / 0.30 / 0.61 | 0.24 / 0.36 / 0.38 | 0.33 / 0.34 / 0.35 |
| the sun moves: light, without contact | 0.10 / 0.14 / 0.32 | 0.12 / 0.25 / 0.36 | 0.14 / 0.54 / 0.57 | 0.14 / 0.28 / 0.30 |
| walk at 1.4 m/s, without contact | 0.13 / 0.65 / 0.85 | 0.63 / 1.79 / 2.07 | 0.54 / 1.75 / 1.94 | 0.35 / 1.41 / 1.93 |
| the volumes fill, without contact | 0.28 / 0.79 / 1.02 | 0.13 / 1.04 / 1.95 | 0.60 / 1.82 / 2.37 | 0.72 / 1.94 / 2.22 |
| first fill, with the loading of the scene | 8 s | 5 s | 36 s | 50 s |
| whole frame at rest, `gi=1` less `gi=0` | +0.60 to +0.63 | +0.9 | +5.5 | +6.9 |

- The passes of the light and the contact shade stay under 3 ms in every frame, also while the volumes fill. Before the change of `Pace` the most was 4.1 ms.
- The rest of the forest's cost is the read of the light in the draws, for each fragment of each leaf. With the texture reads taken out 1 to 3 ms of it go, with all of the read taken out 5 ms.
- The memory of the light and of the contact shade is 60 MB. Nothing is stored or downloaded for it. In the forest `gi=1` brings in the leaf cards: 926 requests and 73.9 MB, against 423 and 56.3 MB.
- After a jump of the sun of 12 degrees at most 5 % of the change is left after 8 frames. The work ends after 32 frames.
- Flicker, the second difference of the means of 16 x 16 pixels, median and p95: still 0. The sun at 1 degree a second: cave 0.04 and 0.34 %, passage 0.13 and 0.88 %, glade 0.21 and 1.8 %. A walk: cave 0.43 and 2.6 % (`gi=0` 0.23 and 1.4 %), passage 0.85 and 7.9 % (0.23 and 1.65 %), glade 1.7 and 8.4 % (1.6 and 6.4 %).
- The jump of the sun, the flicker and the leaks were measured at 59a386f. The work of a frame is spread in another way since.
- Unreal 5.8 on the same beeches, its light on less its light off (`out/ue_ref/RECORD.md`): in200 7.9 ms with software and 6.1 ms with hardware rays, d25 8.5 and 6.6 ms. Its ground in the shade is 1.52 (software) and 1.08 to 1.22 (hardware) times its own path tracer. Here the ground is 1.00 and 1.11 times the reference.
- With `gi=0` the picture did not change up to 59a386f. In `deep` two runs differ in 593 to 80,369 pixels, and the new build lies inside that range.

Faults found and closed:

- The border of the picture was dark, because the contact shade read the border again for a place outside it.
- The openings of the coarse volume were a voxel too small. The open sand in front read 0.71 of the reference.
- The light depended on the order in which the pages came. Blocks where a coarse piece had stood were not filled again, a model without a page counted as whole, and the light did not go round again when the casters of the shadow map became finer. In 6 loads of the first cave after the last change the result was the same.

**The far shadow map over a small scene.** Behind the arch of cave_v3 the edge of the sun lay in long teeth. The floor there is 33 to 43 m from the camera, so it takes its shadow from the far map, with texels of 18.6 cm. The map now stands still over a scene that is smaller than 237 m. Its texel is 5.6 cm on the cave's 72 m, and the edge is that of the path tracer. The cost is 0 to 0.09 ms. The dark strip at the foot of the far wall is a true shadow: the path tracer has it too, at the same place.

Open:

- The read in the draws of a forest is over the budget. Proposal: the light of a leaf at its vertices, or a read once for each pixel after the visibility buffer.
- The dark class in the cave: gaps between stones as large as a cell (0.5 m).
- `deep` and `trunk` are twice as bright as the reference in the indirect part.
- During a walk the light differs from the light at rest in the same pose: by 1 to 3 % in the mean of the passage, and by 7 to 23 % at its 95th percentile.

# Stage air (2026-12-24): dust in the air, and the sun's beams in it

Configuration: 21433d2 with the motes of the commit after it, RTX 2080, Chrome headless, 1920x1080. Tools, logs and pictures: `out/shafts` beside the repositories. `docs/air.md` describes the passes and the fields.

**The method.** 80 x 45 columns and 320 x 180 rays, 63 slices, and no earlier frame is read. The reference walks 512 steps on each pixel. Error of the air's light as a share of its mean in the view, mean / 95th percentile, one sample a pixel, in %:

| volume (rays x slices) | cave main | cave passage | glade | trunk | beeches in200 |
| --- | --- | --- | --- | --- | --- |
| 320 x 180 x 63 (chosen, 12.0 MB) | 1.25 / 6.8 | 2.5 / 18.9 | 0.69 / 2.9 | 1.42 / 4.3 | 2.22 / 5.6 |
| 160 x 90 x 63 | 2.41 / 13.2 | 4.8 / 37.5 | 0.78 / 3.3 | 1.70 / 4.9 | 2.34 / 6.8 |
| 480 x 270 x 36 (14.5 MB) | 1.82 / 9.5 | - | - | - | - |
| 640 x 360 x 18 | 10.3 / 54.5 | - | - | - | - |
| 320 x 180 x 63, 160 x 90 columns (17.4 MB) | 1.19 / 6.6 | - | - | - | - |
| march at a quarter of the size, along the edges | 0.34 / 1.8 | 0.60 / 3.7 | 1.54 / 4.1 | 6.33 / 25.0 | 2.29 / 3.6 |

- The march is an upper bound: it was made from exact values. It is better in the cave and four times worse at leaves (12.8 / 65.6 at the edges of `trunk`). The same method has to serve both scenes, so the volume was chosen.
- More slices help more than more rays. The reference itself is 0.27 / 1.6 % off a walk of 1,024 steps.
- in200 has 39 % at its 99th percentile. That is the horizon past `reach`, where neither side knows the shadows.

**GPU ms of the passes of the air**, median / p95 / most of 120 frames, quiet lane. "Frame" is the median of the whole frame, on and off:

| view | `aa=taa` | frame | `aa=msaa` | frame |
| --- | --- | --- | --- | --- |
| cave main, rest | 0.361 / 0.365 / 0.367 | 5.89, 5.53 | 0.543 / 0.551 / 0.559 | 6.36, 5.85 |
| cave main, walk of 1.5 m/s with a turn | 0.364 / 0.368 / 0.606 | 6.40, 6.09 | 0.547 / 0.556 / 0.564 | 6.25, 5.74 |
| cave main, the sun moves | 0.363 / 0.366 / 0.370 | 5.67, 5.33 | 0.545 / 0.555 / 0.787 | 6.41, 5.90 |
| cave passage, rest | 0.367 / 0.370 / 0.374 | 6.17, 5.84 | 0.540 / 0.549 / 0.556 | 6.60, 6.10 |
| cave passage, walk | 0.373 / 0.377 / 0.378 | 6.65, 6.49 | 0.543 / 0.553 / 0.559 (83 C) | 6.66, 6.31 |
| cave passage, the sun moves (over 80 C) | 0.373 / 0.375 / 0.379 | 6.01, 5.67 | 0.539 / 0.548 / 0.552 | 6.62, 6.11 |
| beeches in200, rest | 0.391 / 0.395 / 0.397 | 7.2, 6.9 | 0.646 / 0.653 / 0.659 (82 C) | - |
| forest glade, rest (81 to 82 C) | 0.369 / 0.373 / 0.651 | - | 0.746 / 1.008 / 1.011 | - |
| forest trunk, rest (78 C) | - | - | 0.713 / 0.721 / 0.727 | 20.3, 19.5 |

- The temperature was 69 to 80 C where the table names none. Second runs of each row gave the same medians to 0.006 ms, and a most of up to 0.79 ms.
- Above 84 C the card slows down and every pass takes up to twice as long: 0.65 ms (`taa`) and 0.97 to 1.02 ms (`msaa`) in the forest and the beeches.
- In the forest the frame times of on and off spread more than the air costs, so only the passes count there.
- Parts, `taa`, main: `deepen` 0.035, `fill` 0.155, `march` 0.035, `gather` 0.062, `air picture` 0.075. With four samples `deepen` takes 0.085 and `air picture` 0.207.
- The volumes take 11,984,640 bytes. Nothing is downloaded. A scene without `sky.air` has no pass `air` and no volume.

**A scene without `sky.air`.** No shader that was there before has changed. The pictures of this build and of e6e22b4 differ by 0.03 to 0.18 of 255 in the mean (cave main and passage, in200, two pairs of loads each). Two loads of one build differ by 0.03 to 0.21. No two loads are equal to the bit, so a proof to the bit was not possible.

**Movement.** The second difference of the means of 16 x 16 pixels in the beam, in levels of 255, air on and off, median: passage 0.169 and 0.124 (`taa`), 0.342 and 0.264 (`msaa`), main 0.144 and 0.145, 0.327 and 0.265. The part of the air comes from the 16 places of a slice.

**At rest** with a held clock the light of the air does not differ in one pixel between two pictures. With a running clock the clouds and the motes drift.

**The look, in the cave** (own copy of the scene, `aa=taa`, luminance / its spread over its mean):

| region | off | on | target picture |
| --- | --- | --- | --- |
| main, in the beam | 0.127 / 0.52 | 0.279 / 0.24 | 0.249 / 0.58 |
| main, beside it | 0.091 / 0.45 | 0.084 / 0.46 | 0.042 / 0.63 |
| main, shade | 0.016 / 0.56 | 0.016 / 0.55 | 0.034 / 0.78 |
| passage, in the beam | 0.328 / 0.39 | 0.479 / 0.28 | - |
| passage, beside it | 0.229 / 0.56 | 0.205 / 0.55 | - |

- Light that is added to stone lowers the stone's contrast in the beam by the share it adds. At the brightness 0.22 the most that can be left in `main` is 0.3. The target picture has stone in the beam that is lit by the sun itself.
- Stronger forward scattering makes the beam in `main` darker, because the sun stands high and behind the camera there. `forward` 0 is best.
- `streaks` and an `around` below 1 are choices of look, not of physics.

Open:

- The edge of a beam in `passage` is soft (24 pixels). An edge half as soft needs four times the rays (inference).
- The motes hardly show in the two cave views. Their default is 0.
- The terrain throws no shadow into the air.
- The tone curve makes a faint ridge in the sky of in200, where the largest channel changes from red to blue. It belongs to `show()` in `shaders/post.shade.ts`.
- The shipped scenes have no `sky.air` yet. The fields for the cave are a proposal to the owner of that scene.

## Rock tiles on a phone (2026-12-24)

**The pool of the phone tier** has half of the slots that the scene names, as on a laptop. It had a quarter. Measured on the content of 7fea1d5: a copy of the scene `cave_v3`, Chrome headless, RTX 2080, `tier=phone&pixels=1.5` at 1071x2288, view `passage`. The share is of the rock pixels in the lower 40 % of the picture, by how many levels their tile is too coarse. The slots were set with `tileslots`.

| slots | 0, 1, 2, 3 levels too coarse | requests, MB | pool MB | GPU MB |
| --- | --- | --- | --- | --- |
| 64 (before) | 32, 22, 36, 10 % | 152, 32.0 | 48 | 273 |
| 128 (now) | 50, 41, 10, 0 % | 208, 34.2 | 95 | 321 |
| 256 | 84, 15, 1, 0 % | 318, 37.8 | 190 | 416 |

34 of the slots hold the roots of the pieces.

**Blocks for a phone.** A phone has no BC, so its tiles were rgba8: 2.9 MB each, and the pool held the roots alone. WebGPU promises that an adapter without BC has ETC2 and ASTC. `shaders/etcenc.shade.ts` writes ETC2 RGB, ETC2 RGBA and EAC RG11 in the places of BC1, BC3 and BC5, with the same bytes. It serves the tiles, the ground, the forest materials and the detail tile of the rocks. The detail tile of a plant material stays rgba8, as before.

Error and time on 68 tiles of the cave (`tools/blocks/check.cjs`), RTX 2080, 528 x 528 texels, the finest level of a slot. The time is GPU time, 20 dispatches in a row, a quiet machine:

| | BC | ETC2, EAC |
| --- | --- | --- |
| colour, PSNR | 39.3 dB | 39.5 dB |
| fourth channel (normal's z, occlusion) | 50.4 dB | 49.9 dB |
| normal's x and y | 50.0 dB | 49.3 dB |
| angle of the normal, mean and 95 % | 0.50, 1.41 degrees | 0.53, 1.38 degrees |
| encode, both images | 0.05 ms | 0.23 ms |
| pool of 128 tiles | 95 MB | 95 MB (rgba8: 380 MB) |

- The images of the forest scene, view `deep` (`texcheck=1`): opaque colour 39.2 dB with BC and 40.0 with ETC2, alpha-tested colour 37.4 and 38.8, its alpha 37.0 and 39.3, the ground 33.6 and 34.8.
- The four coarser levels of a slot add a third to the time.
- Tried first: every step against every texel, with the ends of the range. It took 1.4 ms for the two images and gained nothing (40.36 dB against 40.37 on 14 tiles). The T and H modes of ETC2 are not tried by the encoder.
- The cave at 1071x2288, `tier=phone&budget=460&pixels=1.5`: with ETC2 it opens with 128 slots and 380 MB. With `bc=0` it does not open: it needs 518 MB. The picture differs from the rgba8 one by 1.07 of 255 in the mean (main) and 1.22 (passage), and with BC by 1.22 and 1.40.
- ASTC 4 x 4 has the same bytes. It was not tried, because ETC2 is as good as BC here.

What ran and what did not: an RTX 2080 has no ETC2 textures. Chrome's software adapter has them. It read the blocks of the 68 tiles as an own decoder does: equal to the bit in ETC2, and within 1 of 255 in EAC. The whole engine opened on that adapter with real ETC2 textures and no GPU error, but its picture did not settle in 200 s. The pictures above come from the RTX 2080, where the page decoded the blocks in compute (`tools/blocks/phone_shim.js`). A real phone did not run, so its encode time is not known.

**The status line** of the page names the block format, the resident tiles and the slots, for example `textures etc2 121/128 tiles`.

## The line at the edge of the sun (2026-12-24)

A light and a dark line ran along the edge of the sunlit ground in the cave. The cause was the local exposure. The light in the edge has the shade for its surroundings and then, within a stop, the sun. The lift of the shade ends there, so the picture fell by up to several stops while the light rose. `detail` over 1 made it stronger.

`soften` now makes the change of each of the 16 layers of a place, and `level` holds them, so that the picture never falls while the light rises. The screen pass reads one number from each of the two layers in place of two.

- `src/units/local.test.ts` runs the shader's own functions on numbers: 1 to 8 stops between shade and sun, `shade` and `light` 0 to 0.95, `detail` 0.8 to 1.5. The picture falls by less than 0.001 stops. Without the hold it falls by more than 2.
- Local contrast (9 and 41 pixels, thirds of the picture by brightness, places without an edge), before to after. The cave with `stops` 1.2, `contrast` 0, `shade` and `light` 0.95, `detail` 1.4: main -0.5 to -0.8 %, passage -0.7 to -1.9 %. The forest with its own numbers, views deep, glade, trunk and aerial: -0.5 to +0.2 %.
- Frame time on an RTX 2080 at 1920x1080, `aa=taa&gi=1`, two runs each, a quiet machine, 73 to 79 C: main 5.55 to 5.57 ms, passage 5.76 to 5.77 and 5.82 ms.
- Not run: a walk, for flicker.

# Stage sand (2026-12-24): bare ground

Configuration: 1e8b5de, RTX 2080, Chrome headless, 1920x1080, `gi=1`, the cave scene with `terrain.sand` `{ seed: 11, damp: 0.3 }` and two scans. The exposure is `stops` 1.2, `contrast` 0, `shade` and `light` 0.95, `detail` 1.4. "Before" is the same scene with one plain ground and no `terrain.sand`. Tools, logs and pictures: `out/sand` beside the repositories. `docs/sand.md` describes the method and the fields.

**Time.** GPU ms of the whole frame, median of the medians of 3 rounds of 60 frames (after) and 4 (before), quiet lane, 66 to 75 C. The limit was 0.5 ms:

| view | `aa=msaa` before, after | added | `aa=taa` before, after | added |
| --- | --- | --- | --- | --- |
| main | 6.402, 6.758 | 0.36 | 5.896, 6.177 | 0.28 |
| passage | 6.544, 6.898 | 0.35 | 6.152, 6.371 | 0.22 |

- The first version with scans and geometry took 0.78 and 0.65 ms more in `msaa`. The cuts: 32 quads a tile side in place of 40, one height read a vertex in place of two, two places of the relief's own shadow in place of three, one coarser level for the hollows in place of two, a march to 9 m in place of 14, and no read of a patch with a weight under 0.06.

**Bytes.**

| what | bytes |
| --- | --- |
| both scans on the server, all steps | 1,714,740 |
| fetched on a desktop over four views, 6 requests | 378,868 |
| first images and the full size alone. A desktop that also passes the steps between reaches the number above | 1,263,540 |
| the shader in `programs.json`, plain and gzip | 72,526 and 13,680 |
| GPU memory: reliefs and lists of the tiles, over the old ground | 16.9 MB |

- The manager chose the scans at half size (2 mm a texel) in this scene. Without a scan nothing is downloaded, and the shader makes the gravel.

**Local contrast by size.** The spread of the logarithm (base 2) of the luminance in each band of size, in pixels of a picture 1920 wide. "Target" is the reference picture:

| region | under 2 | 2 to 4 | 4 to 8 | 8 to 16 | 16 to 32 | 32 to 64 |
| --- | --- | --- | --- | --- | --- | --- |
| target, sun | 0.055 | 0.076 | 0.104 | 0.114 | 0.121 | 0.149 |
| main, sun, before | 0.058 | 0.047 | 0.059 | 0.067 | 0.072 | 0.112 |
| main, sun, after | 0.095 | 0.085 | 0.093 | 0.091 | 0.091 | 0.115 |
| target, gravel in the shade | 0.085 | 0.107 | 0.121 | 0.107 | 0.091 | 0.102 |
| main, shade, before | 0.010 | 0.008 | 0.010 | 0.016 | 0.034 | 0.102 |
| main, shade, after | 0.102 | 0.113 | 0.147 | 0.136 | 0.103 | 0.130 |
| passage, near, before | 0.108 | 0.094 | 0.122 | 0.157 | 0.212 | 0.260 |
| passage, near, after | 0.161 | 0.155 | 0.190 | 0.213 | 0.231 | 0.231 |

- The two rows of the passage hold rocks as well as ground.
- In the sun the ground reaches 75 to 80 % of the target from 8 to 64 pixels. That is the size of the lumps.

**Movement.** Ten pictures each at rest and on a walk of 2.5 cm a picture, with a running clock. "Single pixels" is the share of pixels that are brighter or darker than in the picture before and the picture after by more than 24 of 255. "Blocks" is the second difference of the means of 16 x 16 pixels, in levels of 255:

| region | `msaa` single pixels, before, after | blocks | `taa` single pixels, before, after | blocks |
| --- | --- | --- | --- | --- |
| main, sun | 0.27 %, 0.74 % | 0.31, 0.60 | 0.03 %, 0.15 % | 0.20, 0.36 |
| main, shade | 1.12 %, 1.02 % | 0.79, 1.08 | 0.29 %, 0.69 % | 0.74, 1.04 |
| passage, ground | 0.85 %, 0.79 % | 0.84, 0.92 | 0.50 %, 0.46 % | 0.68, 0.72 |
| a rock of main, for comparison | 1.08 % | 0.73 | 0.43 % | 0.61 |

- At rest no more than 0.03 % of the pixels change by more than 8 of 255 between two pictures. With a held clock that was 0.04 % at the most, measured on the version before the last one.
- The pictures of the ground were first read at the size of a pixel. The single pixels were then 2.80 % (sun) and 2.90 % (shade) in `msaa`. Reading them 1.6 times coarser brought them down to the rock's.

**Light.** Display-linear luminance: sun 0.677, main's shade 0.071, passage 0.034 near and 0.077 farther. Shade to sun is 1 to 9.5, and 1 to 10.9 before. The target has 1 to 5 up to 1 to 6.6. The rest is light and exposure, not the ground.

**Shaded sand is blue with `gi=0`.** Blue over red of the shaded ground is 1.5 with `gi=0` and 0.8 (main) or 1.06 (passage) with `gi=1`. The old ground has the same numbers, and the rocks are blue as well. The light by rule gives each surface the light of an open sky and knows no roof. In the open that is right. In a cave it is wrong, and it is not a fault of the ground.

**The sun's side.** Sweep of six sun positions over a copy without rocks, sun height -3 to 40 degrees. Where the ground is turned away from the sun or lies in the shadow of a slope, no ripple is lit. In one of the six (the sun 3 degrees under the horizon) a bank of the height map that faces the sun is lit.

**A phone's shape.** 1071x2288, `tier=phone&budget=460&pixels=1.5`: no error, with BC and with ETC2 decoded in compute (`tools/blocks/phone_shim.js`). The two pictures differ by 1.03 of 255 in the mean. No real phone ran, and no time was taken for it.

**A scene without `terrain.sand`.** At 2e8155b every other program was equal to the byte to the one of 7fea1d5. The forest's pictures of two loads of one old build differ in 22.9 % of the pixels, old and new in 17.2 %. No two loads are equal, so a proof to the bit was not possible. The frame times of the two builds lie inside each other's spread (20.5 to 21.2 ms before, 20.5 to 21.3 ms after, first round under 82 C).

**Where the target picture still looks better.**

- Its ripples have longer and sharper crests, and each crest has a lit side in the shade.
- Its gravel is paler than the sand and lies as single stones with a shadow. Ours is a mat of scanned gravel, darker and flatter.
- Its sunlit ground has large broken plates and plants. Ours has even lumps and thin cracks, and seen close the cracks look drawn.
- Dust and sand lie at the foot of its rocks. Our shader does not know where the rocks stand.

**Open points.** The light of `gi=1` bounces off the ground's plain picture, and the ground draws that colour 0.64 times as bright. The reliefs take 22.4 MB on a phone too, where 512 x 512 may be enough. Both are not started.

# Stage weather (2026-12-24): dust, stains, streaks and a painting over the rocks

Configuration: the commit that adds this stage, on f7fbd6b. RTX 2080, Chrome headless, 1920x1080, `gi=1`, `aa=msaa` where nothing else stands. The scene is the cave with its bare ground. "Before" is the same document without `weather`. Tools, logs and pictures: `out/weather` beside the repositories. `docs/weather.md` describes the method and the fields.

**Time.** GPU ms of the whole frame, medians of two rounds that take turns, quiet lane, 70 to 81 C (main under 77 C):

| view | f7fbd6b, before | this build, before | this build, after | added |
| --- | --- | --- | --- | --- |
| main | 7.04, 7.02 | 7.00, 7.04 | 7.96, 7.98 | 0.95 |
| passage | 7.16, 7.17 | 7.18, 7.17 | 8.03, 8.07 | 0.88 |

- The limit was 0.4 ms. The stage does not reach it. Up to 1.0 ms was then accepted for this stage.
- The cost is arithmetic that each rock pixel does, and not the reads of textures: with streaks found at the vertices, or with reads of one level, the time did not fall. The depth pass of the rocks before their colour took 0.25 ms away.
- `aa=taa` and a phone were not timed.

**Bytes.** The painting: 22,458 B. `programs.json`: 827,067 B in place of 784,584 (gzip 135,604 in place of 127,858). The scripts of the page: 670,789 B in place of 662,116. The noise takes 1.2 MB of GPU memory and no download.

**Local contrast.** The spread of the logarithm (base 2) of the luminance, for the thirds of the picture by brightness (dark, middle, light), places without an edge. "Target" is the reference picture:

| picture | 9 pixels | 41 pixels |
| --- | --- | --- |
| target | 0.402, 0.323, 0.251 | 0.603, 0.524, 0.434 |
| main, before | 0.409, 0.334, 0.204 | 0.603, 0.535, 0.352 |
| main, after | 0.428, 0.350, 0.222 | 0.611, 0.550, 0.366 |
| passage, before | 0.399, 0.373, 0.332 | 0.610, 0.555, 0.514 |
| passage, after | 0.390, 0.367, 0.346 | 0.601, 0.554, 0.520 |

In the dark third of the passage the contrast falls by 2 %. The dust and the foot lie there.

**Movement.** Ten pictures each at rest and on a walk of 2.5 cm a picture, with a running clock. The share of pixels that are brighter or darker than in the picture before and the picture after by more than 24 of 255. At rest it is 0.001 % at the most, before and after, in `msaa` and `taa`. On the walk:

| region | `msaa` before, after | `taa` before, after |
| --- | --- | --- |
| main, slabs | 2.39 %, 2.80 % | 1.73 %, 2.01 % |
| main, curtain | 0.02 %, 0.02 % | 0 %, 0 % |
| main, wall with the painting | 1.46 %, 1.73 % | 0.69 %, 0.77 % |
| main, ledges | 3.24 %, 3.26 % | 2.42 %, 2.39 % |
| main, rock on the left | 0.64 %, 0.67 % | 0.51 %, 0.50 % |
| passage, wall on the left | 0.33 %, 0.31 % | 0.27 %, 0.25 % |
| passage, bench | 1.04 %, 1.25 % | 0.87 %, 1.08 % |
| passage, stones | 1.34 %, 1.33 % | 0.81 %, 0.87 % |
| passage, wall on the right | 2.20 %, 1.67 % | 1.89 %, 1.43 % |

The slabs, the wall with the painting and the bench move by up to 0.4 points more than before. That is a small shortfall against "no new flicker".

**A phone's shape.** 1071x2288, `tier=phone&budget=460&pixels=1.5&gi=1`: no error, 4 MB more GPU memory. No real phone ran, and no time was taken for it.

**A scene without `weather`.** Every program but `mesh` is equal to the byte to the one of f7fbd6b. In `mesh` the text of `fsRock` differs, because its first part is now the function `skinOf` that both entries use. Three loads of each build with `gi=0`: two loads of one build differ in 3 to 40 % of the pixels on main and 11 to 49 % on the passage, old and new in 22 to 41 % and 37 to 48 %. The mean difference is under 0.6 of 255 in all of them. No two loads are equal, so a proof to the bit was not possible.

**Where it falls short.**

- The time, as above.
- The stones that lie about stay darker than the ground in the shade. Their colour is not the cause. Less indirect light reaches them.
- The painting is a flat picture through the wall. On a face that turns away from it the lines grow long.
- The limits of the method stand in `docs/weather.md`.

# Stage shade (2026-12-24): detail in the shade

Configuration: the commit that adds this stage, without 6480d61, against f9ae6c3. RTX 2080, Chrome headless, 1920x1080, `gi=1`. The scene is the cave with broken stones, bare ground and weather. "After" also has the scene's new fields: `exposure.max` 32, and other strengths of `textures.detail` for the loose stones and the ledges. Tools, logs and pictures: `out/shade` beside the repositories. `docs/gi.md`, "Fine relief in the shade", describes the method.

**The cause.** In the shade a rock had little to show for its texture:

- The light of a cell changes softly with the normal. In a path tracer's picture of the grey cave the tops of low stones get 2.06 times the light of their sides, and in the engine 1.64 times.
- The occlusion of a texture stopped at a half.
- The exposure stopped at its default limit of 16. The passage wants more.
- The coding of the tiles keeps 64 % of the contrast of the normals under two texels, 82 % from 2 to 4 and 94 % from 4 to 8. This stage does not change that.

The sides of the stones that face the eye are not at fault. The tracer and the engine give them the same small share of light.

**Local contrast.** The spread of the logarithm (base 2) of the luminance in each band of size, in pixels, near view:

| region | under 2 | 2 to 4 | 4 to 8 | 8 to 16 | 16 to 32 | mean light |
| --- | --- | --- | --- | --- | --- | --- |
| stones on the right, before | 0.173 | 0.199 | 0.233 | 0.273 | 0.283 | 0.039 |
| after | 0.235 | 0.258 | 0.284 | 0.320 | 0.332 | 0.071 |
| stones on the left, before | 0.157 | 0.185 | 0.210 | 0.249 | 0.322 | 0.037 |
| after | 0.245 | 0.275 | 0.289 | 0.308 | 0.383 | 0.062 |
| gravel, before | 0.156 | 0.187 | 0.217 | 0.241 | 0.255 | 0.047 |
| after | 0.225 | 0.261 | 0.285 | 0.294 | 0.300 | 0.087 |

- From 4 to 32 pixels this is 1.07 to 1.27 times the contrast. In the older scene, with smoother stones and no weather, the build before the fade (see "Movement") gives 1.47 to 2.02 times. The goal was 1.5 to 2.
- In the passage the contrast of the light rises 1.01 to 1.11 times, and that of the screen's codes 1.22 to 1.28 times.
- The shaded places are 1.45 to 1.67 times brighter in the passage. No measured place got darker.
- The pictures of the near view were taken 15 s after the view opened, and two loads then differ by less than 0.3 of 255 in the mean. With `max` 32 the eye needs longer in a dark view that opens first: a picture 1.2 to 4 s after the view was at rest came out 12 to 17 of 255 darker.

**Time.** GPU ms of the whole frame, medians of two rounds that take turns, quiet lane. The limit was 0.4 ms:

| view | `msaa` before | after | added | `taa` before | after | added |
| --- | --- | --- | --- | --- | --- | --- |
| main | 8.12, 8.14 | 8.39, 8.41 | 0.27 | 7.21, 7.25 | 7.43, 7.45 | 0.21 |
| passage | 8.56, 8.58 | 8.76, 8.87 | 0.24 | 7.64, 7.66 | 7.88, 7.89 | 0.24 |

The card stood at 68 to 80 C, but at 83 C at the end of the second round of the passage in `msaa` (8.87). Without that value it is 0.19 ms.

**Bytes.** No new file. `programs.json` is 829,968 B in place of 826,804 (gzip 137,526 in place of 136,654).

**Movement.** Ten pictures each on a walk of 2.5 cm a picture, with a running clock. The share of pixels that are brighter or darker than in the picture before and the picture after by more than 24 of 255, in `taa`:

| region | before | after, relief to the end | after |
| --- | --- | --- | --- |
| main, ground in the shade | 0.59 % | 3.03 % | 0.95 % |
| main, ground in the sun | 0.31 % | 0.33 % | 0.28 % |
| main, rock | 0.48 % | 1.17 % | 1.15 % |
| passage, ground with stones | 1.13 % | 3.27 % | 2.59 % |

- The ground's finest layer now loses most of its relief where a pixel spans 1 to 4.5 mm. That costs relief: the spread of the ground in main's shade is 10.6 codes in place of 13.6, and it was 9.8 before this stage. At the feet nothing is lost.
- The passage does not reach the 1.5 % that was asked for the ground. Most of its region is stones, and their relief does not fade.
- On the older scene, before the fade, no region changed at rest by more than 8 of 255 in 0.01 % of its pixels. That was not measured again.

**Bright pixels.** One channel at 250 or more: main 2.84 % before and 3.30 % after, passage 0.70 % and 1.08 %. No channel reached 255 in the older scene or in this one.

**The dark specks on the ground.** The gaps between the scanned stones showed the second scan, and that did not take the colour `stone`. Now it does. A pale spot of it stays as it is, and a dark leaf in it is brought nearer to the rest.

**The weather.** Dust, stains and the painting read the occlusion too. They still get no less than a half of it, so they lie as before.

**The forest** with `gi=1`: the mean light of three views is 0.999 to 1.002 times the one before, and that of the darkest 40 % of the pixels 1.01 to 1.02 times.

**What better tiles would cost.** Measured on 57 tiles of 8 pieces. The first view of main fetches about 190 tiles of 6.5 MB, and the store has 147 MB. Decision: not now.

| quality of the normals | contrast kept under 2 texels | bytes of a tile | first view | store |
| --- | --- | --- | --- | --- |
| now | 64 % | 35 kB | | 147 MB |
| 60 | 76 % | 50 kB | +2.9 MB | 212 MB |
| 70 | 83 % | 62 kB | +5.2 MB | 264 MB |
| 80 | 87 % | 79 kB | +8.3 MB | 333 MB |

**Open points.**

- The ground scans are at half size, 2 mm a texel. Nearer than about 2.5 m that is too coarse.
- There is no pass for contact shade under 0.5 m. It did not fit into the time.
- No phone ran. The pictures in a phone's shape were made on the desktop.

# Stage loading (2026-12-25): files that came one after another

Cause: not the number of requests that the engine allows (32, and 48 for first files). A finer cluster page was asked for only after its parent was drawn: one GPU read-back and one round trip for each level. While the camera moved, one or two files were on the way for most of the time.

What changed:

- `resources/manager.ts`: a page is fetched while its parent still loads. Only its load waits.
- `engine/open.ts`: the catalog and both indexes are asked for together. A jump to a view of the opening list asks for its units at once.

**Taken out again (2026-12-28).** A look ahead on the CPU asked for the pages on the way of a moving camera. For each call it read each plant round the eye three times. On the owner's desktop (RTX 2080, Chrome 159, forest, view `glade`, 8 m/s) it took 4.0 s of 8.3 s of the main thread, and the run drew 261 frames in place of 439. No code of it stays. The cut on the GPU already reads each plant, so the look ahead comes back as a part of that cut (`docs/design/0113-the-structure-of-the-renderer.md`, section 8). `src/scene/plant-loops.test.ts` holds which files read the plants on the CPU.

**Open points.** Texture tiles and pages have no look ahead. A world of many different assets fills the 512 slots, and then the slots are the limit, not the link. In a model on a virtual network (160 assets, each once, 6 m/s, 100 Mbit/s) the mean wait was 1,060 ms with 512 slots, and under 0.1 ms with 1,536 slots. That model had the look ahead of that time.

**What the view left stops** (same day). A page that was no longer wanted was fetched on for up to 2 s, a texture tile for up to 4 s after its last wish, and the files of the opening list could not be stopped at all.

- `resources/slots.ts`: a page still on its way goes 150 ms after its last want (`grace`). A page that is here stays 2 s as before.
- `resources/manager.ts`: a file with 80 % of its bytes here is let finish. A unit that wants it again takes it.
- `units/tiles.ts`: the tiles on their way for a piece stop when no read-back asked for that piece for 0.5 s.
- `engine/opening.ts`: when the eye leaves the opening view, what nobody took stops after 0.5 s. A file that was taken stops with its reader.

Measured in the same way (Chromium 158, no real GPU, HTTP/2, 150 ms, 30 Mbit/s), a made-up scene of 160 different assets, 1,536 slots: 50 m/s, then a turn of 135 degrees in 0.3 s. Means of three runs, before and after this change.

| | before | after |
| --- | --- | --- |
| files on their way that the picture never shows again, at once | 8.3 | 3.4 |
| of those asked for before the turn, still coming 0.5 s after it began | 13.3 | 5.0 |
| the same after 1 s | 3.3 | 1.3 |
| mean wait of a page | 227 ms | 221 ms |

The wait does not change: the link is full either way. At 16 m/s, 60 ms and 100 Mbit/s with 12 assets, one run: 14.1 MB on the link before and 12.5 MB after, because a want that flickers no longer stops a fetch and starts it again.

An abort stops the transfer in Chromium over HTTP/2 when the server hands over the body piece by piece: of 32 files, 24 aborted, 7.9 MB came down to 3.8 MB. The stop of the tiles and of the opening list is covered by reading and by a test of the list, not by a measurement.

**A page that came before the device** (same day, a fault of the change above). A page whose file is here and whose parent is not runs the manager once more. When that was before the engine had its device, the manager asked for the bytes of a unit, that threw, and the page stayed "loading" for good. A fast link or a filled cache is enough. `engine/open.ts` now answers 0 until the device is open. The cave of the public demo, view passage, Chromium 158 with no real GPU, the cut on the CPU, 60 ms and 1 Gbit/s, three runs each, about 38 s after the start: before, 189, 189 and 37 usable pages and 116 of 128 texture tiles in each run; after, 189 pages and 128 tiles in each run. `engine/open-order.test.ts` holds that what answers the manager is declared before it: it fails on the code before and passes on this one.

## 2026-12-25 Stage loading: what the page waits for

The page said "loading…" until `open()` was done, and then nothing told what was still to come. `src/engine/loading.ts` now keeps a log of it and `src/app/loading.ts` shows it (docs/scene.md "Loading"). Nine rows: code, GPU device, scene, shaders, terrain, geometry, textures, instances, GI. Each has its bytes or its count, and the time it took when it is done. A failure keeps the rows and adds the reason, the GPU bytes in use, the peak, the budget and the bytes by part. A device lost after the start shows the same box.

Where the start goes. The forest of the public demo (its files, from a local server), view glade, 390 x 760 at a pixel ratio of 2, Chromium 158 with no real GPU, 60 ms and 20 Mbit/s, one run: code 0.5 s, GPU device 0.8 s, scene documents 0.6 s, 74 pipelines 4.6 s, geometry 10.8 s from its first file to its last page, GI 12.9 s, the whole start 19.5 s. With stand-ins for the pipelines that this software GPU refuses. On a real GPU the shares are not known. The box shows them.

The cost. The same forest at 60 ms and 100 Mbit/s, the pages in turn, five runs without the box and six with it, means: first frame 4.37 and 4.28 s, third frame 5.43 and 5.38 s, settled 9.06 and 9.10 s. A write of the box takes 0.3 ms at the median and 3.6 ms at most, five times a second. The box asks for no file. The page's code grows by about 8 kB (704,840 B in all chunks).

Seen as they are: the first seconds, the downloads, the pipelines, streaming, the end, and a lost device (the software GPU gives up during the pipelines of the unchanged build). Made by hand: a device destroyed after the start, a browser without WebGPU, a missing height file, a missing `main.js`. The picture behind the box is black in all of them. Not run: a real GPU, Safari.

## 2026-12-25 A phone works inside ceilings

An iPhone lost the GPU device after the first picture. Measured there (iOS 27.2.1, Safari and Chrome, a test page of its own, 593 x 1010): a page held 1,280 MB of GPU memory in Safari and 704 MB of textures in Chrome before it was closed, one submission of 2.7 s passed, and one of 3.2 s took the device. WebKit's source has that limit too (`Queue.mm`, 3 s for one command buffer). The limit holds for work that waits too: 715 submissions of 7 ms given at once lost the device at 3.1 s. Two frames in flight without a break held for 8 s, so the frame loop alone does not do it. What did it in the forest is not known. The failed state now names the last jobs of the queue. A million triangles took 12 ms and a million voxels as quads 15 ms.

- **The tier's ceiling** (`src/frame/ceiling.ts`): 25 ms for the camera's triangles and voxels. Past it, or when the cut wants more pages than the pool holds, the error bound rises, and it falls back while there is room. A desktop and a laptop have no ceiling, so their factor is 1. Memory: 512 MB in place of 320, and 512 page slots in place of 128. A scene that names its own slots keeps a quarter of them.
- **The reliefs of the sand in 64 parts** (`src/units/sand.ts`), on every tier. They were one submission: 56.6 s on the software GPU, and now 2.6 s for the longest part. The four reliefs have the same texels (equal hashes). It did not take the iPhone's device: in one submission it is 319 ms there, in 64 parts 385 ms (the user's run of a test page, Safari 27.2).
- **What ran at a loss** (`src/gpu/backlog.ts`): with a ceiling every submission has a name and a time, and a lost device leaves one line: what ran, how many jobs waited, the longest one, the last eight, and how many pipelines were being compiled when each was submitted (the 79 pipelines of the engine took 36.6 s in Chrome on that iPhone, uncached). The line stays on the screen after the page has loaded again. Four loads at most go to the queue at a time, and the loads and the next frame wait while it is 200 ms behind.
- **A refused frame** (`src/frame/refused.ts`): Safari 27.2 on the iPhone refused the first frame of the forest on the cluster path, and its message was lost, because Safari's `stack` holds no message. Errors now keep their words. When a browser refuses a frame at the start, the next one leaves out the render bundles, then the occlusion culling, the air, and the clusters, until a frame passes, and the HUD line names the message and the part. Tried in Chromium with three errors made by hand: it went on without the bundles, without the occlusion, and without the clusters. What Safari refused is not known yet.
- **After a loss** (`src/app/again.ts`): the page of a phone loads once more, at the same place, with 320 MB, 12 ms, a shadow map of 1,024 and no `gi`. It does so once. Seen in Chromium with a device destroyed by hand.

Checks: `bun run check` and `bun test src` pass. The desktop's cave asks for the same files as before. Not run: any picture on a real GPU, a real phone, the cluster cut under its ceiling in a scene (the software GPU has too few storage buffers for it).

## Stage: the colour from high up (2026-12-25)

The report: in the forest, a camera that flies up in the map mode and looks far sees other colours. No GPU ran for this stage. The rules of the shaders were copied to the CPU and run over a made-up forest with the size, the sun, the air and the number of trees of `forest_air`. The horizon of that picture has the same cream band as the capture of the engine from `aerial`. The figures are CIE Lab differences of the shown colour, with one exposure.

| cause | where | difference | state |
| --- | --- | --- | --- |
| the small plants end 40 to 78 m off, and the bare ground stays | ground of a clearing | 11 | open |
| the haze under the horizon goes on past the map in the light of the scene's air (cream), and the sky paints its horizon blue grey | haze under the horizon, eye 50 to 300 m high | 19, now 9 | done |
| the far shadow map goes with the eye, so it leaves the ground | crowns in the shade, eye 230 m high | 14, now 6 | done |
| the volumes of `gi=1` end 32 m under the eye | ground in the shade, crowns in the shade | 8, 5 | open |
| the haze past 100 m has the light over the crowns | ground in the shade 300 m off | 9 | open |
| the metered exposure follows the picture | the whole picture | 0.3 to 0.9 stops | as intended |

**Changes.**

- The air past the edge of the map is lit as the sky paints its horizon (`hazeFar`; `air.shade.ts`).
- The far shadow map of a camera high up lies on the ground under it and grows with the height (`farMap`; `uniforms.ts`). Up to 10 m over the ground it is as before.
- The shade cover takes over at the edge of that map, not at a distance from the eye (`shadowEnd`).

**Open points.**

- The GPU time is not measured. The far map holds all trees of the forest from 83 m up. At `aerial` that is 100 % of them in place of 37 %. The map is drawn in every fourth frame.
- The pictures of the engine at `aerial`, `ridge` and `glade`, and a flight from the ground to 300 m, are not checked on a GPU.

## 2026-12-28: a start waits for the pipelines once

The start of a scene stood in line for its pipelines up to three times. It waited for the four that prepare the ground's pictures, and only then asked for all the others. The bare ground's own three came last, after the terrain and the sky were done. The painting on the rocks was asked for only after the ground was in. Record 0113, section 11, says that nothing waits like this.

**Changes.**

- `prepPipelines` does not wait. A picture waits for them when it is put (`ground.ts`).
- The pipelines of the sky, the terrain and the bare ground are asked for before those of the meshes (`sandPipelines`; `open.ts`).
- The painting's file is asked for behind the files of the opening view.
- `start-order.test.ts` holds this. It counts how often a start waits for pipelines, and the answer must be one.

**Measured** on the stand-in with no GPU, one run each. The files are those of the cave, and each takes 40 ms or more. Each pipeline takes 2 s:

| | Before | Now |
| --- | --- | --- |
| Waits for pipelines, small scene with each feature on | 3 | 1 |
| Waits for pipelines, small scene with each feature off | 2 | 1 |
| The cave opens after | 6.9 s | 3.3 s |

The first 15 frames of both small scenes make the same GPU calls as before. Only the order of the calls before the first frame differs.

**Open points.**

- The time on a real GPU is not measured. There the pipelines take 0.1 to 2.8 s each, so the gain is smaller than on the stand-in.
- On the owner's desktop many files end at the same moment after a stretch with no bytes. The stand-in does not show this, and the cause is not known.

# Stage fill (2026-12-24): no blue shade while the light volumes fill

Configuration: this stage's two commits on b9e128e, against b9e128e. The colours and the forest's look were measured on those. The rows of main in the table of the floor come from f9ae6c3, with and without this change but for its larger blocks of work. RTX 2080, Chrome headless, 1920x1080, `gi=1`, `aa=taa`. Tools, logs and pictures: `out/gi_engine` beside the repositories. `docs/gi.md`, "Blocks that are not filled yet", describes the method.

**The cause.** The read in the draws was not at fault. A way of a cell that crossed a block with nothing in it yet left the volume and was stored as the sky. All ways were traced again only after the last block was filled. Until then the floor under the roof had the light of an open sky: blue, and up to five times too bright. The work goes by frames, so a slow frame made it last longer.

**The shaded floor.** Left region of the picture, by seconds after the page said "settled". Y is the luminance on the screen, the hue is that of CIELAB in degrees:

| view | build | 0 s | 5 s | 15 s | 50 s |
| --- | --- | --- | --- | --- | --- |
| main | before | 0.060, 260 | 0.018, 70 | 0.018, 70 | 0.018, 70 |
| main | after | 0.018, 70 | 0.018, 70 | 0.018, 69 | 0.018, 70 |
| near, GPU shared with another job | before | 0.212, 259 | 0.222, 259 | 0.046, 9 | not taken |
| near, GPU shared with another job | after | 0.039, 7 | 0.046, 6 | 0.046, 6 | not taken |

- The floor of the near view is almost grey (b\* 0.1), so its hue says little.
- In the first picture the near view is 15 % darker than at rest, because the light still lacks some bounces.

**Seconds from the page's "ready" until the light is at rest**, quiet lane. The cave was looked at once a second:

| view | before | after |
| --- | --- | --- |
| cave, passage (two rounds) | 5 and 5 | 3 and 3 |
| forest, glade | 35.1 | 22.3 |
| forest, deep | 30.7 | 7.4 |
| beech wood | 3.8 | 1.8 |

**Time.** GPU ms of the passes of `gi` in a frame that has work, median and 95 %, and of the whole frame:

| view | passes before | after | whole frame at rest before | after | on a walk before | after |
| --- | --- | --- | --- | --- | --- | --- |
| cave, near | 0.41, 0.71 | 0.48, 0.89 | 7.75 | 7.68 | 7.29 | 7.04 |
| cave, main | 0.23, 0.64 | 0.48, 0.79 | 7.71 | 7.64 | 6.68 | 6.49 |
| beech wood | 0.13, 1.03 | 0.34, 1.11 | 17.0 | 14.4 | 19.4 | 19.9 |
| forest, glade | 0.57, 1.92 | 0.72, 2.05 | 48.2 | 49.1 | 52.0 | 52.8 |

The differences of the whole frame in the woods lie within what two runs differ by. At rest nothing runs. With the contact pass (0.16 to 0.36 ms) a frame that fills stays under 3 ms.

**The forest keeps its look.** At rest, with the clock and the exposure held, the mean light is 1.000 (glade), 1.003 (deep) and 1.000 (beech) times the one before.

**Checks.** `bun run check` passes. `bun test src`: 298 pass, 0 fail.

**Open points.**

- Until the coarse volume is there (about 2 s in the cave, more in the forest) the picture has the constant light of the sky. In the measured openings it was there before the page said "settled".
- The metered exposure keeps a small part of its way: two openings of one view can differ by 5 % in the shade with the same light. Measure with `expo=1`.

## The bark of the pines and firs (2026-12-29)

The trunks showed the scan's atlas out of place from about 2 m up (docs/scene.md, "The bark of a scanned trunk"). The export gives them new uvs.

- Stretch (the longer scale of a triangle's uv over the shorter one), area-weighted median / 90 % by height, over all six trunks:
  | height | before | after |
  | --- | --- | --- |
  | 0 to 2 m | 1.0 to 2.0 / 1.0 to infinite | 1.0 to 1.2 / 1.0 to 1.5 |
  | 2 to 8 m | 1.0 to 5.6 / 1.0 to infinite | 1.04 to 1.08 / 1.07 to 1.2 |
  | 8 m to the top | 1.0 to 56 / 1.0 to 56 | 1.05 to 1.2 / 1.1 to 1.9 |
- Store of the forest: 25,973,144 to 26,153,265 B (0.7 % more). All 91 files of the other 44 assets are the same bytes. The cuts add 5.4 % to the triangles of the source trunks.
- The phone's files: 6,412,036 to 6,430,802 B for the fir and 6,743,041 to 6,764,901 B for the pine (0.3 % more). A simplifier alone dented the trunks at level 2, so `tools/b3/trunk_lods.py` builds the levels from 2 on. From 0.7 to 3 m, the length round of level 2 differs from that of level 0 by at most 8 % (a cut every 0.1 m).
- Known: the twig instances moved by about 1 mm (at most 4.0 mm). The PC cut draws more trunk triangles at 10 to 30 m, at most 88 % more (pine a at 30 m, simulated on the CPU).
- Checked on the CPU only: `convert check`, `tools/b3/check.ts`, and pictures of each trunk from four sides. Not measured: a picture and a frame time on a GPU.
- The third trunk of each tree draws the second one's material, so the store and the catalog change together. The opening lists name pages by number and need a new run of `tools/opening.cjs`.

# Still water (design record 0115, steps 2 and 3, 2026-12-29)

- A scene names pools (`pools`, `docs/pool.md`). `src/features/pool/` draws the bed through the water before the air, and what the water mirrors after it. A scene without a pool makes nothing for it: the golden files `on` and `off` did not change, and a new one, `pool`, has the water.
- The mirror mixes with the picture by its share and does not add to it. When it was added, the air before the water counted twice, and far water was paler than the rock that it mirrors.
- `tools/pool/run.cjs beside` compares the mirror with a drawing of the scene from below the water. The two show the same rock at the same places.
- Known: the software GPU draws no cluster pages, so no picture shows the mirror with the volumes of `gi=1` that hold the rock. No time on a GPU is measured.
