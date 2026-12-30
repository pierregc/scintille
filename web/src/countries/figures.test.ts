import { describe, expect, it } from 'vitest';
import brazil from '../../../fixtures/regions/BR.json';
import iceland from '../../../fixtures/regions/IS.json';
import fixture from '../../../fixtures/regions/index.json';
import nights from '../../../fixtures/regions/nights.json';
import type { Country, RegionDay, RegionDetail, RegionIndex, RegionNight, Source } from '../contract/types';
import { clockOf } from './clock';
import { countryFigures as figuresOf } from './figures';
import { countryBySlug } from './list';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const index = fixture as RegionIndex;
const until = Date.parse(index.until);
const now = until + HOUR / 2;
const countryFigures = (of: Country, value: RegionIndex, detail: RegionDetail, time: number, night?: RegionNight & { until: string }) =>
	figuresOf(of, { index: value, detail, night }, clockOf(of.time_zone), time);
const country = (slug: string) => countryBySlug(slug) ?? expect.fail(slug);

/** The index with satellites that stopped at a given time, or never sent anything. */
const silent = (times: Partial<Record<Source, number | null>>): RegionIndex => ({
	...index,
	sources: index.sources.map((item) => {
		const time = times[item.source];
		return time === undefined ? item : { ...item, last_observation_time: time === null ? null : new Date(time).toISOString() };
	}),
});
const lastDay = (change: Partial<RegionDay>): RegionDetail => {
	const detail = structuredClone(iceland) as RegionDetail;
	Object.assign(detail.days[detail.days.length - 1], change);
	return detail;
};

describe('figures of a country', () => {
	it('gives the counts of the index and sums the closed days', () => {
		const detail = brazil as RegionDetail;
		const figures = countryFigures(country('brazil'), index, detail, now);
		const counts = index.regions.find(({ code }) => code === 'BR');
		expect(figures).toMatchObject({ until, stale: false, silent: [], quiet: false, yesterday: true });
		expect(figures.lastHour).toEqual({ flashes: counts?.last_hour, state: 'complete' });
		expect(figures.lastDay.flashes).toBe(counts?.last_24_hours);
		expect(figures.periods.map(({ days }) => days)).toEqual([7, 30]);
		expect(figures.periods[0].flashes).toBe(detail.days.slice(-7).reduce((sum, { flashes }) => sum + flashes, 0));
		expect(figures.periods[0].from).toBe(figures.periods[0].to - 6 * DAY);
	});

	it('says a country is quiet only when nothing is missing', () => {
		const at = (value: RegionIndex, detail = iceland as RegionDetail, time = now) => countryFigures(country('iceland'), value, detail, time).quiet;
		expect(at(index)).toBe(true);
		expect(at(silent({ 'mtg-li': until - HOUR }))).toBe(false);
		expect(at(silent({ 'mtg-li': null }))).toBe(false);
		expect(at(index, lastDay({ completeness: 0.5 }))).toBe(false);
		expect(at(index, undefined, until + 4 * HOUR)).toBe(false);
	});

	it('turns counts into minimums once a satellite of the country is silent, and drops them when it saw none of the period', () => {
		const since = until - 5 * HOUR;
		const figures = countryFigures(country('france'), silent({ 'mtg-li': since }), { ...brazil, code: 'FR' } as RegionDetail, now);
		expect(figures.silent).toEqual([{ source: 'mtg-li', since }]);
		expect(figures.lastHour.state).toBe('missing');
		expect(figures.lastDay.state).toBe('partial');
		const elsewhere = countryFigures(country('france'), silent({ 'glm-west': since }), { ...brazil, code: 'FR' } as RegionDetail, now);
		expect(elsewhere.silent).toEqual([]);
		expect(elsewhere.lastHour.state).toBe('complete');
	});

	it('takes the completeness of a closed day, or the satellites when nobody measured it', () => {
		const state = (completeness: number | null, value = index) => countryFigures(country('iceland'), value, lastDay({ completeness }), now).days.at(-1)?.state;
		expect([1, 0.9, 0.89, 0].map((share) => state(share))).toEqual(['complete', 'complete', 'partial', 'missing']);
		expect(state(null)).toBe('complete');
		expect(state(null, silent({ 'mtg-li': until - 4 * DAY }))).toBe('missing');
	});

	it('does not call the last closed day yesterday once a new one is over', () => {
		const figures = countryFigures(country('iceland'), index, iceland as RegionDetail, now + DAY);
		expect(figures.yesterday).toBe(false);
		expect(figures.stale).toBe(true);
	});

	it('calls yesterday the day that ended at local midnight', () => {
		const detail = { ...brazil, days: [{ day: '2026-07-14', flashes: 5, completeness: null }] } as RegionDetail;
		const yesterday = (time: string) => countryFigures(country('brazil'), index, detail, Date.parse(time)).yesterday;
		expect(['2026-07-15T02:59:00Z', '2026-07-15T03:00:00Z', '2026-07-16T02:59:00Z', '2026-07-16T03:00:00Z'].map(yesterday)).toEqual([false, true, true, false]);
	});

	describe('last night', () => {
		const night = (code: string, change: Partial<RegionNight> = {}) => ({ ...(nights.nights.find((item) => item.code === code) ?? expect.fail(code)), until: nights.until, ...change }) as RegionNight & { until: string };
		const figures = (value: ReturnType<typeof night>, time = now) => countryFigures(country('iceland'), index, iceland as RegionDetail, time, value).night;

		it('is over, with the cities it touched most', () => {
			expect(figures(night('BR'))).toMatchObject({ start: Date.parse('2026-07-14T21:00:00Z'), end: Date.parse('2026-07-15T09:00:00Z'), running: false, flashes: 14486, state: 'complete' });
			expect(figures(night('BR'))?.cities).toHaveLength(5);
		});

		it('stops at the last hour counted while it runs', () => {
			expect(figures(night('IN'))).toMatchObject({ running: true, end: until });
		});

		it('is a minimum when part of its data is missing', () => {
			expect([1, 0.9, 0.89, 0].map((completeness) => figures(night('IS', { completeness }))?.state)).toEqual(['complete', 'complete', 'partial', 'missing']);
		});

		it('is left out once another one should have replaced it', () => {
			const end = Date.parse(night('IS').end);
			expect(figures(night('IS'), end + 20 * HOUR)).toBeDefined();
			expect(figures(night('IS'), end + 21 * HOUR)).toBeUndefined();
		});
	});

	it('leaves out the storms too old to replay', () => {
		const detail = brazil as RegionDetail;
		const oldest = Math.min(...detail.biggest_storms.map(({ t_start }) => Date.parse(t_start)));
		const count = (time: number) => countryFigures(country('brazil'), index, detail, time).biggest.length;
		expect(count(now)).toBe(detail.biggest_storms.length);
		expect(count(oldest + 60 * DAY)).toBe(detail.biggest_storms.length - 1);
	});

	it('gives a week and a month only once there are days for them', () => {
		const days = (count: number) => countryFigures(country('iceland'), index, { ...iceland, days: iceland.days.slice(-count) } as RegionDetail, now).periods.map((period) => period.days);
		expect([1, 3, 7, 12, 30].map(days)).toEqual([[], [3], [7], [7, 12], [7, 30]]);
	});

	it('refuses an index without the country', () => {
		expect(() => countryFigures(country('brazil'), { ...index, regions: [] }, brazil as RegionDetail, now)).toThrow('no BR');
	});
});
