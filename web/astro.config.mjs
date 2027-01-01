// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import sitemap from '@astrojs/sitemap';
import { buildInfo } from './scripts/build-info.mjs';
import { CITY_PATHS, COUNTRY_PATHS } from './scripts/countries.mjs';
import { DEFAULT_LANG, LANGS } from './scripts/languages.mjs';
import { pageDates } from './scripts/page-dates.mjs';
import { places } from './scripts/places.mjs';
import { replayFixtures } from './scripts/replay-fixtures.mjs';

const SITE = 'https://scintille.app';
const dates = pageDates();

// https://astro.build/config
export default defineConfig({
	site: SITE,
	adapter: cloudflare({ imageService: 'passthrough' }),
	session: false,
	build: { inlineStylesheets: 'never' },
	vite: { define: { __SCINTILLE_BUILD__: JSON.stringify(buildInfo()), __PAGE_DATES__: JSON.stringify(dates) } },
	integrations: [
		replayFixtures(),
		places(),
		sitemap({
			filter: (page) => !/\/(render|private\/.*)\/$/.test(page),
			customPages: [...COUNTRY_PATHS, ...CITY_PATHS].map((path) => SITE + path),
			i18n: { defaultLocale: DEFAULT_LANG, locales: Object.fromEntries(LANGS.map((lang) => [lang, lang])) },
			serialize: (item) => ({
				...item,
				links: item.links?.concat(item.links.filter((link) => link.lang === DEFAULT_LANG).map((link) => ({ ...link, lang: 'x-default' }))),
				// None for a country or a city page: its figures change every hour, not with a deploy.
				lastmod: dates[item.url.slice(SITE.length)],
			}),
		}),
	],
});
