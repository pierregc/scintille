import { describe, expect, it } from 'vitest';
import calm from '../../../fixtures/cities/sao-paulo.json';
import never from '../../../fixtures/cities/fortaleza.json';
import storm from '../../../fixtures/cities/guayaquil.json';
import type { CityDetail, CityPeriod } from '../contract/types';
import { clockOf } from '../countries/clock';
import { parsePast } from '../globe/replay/url';
import { cityFigures, hourColors, replayQuery } from './figures';
import { CITIES } from './list';
import { cityWords } from './words';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const files = { guayaquil: storm, 'sao-paulo': calm, fortaleza: never } as unknown as Record<string, CityDetail>;
const city = (slug: string) => CITIES.find((item) => item.slug === slug) ?? expect.fail(slug);
const detail = (slug: string, change: Partial<CityDetail> = {}): CityDetail => ({ ...structuredClone(files[slug]), ...change });
/** The figures of a city half an hour after the last hour counted, and what its page says. */
function read(slug: string, change: Partial<CityDetail> = {}, later = HOUR / 2) {
	const file = detail(slug, change);
	const clock = clockOf(city(slug).time_zone);
	const figures = cityFigures(file, clock, Date.parse(file.until) + later);
	return { figures, words: cityWords(city(slug), clock) };
}
const night = (change: Partial<CityPeriod>) => ({ night: { ...files.guayaquil.night, ...change } });

describe('a storm last night', () => {
	it('is told in one sentence, with its map and hours', () => {
		const { figures, words } = read('guayaquil');
		expect(figures).toMatchObject({ stale: false, latest: undefined, night: { flashes: 443, wide: 941, state: 'complete', running: false } });
		expect(figures.night && words.answer(figures.night)).toBe('Anoche en Guayaquil: 443 rayos vistos por satélite a menos de 25\u00a0km. El primero a las 20:05, el último a las 03:30.');
		expect(figures.night && words.most(figures.night)).toBe('Máximo: 144, de 20:15 a 20:45');
		expect(figures.night?.hours.reduce((sum, flashes) => sum + flashes, 0)).toBe(443);
		expect(figures.map?.flashes).toBe(1002);
	});

	it('is a minimum when the satellite was down for a part, and nothing to count when it was down throughout', () => {
		const partial = read('guayaquil', night({ completeness: 0.6 }));
		expect(partial.figures.night && partial.words.answer(partial.figures.night)).toMatch(/^Anoche en Guayaquil: al menos 443 rayos/);
		const down = read('guayaquil', night({ completeness: 0, flashes: 0, first: null, last: null, peak: null }));
		expect(down.figures.night && down.words.answer(down.figures.night)).toBe('Anoche en Guayaquil: sin datos de satélite.');
	});

	it('has one flash in the singular', () => {
		const { figures, words } = read('guayaquil', night({ flashes: 1 }));
		expect(figures.night && words.answer(figures.night)).toBe('Anoche en Guayaquil: 1 rayo visto por satélite a menos de 25\u00a0km, a las 20:05.');
	});

	it('gives way to the next one, and is not kept when the file is late', () => {
		expect(read('guayaquil', {}, 5 * HOUR).figures).toMatchObject({ stale: true, night: { flashes: 443 } });
		expect(read('guayaquil', {}, DAY).figures).toMatchObject({ stale: true, night: undefined, before: undefined, today: undefined, map: undefined, yesterday: undefined });
	});
});

describe('what others can take', () => {
	it('is a sentence that stands on its own, with its source', () => {
		const { figures, words } = read('guayaquil');
		expect(figures.night && words.quote(figures.night)).toBe(
			'Noche del 28–29 de diciembre de 2026 en Guayaquil: 443 rayos vistos por el satélite GOES-East a menos de 25\u00a0km, el primero a las 20:05, el último a las 03:30. Fuente: Scintille (scintille.app), datos de NOAA.',
		);
	});

	it('is nothing while the count can change', () => {
		for (const change of [night({ completeness: 0.6 }), night({ flashes: 0, first: null, last: null }), { until: files.guayaquil.night.last ?? '' }]) {
			const { figures, words } = read('guayaquil', change);
			expect(figures.night && words.quote(figures.night)).toBeUndefined();
		}
	});

	it('is the picture of this night, with the same count', () => {
		const { picture } = files.guayaquil;
		expect(read('guayaquil').figures.picture).toBe('https://data.scintille.app/cities/guayaquil.png?night=2026-12-28');
		expect(read('sao-paulo').figures.picture).toBeUndefined();
		expect(read('guayaquil', { picture: picture && { ...picture, start: '2026-12-27T23:00:00Z' } }).figures.picture).toBeUndefined();
		expect(read('guayaquil', { picture: picture && { ...picture, flashes: 442 } }).figures.picture).toBeUndefined();
	});
});

it('says how far a night still running is counted', () => {
	const until = Date.parse(files.guayaquil.night.start) + 8 * HOUR;
	const { figures, words } = read('guayaquil', { until: new Date(until).toISOString() });
	expect(figures.night).toMatchObject({ running: true, end: until, close: until + 4 * HOUR });
	expect(figures.night && words.answer(figures.night)).toMatch(/^Esta noche en Guayaquil, hasta las 02:00: 443 rayos/);
});

describe('a calm night', () => {
	it('shows the last lightning in its place', () => {
		const { figures, words } = read('sao-paulo');
		expect(figures.night && words.answer(figures.night)).toBe('Última noite em São Paulo: nenhum raio visto por satélite a menos de 25\u00a0km.');
		expect(figures.latest).toMatchObject({ flashes: files['sao-paulo'].last_lightning?.flashes });
		expect(figures.map).toBeDefined();
	});

	it('has none to show when there was no lightning for weeks', () => {
		const { figures } = read('fortaleza');
		expect(figures).toMatchObject({ latest: undefined, map: undefined, storms: [], periods: [{ days: 7, flashes: 0 }, { days: 19, flashes: 0 }] });
	});
});

it('counts today, yesterday and the last days within 25 and 50 km', () => {
	const { figures } = read('guayaquil');
	const { days } = files.guayaquil;
	expect(figures.today).toMatchObject({ flashes: 199, wide: 422 });
	expect(figures.yesterday).toMatchObject({ flashes: 429, wide: 919 });
	expect(figures.periods[0].wide).toBe(days.slice(-7).reduce((sum, day) => sum + day.within_50_km, 0));
	// At 23:30 the day before yesterday's file is not yesterday's.
	expect(read('guayaquil', {}, 15 * HOUR).figures).toMatchObject({ yesterday: undefined, today: undefined });
});

it('tells each storm by when it passed, its birthplace and how close it came', () => {
	const { figures, words } = read('guayaquil');
	expect(figures.storms.map(words.passage)).toEqual(['29 de diciembre, 01:41–03:00', '28 de diciembre, 19:16–21:06', '28 de diciembre, 17:27']);
	expect(figures.storms.map(words.passageFacts).slice(0, 2)).toEqual([
		'Guayaquil · 195 rayos en total · actividad fuerte · sobre la ciudad',
		'Guayaquil · 654 rayos en total · actividad fuerte · a 5\u00a0km',
	]);
	expect(read('guayaquil', {}, 61 * DAY).figures.storms).toEqual([]);
});

it('opens the globe just before the first flash, while the archive has it', () => {
	const first = Date.parse('2026-12-29T01:05:53Z');
	const query = replayQuery(city('guayaquil'), { first }, first + DAY);
	expect(parsePast(new URL(`https://scintille.app/es/${query}`))).toEqual({ time: Date.parse('2026-12-29T01:00:00Z'), speed: 60, paused: false });
	expect(replayQuery(city('guayaquil'), { first }, first + 21 * DAY)).toBeUndefined();
	expect(replayQuery(city('guayaquil'), { first: null }, first)).toBeUndefined();
});

it('draws the later hours lighter', () => {
	const color = hourColors({ minute: [130, 200, 560] });
	expect([color(0), color(2), color(9), color(11)]).toEqual(['#2f62b8', '#2f62b8', '#e6f0ff', '#e6f0ff']);
	expect(hourColors({ minute: [130, 140] })(2)).toBe('#e6f0ff');
});
