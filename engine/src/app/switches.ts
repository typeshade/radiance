// Every URL switch of the page in one table. A switch marked `test` exists only in a test build: the
// shipped build replaces TEST_BUILD with false, and the bundler drops the branch and its code.
declare const TEST_BUILD: boolean;

export interface Switch<T> { readonly name: string; readonly def: T; readonly test: boolean; readonly what: string }

/** the debug views with a name (B3: the cluster draws by cluster, by page slot, by level) */
export const DEBUG_NAMES: Record<string, number> = { clusters: 7, pages: 8, levels: 9, parts: 27, mask: 28, indirect: 30 };

export const SWITCHES = {
  view: { name: 'view', def: 'deep', test: false, what: 'the named view of the scene to start in' },
  move: { name: 'move', def: '', test: false, what: 'how one moves at first (src/app/input.ts): walk, map (\'\': the one that suits the view\'s height)' },
  map: { name: 'map', def: 1, test: false, what: 'the map beside the walk: 1, or 0 (a scene with nothing to see from above: a cave)' },
  store: { name: 'store', def: '', test: false, what: 'the store folder, in place of the scene document\'s (may be on another site)' },
  scene: { name: 'scene', def: 'scenes/forest.scene.json', test: false, what: 'the scene document (docs/scene.md)' },
  par: { name: 'par', def: 32, test: false, what: 'files in flight after the first picture' },
  par0: { name: 'par0', def: 48, test: false, what: 'files in flight before the first picture' },
  budget: { name: 'budget', def: 0, test: false, what: 'GPU megabytes the streamed units may hold (0: the tier\'s)' },
  bc: { name: 'bc', def: 1, test: false, what: 'block-compress the images on the GPU at load when the adapter can (1), or keep them rgba8 (0)' },
  tier: { name: 'tier', def: '', test: false, what: 'the device tier: desktop, laptop or phone (\'\': detected)' },
  geo: { name: 'geo', def: 'auto', test: false, what: 'B3 geometry: auto (the models the cluster index holds from cluster pages: mesh clusters near, voxels far), mesh (cluster pages, no voxel drawn), voxel (cluster pages, the finest voxel level at any distance), lod (every model from its LOD files)' },
  geoindex: { name: 'geoindex', def: '', test: false, what: 'B3: the cluster index (engine-geo/1), relative to the page, in place of the scene document\'s' },
  geocards: { name: 'geocards', def: 0, test: false, what: 'B3b: models with leaf cards from cluster pages too (1; always with gi=1): card clusters near, voxels far' },
  geoslots: { name: 'geoslots', def: 0, test: false, what: 'the 64 KiB slots of the cluster page pool (0: the scene document\'s, else the tier\'s)' },
  tiles: { name: 'tiles', def: 1, test: false, what: 'the rocks with their texture tiles (1), or with their material\'s images alone (0)' },
  tileindex: { name: 'tileindex', def: '', test: false, what: 'the index of the texture tiles (engine-tiles/1), relative to the page, in place of the scene document\'s' },
  tileslots: { name: 'tileslots', def: 0, test: false, what: 'the texture tiles that the pool holds (0: the scene document\'s number, else the tier\'s)' },
  tau: { name: 'tau', def: 0, test: false, what: 'B3: the cluster cut\'s error bound, pixels (0: the scene\'s, else 1)' },
  suntau: { name: 'suntau', def: 0, test: false, what: 'the error bound of the casters in the near shadow map over tau: 2 makes the voxels of the crowns there half as wide, for more of them (0: 4)' },
  vtau: { name: 'vtau', def: 0, test: false, what: 'the error bound of the camera\'s voxels over tau: 1.5 draws half the voxels (0: the tier\'s)' },
  pixels: { name: 'pixels', def: 0, test: false, what: 'the most pixels to draw, in millions; the browser enlarges the canvas to the page (0: the tier\'s, 3.69 on a desktop; 8.3 draws a 4K page whole)' },
  raster: { name: 'raster', def: 'compute', test: false, what: 'who rasterises the voxels of about a pixel: compute (a visibility buffer, where the device has atomic-vec2u-min-max), hw (a triangle each)' },
  aa: { name: 'aa', def: '', test: false, what: 'the picture\'s edges: taa (one sample a pixel, gathered over the frames), msaa (four samples a pixel), none (one sample; \'\': the tier\'s)' },
  scale: { name: 'scale', def: 1, test: false, what: 'with aa=taa: the side of the drawn picture over the side of the one on the screen (0.67 or 0.75: fewer pixels to draw, a softer picture)' },
  expo: { name: 'expo', def: 0, test: false, what: 'the exposure of the picture: 0 measured from its light (or the scene document\'s own), else this number (1: the light as it is)' },
  bloom: { name: 'bloom', def: -1, test: false, what: 'the share of the bloom in the picture: 0 none (-1: the engine\'s)' },
  gi: { name: 'gi', def: 0, test: false, what: 'the indirect light: 0 by a rule, 1 gathered from the scene round the eye, so that it follows the sun (docs/gi.md)' },
  givox: { name: 'givox', def: 0.25, test: false, what: 'with gi=1: metres a voxel of the fine volume, 128 x 64 x 128 round the eye' },
  giratio: { name: 'giratio', def: 4, test: false, what: 'with gi=1: how many times larger the voxels of the coarse volume are' },
  air: { name: 'air', def: -1, test: false, what: 'the light in the air, with the sun\'s beams (docs/air.md): 1 on, 0 off (-1: on where the scene document has a sky.air)' },
  sand: { name: 'sand', def: -1, test: false, what: 'the bare ground that the shader makes (docs/sand.md): 1 or -1 where the scene document has a terrain.sand, 0 off' },
  weather: { name: 'weather', def: 1, test: false, what: 'the weather over the rocks, where the scene document has one (docs/weather.md): 1, or 0 (off)' },
  shadow: { name: 'shadow', def: '', test: false, what: 'the edge of the sun\'s shadow near the eye: soft (as wide as the sun makes it), narrow (one narrow filter, fewer reads), rays (every caster as wide as the sun makes it, with aa=taa, else soft), rays2 (the same with more reads); \'\': the tier\'s, rays on a desktop and a laptop, narrow on a phone' },
  trim: { name: 'trim', def: 1, test: true, what: 'test the triangles of the clusters one by one before they are drawn: 1, or 0 (an A/B)' },
  occ: { name: 'occ', def: 'auto', test: false, what: 'leave out the clusters that the picture\'s own depth hides: auto (while enough of them hide to pay for the test), 1 (always), 0 (never)' },
  res: { name: 'res', def: '', test: true, what: 'a fixed picture size WxH' },
  time: { name: 'time', def: -1, test: true, what: 'a held clock (the wind), seconds' },
  shot: { name: 'shot', def: 0, test: true, what: 'keep the canvas readable for a picture test' },
  detail: { name: 'detail', def: 1, test: true, what: 'the ground detail tiles on (1) or off (0)' },
  adapt: { name: 'adapt', def: -1, test: true, what: 'the eye\'s adaptation to the shade: 0 off, 1 on (-1: on, the meshes cast shade)' },
  debug: { name: 'debug', def: 0, test: true, what: 'a debug view (opts.y): see terrain.shade.ts and mesh.shade.ts fs; clusters (7), pages (8) and levels (9) colour the cluster draws; parts (27) colours the part instances\' clusters by part (engine-geo/2), the plants\' own grey' },
} as const satisfies Record<string, Switch<string | number>>;

export type Switches = { -readonly [K in keyof typeof SWITCHES]: (typeof SWITCHES)[K]['def'] extends number ? number : string };

export function readSwitches(query: string, testBuild: boolean = typeof TEST_BUILD !== 'undefined' && TEST_BUILD): Switches {
  const q = new URLSearchParams(query), out: Record<string, string | number> = {};
  for (const [k, s] of Object.entries(SWITCHES) as [string, Switch<string | number>][]) {
    const raw = testBuild || !s.test ? q.get(s.name) : null;
    out[k] = raw === null ? s.def : typeof s.def === 'number' ? Number(DEBUG_NAMES[k === 'debug' ? raw : ''] ?? raw) : raw;
  }
  return out as Switches;
}
