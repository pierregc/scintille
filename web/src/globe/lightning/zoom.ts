import { CHANNEL } from './channel';
import { intensityScale } from './intensity';
import { glslFloat as f } from './profile';

/** How flash sizes follow the zoom, from the km per CSS pixel at the flash; see docs/immersive-view.md. */
export const ZOOM = {
	/** Glow compensation is minimal below `nearKmPerPx` and full above `farKmPerPx`. */
	nearKmPerPx: 0.3,
	farKmPerPx: 3,
	/** Rules of the floor fade out from `nearKmPerPx` to this zoom, where storm views screen-blend glows again. */
	floorKmPerPx: 1,
	/** Storm views fade screen-blended glows in under the max-blended ones from this zoom to `floorKmPerPx`. */
	blendFromKmPerPx: 0.7,
	/** Glow radius over the observed radius near the floor, weakest to strongest flash. */
	nearGlow: [1, 2],
	/** Glow radius over the observed radius from afar, times `intensityScale`. */
	farGlow: 4,
	/** Smallest glow radius, CSS px, times `intensityScale`: distant flashes stay points. */
	pointPx: 5,
	/** Channel opacity rises while its half length grows over this range, CSS px. */
	revealPx: [6, 18],
	/** Share of the bloom kept near the floor, where glows are resolved and need no halo to be seen. */
	nearBloom: 0.1,
	/** Glow level at `nearKmPerPx` on the ramp from afar, and at the floor where the cloud light does not show. */
	glowLevel: 0.4,
	/** Glow level at the floor, where the lit cloud and the channels carry the flash. */
	nearGlowLevel: 0.15,
	/** Glow level seen straight down from close, where the sprite shows face on: from `faceOn[1]` facing to `faceOn[0]`, tilted views keep theirs. */
	faceOnLevel: 0.5,
	faceOn: [0.82, 0.95],
	/** Glow level of a flickering flash over the map, by day as by night and at any tilt. */
	mapGlowLevel: 0.8,
} as const;

/** Phones draw lightning as a view of `viewHeight` CSS px would, shrunk to their screen, and dim the glows near the floor. */
export const PHONE = { viewHeight: 1080, nearLevel: 0.6 } as const;

/** CSS px of a `heightPx` tall view per px of the sizes above. */
export function viewScale(heightPx: number, phone: boolean): number {
	return phone && heightPx > 0 ? Math.min(1, heightPx / PHONE.viewHeight) : 1;
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const smoothstep = (a: number, b: number, x: number): number => {
	const t = clamp01((x - a) / (b - a));
	return t * t * (3 - 2 * t);
};

/** 0 near the floor, 1 from afar. */
export function farness(kmPerPx: number): number {
	return smoothstep(0, 1, Math.log(kmPerPx / ZOOM.nearKmPerPx) / Math.log(ZOOM.farKmPerPx / ZOOM.nearKmPerPx));
}

/** Bloom strength for a view of `kmPerPx` from the camera height, out of the full `strength`. */
export function bloomStrength(kmPerPx: number, strength: number): number {
	return strength * (ZOOM.nearBloom + (1 - ZOOM.nearBloom) * farness(kmPerPx));
}

/** 1 at the floor, 0 from `floorKmPerPx`: the weight of the rules of the floor. */
export function nearFloor(kmPerPx: number): number {
	return 1 - smoothstep(0, 1, Math.log(kmPerPx / ZOOM.nearKmPerPx) / Math.log(ZOOM.floorKmPerPx / ZOOM.nearKmPerPx));
}

/** Share of a storm view's glow drawn with max blending: 1 up to `blendFromKmPerPx`, 0 from `floorKmPerPx`, where screen blending has fully faded in. */
export function maxBlendShare(kmPerPx: number): number {
	return 1 - smoothstep(0, 1, Math.log(kmPerPx / ZOOM.blendFromKmPerPx) / Math.log(ZOOM.floorKmPerPx / ZOOM.blendFromKmPerPx));
}

/** Bloom radius for a view of `kmPerPx`: `near` at the floor, `far` from `floorKmPerPx`. */
export function bloomRadius(kmPerPx: number, near: number, far: number): number {
	const w = nearFloor(kmPerPx);
	return far * (1 - w) + near * w;
}

/** Level of the round glow, out of its full brightness: `nearLevel` at the floor, the ramp from `rampLevel` to 1 from `floorKmPerPx`. */
export function glowShare(kmPerPx: number, nearLevel: number = ZOOM.nearGlowLevel, rampLevel: number = ZOOM.glowLevel): number {
	const far = rampLevel + (1 - rampLevel) * farness(kmPerPx);
	const w = nearFloor(kmPerPx);
	return far * (1 - w) + nearLevel * w;
}

/** Share of the glow kept as the view looks straight down at it (`facing`, cosine of the view angle), from close only. */
export function faceOnShare(facing: number, kmPerPx: number): number {
	const w = smoothstep(ZOOM.faceOn[0], ZOOM.faceOn[1], facing) * (1 - farness(kmPerPx));
	return 1 + (ZOOM.faceOnLevel - 1) * w;
}

/** Glow radius in km of a flash of observed radius `radiusKm`; the point floor stays in CSS px whatever the `viewScale`. */
export function glowRadiusKm(radiusKm: number, intensity: number, kmPerPx: number, scale = 1): number {
	const i = clamp01(intensity);
	const near = ZOOM.nearGlow[0] + (ZOOM.nearGlow[1] - ZOOM.nearGlow[0]) * i;
	const far = ZOOM.farGlow * intensityScale(i);
	const t = farness(kmPerPx * scale);
	return Math.max(radiusKm * (near + (far - near) * t), ZOOM.pointPx * kmPerPx * intensityScale(i));
}

/** Channel opacity in [0, 1]: channels keep their physical length and appear as they get readable. */
export function channelReveal(radiusKm: number, kmPerPx: number): number {
	return smoothstep(ZOOM.revealPx[0], ZOOM.revealPx[1], (radiusKm * CHANNEL.lengthScale) / kmPerPx);
}

/** GLSL twins; needs `intensityScale`. */
export const zoomGlsl = /* glsl */ `
float farness(float kmPerPx) {
	return smoothstep(0.0, 1.0, log(kmPerPx / ${f(ZOOM.nearKmPerPx)}) / ${f(Math.log(ZOOM.farKmPerPx / ZOOM.nearKmPerPx))});
}
float glowRadiusKm(float radiusKm, float intensity, float kmPerPx, float scale) {
	float i = clamp(intensity, 0.0, 1.0);
	float near = mix(${f(ZOOM.nearGlow[0])}, ${f(ZOOM.nearGlow[1])}, i);
	float far = ${f(ZOOM.farGlow)} * intensityScale(i);
	return max(radiusKm * mix(near, far, farness(kmPerPx * scale)), ${f(ZOOM.pointPx)} * kmPerPx * intensityScale(i));
}
float nearFloor(float kmPerPx) {
	return 1.0 - smoothstep(0.0, 1.0, log(kmPerPx / ${f(ZOOM.nearKmPerPx)}) / ${f(Math.log(ZOOM.floorKmPerPx / ZOOM.nearKmPerPx))});
}
float glowShare(float kmPerPx, float nearLevel, float rampLevel) {
	return mix(mix(rampLevel, 1.0, farness(kmPerPx)), nearLevel, nearFloor(kmPerPx));
}
float faceOnShare(float facing, float kmPerPx) {
	return mix(1.0, ${f(ZOOM.faceOnLevel)}, smoothstep(${f(ZOOM.faceOn[0])}, ${f(ZOOM.faceOn[1])}, facing) * (1.0 - farness(kmPerPx)));
}
float channelReveal(float radiusKm, float kmPerPx) {
	return smoothstep(${f(ZOOM.revealPx[0])}, ${f(ZOOM.revealPx[1])}, radiusKm * ${f(CHANNEL.lengthScale)} / kmPerPx);
}
`;
