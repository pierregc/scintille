import { describe, expect, it } from 'vitest';
import type { RegionStorm } from '../contract/types';
import { clockOf } from './clock';
import { countryBySlug } from './list';
import { words } from './words';

const en = words('en');
const fr = words('fr');
const country = (slug: string) => countryBySlug(slug) ?? expect.fail(slug);
/** Plain spaces for the thin and unbreakable ones of the formats. */
const plain = (text: string) => text.replace(/\s/g, ' ');

describe('texts of the country pages', () => {
	it('says when a count is a minimum, and never shows a zero that is only missing data', () => {
		expect(en.count({ flashes: 1234, state: 'complete' })).toBe('1,234');
		expect(en.count({ flashes: 0, state: 'complete' })).toBe('0');
		expect(en.count({ flashes: 1234, state: 'partial' })).toBe('at least 1,234');
		expect(en.count({ flashes: 0, state: 'partial' })).toBe('data missing');
		expect(en.count({ flashes: 0, state: 'missing' })).toBe('data missing');
		expect(plain(fr.count({ flashes: 1234, state: 'partial' }))).toBe('au moins 1 234');
	});

	it('names a storm without the country of the page, and another country in its language', () => {
		const name = (label: string, slug: string, lang = fr) => lang.stormName({ label } as RegionStorm, country(slug));
		expect(name('Grenoble, Auvergne-Rhône-Alpes, France', 'france')).toBe('Grenoble, Auvergne-Rhône-Alpes');
		expect(name('Aachen, North Rhine-Westphalia, Germany', 'belgium')).toBe('Aachen, North Rhine-Westphalia, Allemagne');
		expect(name('Orlando, Florida, United States of America', 'united-states')).toBe('Orlando, Florida');
		expect(name('Mediterranean Sea, off Nice, France', 'france', en)).toBe('Mediterranean Sea, off Nice, France');
		expect(name('France', 'france')).toBe('France');
		expect(name('Tokyo, Japan', 'france')).toBe('Tokyo, Japan');
	});

	it('gives the delay of the slowest satellite of a country', () => {
		expect(en.delay(['mtg-li'])).toBe('Meteosat · about 12 minutes behind');
		expect(en.delay(['glm-east'])).toMatch(/^GOES-East · about \d+ seconds behind$/);
		expect(plain(fr.delay(['glm-east', 'mtg-li']))).toBe('GOES-East et Meteosat · environ 12 minutes de retard');
	});

	it('never rounds the seen share up to the whole country', () => {
		expect(en.share(0.999)).toBe('99%');
		expect(plain(fr.share(0.57))).toBe('57 %');
	});

	it('writes hours and days on the clock of the country, with its distance from UTC', () => {
		const until = Date.parse('2026-07-15T00:00:00Z');
		const text = (zone: string) => {
			const w = words('en', clockOf(zone));
			return [w.hour(until), w.at('{time} {zone}, {date}', until), w.dayAt(until)];
		};
		expect(text('Africa/Accra')).toEqual(['23:00–00:00 UTC', '00:00 UTC, 15 July 2026', '15 July']);
		expect(text('America/Guayaquil')).toEqual(['18:00–19:00 UTC−5', '19:00 UTC−5, 14 July 2026', '14 July']);
		expect(text('Asia/Kolkata')).toEqual(['04:30–05:30 UTC+5:30', '05:30 UTC+5:30, 15 July 2026', '15 July']);
		expect(plain(fr.range({ from: Date.parse('2026-06-15'), to: Date.parse('2026-07-14') }))).toBe('15 juin – 14 juillet');
	});

	it('writes the hours and dates of a night', () => {
		const night = { start: Date.parse('2026-12-31T23:00:00Z'), end: Date.parse('2027-01-01T11:00:00Z') };
		const august = { start: Date.parse('2026-08-31T23:00:00Z'), end: Date.parse('2026-09-01T02:00:00Z') };
		expect(plain(words('es', clockOf('America/Guayaquil')).night('{dates}, de {from} a {to} {zone}', night))).toBe('31 de diciembre de 2026 – 1 de enero de 2027, de 18:00 a 06:00 UTC−5');
		expect(plain(words('en', clockOf('America/Guayaquil')).night('{dates}, {from} to {to}', august))).toBe('31 August, 18:00 to 21:00');
	});
});
