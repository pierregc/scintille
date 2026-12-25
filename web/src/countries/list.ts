import source from '../../../data/packages/scintille-contract/src/scintille_contract/countries.json';
import { type Continent, CONTINENT_VALUES, type Country, type CountryList, type CountryNames, type Source } from '../contract/types';

/** The countries with published figures, one file for the pipeline and the site. */
export const COUNTRIES: readonly Country[] = (source as CountryList).countries;

const bySlug = new Map(COUNTRIES.map((country) => [country.slug, country]));
const byCode = new Map(COUNTRIES.map((country) => [country.code, country]));

export const LIST_PATH = '/live/';

export function countryBySlug(slug: string | undefined): Country | undefined {
	return bySlug.get(slug ?? '');
}

export function countryName({ names }: Country, lang: string): string {
	return names[lang as keyof CountryNames] ?? names.en;
}

/** English path of a country page; the slug is the same in every language. */
export function countryPath({ slug }: Country): string {
	return `${LIST_PATH}${slug}/`;
}

function sorted(countries: readonly Country[], lang: string): Country[] {
	const { compare } = new Intl.Collator(lang);
	return [...countries].sort((a, b) => compare(countryName(a, lang), countryName(b, lang)));
}

export function neighboursOf(country: Country, lang: string): Country[] {
	return sorted(country.neighbours.flatMap((code) => byCode.get(code) ?? []), lang);
}

export function byContinent(lang: string): { continent: Continent; countries: Country[] }[] {
	return CONTINENT_VALUES.map((continent) => ({ continent, countries: sorted(COUNTRIES.filter((country) => country.continent === continent), lang) }));
}

/** Share of what is counted over a country under which a satellite can fail unnoticed. */
const MINOR = 0.1;

/** Satellites whose flashes are counted over a real part of the country, main one first. */
export function mainSatellites({ satellites }: Country): Source[] {
	const total = satellites.reduce((sum, { counted }) => sum + counted, 0);
	return satellites.filter(({ counted }) => counted >= MINOR * total).map(({ source }) => source);
}

/** Address of the globe, live over a country. */
export function globeQuery({ view }: Country): string {
	return `?view=${view.lat},${view.lon},${view.altitude_km},0`;
}
