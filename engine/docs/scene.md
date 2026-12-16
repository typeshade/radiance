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
| `meshes[]` | `{ id: "asset/model", params }`; `params`: `smin`, `smax` (scale), `lean` (0..1 with the ground), `sink` (m), `far` (draw distance, m), `shadow` (shadow distance, m), `thin` (share of `far` where thinning starts), `sway`, `flutter` (wind, m), `through` (light through leaves, 0..1), `cls` (a free label; shade cover counts `canopy` and `mid`) |
| `instances[]` | sets, each of one kind (below); an instance names a mesh by its index in `meshes` |
| `sun` | `{ dir: [x, y, z] toward the sun, color: [r, g, b, sky share] }` |
| `sky.fog` | fog density, >= 0 |
| `views` | named camera poses `{ pos: [x, y, z], yaw, pitch }` (metres and radians, see "Axes and camera") |
| `firstView` | the view the engine fetches for first |

Instance sets:

- `packed`: the store's placement files. `tiles` (a power of two), `near` (m), `files` (the far layer, then
  tiles x tiles squares, each `{ p, n, z?, count }` or null), `perMesh` (instances of each mesh; adds up to the
  files' counts). Squares stream with the view.
- `list`: `items` of `[mesh, x, z, turn, size, tint]`; x and z in metres, the last three in 0..1.
- `scatter`: `count` instances of `meshes`, spread at random over `area` `[x0, z0, x1, z1]` with `seed`
  (mulberry32). The engine expands lists and scatters when the scene opens.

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
- The ground between samples is bilinear (`groundAt` on the CPU, `terrainHeight` in the shaders: the terrain
  grid, the placement kernel and the normals read the same height texture). The terrain grid puts a vertex at
  each sample and more between them when n < 257, so that the drawn ground follows the bilinear ground.
- Weight map (`terrain.mix.map`): n x n texels of `channels` bytes, 0..255 for a coverage of 0..1. Texel (i, j)
  stands at the place of height sample (i, j) of a map of the same n. The file is the texels row by row, the
  channels of one texel together.
- Mix rules: each ground k > 0 covers the grounds before it by the largest of its terms (`noise`: value noise
  through smoothstep, `slope`: 1 - smoothstep of the normal's up part, `map`: a channel of the weight map).
  Ground 0 lies under everything, and its own terms are not read.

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

`tools/check_scene.ts` reports the schema's faults and the rules' faults together, so a fault of the shape does
not hide a fault of the rules. The store check (`checkAgainstStore`: the store's format, its grounds, one image
size for all grounds, its models) and the files on disk run when both hold.

## What the engine does with it

- Each mesh asset becomes one unit per LOD file; a finer LOD's unit has the next coarser one as its parent,
  so a ladder streams coarse first and keeps the coarse LODs far instances still draw.
- Each material's images become an image ladder (steps of one group). The first picture's units: every
  material's first image, every used mesh's coarsest LOD, the height file and the far placement layer.
  List and scatter instances are placed when the scene opens (owner `scene:inline`).
- No asset name and no scene word lives in the engine's layers (`src/engine/names.test.ts`).

## Sizes

The forest's document (`out/site_engine/scenes/forest.scene.json`) is 32,836 B, against the live scene file
`forest.json` 30,573 B (+2,263 B). The catalog is unchanged (203,161 B, 0 B growth). The patch scene
(`patch.scene.json`, 1,826 B) uses six store meshes, two scatter rules and a list.
