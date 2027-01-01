import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LANG, LANGS } from './languages.mjs';

const LISTS = join(import.meta.dirname, '..', '..', 'data', 'packages', 'scintille-contract', 'src', 'scintille_contract');
const list = (name) => JSON.parse(readFileSync(join(LISTS, `${name}.json`), 'utf8'))[name];
const prefix = (lang) => (lang === DEFAULT_LANG ? '' : `/${lang}`);

/** @type {import('../src/contract/types').Country[]} */
export const COUNTRIES = list('countries');

/** @type {import('../src/contract/types').City[]} */
export const CITIES = list('cities');

/** Path of every country page, in every language. */
export const COUNTRY_PATHS = LANGS.flatMap((lang) => COUNTRIES.map(({ slug }) => `${prefix(lang)}/live/${slug}/`));

/** The one path of every city page, in the language of its country. */
export const CITY_PATHS = CITIES.map(({ country, language, slug }) => `${prefix(language)}/live/${COUNTRIES.find(({ code }) => code === country)?.slug}/${slug}/`);
