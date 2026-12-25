import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LANG, LANGS } from './languages.mjs';

const LIST = join(import.meta.dirname, '..', '..', 'data', 'packages', 'scintille-contract', 'src', 'scintille_contract', 'countries.json');

/** @type {import('../src/contract/types').Country[]} */
export const COUNTRIES = JSON.parse(readFileSync(LIST, 'utf8')).countries;

/** Path of every country page, in every language. */
export const COUNTRY_PATHS = LANGS.flatMap((lang) => COUNTRIES.map(({ slug }) => `${lang === DEFAULT_LANG ? '' : `/${lang}`}/live/${slug}/`));

/** The page all of them are rendered from, as `page-dates.mjs` names it. */
export const countryRoute = (path) => path.replace(/[^/]+\/$/, '[country]/');
