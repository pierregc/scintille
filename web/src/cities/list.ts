import stills from '../../../data/packages/scintille-pipelines/src/scintille_pipelines/geodata/city_maps.json';
import source from '../../../data/packages/scintille-contract/src/scintille_contract/cities.json';
import type { City, CityList, Country } from '../contract/types';
import { countryPath } from '../countries/list';
import { DICTIONARIES, localePath } from '../i18n';
import { fill } from '../i18n/text';

/** The cities with a page, one file for the pipeline and the site. */
export const CITIES: readonly City[] = (source as CityList).cities;

/** What lies under the flashes, in hundreds of metres east and north of the centre: x, y, x, y… */
export interface StillMap {
	land: number[][];
	lakes: number[][];
	rivers: number[][];
	borders: number[][];
	regions: number[][];
	/** `left`: its name is written on that side. */
	towns: { name: string; east: number; north: number; left: boolean }[];
}

export const stillMap = ({ slug }: City): StillMap => (stills as unknown as Record<string, StillMap>)[slug];

/** Names that do not follow the preposition of their language as they are. */
const WITH_ARTICLE: Record<string, string> = { 'rio-de-janeiro': 'no Rio de Janeiro' };

export function citiesOf({ code }: Pick<Country, 'code'>): City[] {
	return CITIES.filter(({ country }) => country === code);
}

export function cityBySlug(country: Country, slug: string | undefined): City | undefined {
	return citiesOf(country).find((city) => city.slug === slug);
}

/** The one address of a city, in the language of its page. */
export function cityPath({ slug, language }: City, country: Country): string {
	return localePath(language, `${countryPath(country)}${slug}/`);
}

/** "in Durban", "no Rio de Janeiro". */
export function inCity({ slug, name, language }: City): string {
	return WITH_ARTICLE[slug] ?? fill(DICTIONARIES[language].city.in, { city: name });
}
