import { describe, expect, it } from 'vitest';
import { type Counter, EXCLUSIVE, POSITIONS, RULES, TECHNICAL_END } from './dictionary';
import { decodeMask, encodeMask, MAX_BATCHES, MAX_BYTES, parseMessage } from './message';
import { token } from './testing';

const NOW = Date.parse('2026-12-29T18:00:00Z');
const names = Object.keys(POSITIONS) as Counter[];
const body = (over: object = {}) => JSON.stringify({ v: 1, d: '2026-12-29', b: [[token(), encodeMask(['opened'])]], ...over });

describe('dictionary', () => {
	it('has 83 positions, each used once, each with a rule and an example', () => {
		expect(Object.values(POSITIONS)).toEqual(Array.from({ length: 83 }, (_, i) => i));
		expect(Object.keys(RULES)).toEqual(names);
		for (const [rule, example] of Object.values(RULES)) expect(rule && example).toBeTruthy();
	});

	it('groups the positions as the ticket counts them', () => {
		expect(POSITIONS.image_lost - POSITIONS.opened + 1).toBe(16);
		expect(TECHNICAL_END - POSITIONS.image_lost).toBe(11);
		expect(POSITIONS.observation_cut - POSITIONS.frozen_1s).toBe(12);
		expect(POSITIONS.quiet_with_action - POSITIONS.observation_cut).toBe(6);
		expect(POSITIONS.map_by_zoom - POSITIONS.quiet_with_action).toBe(9);
		expect(POSITIONS.several_features_at_60s - POSITIONS.map_by_zoom).toBe(27);
		expect(POSITIONS.rough_60s - POSITIONS.several_features_at_60s).toBe(2);
	});
});

describe('mask', () => {
	it('reads back every position', () => {
		expect(decodeMask(encodeMask(names))).toEqual(Object.values(POSITIONS));
		for (const name of names) expect(decodeMask(encodeMask([name]))).toEqual([POSITIONS[name]]);
	});

	it('refuses an unused position, an empty mask and a malformed one', () => {
		const unused = new Uint8Array(12);
		unused[83 >> 3] = 1 << (83 & 7);
		expect(decodeMask(btoa(String.fromCharCode(...unused)))).toBeNull();
		for (const mask of ['A'.repeat(16), 'A'.repeat(15), `${'A'.repeat(15)}+`, 12, null]) expect(decodeMask(mask)).toBeNull();
	});
});

describe('parseMessage', () => {
	it('accepts the day, the day before and the day after', () => {
		for (const d of ['2026-12-28', '2026-12-29', '2026-12-30']) expect(parseMessage(body({ d }), NOW)?.day).toBe(d);
		for (const d of ['2026-12-27', '2026-12-31', '2026-12-29T18:00:00Z', 20261229]) expect(parseMessage(body({ d }), NOW)).toBeNull();
	});

	it('refuses unknown fields, versions and shapes', () => {
		const batch = () => [token(), encodeMask(['opened'])];
		const twice = token();
		for (const over of [
			{ x: 1 },
			{ v: 2 },
			{ b: [] },
			{ b: 'x' },
			{ b: [[...batch(), 1]] },
			{ b: [['short', encodeMask(['opened'])]] },
			{ b: [[`${'A'.repeat(21)}B`, encodeMask(['opened'])]] },
			{ b: [[twice, encodeMask(['opened'])], [twice, encodeMask(['shown'])]] },
		]) expect(parseMessage(body(over), NOW), JSON.stringify(over)).toBeNull();
		for (const text of ['', 'null', '[]', '{}', '{"v":1']) expect(parseMessage(text, NOW)).toBeNull();
	});

	it('refuses what one page cannot say', () => {
		expect(parseMessage(body({ b: [[token(), encodeMask(['opened'])], [token(), encodeMask(['opened', 'shown'])]] }), NOW)).toBeNull();
		for (const group of EXCLUSIVE) expect(parseMessage(body({ b: [[token(), encodeMask(group.slice(0, 2))]] }), NOW)).toBeNull();
	});

	it('fits 13 messages well under the limit', () => {
		const largest = body({ b: names.slice(0, MAX_BATCHES).map(() => [token(), encodeMask(names)]) });
		expect(largest.length).toBeLessThan(MAX_BYTES);
		expect(largest.length).toBe(628);
	});
});
