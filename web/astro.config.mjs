// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import sitemap from '@astrojs/sitemap';
import { buildInfo } from './scripts/build-info.mjs';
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
			filter: (page) => !page.endsWith('/render/'),
			serialize: (item) => ({ ...item, lastmod: dates[item.url.slice(SITE.length)] }),
		}),
	],
});
