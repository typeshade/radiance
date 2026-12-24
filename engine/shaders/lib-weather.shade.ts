"use typeshade";

// The weather of a scene (docs/weather.md; src/units/weather.ts fills it): what has come over its rocks since they stood there.
export class Weather {
  dust: vec4;    // x: how much dust lies (0..1), y: how far its edge follows the noise, z: how far a thin film of it reaches, w: 1 / metres of the ground's texture
  foot: vec4;    // x: how high the ground stands up the rocks (m), y: metres across the terrain, z: how far the noise moves that height (0..1), w: how damp the rock is over that (0..1)
  drip: vec4;    // rgb: colour of the drip streaks (linear light), w: how many there are (0..1)
  count: vec4;   // x: the places, y: 1 with a painting, z: how much paler than the ground the dust is (a factor), w: 0 where terrain.shade.ts draws the ground, else 1 + the layer of the fine ground that sand.shade.ts draws
  at: array<vec4, 12>;      // a place: xyz its middle, w how strong it is
  inv: array<vec4, 12>;     // xyz: 1 / its half sizes, w: how far it runs down in streaks (0..1)
  colour: array<vec4, 12>;  // rgb: its colour (linear light; for a damp place a factor on the rock's), w: how damp it is (0..1)
  artAt: vec4;   // the painting: xyz its middle, w how strong the paint is
  artX: vec4;    // xyz: to the right along the wall, 1 / its width long
  artY: vec4;    // xyz: up, 1 / its height long
  artZ: vec4;    // xyz: out of the wall, 1 / its half depth long, w: how worn it is (0..1)
}
