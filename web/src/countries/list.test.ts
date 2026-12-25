import { expect, it } from 'vitest';
import { parseLiveView } from '../globe/replay/url';
import { LANGS } from '../i18n';
import { byContinent, COUNTRIES, countryBySlug, countryName, globeQuery, mainSatellites, neighboursOf } from './list';

it('lists every country once in each language, in its alphabetical order', () => {
	for (const lang of LANGS) {
		const groups = byContinent(lang);
		expect(groups.flatMap(({ countries }) => countries)).toHaveLength(COUNTRIES.length);
		for (const { countries } of groups) {
			const names = countries.map((country) => countryName(country, lang));
			expect(names).toEqual([...names].sort(new Intl.Collator(lang).compare));
		}
	}
});

it('gives every country an address of its own, a satellite and a view the globe can read', () => {
	expect(new Set(COUNTRIES.map(({ slug }) => slug)).size).toBe(COUNTRIES.length);
	for (const country of COUNTRIES) {
		expect(country.slug).toMatch(/^[a-z]+(-[a-z]+)*$/);
		expect(countryBySlug(country.slug)).toBe(country);
		expect(mainSatellites(country), country.slug).not.toHaveLength(0);
		expect(parseLiveView(new URL(`https://scintille.app/${globeQuery(country)}`), 1), country.slug).toEqual({ lat: country.view.lat, lon: country.view.lon, altitude: country.view.altitude_km, tilt: 0 });
	}
});

it('names the neighbours that have a page', () => {
	const france = countryBySlug('france');
	expect(france && neighboursOf(france, 'fr').map((country) => countryName(country, 'fr'))).toEqual(['Allemagne', 'Belgique', 'Espagne', 'Italie', 'Luxembourg', 'Suisse']);
	expect(countryBySlug('japan')).toBeUndefined();
	expect(countryBySlug(undefined)).toBeUndefined();
});
