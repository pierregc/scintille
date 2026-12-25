import { describe, expect, it } from 'vitest';
import type { RegionStorm } from '../contract/types';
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

	it('writes hours and days in UTC', () => {
		const until = Date.parse('2026-07-15T00:00:00Z');
		expect(en.hour(until)).toBe('23:00–00:00 UTC');
		expect(en.at('{time} UTC, {date}', until)).toBe('00:00 UTC, 15 July 2026');
		expect(plain(fr.range({ from: Date.parse('2026-06-15'), to: Date.parse('2026-07-14') }))).toBe('15 juin – 14 juillet');
	});
});
