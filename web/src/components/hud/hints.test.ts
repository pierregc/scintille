import { describe, expect, it } from 'vitest';
import { GestureReader, HINT_STEPS, nextStep, parseSeen } from './hints';

describe('parseSeen', () => {
	it('keeps known steps, in order', () => {
		expect(parseSeen('["zoom","nope","turn",3]')).toEqual(['turn', 'zoom']);
	});

	it('is empty for anything else', () => {
		expect(parseSeen(null)).toEqual([]);
		expect(parseSeen('{"turn":true}')).toEqual([]);
		expect(parseSeen('not json')).toEqual([]);
	});
});

describe('nextStep', () => {
	it('starts with turning the globe', () => {
		expect(nextStep(new Set())).toBe('turn');
	});

	it('skips what was seen or done', () => {
		expect(nextStep(new Set(['turn', 'tilt'] as const))).toBe('zoom');
		expect(nextStep(new Set(['turn', 'zoom', 'tilt'] as const))).toBe('storms');
	});

	it('ends once everything was seen', () => {
		expect(nextStep(new Set(HINT_STEPS))).toBeNull();
	});
});

describe('GestureReader', () => {
	it('reads a drag as a turn once it leaves the slop', () => {
		const reader = new GestureReader();
		reader.down(1, 100, 100);
		expect(reader.move(1, 106, 100)).toBeNull();
		expect(reader.move(1, 130, 104)).toBe('turn');
	});

	it('reads a right or ctrl drag as a tilt', () => {
		const reader = new GestureReader();
		reader.down(1, 100, 100, true);
		expect(reader.move(1, 100, 140)).toBe('tilt');
	});

	it('reads two fingers spreading as a zoom', () => {
		const reader = new GestureReader();
		reader.down(1, 100, 200);
		reader.down(2, 200, 200);
		expect(reader.move(1, 80, 200)).toBe('zoom');
	});

	it('reads two fingers sliding together as a tilt', () => {
		const reader = new GestureReader();
		reader.down(1, 100, 200);
		reader.down(2, 200, 200);
		reader.move(1, 100, 170);
		expect(reader.move(2, 200, 170)).toBe('tilt');
	});

	it('ignores pointers it did not see go down', () => {
		expect(new GestureReader().move(1, 300, 300)).toBeNull();
	});

	it('measures a finger left down from where the other lifted', () => {
		const reader = new GestureReader();
		reader.down(1, 100, 200);
		reader.down(2, 200, 200);
		reader.up(2);
		expect(reader.move(1, 104, 200)).toBeNull();
		expect(reader.move(1, 140, 200)).toBe('turn');
	});
});
