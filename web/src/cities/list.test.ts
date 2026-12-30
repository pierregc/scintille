import { describe, expect, it } from 'vitest';
import { countryBySlug } from '../countries/list';
import { parseLiveView } from '../globe/replay/url';
import { LANGS } from '../i18n';
import { liveQuery } from './figures';
import { CITIES, citiesOf, cityBySlug, cityPath, inCity, stillMap } from './list';

const country = (slug: string) => countryBySlug(slug) ?? expect.fail(slug);
const city = (land: string, slug: string) => cityBySlug(country(land), slug) ?? expect.fail(slug);

describe('the cities with a page', () => {
	it('have one address each, in the language of their country', () => {
		expect(cityPath(city('ecuador', 'guayaquil'), country('ecuador'))).toBe('/es/live/ecuador/guayaquil/');
		expect(cityPath(city('brazil', 'sao-paulo'), country('brazil'))).toBe('/pt/live/brazil/sao-paulo/');
		expect(cityPath(city('south-africa', 'durban'), country('south-africa'))).toBe('/live/south-africa/durban/');
	});

	it('are found in their own country only', () => {
		expect(cityBySlug(country('peru'), 'guayaquil')).toBeUndefined();
		expect(cityBySlug(country('ecuador'), undefined)).toBeUndefined();
		expect(citiesOf(country('france'))).toEqual([]);
	});

	it('have a language of the site, a map and a view the globe can read', () => {
		for (const item of CITIES) {
			expect(LANGS).toContain(item.language);
			expect(stillMap(item).land.length, item.slug).toBeGreaterThan(0);
			expect(parseLiveView(new URL(`https://scintille.app/${liveQuery(item)}`), 1), item.slug).toMatchObject({ lat: item.lat, lon: item.lon });
		}
	});

	it('take the preposition people use', () => {
		expect(inCity(city('ecuador', 'guayaquil'))).toBe('en Guayaquil');
		expect(inCity(city('brazil', 'sao-paulo'))).toBe('em São Paulo');
		expect(inCity(city('brazil', 'rio-de-janeiro'))).toBe('no Rio de Janeiro');
	});
});
