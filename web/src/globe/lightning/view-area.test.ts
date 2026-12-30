import { PerspectiveCamera } from 'three';
import { describe, expect, it } from 'vitest';
import { groundReachKm, inArea } from './view-area';

describe('inArea', () => {
	it('measures on the ground, across the antimeridian too', () => {
		expect(inArea({ lat: 60, lon: 0, radiusKm: 120 }, 60, 2)).toBe(true);
		expect(inArea({ lat: 0, lon: 0, radiusKm: 120 }, 0, 2)).toBe(false);
		expect(inArea({ lat: 0, lon: 179.5, radiusKm: 120 }, 0, -179.5)).toBe(true);
		expect(inArea({ lat: 0, lon: 0, radiusKm: 10_100 }, 89, 40)).toBe(true);
		expect(inArea({ lat: 0, lon: 0, radiusKm: 9000 }, 89, 40)).toBe(false);
	});
});

describe('groundReachKm', () => {
	const camera = (altitudeKm: number) => {
		const c = new PerspectiveCamera(35, 1.6, 0.001, 100);
		c.position.set(1 + altitudeKm / 6371, 0, 0);
		c.lookAt(0, 0, 0);
		c.updateMatrixWorld();
		return c;
	};

	it('reaches the corners of a view from close', () => {
		const half = 250 * Math.tan((17.5 * Math.PI) / 180);
		expect(groundReachKm(camera(250), 1, 0, 0) / Math.hypot(half, half * 1.6)).toBeCloseTo(1, 1);
	});

	it('stops at the horizon when the limb shows', () => {
		expect(groundReachKm(camera(14_000), 1, 0, 0)).toBeCloseTo(6371 * Math.acos(6371 / 20_371), 3);
	});
});
