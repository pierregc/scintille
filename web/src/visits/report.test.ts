import { describe, expect, it } from 'vitest';
import { type Counter, POSITIONS, TECHNICAL_END } from './dictionary';
import { exampleDays, examplePages } from './example';
import type { Cell, Day } from './read';
import { bigText, changeOf, classesOf, countText, coverageOf, featuresOf, leftOut, margin, outcomesOf, partsOf, ratio, recordOf, shareText, shortText, slicesOf, totalsOf, troublesOf, waitsOf } from './report';

const cells = (counts: Partial<Record<Counter, number>>, slice = 'phone'): Cell[] =>
	Object.entries(counts).map(([counter, pages]) => {
		const position = POSITIONS[counter as Counter];
		return [position, position <= TECHNICAL_END ? slice : '', pages];
	});
const outcomes = (counts: Partial<Record<Counter, number>>) => outcomesOf(totalsOf(cells(counts)));
const rowsOf = (list: Cell[], before: Cell[] | null = null) => partsOf(list, before).flatMap(({ blocks }) => blocks.flatMap(({ rows }) => rows));
const find = (list: Cell[], label: string) => {
	const row = rowsOf(list).find((one) => one.label === label);
	if (!row) throw new Error(label);
	return row.now;
};

describe('outcomesOf', () => {
	it('always adds up to the pages opened', () => {
		for (let seed = 1; seed < 40; seed++) {
			const { opened, shown, failed, left, unknown } = outcomesOf(totalsOf(examplePages(seed, seed)));
			expect(opened).toBe(seed);
			expect(shown + failed + left + unknown).toBe(opened);
			expect(unknown).toBeGreaterThanOrEqual(0);
		}
	});

	it('calls a missing result unknown, never a failure', () => {
		expect(outcomes({ opened: 10, shown: 6, failed_code: 1 })).toEqual({ opened: 10, shown: 6, failed: 1, left: 0, unknown: 3 });
	});

	it('counts a page that came back once, by its result', () => {
		expect(outcomes({ opened: 4, shown: 2, left_under_10s: 2, left_over_10s: 1, back_under_10s: 1 })).toEqual({ opened: 4, shown: 2, failed: 0, left: 2, unknown: 0 });
	});

	it('still adds up when openings were lost', () => {
		expect(outcomes({ opened: 1, shown: 3 })).toEqual({ opened: 3, shown: 3, failed: 0, left: 0, unknown: 0 });
	});
});

describe('totalsOf', () => {
	it('sums the devices and never adds the browsers to them', () => {
		const list: Cell[] = [[0, 'phone', 3], [0, 'computer', 2], [0, 'chrome', 5], [POSITIONS.turn, '', 4]];
		expect(totalsOf(list)('opened')).toBe(5);
		expect(totalsOf(list)('opened', 'turn')).toBe(9);
		expect(totalsOf(list, 'chrome')('opened')).toBe(5);
		expect(slicesOf(list, ['phone', 'tablet', 'computer']).map(({ slice, shown }) => [slice, shown.of])).toEqual([['phone', 3], ['computer', 2]]);
	});
});

describe('ratios', () => {
	it('always names the denominator', () => {
		expect(countText(ratio(35, 74, true))).toBe('at least 35 of 74');
		expect(countText(ratio(3, 7))).toBe('3 of 7');
	});

	it('never turns a missing answer into a zero', () => {
		expect(countText(ratio(0, 74, true))).toBe('none confirmed of 74');
		expect(countText(ratio(0, 0))).toBe('no page yet');
		expect(countText(ratio(0, 0, true))).toBe('no page yet');
	});

	it('gives a share from 20 pages only', () => {
		expect(shareText(ratio(10, 19))).toBe('');
		expect(shareText(ratio(10, 20))).toBe('50% (30 to 70%)');
		expect(shareText(ratio(0, 74, true))).toBe('');
	});

	it('gives the Wilson interval, right at both ends', () => {
		const { low, high } = margin(35, 74);
		expect(low).toBeCloseTo(0.363, 3);
		expect(high).toBeCloseTo(0.585, 3);
		expect(margin(0, 20).low).toBe(0);
		expect(margin(0, 20).high).toBeCloseTo(0.161, 3);
		expect(margin(20, 20).high).toBeCloseTo(1, 9);
	});
});

describe('partsOf', () => {
	it('has four parts, readable with no page, one page or 84', () => {
		for (const list of [[], examplePages(3, 1), examplePages(3, 84)]) {
			const parts = partsOf(list, null);
			expect(parts.map(({ axis, leads }) => [axis, leads.length])).toEqual([['time', 2], ['actions', 2], ['quality', 2], ['performance', 2]]);
			const texts = JSON.stringify(parts) + rowsOf(list).map(({ now }) => countText(now) + shareText(now)).join() + recordOf('14 days', list);
			expect(texts).not.toMatch(/NaN|Infinity|undefined/);
			expect(texts).not.toMatch(/people|person|visitor|user/i);
			for (const { now } of rowsOf(list)) expect(now.n).toBeLessThanOrEqual(now.of);
		}
	});

	it('says "at least" for time, quiet time, gestures and features', () => {
		const list = cells({ opened: 80, shown: 74, foreground_60s: 35, quiet_20s: 20, turn: 30, wind_tried: 21, wind_worked: 16 });
		expect(countText(find(list, '1 min'))).toBe('at least 35 of 74');
		expect(countText(find(list, '20 s'))).toBe('at least 20 of 74');
		expect(countText(find(list, 'Turn'))).toBe('at least 30 of 74');
		expect(countText(find(list, 'Wind'))).toBe('at least 21 of 74');
		expect(rowsOf(list).flatMap(({ worked }) => (worked ? [countText(worked)] : []))).toContain('at least 16 of 21');
	});

	it('compares smoothness and time in numbers only when a group is small', () => {
		const groups = (smooth: number, slow: number) => {
			const list = cells({ opened: 90, shown: 90, smooth, slow, fluid_60s: 5, rough_60s: 5 });
			return ['Smooth or steady', 'Jerky or slow'].map((label) => find(list, label));
		};
		expect(groups(40, 19).map(({ share }) => share)).toEqual([null, null]);
		expect(groups(40, 19).map(countText)).toEqual(['at least 5 of 40', 'at least 5 of 19']);
		expect(groups(40, 20).every(({ share }) => share)).toBe(true);
	});

	it('keeps the smoothness classes equal to the pages shown', () => {
		const smoothness = partsOf(examplePages(5, 84), null)[3].blocks[2];
		const shown = smoothness.rows[0].now.of;
		expect(smoothness.rows.reduce((sum, { now }) => sum + now.n, 0)).toBe(shown);
	});
});

describe('the drawings', () => {
	it('puts each page shown in one wait and in one smoothness class at most', () => {
		for (let seed = 1; seed < 40; seed++) {
			const list = examplePages(seed, seed);
			const { shown } = outcomesOf(totalsOf(list));
			expect(waitsOf(list).reduce((sum, { pages }) => sum + pages, 0)).toBe(shown);
			const [all, ...devices] = classesOf(list, ['phone', 'tablet', 'computer']);
			if (all) expect(devices.reduce((sum, { fluid }) => sum + fluid.of, 0)).toBe(all.fluid.of);
		}
		expect(waitsOf(cells({ shown: 10, first_image_over_2s: 6, first_image_over_4s: 1 })).map(({ pages }) => pages)).toEqual([4, 5, 1, 0, 0]);
	});

	it('ranks what went wrong, without the taps beside a storm', () => {
		const list = cells({ opened: 40, shown: 34, failed_webgl: 2, left_over_10s: 3, image_lost: 1, live_storm_tried: 9, live_storm_worked: 1, sound_tried: 6, sound_worked: 2, wind_tried: 3, wind_worked: 3 });
		expect(troublesOf(list).map(({ label, pages }) => [label, pages])).toEqual([['Sound: no result', 4], ['Left while loading', 3], ['No WebGL 2', 2], ['Image lost later', 1]]);
	});

	it('calls a change clear only beyond chance', () => {
		expect(changeOf(ratio(71, 156), ratio(49, 119))).toEqual({ points: 4, clear: false });
		expect(changeOf(ratio(90, 150), ratio(40, 120))).toEqual({ points: 27, clear: true });
		expect(changeOf(ratio(40, 120), ratio(90, 150))).toEqual({ points: -27, clear: true });
		expect(changeOf(ratio(30, 40), ratio(3, 9))).toBeNull();
		expect(changeOf(ratio(30, 40), null)).toBeNull();
	});

	it('writes a share from 20 pages only, and "at least" as a sign', () => {
		expect([bigText(ratio(20, 156, true)), shortText(ratio(20, 156, true))]).toEqual(['13%', '≥ 20 / 156']);
		expect([bigText(ratio(1, 3)), shortText(ratio(1, 3))]).toEqual(['1', '1 / 3']);
		expect([bigText(ratio(0, 74, true)), shortText(ratio(0, 0))]).toEqual(['≥ 0', 'no page']);
	});

	it('never shows a feature that worked more often than it was tried', () => {
		expect(featuresOf(cells({ shown: 9, wind_tried: 2, wind_worked: 3 })).find(({ label }) => label === 'Wind')).toEqual({ label: 'Wind', tried: 3, worked: 3 });
	});
});

it('shows the reports not received', () => {
	expect(coverageOf(cells({ opened: 9, shown: 8, report_received: 5, smooth: 4 })).map(({ label, now }) => [label, countText(now)])).toEqual([
		['Report received', '5 of 8'], ['Report not received', '3 of 8'], ['With a smoothness class', '4 of 8'], ['Observation cut', '0 of 8'],
	]);
});

it('names the days left out, neighbours together', () => {
	const day = (date: string, over: Partial<Day> = {}): Day => ({ day: date, measured: true, gap: null, cells: [], deploys: [], ...over });
	expect(leftOut([
		day('2026-12-01', { measured: false }), day('2026-12-02', { measured: false }), day('2026-12-03', { gap: 'full' }),
		day('2026-12-04'), day('2026-12-05', { gap: 'full' }), day('2026-12-06', { gap: 'storm' }),
	])).toEqual([
		{ first: '2026-12-01', last: '2026-12-02', why: 'not measured' },
		{ first: '2026-12-03', last: '2026-12-03', why: 'daily budget spent' },
		{ first: '2026-12-05', last: '2026-12-05', why: 'daily budget spent' },
		{ first: '2026-12-06', last: '2026-12-06', why: 'storm' },
	]);
});

it('always invents the same pages', () => {
	expect(exampleDays('2026-12-01', '2026-12-03', '2026-12-03')).toEqual(exampleDays('2026-12-01', '2026-12-03', '2026-12-03'));
});
