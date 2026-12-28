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
| `atlas.json` | `side`: the metres that the whole picture spans on the rock. `colour`: its texels a side. `mean`: the mean colour of the charts in linear light. `open`, `second`: the means of the first and the second channel of the occlusion picture |

The tool draws the triangles into the texture atlas. A texel under no triangle takes the colour round it, and it has no
weight in the coarser levels. In the scans of the cave 22 to 32 % of the atlas is such empty space.

## The textures of the rocks

`tools/rock_tiles.py` makes the texture tiles of a store from the levels that `atlas` writes. It needs Python with numpy and with a
Pillow that writes AVIF.

1. Run `convert atlas` for each piece into `<atlas dir>/<piece>`.
2. Run `python tools/rock_tiles.py tiles <atlas dir> <store dir>`. A run that was stopped goes on where it was.
3. Run `python tools/rock_tiles.py index <atlas dir> <store dir>`. It writes `<store dir>/tex.json`, and the roots of all pieces into `<store dir>/roots.bin`.
4. Name the index in the scene document (`docs/scene.md`, "Texture tiles").

An 8K piece has 341 tiles and takes about 150 s with 5 processes on a Ryzen 7 2700X, and a set of 4K about 40 s. Each process
holds one tile, so the memory stays under 200 MB a process.

The format:

- A tile shows 512 x 512 texels of one level and 8 more on each side. The finest level is 0. The level of one tile is the root of the piece.
- A tile is one file, `<piece>/t/<level>/<y>_<x>.bin`, and the root is `<piece>/t/root.bin`. The engine reads the roots from `roots.bin`, so a site needs no `root.bin`. The first 16 bytes hold a magic word, an xxh32 of what follows, and the lengths of the two pictures.
- The two pictures are AV1 data without their AVIF container of 275 bytes. The index holds the container once for each kind.
- The colour is 4:2:0. The normal is 4:4:4, and it has half the size where the scan's normal map has half the size of its colour.
- Level 0 holds the scan's normal map in red and green and the occlusion in blue. The other levels hold the normal `n` of the source surface in the model's space as `128 + 127.5 n (0.5 + 0.5 occlusion)`.
- The quality is 48 for level 2 and coarser, and for every level whose texel is over 1 mm on the rock. Level 1 has 40. Level 0 has 40 down to a texel of 0.5 mm, and 32 below.
- Each picture carries the numbers of a film grain (AV1 6.8.20) that stands for 0.8 of the fine detail that the coder left out. The decoder makes the grain again. The seed comes from the name of the tile.
- The normals of level 1 and coarser carry no grain. Their length is the occlusion, and the grain would be dark speckle.

`index` has one option. `--rough x` is the roughness of a piece whose picture names none (0.85).

The index gives for each piece: `size` (texels a side), `metres` (what the whole picture spans on the rock), `rough`, `mean` (the mean colour in
linear light), `open` (the mean occlusion) and the bytes of each tile.

The colours of the scans do not fit together, and a scene gives each piece a tint (`docs/scene.md`, "Texture tiles"). To make the tints:

1. Write a file with the mean colour of each family in linear light, by the start of a piece's name: `{ "cliff": [0.41, 0.37, 0.34], ... }`.
2. Run `python tools/rock_tiles.py tint <atlas dir> <scene file> <family file>`. It writes `textures.tint` of the scene and no tile.

A piece takes the saturation that its family needs, and at least 0.6. Then a gain for each channel brings the mean of the picture to the family's.
The longest start of a name counts. A fourth number of a family is `even` of the tint.

Some scans hold less than a near view shows. The projection of their photographs left smears. A scene can lay one repeating tile of fine rock
over them (`docs/scene.md`, "Texture tiles"). To make it:

1. Run `python tools/rock_tiles.py detail <atlas dir> <piece> <level> <y> <x>`. It takes 512 texels of a scan from that place and writes the piece `detail` into `<atlas dir>`. Its edges run into each other. Whatever is wider than 28 texels leaves, so that the repeat does not show.
2. Run `tiles` for `detail`, and then `index`.
3. Name it in the scene document.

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
- The new document keeps the look of the one that it replaces. `--like=<scene.json>` names another one, for a scene in a new folder. The layout gives the terrain, the pieces, the places, the direction of the sun and the views. All other fields stay, for example `geometry.tau`, `textures.tint`, `textures.detail`, `sky` and fields that the tool does not know. The tool prints the pieces that have no tint.
- The scene asks for the page slots of its rocks (`geometry.slots`). `--slots=<n>` sets the number, and 1536 is the default of a first scene.
- A layout may name copies of a piece with fewer triangles (`light_version_of`). The scene takes the piece itself, because the engine chooses the level.
- The sand becomes the terrain, with the same step. Past the map's edge the height of the edge goes on.
- The plain triangles become one more piece, `walls`. With `--mark` they are red, so a picture shows where they can be seen.
- `--scans=<pattern>` names the pieces that take an error of two pixels in place of one (`tau` in `docs/scene.md`). The default is `^khs_`.
- The cameras become views. A view keeps the field of view (`fov`) that the old document gives it. Without one it has the layout's `fov_x_deg` as the width of a 16:9 picture.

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
