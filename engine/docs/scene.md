# Scene contract, format `engine-scene/1`

A scene document says what to draw and where. It names assets of a store and holds no asset payload.
The engine reads it through `open(canvas, { scene })` (src/engine/open.ts).

- Types: `src/store/contract.ts` (`SceneDoc`, `MeshUse`, `InstanceSet`). They are the one source.
- JSON schema: `docs/scene.schema.json` (the shape, kept by hand to match the types).
- Rules the schema cannot say: `checkScene` (sums, index ranges, view names) and `checkAgainstStore`
  (the store's format, its grounds and models) in `contract.ts`.
- Validator: `bun tools/check_scene.ts <scene.json>...` runs the schema, the rules, the store check and the
  stored bytes of the scene's own files, then decodes the height file (`checkHeightField`, below). Exit 1 on a fault.
- Versions: `format` is `engine-scene/1`. A change that an older engine cannot read takes a new number.
  The store's catalog is format 2 (`STORE_FORMAT`).

## Fields

| field | meaning |
|---|---|
| `format` | `"engine-scene/1"` |
| `name` | the scene's name (shown by hosts) |
| `store` | the folder that holds the store's `catalog.json`, relative to the document |
| `terrain.size` | metres across; square, centred on the origin |
| `terrain.height` | `{ file: { p, n, z? }, n, min, max }`: n x n samples of 16 bits, the file's path relative to the document, its stored bytes `n` and its inflated bytes `z` |
| `terrain.grounds` | one to four ground asset ids of the store (kind `ground`, images of one size), the layers of the terrain's mix |
| `terrain.mix` | where each ground lies: one rule per ground (`noise`, `slope`, `map`), an optional weight map and moss (below). Absent: the first ground everywhere |
| `terrain.sand` | optional: bare ground made by the shader, with a crust, gravel, wind ripples and grain. `{ ripples, crust, gravel, grain, patches, damp, glints, wind, ripple, seed, relief, reach, stone }`, each optional (`docs/sand.md`). The scene then has one or two grounds and no `terrain.mix` |
| `meshes[]` | `{ id: "asset/model", params }`; `params`: `smin`, `smax` (scale), `lean` (0..1 with the ground), `sink` (m), `far` (draw distance, m), `shadow` (shadow distance, m), `thin` (share of `far` where thinning starts), `sway`, `flutter` (wind, m), `through` (light through leaves, 0..1), `cls` (a free label; shade cover counts `canopy` and `mid`), `keep` (optional: small plants that stay with the distance, "Plants that stay" below) |
| `instances[]` | sets, each of one kind (below); an instance names a mesh by its index in `meshes` |
| `sun` | `{ dir: [x, y, z] toward the sun, color: [r, g, b, sky share] }` |
| `sky.fog` | fog density, >= 0 |
| `sky.air` | optional: the dust in the air, lit by the sun through its shadow map. `{ density, falloff, base, color, forward, uneven, size, drift, streaks, around, bodies, reach, motes }`, each optional (`docs/air.md`). It takes the place of `sky.fog` |
| `exposure` | optional: how bright the picture is shown. `{ fixed }` is one exposure (1 shows the light as it is). Without `fixed` the engine measures the light of the picture. `min` and `max` are the least and the most exposure, and `stops` makes the picture brighter or darker. `share` (0 to 1) is the part of a change of the light that the exposure takes up. `local: { contrast, shade, light, detail }` says how the shade and the bright parts of one picture come together. Defaults: 0.65, 16, 0, 0.55 and `{ 0.4, 0.85, 0.6, 1.15 }` (`docs/picture.md`) |
| `geometry` | optional: `{ index, slots, tau }`, the models from cluster pages ("Cluster geometry") |
| `textures` | optional: `{ index, slots, tint, detail }`, the texture tiles of scanned rocks ("Texture tiles") |
| `weather` | optional: what has come over the rocks that have texture tiles. `{ dust, foot, drips, places, relief, painting }`, each optional (`docs/weather.md`) |
| `views` | named camera poses `{ pos: [x, y, z], yaw, pitch, fov? }` (metres and radians, see "Axes and camera"; `fov` is the height of the view, 60 degrees if absent) |
| `firstView` | the view the engine fetches for first |
| `opening` | optional: `{ file: { p, n } }`, the opening list (below) |

Instance sets:

- `packed`: the store's placement files. `tiles` (a power of two), `near` (m), `files` (the far layer, then
  tiles x tiles squares, each `{ p, n, z?, count }` or null), `perMesh` (instances of each mesh; adds up to the
  files' counts). Squares stream with the view.
- `list`: `items` of `[mesh, x, z, turn, size, tint]`; x and z in metres, the last three in 0..1.
- `scatter`: `count` instances of `meshes`, spread at random over `area` `[x0, z0, x1, z1]` with `seed`
  (mulberry32). The engine expands lists and scatters when the scene opens.

## Opening list

The cut on the GPU says what a view needs. It can do so only after its pipelines are compiled, and then it asks level by level. The
opening list is a file (`engine-opening/1`) that names the units each view held at rest, with their scores. The engine asks for the
units of the opening view at once, and their files come while the pipelines compile.

The list is a hint. A unit that the store does not have is passed over. A picture that is higher than wide has a list of its own
(`<view>@tall`), or none. A smaller picture than the one the list was made with takes
only the pages whose error it still shows. The list lapses 1.5 s after the cut has answered, or when the eye is 3 m away.
When the camera jumps to another view that the list knows, the engine asks for the units of that view at once.

`opening.early` names the files that the open reads one after another (the catalog, the indexes). The engine fetches them together
with the list. Without it, the engine asks for the catalog and the indexes together as soon as it has the scene document. The tool prints both for the scene document.

Make it again when the geometry, the tiles or the views change: `node tools/opening.cjs <test site>;<store site> <scene> <view,view>
[query]`.

## Loading

`open(canvas, { loading: log })` writes into a `LoadLog` (`src/engine/loading.ts`) what the picture waits for, and the page reads it. The rows are the page's code, the GPU device, the documents and indexes, the pipelines, the files by what they hold (terrain, geometry, textures, instances) and the indirect light.

- Totals are the sizes that the catalog and the indexes give. They cover the units that the view wants now, so they grow when a finer level is asked for and shrink when the view leaves.
- A row that has all its bytes shows the units that are not on the GPU yet (`upload`).
- Pipelines and light blocks have a count and no time. The time left is for the known bytes only, at the rate of the last 2.5 s.
- `log.fail` keeps the first failure with everything as it stood: the row, the reason, the GPU bytes in use, the peak, the budget and the bytes by part. A lost device ends there too, also after the start.

The forest page (`src/app/loading.ts`) writes the box every 200 ms. The box and its first row are in `index.html`, so they are up before the code is. The box goes when the view has settled and its light is at rest, or when the camera walks off before that. It asks for no file.

## Axes and camera

- World axes: y is up. x and z span the ground. The terrain is a square of `terrain.size` metres with its centre
  at x = 0, z = 0. Lengths are metres.
- A view's `pos` is the eye. `yaw` 0 looks along -z. A positive `yaw` turns the view toward +x. `pitch` 0 is
  level, and a positive `pitch` looks up. Both are radians.
- The field of view is vertical: pi / 3 (60 degrees) unless a host gives another (`setCamera({ fov })`). The
  near plane is 0.15 m and the far plane 3000 m.
- `sun.dir` points from the ground toward the sun. The engine normalises it (frame/uniforms.ts).

## Terrain data

- Height samples: `terrain.height.n` x `n` values of 16 bits. Sample (i, j) stands at
  x = (i / (n - 1) - 0.5) x size and z = (j / (n - 1) - 0.5) x size. Rows run along +x, and row j + 1 is the
  next row along +z. A value v (0..65535) is the height min + v / 65535 x (max - min) metres.
- Encoding of the height file (store/plants.ts `decodeHeight`, its inverse `encodeHeight`): each value is
  stored as its change from the value before it in its row, and that change as its change from the one at the
  same place in the row before, modulo 65536. The file holds the low bytes of all n x n stored values, then
  their high bytes: 2 x n x n bytes. `file.z` set: the file is raw deflate of those bytes (`DecompressionStream
  ('deflate-raw')`), and `z` is the inflated size. A plain little-endian array of heights is not this
  encoding. It decodes to a field of random jumps.
- The decoded field must be ground (`contract.ts` `checkHeightField`, `HEIGHT_FIELD`). Two figures over the
  neighbour steps of both axes judge it: the mean step as a share of max - min, and the mean second difference over
  the mean step. A field fails when the mean step is more than 5 % of the range and the ratio is more than 1.2. A
  field of random values is at 33 % and 1.7. The forest is at 0.32 % and 0.13, and the third scene at 1.0 % and
  0.11. A field of fewer than 8 samples a side, or with max = min, is not judged.
- The ground between samples is a Catmull-Rom (bicubic) surface through the samples, with samples past the map's
  edge clamped to it (`groundAt`/`groundGrad` on the CPU, `terrainHeightGrad` in the shaders: the terrain grid, the
  placement kernel and the normals read the same height texture). The terrain grid has a vertex at each sample,
  and more between samples when n < 257. Its flat triangles stay within 4 mm (p99) of that surface.
- Weight map (`terrain.mix.map`): n x n texels of `channels` bytes, 0..255 for a coverage of 0..1. Texel (i, j)
  stands at the place of height sample (i, j) of a map of the same n. The file is the texels row by row, the
  channels of one texel together.
- Mix rules: each ground k > 0 covers the grounds before it by the largest of its terms (`noise`: value noise
  through smoothstep, `slope`: 1 - smoothstep of the normal's up part, `map`: a channel of the weight map).
  Ground 0 lies under everything, and its own terms are not read.

## Plants that stay

A mesh ends at `far`, and its plants thin out over the last part of the way there. For grass and small plants `far` is short, since there are hundreds
of thousands of them. So from the air the ground was bare. A mesh with `keep` in its `params` stays (`shaders/algorithm/thinning.shade.ts`):
`{ "start": 40, "most": 2.5, "end": 600 }`.

- Up to `start` metres every plant stands in its own size. Without `start` it is `far` times `thin`, so the picture near the camera is that of a mesh without `keep`.
- Past `start` the share of the plants that stand is (`start` / d)^2 for a camera that looks down on them. So the number of them on a piece of the
  picture stays about the same.
- The plants that stand grow, up to `most` times their size, so that they cover the ground as all of them would. A camera near the ground sees them from the
  side, where they cover the ground by their height. There the share is (`start` / d)^4 and they do not grow.
- A plant goes by shrinking over the last fifth of its own way. The last ones go at `end`.
- `shadow` and `thin` hold for the shadows as before. The indirect light takes each plant in the size that it was placed with.

The kernel `grow` (`shaders/place.shade.ts`) sets the sizes when the camera moves or plants come. All that draws a plant reads that size.

The squares of a `packed` set are fetched within `near` metres of the camera. So the plants that stand farther off than that belong in the far layer.
`bun tools/keep_plants.ts <scene.json> <out folder> <rules.json>` puts `keep` on the meshes of a class and moves those plants. A mesh without voxels in the cluster store
should not have `keep`: it has no coarse level.

On a desktop a scene with `keep` has longer cluster lists (`KEPT_CLUSTERS`, `src/units/clusters.ts`). With lists that are too short the cut takes coarser
levels for all models, the trees too.

The cost in the forest, measured on a desktop: the buffers of the culling grow by 12.2 MB (86.1 to 98.3 MB) and the resident instances by 7.5 MB (1.8 to 9.3 MB).
The file of the far layer grows from 188 to 902 KB.

## Limits

`checkScene` refuses a document past these (`contract.ts` `LIMITS`), each with a message that names the field:

| limit | value | reason |
|---|---|---|
| grounds | 1 to 4 | the layers are one array texture and one vec4 of weights |
| meshes | 1024 | a placement word holds the mesh index in 10 bits |
| instances written out or given by rules | 1,048,576 in all sets | resident from the start, 56 GPU bytes each |
| height samples a side | 2 to 8192 | one 2D texture (maxTextureDimension2D is at least 8192) |
| weight map texels a side | 2 to 8192 | the same |
| list and scatter places | \|x\|, \|z\| <= size / 2 | an instance off the terrain has no ground under it |

`checkAgainstStore` (and so `open()`) refuses a scene whose store units pass these sizes (`LIMITS.meshFileBytes`,
`LIMITS.imageSide`). One unit is streamed at a time, so the largest unit and its load scratch are the slack of
the budget bound. The store's figures (2026-12-16) are the mesh LOD files' GPU bytes (max 1,207,224, p99
1,196,688, median 147,792) and the images' sides (max, p99 and median 1024).

| limit | value | reason |
|---|---|---|
| GPU bytes of one mesh LOD file (vertices 12 B and indices 4 B of every LOD in the file, the scene's models) | 2,097,152 (2 MiB) | 1.7 x the store's largest. A mesh chunk then needs at most 2 MiB and a page, and the unit adds 2.1 MB of slack |
| image texels a side, desktop | 2048 | one step over the store's largest. Slack: 117.5 MB with block compression, 179.0 MB without (the four ground layers, 2 x 2048^2 x 4/3 texels each at 4 B) |
| image texels a side, laptop | 1024 | the store's largest. A material with a `look` is made 1024 at the load. Slack: 29.4 MB with block compression, 44.7 MB without |
| image texels a side, phone | 1024 | the store's largest. Slack: 29.4 MB with block compression, 44.7 MB without |

An image holds 2 x S^2 x 4/3 texels on the GPU (colour and normal with their mips), 4 B a texel, or 1 B with block
compression. Its load holds `ground.ts` `loadScratch(S)` too. The ground unit holds four layers and no scratch. A
message names the unit, its figure, the limit and the tiers. With no tier given, the check applies every tier, so
the scene opens on all of them. `bun tools/check_scene.ts --tier <name>` applies one.

`tools/check_scene.ts` reports the schema's faults and the rules' faults together, so a fault of the shape does
not hide a fault of the rules. The store check (`checkAgainstStore`: the store's format, its grounds, one image
size for all grounds, its models, the size limits) and the files on disk run when both hold.

## What the engine does with it

- Each mesh asset becomes one unit per LOD file; a finer LOD's unit has the next coarser one as its parent,
  so a ladder streams coarse first and keeps the coarse LODs far instances still draw.
- Each material's images become an image ladder (steps of one group). The first picture's units: every
  material's first image, every used mesh's coarsest LOD, the height file and the far placement layer.
  List and scatter instances are placed when the scene opens (owner `scene:inline`).
- No asset name and no scene word lives in the engine's layers (`src/engine/names.test.ts`).

## Cluster geometry

Stage B3 adds one optional field: `geometry: { "index": "<path>" }`. The path is relative to the scene file. It
names a cluster index, format `engine-geo/1`, that `tools/b3/build.ts` writes (`out/store_b3/geo.json`). The
`geoindex=<path>` switch gives an index without a scene field.

A scene may name `tau` (0.25 to 4): the error in pixels that the cut allows, 1 by default. A scene whose texture tiles carry the relief may
take more, because the normals of the tiles do not depend on the cut. The `tau=<pixels>` switch comes before it.

A scene may also name `slots`: the 64 KiB slots of the page pool that it needs on a desktop (1 to 4,096). A laptop takes half of
them and a phone takes a quarter. Without the field, a desktop holds 512 slots, a laptop 256 and a phone 512. The `geoslots=<n>` switch comes
before the scene's number. A pool that is too small leaves pages out, and `stats().clusters.leftOut` counts them.

The index holds, for each asset: the grid (`step`, `lo`), its parts (scene model name, part, `uvo`) and its pages.
Each page record holds the file `p`, its bytes `n`, its cluster count and its dependencies `deps`. Page 0 of an asset
depends on nothing. A page is one file of at most 65,536 B (one page-pool slot): magic `B3P1`, a 16 B header, 64 B
records, then the vertices (12 B), triangles (3 B) or voxel bricks. The index's `page` field describes each word.
An asset may name `tau` (1/16 to 16): its own factor of the cut's error bound. The page divides the asset's errors by it at the
load, for the camera and for the shadows. Without it the factor is 1. A scan with thin folds may take 2: its largest errors
stand for a few small places.
A page record with `z: 1` names a deflated file: `n` is the file's bytes and `raw` the page's bytes. The page lies in the
order of `src/store/page-codec.ts` (records and vertex fields by byte plane, differences between neighbours) before the
deflate. The load inflates the file and restores the page, then checks the page as before.
A stored page whose first word is `VOXEL_ORDER` (`B3V1`) has its voxels in that order too: the bricks of all its voxel
clusters by byte plane, then the voxels of all of them by byte plane. The opened page has the page magic again.
`tools/b3/store.ts` writes this order. A store without it stays valid.

An index may name checksums: `h` on each page record and each `inst` record, and `sum` for the index itself. A checksum
is XXH32 with seed 0 over the file as it is stored, in 8 hex digits (`src/store/checksum.ts`). `sum` comes right after
`format` and counts its own digits as zeros. An index names a checksum for every file or for none. The builders write
them (`indexText`). `bun tools/add_checksums.ts <store> <new folder>` copies an older store and adds them. The engine
reads an index without checksums as before.

The checks of the index and its files (`src/store/contract.ts`):

- `readGeoIndex`: the index's own checksum, then `geoIndexFaults`: the format, each asset's grid and parts, each page's
  figures, the dependencies (no cycle), each instance box (0 to 10,000 m).
- `openPage` (`src/store/page-codec.ts`): the page's checksum, the inflate, then `pageFaults`. `pageFaults` reads the
  length, magic and cluster count, each sphere and error (numbers from 0 to 10,000 m, the parent's error at least the
  cluster's own), each triangle's indices inside the cluster's vertices, each cluster's data inside the page, and the
  child page and part in range.
- `decodeInstances`: the instance file's checksum, its counts, each instance's scale (over 1/16 and under 16), its part
  (a library part) and its cell, and each cell's sphere and error.
- `checkGeoIndex` runs all of them over a store. `tools/check_scene.ts` calls it when the scene names an index.
  `tools/flip_check.ts` flips single bits in a store's files and counts the ones that are refused.

What the engine does with a damaged file:

- It fetches the file once more, past the caches.
- A page that is damaged again is left out, with every page that depends on it. The coarser parent stays in the picture.
  `stats().manager.damaged` and one console warning name the file and the figures. The page is not fetched again.
- A damaged root page sets the engine's error. A damaged index or instance file stops `open()`. Each message names the
  file and the figures.

What the engine does with it:

- A scene model whose parts are all in the index, and that has no leaf cards, is drawn from cluster pages. Its LOD
  files get no units. Its images are as before.
- Each page is a unit of kind `mesh`, 65,536 B on the GPU. Its parent is its first dependency. A page without
  dependencies is a first unit.
- A page is usable when it and all its dependencies are resident. The GPU cut (`shaders/clusters.shade.ts`) draws a
  cluster when its parent's error projects over `tau` pixels and its own error does not, or when its children's page
  is not usable. A missing page falls back to its resident ancestor. A group of voxels takes `vtau` times that bound.
- A record's sphere is the error's. It does not hold the cluster: 11,479 of the 12,361 finest triangle clusters of
  `out/store_b3b` reach past it, by 2.9 times its radius at the median. The engine makes the box of each cluster from the
  page's bytes when the page comes (`src/store/cluster-box.ts`). The view test and the occlusion test ask the box.
- The cut writes, for each page, the largest projected error that wants it. The CPU reads this back every 2 frames.
  The pool may have fewer slots than the view wants. Then the engine holds the pages with the largest errors, each with
  all its dependencies, and the rest is not fetched (README "Resource model", rule S). A page the cut no longer asks for
  stays for 2 s when there is room.
- Stage B3's mesh path draws no voxel cluster. A triangle cluster whose parent group became voxels is a root in this
  path.

## Texture tiles

`textures: { "index": "<path>", "slots": <n> }` names the index of a store of texture tiles (`tex.json`, format
`engine-tiles/1`, `docs/convert.md` "The textures of the rocks"). The path is relative to the scene file. A model from
cluster pages whose asset is in the index takes its colour, normal and occlusion from the tiles. An asset that is not in the index keeps
its material. Of an opaque material that only such models show, the page fetches the first image and no larger one and no detail record.
The tiles of an asset are one picture. So an asset whose opaque parts have two materials cannot have tiles.

`tint` gives an asset another colour: `{ "<asset>": [red, green, blue, saturation, even] }`. The saturation works first and 1 leaves it as it is.
Then each channel `v` (linear light) becomes `v k / (1 + v (k - 1))` with its gain `k`. This keeps black and white. The gains are 0.05 to 20
and the saturation 0 to 2. The indirect light takes the mean colour of the index with the same tint. `rock_tiles.py tint` makes the numbers.
`even` may be absent. It is 0 to 1 and says how far the dark and the bright places come to the mean of the piece, before the rest of the tint.

`detail` lays one repeating tile of fine rock over scans that hold less than a near view shows:
`{ "piece": "<id>", "metres": <m>, "assets": { "<asset>": <strength> } }`. An asset may also give `[<strength>, <metres>]`, with a width of its own. The piece is one of the index with a single tile. It spans `metres` in
the world (0.05 to 50), from the three sides of the world. Its brightness is a factor on the colour, and its slopes turn the normal. The
strength is 0 to 2. The detail is gone where a pixel spans 5 of its texels, and it is read over 1.75 pixels, so it adds no grain of one pixel.
Take the strength from what the scan lacks. Measure the fine contrast of the piece in a picture without the detail, and of a sharp scan beside
it. Raise the strength until the two are equal. More of it reads as salt and pepper.

The occlusion counts from the mean occlusion of the piece (`open` in the index), because the indirect light holds the shape of the whole piece.
A fifth of the light around is the least that stays (`docs/gi.md`, "Fine relief in the shade"). Where a pixel spans more than the coarsest level of a piece, the piece shows its mean colour.

`slots` is the number of tiles that the pool holds on a desktop, 1 to 1,024 and 256 by default. One tile takes 0.74 MB. A laptop and a
phone take half of them. The blocks are BC on a desktop and ETC2 with EAC on a phone, and both take the same bytes. Without block compression (`bc=0`) a tile takes 2.9 MB and the pool holds half as many. A pool that is too small gives up the
tiles that the fewest pixels see, and a coarser level shows there. `stats().tiles.bias` counts how far it went. The switches are `tiles=0|1`, `tileindex=<path>` and `tileslots=<n>`.

## Assemblies (`engine-geo/2`, hero step)

Format `engine-geo/2` holds everything `engine-geo/1` holds, and assemblies. The engine reads both formats
(`GEO_FORMATS`). `tools/hero/build.ts` writes one (`out/store_hero/geo.json`).

An assembly is a tree built from parts. The skeleton (trunk, branches, dead branches) is ordinary parts of the asset.
The twigs are library parts. Each unique twig is stored once, with its own cluster hierarchy and voxel levels, and the
model holds a table of part instances. All models of an asset share its library parts.

- A cut-out part may name `cut`: the coarsest level of its texture, in texels a side, that still gives the opacity of its
  surface. The page reads no coarser level for the part's triangles, so thin needles do not fade with the distance.
- A part with `lib: 1` is a library part. Its `model` is empty. Its clusters are in the asset's pages, on the asset's
  grid, in the part's own frame. No plant draws them directly.
- A part may have `sheets: 1`: a level may draw a tube as one open sheet, where the tube is narrower than half of the
  level's error. The page then draws the part from both sides.
- `assembly.models[]`: `{ model, part, inst }`. `part` is the model's part (scene model part index) whose material
  the library parts take. `inst` names the instance file: `{ p, n, h, count, cells, lo, size }`.
- A library part may name `matPart`, the model part whose material it takes instead. A branch with bark and leaves is
  two library parts with one transform, because a part takes one material. The bark then names the model's bark part.
  Only a library part may name it, and each model of the assembly must have that part (`geoIndexFaults`).
- Instance file (`decodeInstances` in `src/store/contract.ts`): a 16 B header (u32 magic `HIN1` 0x314E4948, count,
  cells, 0), then `count` records of 16 B, then `cells` records of 32 B.
  - Instance record: w0 `qx | qy << 16`, w1 `qz | scale << 16`, w2 the rotation, w3 `cell | part << 24`. The position
    is `lo + q / 65535 * size` in model space. The scale is `2^(scale / 65535 * 8 - 4)`. The codes
    0 and 65535 are refused (1/16 and 16, where an encoder clamps). The rotation is a
    smallest-three quaternion: the largest component's index `<< 30`, then three 10-bit components
    `(c / 1023 - 0.5) * sqrt 2`. `part` is the asset part. `cell` 0xFFFFFF: the instance has no aggregate.
  - A model-space point of the instance is `p + rotate(q, s * x)`, where x is the point in the part's frame.
  - The builder takes the position from the stored rotation and the stored scale, not from the source's. One point of the
    part then lies exactly at its place, up to the step of the position (0.2 mm). It is the point where the branch leaves
    the trunk, or the middle of a part without bark. The rounded rotation moves the rest by 1 to 3 mm a metre from there.
  - Cell record: f32 sphere x, y, z, r, then f32 error, then three zero words. It is the sphere and the error of the
    aggregate group that stands for the cell's instances (model space).
- Aggregate voxel levels: clusters of the model's assembly `part`, in the asset's pages. Each level halves the voxel
  edge of the level above. The first level has flag bit 4 (16): its children are the part instances of its cell, always
  usable, and the cut asks for no page for them.
- Word 14 of a voxel cluster's record holds the level in its low byte. The three bytes above hold a factor for each of
  the axes x, y and z: `2^((code - 128) / 32)`, and code 0 means none. The optical depth of the cluster's voxels along the
  unit vector v is multiplied by `(h^p + (fy |vy|)^p)^(1/p)` (`voxelGain`). Here h is `sqrt((fx vx)^2 + (fz vz)^2)`. The power p
  is 2 for equal factors and goes to 2.5 as the leaves lie more in one plane. A crown of level leaves then stops
  more light from above than from the side. The codes take no byte more in a page.
- The cut, per plant: an instance is drawn when its cell's error projects over `tau` pixels (the first aggregate
  level's own sphere and error are the cell's, so exactly one of the two is drawn). Inside an instance, its part's
  clusters go through the same rule as a plant's, with the instance's transform after the plant's.
- Voxel error of the hero builder: one voxel edge (a voxel is one pixel where its level is selected), not the B3
  builder's four (a brick). Such a voxel cluster has flag bit 5 (32). The cut's brick-splat test (a brick of at most
  two pixels, whatever the view's bound) multiplies its projected error by 4.

### The store of a whole forest (`tools/b3/store.ts`)

The converter in Rust makes the same pages in less time (`docs/convert.md`).

1. Run `tools/b3/export_parts.py` for each tree of `tools/b3/forest_trees.json`. It writes the parts and the instances.
2. Set `HERO_TREES` to `tools/b3/forest_trees.json`.
3. Run `bun tools/hero/build.ts <export dir> <built dir>/<tree> <tree>` for each tree.
4. Run `bun tools/b3/forest.ts <built dir>/rest <asset> ...` for the other assets.
5. Run `bun tools/b3/store.ts <new store dir> <built dir>/rest <built dir>/<tree> ...`.
6. Run `bun tools/b3/check.ts` with `B3_OUT` set to the store.

- Run one build at a time. The largest one (`jacaranda_tree`) takes 4.7 GB.
- `share` (`PartOpts`) is for trunks, branches and rocks. A voxel then covers what its surface covers, and each group of
  voxels is fitted to the outline of its source triangles.

### The bark of a scanned trunk (`tools/b3/trunk_uv.py`)

The trunks of `fir_tree_01` and `pine_tree_01` are scans of the lowest two metres with a plain tube above them. The uvs of the
tube belong to another bark texture, which the source mixes in by the vertex colour `COLOR_1`. A glTF part names one texture,
so the tube showed the scan's atlas out of place. `export_parts.py` gives such a trunk new uvs above the scan:

- `trunks` in `tools/b3/forest_trees.json` names the trunks. `scan` holds two heights in metres. The bark between them is one
  chart that goes once round the trunk.
- The tube repeats that chart. It goes down the scan and up again, so the picture runs on at each turn. The turns lie at
  uneven heights.
- A step along the trunk is as long in the picture as a step round it. So the bark gets finer as the trunk gets thinner.
- `like` names a trunk whose scan and material another trunk takes, because its own atlas is missing. A conformal map lays
  both feet on a ring, and each point takes the uv of the other foot there. `models` and the catalog name that material too.
- The triangles are cut at the turns and at the line where the chart closes. The surface stays the same and closed.

The PC store simplifies such a trunk like any other mesh. The phone's files have six fixed levels, and a simplifier that works to
700 triangles dents the trunk. `tools/b3/trunk_lods.py` builds these levels:

- `level` makes a level of a few hundred triangles. The part over the roots is rings on the trunk's own surface. The roots go
  to a simplifier, which has to keep the corners where the two parts meet.
- `prism` makes a level of a few dozen triangles for the far view.

The bake and the packer of the phone's files (`bake_geo.py`, `pack.py`) are not in this repository. A new bake of `fir_tree_01`
or `pine_tree_01` has to take the trunks from the output of `export_parts.py` and make these levels:

1. Simplify the exported trunk for levels 0 and 1, as the bake does for other parts.
2. Call `level` with 8 sides and 100 triangles for the twigs for level 2, and with 6 sides for level 3.
3. Call `prism` with 4 sides for level 4 and with 3 sides for level 5, each with 9 rings.
4. Give the third trunk the material of the second one.

Run `trunk_uv_test.py` and `trunk_lods_test.py` in `tools/b3` with `python -I -X utf8` after a change. `bun test src` runs them
too where numpy and scipy are present.

### Trees from USD (`tools/hero/trees.json`)

`tools/hero/build.ts` reads one entry of `tools/hero/trees.json` for each tree: materials, models, library materials,
voxel edge, error floor and the USD files. A new tree is one entry.

1. Run `tools/hero/export_usd.py <tree> <export dir>`. It writes the skeletons, the unique parts and the instances.
2. Run `tools/hero/check_export.py <tree> <export dir>`. It compares triangles, bounds and sampled points with the USD.
3. Run `bun tools/hero/build.ts <export dir> <store dir> <tree>`.
4. Run `tools/hero/standins.py <tree> <store dir> <export dir>`. It writes the flat stand-in materials.
5. Run `tools/hero/textures.py <tree> <store dir> <export dir>` for a tree that `tools/hero/textures.json` names. It
   puts the real images in place of the stand-ins.
6. Run `bun tools/hero/make_scenes.ts <export dir> <store dir> <tree>`.

- A tree of two instance levels is flattened into its branch. A beech branch and its leaves are one part.
- A part with bark and leaves becomes two library parts with one transform. The bark names `matPart`.
- `triangles_mm` lists the errors of the triangle levels of a library material. A level simplifies each connected
  surface (a leaf) alone and keeps its outline and its area. A group is a run of whole surfaces.
- `coarse` on a library material adds the coarsest levels. A leaf becomes four triangles, two or one, and a branch tube
  becomes a prism of three sides. A search places the points near the leaf. The size is such that the mean cover over
  16 directions stays that of the source.
  Each corner takes the uv of the nearest vertex of the source leaf, so a corner stays on the leaf's image.
- `skeleton_mm` lists the errors of the skeleton's levels. Each tube is simplified as a whole, in workers (`HERO_JOBS`,
  6 by default), and ends as a prism of three sides. A group is a box of space. A triangle of a long tube that lies in
  two boxes is in both, so no gap opens between two levels. Without `skeleton_mm` the skeleton takes the levels of
  `tools/b3/build.ts`.
- `library_floor_mm` is the error floor of the library where it is not that of the skeleton (`floor_mm`).
- `skeleton_stretch` bounds how far the skeleton's picture may stretch at the floor. It is the longer scale of a triangle's uv
  over the shorter one. The bound grows with the error of the level.
- `aggregate_m` is the edge of the first voxels of the crown. With `voxel_levels: 0` a library part has no voxel level,
  so its triangle levels go up to the crown's voxels.
- `fit_cover` multiplies the coverage of each voxel level by one factor (on the optical depth). The builder draws the
  outline of the triangles and of the voxels from 12 directions and takes the factor that makes the mean cover equal.
  With `"directions"` each cluster has a factor for each axis instead. They follow from how its leaves lie. One
  correction for each axis is fitted for the whole level, so that the cover from 0, 20, 40 and 60 degrees is right.
- The environment variable `HERO_CACHE` names a folder that keeps the triangle levels and the crowns between two builds of
  one source.
  Empty it after a change of `tools/b3/build.ts` or `tools/b3/voxel.ts`.
- Stand-in: the USD files name no texture. `standin` holds a flat colour for each material (sRGB, 0 to 255). The
  store's catalog has a place for the images, and the pages keep the uv. A texture replaces a stand-in with no new
  build of the geometry.

### Textures of a tree (`tools/hero/textures.json`)

`tools/hero/textures.py` makes the images of a tree from its source pictures. An entry of `tools/hero/textures.json` names
the pictures, the size, the quality and the material values. The tool writes the catalog only, so it works on any build
of the pages.

- A material has a colour image and a planes image, both AVIF. A step at a quarter of the size and a first image at an
  eighth stand before them. All first images of a tree are in one file.
- A leaf is a mesh, so its images have no alpha. The space between the leaves holds the mean colour of the leaves near
  it. It costs few bytes, and a mip level keeps the leaf's colour.
- The colour is stored as the source's material shows it. The tool applies `controls` (saturation, factor, power) to the
  linear colour. It then lays `tint` over the result as an overlay, where 0.5 is neutral. So `look.tint` and `look.sat`
  are 1.
- The fourth plane of a leaf is not the occlusion. It is the share of a texel's own colour that passes through the leaf,
  scaled to a mean of 0.5. `look.thin` holds the rest of the transmission. A leaf passes the sun by the cosine, as the
  source's path tracer shows it. So `PASS` only takes out the engine's own factor of 0.55.
- `look.leaf` holds two numbers of a thin leaf. `f0` in `textures.json` is the first: the reflectance straight on. The
  tool computes the second from the mesh: the share of the light around that comes through the crown to a leaf
  (`openness`). It weighs each leaf by how open it is, because the eye sees the open ones.
- `look.wood` holds the same share for the wood, as a line over the height of the tree. The first number is the share at
  the foot. The second is what the top adds, and it is below 0. The foot of a trunk is open, and a branch among the leaves
  is not. For the leaves, a line over the height or the radius explains next to nothing, so they have one number.
- The roughness plane is empty. The shader works the roughness out of the colour (`look.rough`). The tool computes the
  source's roughness from the red channel and the occlusion, fits the four numbers to it, and prints the error of the fit.
- A bark picture is a sheet of strips. `strips` names the size that each strip needs. A strip with fine texels keeps
  only what a pixel at 0.5 m shows.
- `tile` asks for a detail tile. See the next section.

### The look of a material

A material may hold `look`, `tile`, `aniso` and `trunk` (`src/store/types.ts`). A material without them is drawn as before.
A material with a look has no alpha, and its model comes from cluster pages. Its clusters have a fragment entry of their own
(`fsClusterLook`).

| field | meaning |
|---|---|
| `look.tint`, `look.sat` | factor on the image's colour in linear light, then the saturation |
| `look.normal` | factor on the slope of the normal image |
| `look.rough` | roughness = r0 + r1 x the grey value of the colour, held between r2 and r3 |
| `look.thin` | a thin leaf: the colour of the light that passes through, beside the leaf's own colour |
| `look.leaf` | a thin leaf: its reflectance straight on, and the share of the light around that comes through its crown |
| `look.wood` | the share of the light around that reaches the wood: at the foot, and what the top adds. The voxels use it too |
| `look.mean` | the mean roughness and occlusion, for the voxels |
| `look.voxels` | `from`: the two flat colours that the builder gave the voxels (sRGB). `to`: the two mean colours of the images (linear) |
| `tile` | the detail tile: a patch of 512 x 512 texels and its strength over the image (128 x 128), in one file |
| `aniso` | how much finer than a pixel the images are asked for. Absent: 8 |
| `trunk` | the texel size on the trunk and the trunk's radius |

- Light: a material with a look has its own light (`lightOf` in `shaders/mesh.shade.ts`). A leaf (`look.leaf`) passes the
  sun by the cosine. It passes the sky and the ground light from its back. Its highlight is a microfacet lobe with a
  rise at the edge. The light around is weaker by the share of the crown.
  `look.wood` does the same for the wood, whose reflectance straight on is 0.04. A material without a look keeps the
  light it had. Triangles and voxels take the same light.
- Voxels: a voxel of the store holds a mix of the two flat colours. The shader takes the place between the two as the
  share of leaves, and mixes the two mean colours with it. So a new image needs no new build of the pages. The `standin`
  colours of `tools/hero/trees.json` must stay as they are, because `from` names them.
- Detail tile: it holds what the source has over the stored image. The shader adds it where a texel of the stored image is
  wider than a pixel, with two fetches more (five in all). It loads with the full image.
- Trunk: a trunk repeats its image a few times, a twig many times. So the trunk has the widest texels. The culling kernel
  gives the way to the plant's axis, and `units/need.ts` asks for the images by it.
- Shadows: a leaf with a look casts the shadow of its mesh. The shadow asks for no image.
- First frame: a material with a look asks for no image until the culling kernel has answered. Before that, only a bound
  is known, and the bound may be 0 m for a plant in the camera's own cell.
- Tiers: an image of a material with a look may have 2048 texels a side. A laptop or a phone makes it 1024 at the load.
- Checksums: a file of the catalog may hold `h`. The engine refuses a file with another sum, and the coarser step stays.

## Packed files

A page's record may hold `at`: the page is the `n` bytes from place `at` of the file `p`. The file then holds more than one page.
A part-instance table (`inst`) may hold `at` too. Checksums (`h`) stay on each page and each table. The
index's own checksum covers the same bytes as before. A file is at most 25 MiB, the most that the host serves.

`tools/b3/store.ts` packs a store. Its files are:

- `packs/first`: the first image of every material of the store's assets and grounds (an eighth of its size). The index
  names it in `first`: the file `p`, its bytes `n`, its checksum `h`, and in `images`, by asset and in the order of the
  catalog's materials, the places of the colour and the normal image. The catalog's own first files also hold the
  coarsest mesh LOD and the leaf cards. An asset whose models all draw from clusters reads this file in their place.
- `packs/roots-<k>`: the root pages of every asset, in runs of at most 1 MB. Each view asks for all of them.
- `packs/inst-<k>`: the part-instance tables. With `z: 1` on its record, a table is stored by byte plane and deflated
  (`src/store/page-codec.ts`, first word "HIN2"). `count` and `cells` give the length that it opens to.
- `packs/<asset>-<k>`: the other pages of one asset, in runs of at most 256 KB. The pages are sorted by the largest error
  that a cluster of the page takes the place of, so by the distance from which a view asks for the page. A view that
  wants one page of a run fetches the run.

The tool also rounds what the picture does not need. A vertex's texture coordinates go to a quarter of a texel of the
largest image, and a voxel's normal to 4 bits a component.

The host serves whole files, so a run is the smallest thing that a view can fetch. The engine keeps the bytes of the last
runs (`src/resources/packs.ts`, 32 MB on a desktop, 16 on a laptop, 8 on a phone). So a run is one request, whichever of its
pages come first.

## Sizes

The forest's document (`out/site_engine/scenes/forest.scene.json`) is 32,836 B, against the live scene file
`forest.json` 30,573 B (+2,263 B). The catalog is unchanged (203,161 B, 0 B growth). The patch scene
(`patch.scene.json`, 1,826 B) uses six store meshes, two scatter rules and a list.
