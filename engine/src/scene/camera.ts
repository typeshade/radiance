// A camera and the lead the page fetches ahead by: the types the need estimate (units/need.ts), the camera
// paths (scene/path.ts) and the frame values (frame/uniforms.ts) share.
export interface Camera { readonly pos: readonly [number, number, number]; readonly yaw: number; readonly pitch: number; readonly fov: number; readonly eye: number; readonly aspect: number; readonly height: number }
export interface Lead { readonly metres: number; readonly angle: number }
