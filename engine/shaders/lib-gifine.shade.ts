"use typeshade";

// What more ways than the kept 32 say of a cell of the indirect light (docs/gi.md, More ways at rest). The 32 ways of a cell are always the same, so
// their error stays at its place in the world. At rest the cell looks along SETS times as many others, and the difference is kept:
// - how much more or less of the sky it sees, and where. That is a matter of the place alone, so it holds under every sun;
// - how many times brighter what it sees is, and where that lies. That belongs to one light, so it fades when the light changes.
// It declares no binding, so a test runs each function on the CPU.
import { Rgb9e5 } from "./math/packed.shade.ts";

/** sets of 32 other ways that a cell looks along at rest */
export const SETS: u32 = 8;
/** how many stops brighter or darker the ways that are kept can be made */
const STOPS: f32 = 2.;
export const GREY: vec3 = vec3(0.2126, 0.7152, 0.0722);

/** What some ways of a cell found, as a mean over them */
export class Found {
  sky: vec4;     // xyz the ways that came to the sky (their sum), w how many
  light: vec3;   // the light of what the others met
  from: vec3;    // where that comes from: the mean way, weighed by its light

  static unpack(w: vec4u): Found {
    return { sky: vec4(unpack2x16snorm(w.x), unpack2x16snorm(w.y)), light: Rgb9e5.unpack(w.z), from: unpack4x8snorm(w.w).xyz };
  }
  pack(): vec4u {
    return vec4u(pack2x16snorm(this.sky.xy), pack2x16snorm(this.sky.zw), Rgb9e5.pack(this.light), pack4x8snorm(vec4(this.from, 0.)));
  }
  /** the mean of this and of `more`, which has the share t of all ways */
  and(more: Found, t: f32): Found {
    const a = dot(this.light, GREY) * (1. - t);
    const b = dot(more.light, GREY) * t;
    return { sky: mix(this.sky, more.sky, t), light: mix(this.light, more.light, t), from: (this.from * a + more.from * b) / max(a + b, 0.0000001) };
  }
}

/** What is to be done to the 32 ways of a cell. All words zero: nothing */
export class Mend {
  sky: vec4;     // is added to Found sky
  gain: vec3;    // stops / STOPS, for each colour of the light
  sure: f32;     // 0: the cell has its 32 ways alone, 1: it has all
  from: vec3;    // is added to Found from

  static unpack(w: vec4u): Mend {
    const g = unpack4x8snorm(w.z);
    return { sky: vec4(unpack2x16snorm(w.x), unpack2x16snorm(w.y)), gain: g.xyz, sure: g.w, from: unpack4x8snorm(w.w).xyz };
  }
  pack(): vec4u {
    return vec4u(pack2x16snorm(this.sky.xy), pack2x16snorm(this.sky.zw), pack4x8snorm(vec4(this.gain, this.sure)), pack4x8snorm(vec4(this.from, 0.)));
  }
  /** what makes `all` of `few` */
  static between(few: Found, all: Found): Mend {
    const least = vec3(0.000001);
    return { sky: all.sky - few.sky, gain: clamp(log2(max(all.light, least) / max(few.light, least)) / STOPS, vec3(-1.), vec3(1.)), sure: 1., from: (all.from - few.from) * 0.5 };
  }
  /** the share t of the way to `to` */
  toward(to: Mend, t: f32): Mend {
    return { sky: mix(this.sky, to.sky, t), gain: mix(this.gain, to.gain, t), sure: mix(this.sure, to.sure, t), from: mix(this.from, to.from, t) };
  }
  /** another light: the share t of what belongs to the last one goes */
  faded(t: f32): Mend {
    return { sky: this.sky, gain: this.gain * (1. - t), sure: this.sure, from: this.from * (1. - t) };
  }
  /** the sky that a cell sees whose own ways found `sky` */
  skyOf(sky: vec4): vec4 {
    const share = clamp(sky.w + this.sky.w, 0., 1.);
    const way = sky.xyz + this.sky.xyz;
    return vec4(way * min(1., share / max(length(way), 0.0000001)), share);
  }
  /** is added to the mean way of the light of what they met */
  turn(): vec3 {
    return this.from * 2.;
  }
  /** how many times brighter each colour is */
  times(): vec3 {
    return exp2(this.gain * STOPS);
  }
}
