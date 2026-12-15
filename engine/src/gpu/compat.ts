// The compatibility check of a pipeline against a pass, done before setPipeline, so that a pipeline a
// pass cannot take is left out with its draws and named (the live page's D.misfit, diag.js), instead of
// the browser refusing the whole pass. Pure: descriptors only.

export interface PassFormat { readonly colors: readonly string[]; readonly depth: string | null; readonly samples: number }
export interface PipelineFormat { readonly colors: readonly string[]; readonly depth: string | null; readonly samples: number; readonly fragment: boolean; readonly label: string }

/** Why a pipeline does not fit a pass ('' when it fits). */
export function misfit(pass: PassFormat, pipe: PipelineFormat): string {
  if (pass.samples !== pipe.samples) return `${pipe.label}: ${pipe.samples} samples, the pass has ${pass.samples}`;
  if ((pass.depth ?? '') !== (pipe.depth ?? '')) return `${pipe.label}: depth ${pipe.depth ?? 'none'}, the pass has ${pass.depth ?? 'none'}`;
  if (pass.colors.length !== pipe.colors.length) return `${pipe.label}: ${pipe.colors.length} colour targets, the pass has ${pass.colors.length}`;
  for (let i = 0; i < pass.colors.length; i++) if (pass.colors[i] !== pipe.colors[i]) return `${pipe.label}: colour ${i} is ${pipe.colors[i]}, the pass has ${pass.colors[i]}`;
  return '';
}

/** WebKit refuses a render pipeline without a fragment stage (seen on iPhone: `render #30 mesh:vs`).
 *  A depth-only pipeline gets a fragment entry with no targets there: the shadow passes then draw with
 *  `fsShadow` (it discards cut-out texels) for opaque parts too. */
export function needsFragment(info: { readonly vendor?: string; readonly userAgent?: string }): boolean {
  const ua = info.userAgent ?? '';
  return (/AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg\//.test(ua)) || (info.vendor ?? "").toLowerCase() === "apple";
}
