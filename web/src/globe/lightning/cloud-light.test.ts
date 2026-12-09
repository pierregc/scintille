import { describe, expect, it } from 'vitest';
import { cloudsFragmentShader } from '../clouds/clouds.glsl';
import { channelHash, cloudDrift, cloudDriftGlsl, flashKind, flashTiming } from './channel';
import { isGround } from './kind';
import {
	CLOUD_LIGHT,
	cloudLightDay,
	cloudLightGlsl,
	cloudPatch,
	cloudPatchGlsl,
	patchEdge,
	patchEdgeGlsl,
	sharpenExponent,
} from './cloud-light';
import { flashLightGlsl, lightMapFragmentShader, lightMapVertexShader } from './light-map.glsl';
import { glslFloat as f } from './profile';

/** The kind of a short, small flash (never a crawler). */
const kindOf = (seed: number) => flashKind(seed, 100, 50);

/** Farthest point of a flash's fitted patch, in splat radii, over `n` directions. */
function patchFarthest(seed: number, own = 1, n = 3600): number {
	const { aspect, fit } = cloudPatch(seed, own);
	let far = 0;
	for (let k = 0; k < n; k++) {
		const t = (k * 2 * Math.PI) / n;
		far = Math.max(far, patchEdge(t, seed, own) * fit * Math.hypot(Math.cos(t), Math.sin(t) / aspect));
	}
	return far;
}

describe('cloudPatch', () => {
	const seeds = Array.from({ length: 500 }, (_, i) => (i + 0.5) / 500);

	it('draws an elongated, irregular patch whose farthest point is the splat radius', () => {
		for (const seed of seeds) {
			const { aspect } = cloudPatch(seed);
			expect(aspect).toBeGreaterThanOrEqual(CLOUD_LIGHT.aspectMin);
			expect(aspect).toBeLessThanOrEqual(CLOUD_LIGHT.aspectMax);
			expect(patchFarthest(seed)).toBeGreaterThanOrEqual(1 - 1e-9);
			expect(patchFarthest(seed)).toBeLessThan(1.02);
		}
		const edges = seeds.map((seed) => patchEdge(seed * 7, seed));
		expect(Math.max(...edges) - Math.min(...edges)).toBeGreaterThan(0.3);
	});

	it('lies along the drift of in-cloud flashes and the in-cloud feed of ground flashes', () => {
		expect(seeds.some((s) => isGround(kindOf(s)))).toBe(true);
		for (const seed of seeds) {
			const { heading } = cloudPatch(seed);
			// The heading every skeleton runs its first leader along (skeleton.test.ts).
			expect(heading).toBe(channelHash(seed, 1) * 2 * Math.PI);
			if (isGround(kindOf(seed))) continue;
			const [east, north] = cloudDrift(0.05, 10, seed, kindOf(seed), flashTiming(kindOf(seed), 10, 0.3, seed));
			expect(Math.abs(east * Math.sin(heading) - north * Math.cos(heading))).toBeLessThan(1e-9);
		}
		expect(cloudDriftGlsl).toContain('channelHash(seed, 1.0)');
		expect(cloudPatchGlsl).toContain('float heading = channelHash(seed, 1.0) * 6.28318531;');
	});

	it('draws its aspect and lobes independently of the leader pace and the ground channel choices', () => {
		const correlation = (xs: number[], ys: number[]) => {
			const [mx, my] = [xs, ys].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
			const cov = xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0);
			return cov / Math.sqrt(xs.reduce((a, x) => a + (x - mx) ** 2, 0) * ys.reduce((a, y) => a + (y - my) ** 2, 0));
		};
		const aspects = seeds.map((seed) => cloudPatch(seed).aspect);
		const lobes = seeds.map((seed) => patchEdge(Math.PI / 4, seed));
		// Draws 4 (leader pace), 5 (steep or shallow drop) and 6 (second ground contact) belong to the channel.
		for (const k of [4, 5, 6]) {
			const draw = seeds.map((seed) => channelHash(seed, k));
			expect(Math.abs(correlation(aspects, draw))).toBeLessThan(0.15);
			expect(Math.abs(correlation(lobes, draw))).toBeLessThan(0.15);
		}
	});

	it('is round where the splat floor, not the footprint, sets the size', () => {
		for (const seed of seeds.slice(0, 20)) {
			expect(cloudPatch(seed, 0)).toMatchObject({ aspect: 1, fit: 1 });
			expect(patchEdge(1, seed, 0)).toBe(1);
			expect(patchFarthest(seed, 0.5)).toBeLessThan(1.02);
		}
	});
});

describe('cloud light shares', () => {
	it('keeps all of it at night and a trace over sunlit cloud', () => {
		expect(cloudLightDay(-0.2)).toBe(1);
		expect(cloudLightDay(CLOUD_LIGHT.dayFrom)).toBe(1);
		expect(cloudLightDay(CLOUD_LIGHT.dayTo)).toBeCloseTo(CLOUD_LIGHT.dayLevel, 9);
		expect(cloudLightDay(0.9)).toBeCloseTo(CLOUD_LIGHT.dayLevel, 9);
	});

	it('sharpens the light map near the floor only', () => {
		expect(sharpenExponent(0)).toBe(CLOUD_LIGHT.sharpen);
		expect(sharpenExponent((3 * 400) / 6371)).toBeGreaterThan(1.2);
		expect(sharpenExponent(Math.PI / 2)).toBe(1);
	});
});

describe('the GLSL consumers share the cloud light numbers', () => {
	it('splats the whole footprint on bright pulses and a patch between them, the whole footprint under reduced motion', () => {
		expect(lightMapVertexShader).toContain(`float full = mix(1.0, smoothstep(${f(CLOUD_LIGHT.fullFrom)}, ${f(CLOUD_LIGHT.fullTo)}, pulse), flicker)`);
		expect(lightMapVertexShader).toContain(`mix(${f(CLOUD_LIGHT.dimSplat)}, 1.0, full)`);
	});

	it('splats the same seeded patch, its lobes and aspect, inside the splat radius', () => {
		expect(cloudPatchGlsl).toContain(`mix(1.0, mix(${f(CLOUD_LIGHT.aspectMin)}, ${f(CLOUD_LIGHT.aspectMax)}, channelHash(seed, 7.0)), own)`);
		expect(cloudPatchGlsl).toContain(`vec2(${f(CLOUD_LIGHT.lobe2)}, ${f(CLOUD_LIGHT.lobe3)}) * own`);
		expect(cloudPatchGlsl).toContain('vec2(channelHash(seed, 8.0), channelHash(seed, 9.0)) * 6.28318531');
		expect(patchEdgeGlsl).toContain('1.0 + lobes.z * sin(2.0 * theta + lobes.x) + lobes.w * sin(3.0 * theta + lobes.y)');
		expect(lightMapVertexShader).toContain(patchEdgeGlsl);
		expect(lightMapVertexShader).toContain(cloudPatchGlsl);
		expect(lightMapVertexShader).toContain('float own = footprint / max(radiusKm, 1e-6);');
		expect(lightMapFragmentShader).toContain(patchEdgeGlsl);
		expect(lightMapFragmentShader).toContain('float edge = patchEdge(atan(p.y, p.x), vLobes) * vPatch.w;');
		expect(lightMapFragmentShader).toContain('exp(-r2 * 4.0) * (1.0 - r2)');
	});

	it('sharpens every read of the light map, by the window', () => {
		expect(flashLightGlsl).toContain(`pow(light, mix(${f(CLOUD_LIGHT.sharpen)}, 1.0, clamp(flashWindow.w / 1.57079633, 0.0, 1.0)))`);
		expect(flashLightGlsl).toContain('sharpenFlashLight(texture2D(flashLight, local * 0.5 + 0.5).r)');
		expect(cloudsFragmentShader).toContain(flashLightGlsl);
	});

	it('keeps a trace over sunlit cloud, at the local sun', () => {
		expect(cloudLightGlsl).toContain(`mix(1.0, ${f(CLOUD_LIGHT.dayLevel)}, smoothstep(${f(CLOUD_LIGHT.dayFrom)}, ${f(CLOUD_LIGHT.dayTo)}, s))`);
		expect(cloudsFragmentShader).toContain(cloudLightGlsl);
		expect(cloudsFragmentShader).toContain('* max(1.0 - color, 0.0) * cloudLightDay(s - sunDip);');
		expect(cloudsFragmentShader).toContain('float s = dot(n, sun) + sunDip;');
	});
});
