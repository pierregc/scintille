import { expect, it } from 'vitest';
import { clockOf, UTC } from './clock';
import { COUNTRIES } from './list';

const HOUR = 3_600_000;

it('follows a zone through its clock changes', () => {
	const paris = clockOf('Europe/Paris');
	const [before, after] = ['2026-03-29T00:59:00Z', '2026-03-29T01:00:00Z'].map(Date.parse);
	expect([paris.zone(before), paris.zone(after)]).toEqual(['UTC+1', 'UTC+2']);
	expect([paris.shown(before) - before, paris.shown(after) - after]).toEqual([HOUR, 2 * HOUR]);
	expect(['2026-03-29', '2026-03-30', '2026-10-26'].map((day) => new Date(paris.instant(Date.parse(day))).toISOString().slice(0, 16))).toEqual([
		'2026-03-28T23:00', '2026-03-29T22:00', '2026-10-25T23:00',
	]);
});

it('knows the clock of every country', () => {
	const now = Date.parse('2026-12-30T12:00:00Z');
	for (const { time_zone } of COUNTRIES) {
		const clock = clockOf(time_zone);
		expect(clock.zone(now), time_zone).toMatch(/^UTC([+−]\d{1,2}(:[34][05])?)?$/);
		expect(clock.instant(clock.shown(now)), time_zone).toBe(now);
	}
	expect(clockOf('Africa/Accra').zone(now)).toBe(UTC.zone(now));
});
