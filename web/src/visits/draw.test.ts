import { expect, it } from 'vitest';
import { mirror, timeScale } from './draw';

it('keeps a single failure visible under many pages, inside the drawing', () => {
	const { base, stacks } = mirror([{ up: 700, down: [1, 0, 2] }, { up: 0, down: [] }], 112);
	expect(stacks[0].down).toEqual([2, 0, 2]);
	expect(stacks[1]).toEqual({ up: 0, down: [] });
	expect(stacks[0].up).toBeLessThanOrEqual(base);
	expect(base + 4).toBeLessThanOrEqual(112);
});

it('gives every page the same height when there is room', () => {
	const { base, stacks } = mirror([{ up: 6, down: [2, 1] }, { up: 3, down: [] }], 90);
	expect(base).toBe(60);
	expect(stacks).toEqual([{ up: 60, down: [20, 10] }, { up: 30, down: [] }]);
	expect(mirror([], 90).base).toBe(90);
});

it('goes from 0 to 1 as time grows', () => {
	expect(timeScale(0)).toBe(0);
	expect(timeScale(1800)).toBe(1);
	expect(timeScale(60)).toBeGreaterThan(timeScale(30));
});
