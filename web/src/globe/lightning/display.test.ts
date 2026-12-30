import { describe, expect, it } from 'vitest';
import type { PreferenceStorage } from '../clouds/preference';
import {
	assertDisplayMinutes,
	DEFAULT_DISPLAY_MINUTES,
	DISPLAY_KEY,
	DISPLAY_MINUTES,
	displayMs,
	openingWindow,
	readDisplayMinutes,
	writeDisplayMinutes,
} from './display';

function memoryStorage(initial: Record<string, string> = {}): PreferenceStorage & { data: Record<string, string> } {
	const data = { ...initial };
	return {
		data,
		getItem: (key) => data[key] ?? null,
		setItem: (key, value) => {
			data[key] = value;
		},
	};
}

const throwing: PreferenceStorage = {
	getItem: () => {
		throw new Error('blocked');
	},
	setItem: () => {
		throw new Error('blocked');
	},
};

describe('display duration preference', () => {
	it('defaults to a choice that fits the live window', () => {
		expect(DISPLAY_MINUTES).toContain(DEFAULT_DISPLAY_MINUTES);
		expect(Math.max(...DISPLAY_MINUTES)).toBeLessThanOrEqual(60);
		expect(readDisplayMinutes(null)).toBe(DEFAULT_DISPLAY_MINUTES);
		expect(readDisplayMinutes(memoryStorage())).toBe(DEFAULT_DISPLAY_MINUTES);
	});

	it('round-trips the one minute choice', () => {
		const storage = memoryStorage();
		writeDisplayMinutes(storage, 1);
		expect(readDisplayMinutes(storage)).toBe(1);
	});

	it('round-trips a saved choice', () => {
		const storage = memoryStorage();
		writeDisplayMinutes(storage, 30);
		expect(storage.data[DISPLAY_KEY]).toBe('30');
		expect(readDisplayMinutes(storage)).toBe(30);
	});

	it('ignores unknown values and blocked storage', () => {
		expect(readDisplayMinutes(memoryStorage({ [DISPLAY_KEY]: '7' }))).toBe(DEFAULT_DISPLAY_MINUTES);
		expect(readDisplayMinutes(memoryStorage({ [DISPLAY_KEY]: 'soon' }))).toBe(DEFAULT_DISPLAY_MINUTES);
		expect(readDisplayMinutes(throwing)).toBe(DEFAULT_DISPLAY_MINUTES);
		expect(readDisplayMinutes(memoryStorage({ [DISPLAY_KEY]: '5' }))).toBe(DEFAULT_DISPLAY_MINUTES);
		expect(() => writeDisplayMinutes(throwing, 30)).not.toThrow();
	});

	it('accepts only the offered choices', () => {
		expect(() => assertDisplayMinutes(0)).not.toThrow();
		expect(() => assertDisplayMinutes(15)).toThrow(RangeError);
		expect(displayMs(5)).toBe(300_000);
		expect(displayMs(0)).toBe(0);
	});
});

describe('opening window', () => {
	const MINUTE = 60_000;

	it('ends exactly on the choice', () => {
		expect(openingWindow(0, 30 * MINUTE, 1)).toBe(30 * MINUTE);
		expect(openingWindow(30 * MINUTE, 0, 1)).toBe(0);
		expect(openingWindow(30 * MINUTE, 0, 1.4)).toBe(0);
	});

	it('goes back in time without a step, and forth the same way', () => {
		const steps = Array.from({ length: 21 }, (_, i) => openingWindow(0, 30 * MINUTE, i / 20));
		for (let i = 1; i < steps.length; i++) {
			expect(steps[i]).toBeGreaterThan(steps[i - 1]);
			expect(steps[i] / steps[i - 1]).toBeLessThan(2);
			expect(openingWindow(30 * MINUTE, 0, 1 - i / 20 - 1e-9)).toBeCloseTo(steps[i], -2);
		}
	});

	it('gives the last minute about half the way to thirty', () => {
		expect(openingWindow(0, 30 * MINUTE, 0.5)).toBeGreaterThan(30_000);
		expect(openingWindow(0, 30 * MINUTE, 0.5)).toBeLessThan(MINUTE);
	});
});
