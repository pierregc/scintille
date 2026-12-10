import { Matrix4, PerspectiveCamera, Vector2 } from 'three';
import { describe, expect, it } from 'vitest';
import {
	bakeTaps,
	createCloudVolume,
	finestReliefWindow,
	halton,
	jitterShare,
	kmBetween,
	marchPhase,
	NEAR_MAX_KM,
	RELIEF_TOP_PX_KM,
	reliefFade,
	volumeFade,
	VOLUME_FADE_KM,
	viewShift,
	WINDOW_TEXEL_KM,
	windowAround,
	windowToBake,
	within,
} from './volume';

const DEG = Math.PI / 180;
const KM_PER_DEGREE = (6371 * Math.PI) / 180;

describe('windowAround', () => {
	it('covers texels of its own size around the point', () => {
		for (let k = 0; k < WINDOW_TEXEL_KM.length; k++) {
			const w = windowAround(38.57, 2.62, k, 512);
			expect((2 * w.halfLat) / DEG * KM_PER_DEGREE / 512).toBeCloseTo(WINDOW_TEXEL_KM[k], 6);
			expect(Math.abs(w.lat / DEG - 38.57)).toBeLessThan(WINDOW_TEXEL_KM[k] / KM_PER_DEGREE);
			expect(w.halfLon).toBeGreaterThan(w.halfLat);
		}
	});

	it('snaps to its texel grid, so small moves keep the same texels', () => {
		const a = windowAround(10, 20, 0, 512);
		const b = windowAround(10 + 0.1 / KM_PER_DEGREE, 20 + 0.1 / KM_PER_DEGREE, 0, 512);
		expect(b.lat).toBe(a.lat);
		expect(b.lon).toBe(a.lon);
	});

	it('nests the windows', () => {
		const spans = WINDOW_TEXEL_KM.map((_, k) => windowAround(-14.56, -44.26, k, 512).halfLat);
		for (let k = 1; k < spans.length; k++) expect(spans[k]).toBeCloseTo(2 * spans[k - 1], 9);
	});
});

describe('within', () => {
	const km = (a: [number, number], b: [number, number]) => {
		const c = Math.sin(a[0] * DEG) * Math.sin(b[0] * DEG) + Math.cos(a[0] * DEG) * Math.cos(b[0] * DEG) * Math.cos((a[1] - b[1]) * DEG);
		return Math.acos(Math.min(1, c)) * 6371;
	};

	it('keeps a point that is close enough and pulls a far one back along the great circle', () => {
		expect(within([10, 20], [11, 20], 400)).toEqual([11, 20]);
		const pulled = within([10, 20], [10, 40], 400);
		expect(km([10, 20], pulled)).toBeCloseTo(400, 3);
		expect(km(pulled, [10, 40]) + 400).toBeCloseTo(km([10, 20], [10, 40]), 3);
	});

	it('keeps the 2 km window inside the 4 km one wherever the fine centre is pulled to', () => {
		let seed = 7;
		const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
		for (let n = 0; n < 2000; n++) {
			const centre: [number, number] = [(random() - 0.5) * 140, (random() - 0.5) * 360];
			const far: [number, number] = [Math.max(-80, Math.min(80, centre[0] + (random() - 0.5) * 30)), centre[1] + (random() - 0.5) * 30];
			const near = within(centre, far, NEAR_MAX_KM);
			const fine = windowAround(near[0], near[1], 2, 512);
			const coarse = windowAround(centre[0], centre[1], 3, 512);
			for (const [u, v] of [[-0.96, -0.96], [0.96, -0.96], [-0.96, 0.96], [0.96, 0.96]]) {
				const lat = fine.lat + v * fine.halfLat;
				const lon = fine.lon + u * fine.halfLon;
				const dLon = ((((lon - coarse.lon + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
				expect(Math.max(Math.abs(dLon / coarse.halfLon), Math.abs((lat - coarse.lat) / coarse.halfLat))).toBeLessThan(0.98);
			}
		}
	});
});

describe('marchPhase', () => {
	it('visits every pixel of a 2 by 2 block in four frames', () => {
		const seen = new Set([0, 1, 2, 3].map((n) => marchPhase(n).join()));
		expect(seen.size).toBe(4);
		expect(marchPhase(4)).toEqual(marchPhase(0));
	});
});

describe('volumeFade', () => {
	it('shows the volume near the ground and the flat layer from afar', () => {
		expect(volumeFade(400)).toBe(1);
		expect(volumeFade(VOLUME_FADE_KM[0])).toBe(1);
		expect(volumeFade(VOLUME_FADE_KM[1])).toBe(0);
		expect(volumeFade(20000)).toBe(0);
		const mid = volumeFade((VOLUME_FADE_KM[0] + VOLUME_FADE_KM[1]) / 2);
		expect(mid).toBeCloseTo(0.5, 6);
	});

	it('leaves views from 1,600 km up to the flat layer and its relief light', () => {
		expect(volumeFade(1000)).toBe(1);
		expect(volumeFade(1600)).toBe(0);
		expect(volumeFade(2300)).toBe(0);
	});
});

describe('finestReliefWindow', () => {
	it('takes the window whose texel spans about 3.4 pixels, from the 1 km one to the 16 km one', () => {
		expect(finestReliefWindow(0.1)).toBe(1);
		expect(finestReliefWindow(0.3)).toBe(1);
		expect(finestReliefWindow(0.9)).toBe(2);
		expect(finestReliefWindow(1.6)).toBe(3);
		expect(finestReliefWindow(12)).toBe(5);
		expect(finestReliefWindow(40)).toBe(5);
	});
});

describe('halton', () => {
	it('spreads offsets evenly over 0 to 1', () => {
		expect([1, 2, 3, 4].map((i) => halton(i, 2))).toEqual([0.5, 0.25, 0.75, 0.125]);
		expect([1, 2, 3].map((i) => halton(i, 3))).toEqual([1 / 3, 2 / 3, 1 / 9]);
		const sixteen = Array.from({ length: 16 }, (_, i) => halton(i + 1, 2));
		for (let bin = 0; bin < 4; bin++) expect(sixteen.filter((v) => v >= bin / 4 && v < (bin + 1) / 4)).toHaveLength(4);
	});
});

describe('reliefFade', () => {
	it('shows the same relief from the floor to the whole globe', () => {
		expect(reliefFade(0.25)).toBe(1);
		expect(reliefFade(1.8)).toBe(1);
		expect(reliefFade(16)).toBe(1);
		expect(reliefFade(RELIEF_TOP_PX_KM[1])).toBe(0);
		expect(reliefFade((RELIEF_TOP_PX_KM[0] + RELIEF_TOP_PX_KM[1]) / 2)).toBeCloseTo(0.5, 6);
	});

	it('fades out once texels of the coarsest window span under about two pixels', () => {
		expect(WINDOW_TEXEL_KM[WINDOW_TEXEL_KM.length - 1] / RELIEF_TOP_PX_KM[0]).toBeLessThanOrEqual(2);
	});
});

describe('windowToBake', () => {
	const none = () => [false, false, false, false, false];
	it('bakes missing windows first, coarsest first', () => {
		expect(windowToBake([false, false, true, true, true], none, 2, 1, 4, 128)).toBe(4);
		expect(windowToBake([false, false, true, true, false], none, 2, 1, 4, 128)).toBe(3);
	});

	it('takes changed windows in turn, so a window changing every time never starves the others', () => {
		const all = () => [true, true, true, true, true];
		const picked = [0, 4, 8, 12, 16, 20].map((frame) => windowToBake([false, false, false, false, false], all, 2, frame, 4, 128));
		expect(new Set(picked)).toEqual(new Set([2, 3, 4]));
		expect(windowToBake([false, false, false, false, false], all, 2, 5, 4, 128)).toBe(-1);
	});

	it('refreshes one window in turn now and then when nothing changed', () => {
		const missing = [false, false, false, false];
		expect(windowToBake(missing, () => missing, 0, 30, 2, 32)).toBe(-1);
		const refreshed = [0, 32, 64, 96].map((frame) => windowToBake(missing, () => missing, 0, frame, 2, 32));
		expect(refreshed).toEqual([0, 1, 2, 3]);
	});
});

describe('bakeTaps', () => {
	it('averages each coarse texel at about the spacing of the finest heights (2 to 4 km)', () => {
		for (let k = 0; k < WINDOW_TEXEL_KM.length; k++) {
			const [heights, cover] = bakeTaps(k);
			expect(WINDOW_TEXEL_KM[k] / heights).toBeLessThanOrEqual(4);
			expect(cover).toBeLessThanOrEqual(heights);
		}
	});
});

describe('kmBetween', () => {
	it('measures great-circle distances', () => {
		expect(kmBetween([0, 0], [0, 1])).toBeCloseTo((6371 * Math.PI) / 180, 6);
		expect(kmBetween([10, 20], [10, 20])).toBe(0);
		expect(kmBetween([0, 179.5], [0, -179.5])).toBeCloseTo((6371 * Math.PI) / 180, 6);
	});
});

describe('viewShift', () => {
	const size = new Vector2(800, 500);
	// A camera 500 km over the equator looking down, in Earth-frame km, and its view-projection.
	const look = (pitch: number) => {
		const camera = new PerspectiveCamera(35, size.x / size.y, 10, 20000);
		camera.position.set(6871, 0, 0);
		camera.up.set(0, 1, 0);
		camera.lookAt(0, 0, 0);
		camera.rotateX(pitch);
		camera.updateMatrixWorld();
		return { eye: camera.position.clone(), viewProjection: new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse) };
	};

	it('is zero for a still view', () => {
		const { eye, viewProjection } = look(0);
		expect(viewShift(viewProjection, viewProjection.clone().invert(), eye, size)).toBeCloseTo(0, 6);
	});

	it('measures a small turn in reduced pixels', () => {
		const before = look(0);
		const after = look(0.001);
		const shift = viewShift(before.viewProjection, after.viewProjection.clone().invert(), after.eye, size);
		const centre = (0.001 / Math.tan((17.5 * Math.PI) / 180)) * (size.y / 2);
		expect(shift).toBeGreaterThan(centre * 0.9);
		expect(shift).toBeLessThan(centre * 1.5);
	});

	it('ignores screen points that see no clouds', () => {
		const before = look(Math.PI / 2);
		const after = look(Math.PI / 2 + 0.01);
		expect(viewShift(before.viewProjection, after.viewProjection.clone().invert(), after.eye, size)).toBe(0);
	});
});

describe('jitterShare', () => {
	it('keeps the jitter for a still view and drops it once the view moves about a pixel a frame', () => {
		expect(jitterShare(0)).toBe(1);
		expect(jitterShare(0.05)).toBe(1);
		expect(jitterShare(0.4)).toBeGreaterThan(0);
		expect(jitterShare(0.4)).toBeLessThan(1);
		expect(jitterShare(0.75)).toBe(0);
		expect(jitterShare(Infinity)).toBe(0);
	});
});

describe('createCloudVolume', () => {
	it('turns the volume and its relief off when hidden', () => {
		const volume = createCloudVolume({ opacity: { uniforms: {}, defines: {} } });
		volume.uniforms.volumeOn.value = 1;
		volume.uniforms.reliefOn.value = 1;
		volume.mesh.visible = true;
		volume.hide();
		expect(volume.mesh.visible).toBe(false);
		expect(volume.fade).toBe(0);
		expect(volume.uniforms.volumeOn.value).toBe(0);
		expect(volume.uniforms.reliefOn.value).toBe(0);
		volume.dispose();
	});
});
