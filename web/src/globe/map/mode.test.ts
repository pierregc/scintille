import { describe, expect, it } from 'vitest';
import { CAMERA_FLOOR_KM } from '../flight';
import { inMapRange, MAP, mapMode } from './mode';

const production = { dev: false, preview: false };
const preview = { dev: false, preview: true };
const dev = { dev: true, preview: false };

describe('mapMode', () => {
	it('is on by default in production and previews', () => {
		expect(mapMode(null, production)).toBe('tiles');
		expect(mapMode(null, preview)).toBe('tiles');
	});

	it('is off with ?map=0 everywhere', () => {
		expect(mapMode('0', production)).toBeNull();
		expect(mapMode('0', preview)).toBeNull();
		expect(mapMode('0', dev)).toBeNull();
	});

	it('needs ?map=1 in development', () => {
		expect(mapMode(null, dev)).toBeNull();
		expect(mapMode('1', dev)).toBe('tiles');
	});

	it('draws the grid in development and previews only', () => {
		expect(mapMode('grid', dev)).toBe('grid');
		expect(mapMode('grid', preview)).toBe('grid');
		expect(mapMode('grid', production)).toBe('tiles');
	});
});

describe('inMapRange', () => {
	it('switches to the map below 500 km and back above 525 km', () => {
		expect(inMapRange(499, false)).toBe(true);
		expect(inMapRange(510, false)).toBe(false);
		expect(inMapRange(510, true)).toBe(true);
		expect(inMapRange(530, true)).toBe(false);
	});

	it('takes over above the globe floor and loads before it', () => {
		expect(MAP.floorKm).toBeLessThan(CAMERA_FLOOR_KM);
		expect(inMapRange(CAMERA_FLOOR_KM, false)).toBe(true);
		expect(MAP.loadKm).toBeGreaterThan(MAP.outKm);
	});
});
