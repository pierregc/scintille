/** Shapes of the private page. */
const fixed = (value: number) => Math.round(value * 100) / 100;

/** Seconds on a scale where each doubling takes the same width, from 0 to 1. */
export const timeScale = (seconds: number, longest = 1800) => Math.log2(1 + seconds / 10) / Math.log2(1 + longest / 10);

export const line = (points: readonly (readonly [number, number])[]) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${fixed(x)} ${fixed(y)}`).join('');

export interface Stack {
	up: number;
	down: number[];
}
/** Heights of what went well, above a common line, and of the rest, below it. One page is never thinner than `least`. */
export function mirror(stacks: Stack[], height: number, least = 2) {
	const size = (pages: number, unit: number) => (pages > 0 ? Math.max(least, pages * unit) : 0);
	const sum = (list: number[]) => list.reduce((total, one) => total + one, 0);
	const most = Math.max(1, ...stacks.map(({ up }) => up)) + Math.max(0, ...stacks.map(({ down }) => sum(down)));
	const below = (unit: number) => Math.max(0, ...stacks.map(({ down }) => sum(down.map((pages) => size(pages, unit)))));
	const base = height - below(height / most);
	const unit = Math.min(height / most, base / Math.max(1, ...stacks.map(({ up }) => up)));
	return { base, stacks: stacks.map(({ up, down }) => ({ up: size(up, unit), down: down.map((pages) => size(pages, unit)) })) };
}
