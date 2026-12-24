# The converter in Rust (`tools/convert`)

`tools/convert` is the offline converter of the cluster stores, written in Rust. It is a command-line tool for this
engine only. It reads the same exports, `trees.json` and store as the TypeScript converter, and it writes the same
store format (`docs/scene.md`).

The TypeScript converter (`tools/hero/build.ts`, `tools/b3/forest.ts`, `tools/b3/store.ts`) stays until every asset
matches. The Rust converter gives the same decoded pages, bit for bit. The compressed bytes differ, because the
Rust converter uses a stronger setting of deflate for a tree.

## Build the tool

The crate needs Rust 1.97, the MSVC linker and a processor with AVX2 (`x86-64-v3`). `Cargo.lock` pins its dependencies.

1. Set `CARGO_HOME` and `CARGO_TARGET_DIR` to folders with enough room. The build output takes about 300 MB.
2. Go to `engine/tools/convert`. The file `.cargo/config.toml` there holds the build flags.
3. Run `cargo test --release`.
4. Run `cargo build --release`. The tool is `release/convert` in the target folder.

## Make a tree

The export is that of `tools/hero/export_source.py`, `tools/hero/export_usd.py` or `tools/b3/export_parts.py`.

1. Run `convert --cache <cache dir> --check tree <tree> <export dir> <store dir>`.
2. For a tree of the forest, add `--trees tools/b3/forest_trees.json`.

## Make a rock or a cave wall

`solid` reads a solid scanned mesh from a `.gltf` or `.glb` file: one or more materials, with uvs, with or without normals.
The result is one asset in the usual store format. Its materials are the numbers of the file, and textures are not part of it.

1. Run `convert --threads 8 --check solid <id> <file> <out dir>`.
2. Read the figures in `<out dir>/build.json`.
3. To compare the levels with the source, add `--measure`. It takes about half as long again.

How it works (`src/solid.rs`):

- It welds the vertices on the asset's grid: 65,536 steps along the longest side. It drops triangles that the grid flattens and triangles that are there twice.
- Clusters of up to 128 triangles form groups of about 16. A group is simplified to half its triangles by meshoptimizer's edge collapse, and its border to other groups stays. The steps end at a coarse root.
- The error of a group is measured in metres, and it is a largest distance. It is taken from the new surface to the source, and from the source's vertices to the new surface. So `tau` bounds it in pixels as for a tree.
- Each group is simplified with moved vertices and with kept vertices. The better one stays.
- The collapse can eat a thin fin and count almost no error for it. The measurement finds this, holds the triangles at that place and simplifies the group again.
- A group that the seams of the texture stop may cross them. The uvs of such triangles can lie in a wrong piece of the atlas. No collapse crosses a border of two materials.

Options of `solid`:

- `--hold-borders` keeps each vertex of an open border at every level. The root then cannot get smaller than the border. Without it, a border moves within the level's error. Use it for pieces that share a border line.
- `--clusterlod` builds the scheme of meshoptimizer's clusterlod demo, written from its description, with its own estimate as the error. It serves as the reference.
- `--drift <w>` counts `w` times the slide of the texture along the surface as error of a group. The default is 0. It
  gives more triangles to a level: a cave wall had 214,000 in place of 18,800 at 47 mm error with 0.125.
- `--normal`, `--slide`, `--group`, `--again` and `--no-update` set the fields of `SolidOpts`.

## The pictures of a rock at every level

`atlas` reads the mesh and the pictures of a scan. It writes each level of each picture as a plain numpy file.

1. Run `convert --threads 6 atlas <file> <out dir> <colour.png> <normal.png> [occlusion.png]`.

An 8K set takes about 12 s. The files of level `l` in `<out dir>` are these (`src/atlas.rs`):

| file | content |
| --- | --- |
| `c.<l>.npy` | the colour, averaged in linear light |
| `n.<l>.npy` | the normal of the source surface in the space of the model |
| `t.<l>.npy` | the scan's own normal map, x and y, the two finest levels |
| `o.<l>.npy` | the occlusion |

The tool draws the triangles into the texture atlas. A texel under no triangle takes the colour round it, and it has no
weight in the coarser levels. In the scans of the cave 22 to 32 % of the atlas is such empty space.

## Make a store of rocks

`tools/rock_store.ts` makes one store from the folders that `convert solid` writes. Every piece gets a plain grey material,
and the store gets a plain grey ground. Real textures take their place in the catalog later.

1. Run `convert --threads 8 solid <piece> <file> <built dir>/<piece>` for each piece.
2. Run `bun tools/rock_store.ts <built dir> <store dir>`.
3. Run `convert check <store dir>`.

The pages keep their bytes. They go into packed files of at most 256 KiB, the coarse levels first. `<piece>/root.bin` holds
the coarsest pages of a piece alone.

## Make a scene from a layout

A layout is a JSON file that places pieces in space: a position, a rotation (a quaternion) and a uniform scale each. It also
holds a height map of the sand, cameras, the sun and plain triangles that keep the light out. `Layout` in
`tools/cave_scene.ts` names the fields.

1. Make the store of rocks. Its piece names are the names in the layout.
2. Run `bun tools/cave_scene.ts <layout.json> <store dir> <store dir>/<scene>`.
3. Run `bun tools/check_scene.ts <store dir>/<scene>/<scene>.scene.json`.
4. Run `convert check <store dir>/<scene>`.

How the scene holds the places:

- A scene instance has x, z and a turn alone. So each piece becomes an assembly (`docs/scene.md`). Its places are part instances, and one instance of the assembly stands in the scene.
- A part instance holds a rounded rotation. The middle of the piece stays within a millimetre, and the tool prints the largest move of a corner.
- A part instance holds a scale over 1/16. The tool builds an assembly of smaller stones 2, 4 or more times larger, and the scene draws it smaller again.
- The scene asks for the page slots of its rocks (`geometry.slots`). `--slots=<n>` sets the number, and 1536 is the default.
- A layout may name copies of a piece with fewer triangles (`light_version_of`). The scene takes the piece itself, because the engine chooses the level.
- The sand becomes the terrain, with the same step. Past the map's edge the height of the edge goes on.
- The plain triangles become one more piece, `walls`. With `--mark` they are red, so a picture shows where they can be seen.
- `--scans=<pattern>` names the pieces that take an error of two pixels in place of one (`tau` in `docs/scene.md`). The default is `^khs_`.
- The cameras become views. A view has no field of view, so the host sets it (`setCamera({ fov })`).

## Make the store of a forest

1. Make each tree, as above, into `<built dir>/<tree>`.
2. Run `convert --source <store of the models> forest <built dir>/rest`. It makes every asset that has models without leaf cards.
3. Run `convert --source <store of the models> --check store <new store dir> <built dir>/rest <built dir>/<tree> ...`.

`forest` reads images with Python and PIL. The variable `CONVERT_PYTHON` names another Python.

## Options

- `--threads <n>` caps the threads. The result does not depend on their number.
- `--cache <dir>` keeps each finished part, tube and crown. A run that was stopped goes on from there. The key of a file
  is a hash of its input and its options. A change of the algorithm needs a new `VERSION` in `src/cache.rs`.
- `--check` reads the result back. `convert check <store dir>` does it alone. It checks the checksums, the page layout,
  the hierarchy, the dependencies and the part instances. `tools/b3/check.ts` checks more: cracks, holes and likeness.

## Damaged input

`tree` reads every file of the export before it starts (`src/input.rs`). It refuses a fault with one line and exit code 1.
The line names the file, the element and the reason.

- Each number is finite. Each file holds the number of elements that `meta.json` names.
- Each corner of a triangle names a vertex that exists.
- Each instance names a part of the library, has a size over zero and a turn of length 1.
- An image holds the texels of its size.

## How the source is divided

| file | work | TypeScript |
| --- | --- | --- |
| `simplify.rs`, `mesh.rs` | clusters, groups, edge collapse, levels of a part | `b3/build.ts` |
| `geom.rs`, `num.rs` | spheres, distances, a tree of boxes, the arithmetic of JavaScript | `b3/lib.ts` |
| `sample.rs`, `voxel.rs` | samples of a surface, bricks and voxels | `b3/voxel.ts` |
| `cover.rs` | outlines from many directions, the fit of the coverage | `hero/cover.ts` |
| `pieces.rs`, `coarse.rs` | levels of leaves and twigs, their coarsest shapes | `hero/pieces.ts`, `hero/coarse.ts` |
| `skeleton.rs` | levels of trunk and branches, tube by tube | `hero/skeleton.ts` |
| `tree.rs` | one tree: library, skeletons, crowns, instances | `hero/build.ts` |
| `forest.rs`, `store.rs` | the other assets, and one store of all | `b3/forest.ts`, `b3/store.ts` |
| `pages.rs`, `codec.rs` | pages, index, checksums, compression | `b3/build.ts`, `src/store` |
| `cache.rs`, `check.rs` | the cache of finished work, the check of a store | none |
| `input.rs` | the export's files, checked as they are read | none |

## Rules for a change

- A sum of floating-point numbers has a fixed order. Threads may compute the terms, and one thread adds them.
- `hyp3` in `num.rs` copies `Math.hypot` of the JavaScript engine, rounding included. The result of a comparison
  depends on its last bit.
- The levels of one large piece use speculation. Threads test the next collapses together, and one thread accepts them in
  order. A test is done again when an accepted collapse has changed its neighbourhood.
- A piece of more than 300,000 triangles (`LONG` in `pieces.rs`) has one rule of its own. A collapse that waits for room in
  the piece's area comes back when the room is there. The TypeScript converter tries all of them again at each turn of the
  area, which takes hours on the oak's trunk. The two rules gave the same oak.
- Clusters and groups lie in flat arrays. A step that makes many of them returns lists, and the caller joins them in order.
