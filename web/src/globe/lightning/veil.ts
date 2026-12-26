import type { Vec3 } from '../sun';
import { glslFloat as f } from './profile';
import { SKELETON } from './skeleton';

/** How the cloud layer hides or veils a channel, from its opacity where the line of sight leaves it; see docs/flash-profile.md. */
export const VEIL = {
	/** Opacity assumed in the cloud while the cloud layer is hidden or has no frame: a flash is always in a cloud. */
	fallback: 0.6,
	/** Width a channel in an opaque cloud spreads to just under its top and at its base, km. */
	topKm: 0.5,
	baseKm: 4,
	/** Light such a channel keeps, spread over its width. */
	level: 0.5,
	/** Below the cloud, `(1 - opacity)^(depth / slant)` of a channel's light comes through. */
	depth: 2,
	/** Share of the slant counted, as the limb thickening of the cloud layer. */
	limb: 0.6,
	/** Least light a channel keeps below any cloud, and a trace in the cloud; a trace spreads at most this many core widths (styled: from orbit a channel shows only in clear air). */
	trace: 0.3,
	traceWidth: 2,
	/** Under a cloud drawn in relief, channels stay this far under its top, km, their part in the cloud compressed at most to this share. */
	reliefMargin: 0.5,
	reliefMin: 0.3,
	/** Seen from above, a flash meets this share of the cloud's opacity: clouds slightly transparent over lightning (styled, ADR 0035). */
	through: 0.55,
	/** Share of the opacity kept for a channel in the cloud, and for any channel over the map, which has no clouds: crisp, still softer than a road (styled). */
	crisp: 0.2,
	/** Over these slant paths (1 / cosine of the view to the vertical, at most maxPath) the cloud crossed toward the eye veils a flash fully, spread that much farther: at a slant it reads inside the cloud. */
	slantPath: [1.5, 4],
	maxPath: 5,
} as const;

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Where the line of sight from `point` up to `eye` leaves the cloud shell of radius `shell` around the
 * Earth's centre (the origin): `point` itself when it is above the shell or the eye below it.
 */
export function cloudCrossing(point: Vec3, eye: Vec3, shell: number): Vec3 {
	const d: Vec3 = [eye[0] - point[0], eye[1] - point[1], eye[2] - point[2]];
	const reach = Math.hypot(...d);
	const c = dot(point, point) - shell * shell;
	if (c >= 0 || reach === 0) return point;
	const b = dot(point, d) / reach;
	const t = -b + Math.sqrt(b * b - c);
	return t < reach ? [point[0] + (d[0] * t) / reach, point[1] + (d[1] * t) / reach, point[2] + (d[2] * t) / reach] : point;
}

/** Share of a channel's light seen through a cloud of `opacity` above it, the line of sight `slant` (cosine) to the vertical. */
export function cloudTransmission(opacity: number, slant: number): number {
	return (1 - clamp01(opacity)) ** (VEIL.depth / mix(1, Math.max(slant, 0.05), VEIL.limb));
}

/** Share of its light a channel in clear air keeps under a cloud of `opacity`: what comes through, at least the trace. */
export function clearAirLight(opacity: number, slant: number): number {
	return Math.max(cloudTransmission(opacity, slant), VEIL.trace);
}

/**
 * Width (CSS px) and light share of a channel `heightKm` up inside a cloud of `opacity`, seen at `kmPerPx`: spread
 * deeper in the cloud (cloud flag 1), or kept a crisp trace (flag 2).
 */
export function cloudVeil(opacity: number, heightKm: number, kmPerPx: number, width: number, flag: number): { width: number; light: number } {
	const depth = clamp01((SKELETON.cloudTopKm - heightKm) / (SKELETON.cloudTopKm - SKELETON.cloudBaseKm));
	const spread = Math.max(width, (mix(VEIL.topKm, VEIL.baseKm, depth) * opacity) / kmPerPx);
	const veiled = flag > 1.5 ? Math.min(spread, VEIL.traceWidth * width) : spread;
	const light = (mix(1, VEIL.level, opacity) * width) / veiled;
	return { width: veiled, light: flag > 1.5 ? Math.max(light, VEIL.trace) : light };
}

/** How much of a flash's veil comes from the cloud crossed at a slant rather than from above, 0 to 1. */
export function grazingShare(slant: number): number {
	const path = Math.min(VEIL.maxPath, Math.max(1, 1 / Math.max(slant, 0.05)));
	const t = clamp01((path - VEIL.slantPath[0]) / (VEIL.slantPath[1] - VEIL.slantPath[0]));
	return t * t * (3 - 2 * t);
}

/**
 * Opacity an in-cloud channel meets seen at `slant`, and how many times farther the cloud spreads it: slightly
 * transparent from above, thickened by the cloud crossed toward the eye at a slant.
 */
export function seenThrough(opacity: number, slant: number): { opacity: number; reach: number } {
	const path = Math.min(VEIL.maxPath, Math.max(1, 1 / Math.max(slant, 0.05)));
	const grazing = grazingShare(slant);
	const thick = 1 - (1 - Math.min(Math.max(opacity, 0), 0.999)) ** mix(1, path, VEIL.limb);
	return { opacity: thick * mix(VEIL.through, 1, grazing), reach: mix(Math.sqrt(path), path, grazing) };
}

/**
 * Share of its light a segment `lengthPx` long keeps once the cloud spreads it from `width` to `veiled` px: a segment
 * shorter than that width overlaps its neighbours over it, so they share their light and a path does not add up to a
 * saturated tube.
 */
export function veilOverlap(lengthPx: number, width: number, veiled: number): number {
	return Math.min(1, Math.max(lengthPx, width) / veiled);
}

/** Relief lift under a cloud drawn with its top at `topKm`: the base heights are kept, the share the part in the cloud is compressed to, and a scale lowering everything when even that would rise over the top. */
export function reliefLift(topKm: number): [number, number, number] {
	const base = SKELETON.cloudBaseKm;
	const ceiling = topKm - VEIL.reliefMargin;
	const share = Math.min(1, Math.max(VEIL.reliefMin, (ceiling - base) / (SKELETON.cloudTopKm - base)));
	return [base, share, Math.min(1, Math.max(VEIL.reliefMin, ceiling / (base + (SKELETON.cloudTopKm - base) * share)))];
}

/** Height `z` km drawn under a `reliefLift`: a drop keeps its height under the base, the part in the cloud compresses toward the top. */
export function liftHeight(z: number, lift: [number, number, number]): number {
	return (z <= lift[0] ? z : lift[0] + (z - lift[0]) * lift[1]) * lift[2];
}

/** GLSL twins of `cloudCrossing`, `cloudTransmission`, `clearAirLight`, `grazingShare`, `seenThrough`, `cloudVeil`, `veilOverlap`, `reliefLift` and `liftHeight` (on a point), with the shell radius as a uniform. */
export const veilGlsl = /* glsl */ `
uniform float cloudShell;
vec3 cloudCrossing(vec3 point, vec3 eye) {
	vec3 d = eye - point;
	float reach = length(d);
	float c = dot(point, point) - cloudShell * cloudShell;
	if (c >= 0.0 || reach == 0.0) return point;
	d /= reach;
	float b = dot(point, d);
	float t = -b + sqrt(b * b - c);
	return t < reach ? point + d * t : point;
}
float cloudTransmission(float opacity, float slant) {
	return pow(1.0 - clamp(opacity, 0.0, 1.0), ${f(VEIL.depth)} / mix(1.0, max(slant, 0.05), ${f(VEIL.limb)}));
}
float clearAirLight(float opacity, float slant) {
	return max(cloudTransmission(opacity, slant), ${f(VEIL.trace)});
}
float grazingShare(float slant) {
	float path = clamp(1.0 / max(slant, 0.05), 1.0, ${f(VEIL.maxPath)});
	return smoothstep(${f(VEIL.slantPath[0])}, ${f(VEIL.slantPath[1])}, path);
}
vec2 seenThrough(float opacity, float slant) {
	float path = clamp(1.0 / max(slant, 0.05), 1.0, ${f(VEIL.maxPath)});
	float grazing = grazingShare(slant);
	float thick = 1.0 - pow(1.0 - clamp(opacity, 0.0, 0.999), mix(1.0, path, ${f(VEIL.limb)}));
	return vec2(thick * mix(${f(VEIL.through)}, 1.0, grazing), mix(sqrt(path), path, grazing));
}
vec2 cloudVeil(float opacity, float heightKm, float kmPerPx, float width, float flag) {
	float depth = clamp((${f(SKELETON.cloudTopKm)} - heightKm) / ${f(SKELETON.cloudTopKm - SKELETON.cloudBaseKm)}, 0.0, 1.0);
	float spread = max(width, mix(${f(VEIL.topKm)}, ${f(VEIL.baseKm)}, depth) * opacity / kmPerPx);
	float veiled = flag > 1.5 ? min(spread, ${f(VEIL.traceWidth)} * width) : spread;
	float light = mix(1.0, ${f(VEIL.level)}, opacity) * width / veiled;
	return vec2(veiled, flag > 1.5 ? max(light, ${f(VEIL.trace)}) : light);
}
float veilOverlap(float lengthPx, float width, float veiled) {
	return min(1.0, max(lengthPx, width) / veiled);
}
vec3 reliefLift(float topKm) {
	float ceiling = topKm - ${f(VEIL.reliefMargin)};
	float share = clamp((ceiling - ${f(SKELETON.cloudBaseKm)}) / ${f(SKELETON.cloudTopKm - SKELETON.cloudBaseKm)}, ${f(VEIL.reliefMin)}, 1.0);
	return vec3(${f(SKELETON.cloudBaseKm)}, share, clamp(ceiling / (${f(SKELETON.cloudBaseKm)} + ${f(SKELETON.cloudTopKm - SKELETON.cloudBaseKm)} * share), ${f(VEIL.reliefMin)}, 1.0));
}
vec3 liftPoint(vec3 p, vec3 lift) {
	return vec3(p.xy, (p.z <= lift.x ? p.z : lift.x + (p.z - lift.x) * lift.y) * lift.z);
}
`;
