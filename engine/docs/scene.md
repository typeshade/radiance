# Scene contract, format `engine-scene/1`

A scene document says what to draw and where. It names assets of a store and holds no asset payload.
The engine reads it through `open(canvas, { scene })` (src/engine/open.ts).

- Types: `src/store/contract.ts` (`SceneDoc`, `MeshUse`, `InstanceSet`). They are the one source.
- JSON schema: `docs/scene.schema.json` (the shape, kept by hand to match the types).
- Rules the schema cannot say: `checkScene` (sums, index ranges, view names) and `checkAgainstStore`
  (the store's format, its grounds and models) in `contract.ts`.
- Validator: `bun tools/check_scene.ts <scene.json>...` runs the schema, the rules, the store check and the
  stored bytes of the scene's own files. Exit 1 on a fault.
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
| `terrain.grounds` | four ground asset ids of the store, mixed by the terrain shader |
| `meshes[]` | `{ id: "asset/model", params }`; `params`: `smin`, `smax` (scale), `lean` (0..1 with the ground), `sink` (m), `far` (draw distance, m), `shadow` (shadow distance, m), `thin` (share of `far` where thinning starts), `sway`, `flutter` (wind, m), `through` (light through leaves, 0..1), `cls` (a free label; shade cover counts `canopy` and `mid`) |
| `instances[]` | sets, each of one kind (below); an instance names a mesh by its index in `meshes` |
| `sun` | `{ dir: [x, y, z] toward the sun, color: [r, g, b, sky share] }` |
| `sky.fog` | fog density, >= 0 |
| `views` | named camera poses `{ pos: [x, y, z], yaw, pitch }` |
| `firstView` | the view the engine fetches for first |

Instance sets:

- `packed`: the store's placement files. `tiles` (a power of two), `near` (m), `files` (the far layer, then
  tiles x tiles squares, each `{ p, n, z?, count }` or null), `perMesh` (instances of each mesh; adds up to the
  files' counts). Squares stream with the view.
- `list`: `items` of `[mesh, x, z, turn, size, tint]`; x and z in metres, the last three in 0..1.
- `scatter`: `count` instances of `meshes`, spread at random over `area` `[x0, z0, x1, z1]` with `seed`
  (mulberry32). The engine expands lists and scatters when the scene opens.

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
