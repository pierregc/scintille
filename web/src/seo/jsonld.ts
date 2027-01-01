import { DEFAULT_LANG, DICTIONARIES, localePath } from '../i18n';

/** schema.org JSON-LD builders; each page passes its nodes to BaseLayout. */
export type JsonLd = Record<string, unknown>;

export const SITE_URL = 'https://scintille.app/';
const CONTEXT = 'https://schema.org';

export const AUTHOR_NAME = 'Pierre Gunet-Caplain';
const AUTHOR_URL = 'https://github.com/pierregc';
const AUTHOR: JsonLd = { '@type': 'Person', name: AUTHOR_NAME, url: AUTHOR_URL, sameAs: [AUTHOR_URL] };

const SOURCES = [
	{
		name: 'NOAA GOES Geostationary Lightning Mapper (GLM) L2 LCFA',
		description: 'glmDescription',
		url: 'https://www.goes-r.gov/spacesegment/glm.html',
		creator: { '@type': 'Organization', name: 'NOAA', url: 'https://www.noaa.gov/' },
		license: 'https://registry.opendata.aws/noaa-goes/',
		creditText: 'GLM data courtesy of NOAA',
	},
	{
		name: 'EUMETSAT MTG Lightning Imager (LI) Level 2',
		description: 'liDescription',
		url: 'https://www.eumetsat.int/meteosat-third-generation',
		creator: { '@type': 'Organization', name: 'EUMETSAT', url: 'https://www.eumetsat.int/' },
		license: 'https://creativecommons.org/licenses/by/4.0/',
		creditText: 'Contains modified EUMETSAT data',
	},
] as const;

/** Address of the home page in a language. */
const homeUrl = (lang: string) => new URL(localePath(lang, '/'), SITE_URL).href;

export function website(lang = DEFAULT_LANG): JsonLd {
	return {
		'@context': CONTEXT,
		'@type': 'WebSite',
		name: 'Scintille',
		url: homeUrl(lang),
		description: DICTIONARIES[lang].seo.site,
		inLanguage: lang,
		author: AUTHOR,
	};
}

/** The live flash feed: one hour of normalized flashes from GLM and LI, refreshed about every 20 seconds. */
export function liveDataset(lang = DEFAULT_LANG): JsonLd {
	const { seo } = DICTIONARIES[lang];
	return {
		'@context': CONTEXT,
		'@type': 'Dataset',
		name: seo.dataset,
		description: seo.datasetDescription,
		url: homeUrl(lang),
		isAccessibleForFree: true,
		keywords: seo.keywords,
		spatialCoverage: {
			'@type': 'Place',
			name: seo.coverage,
		},
		creator: AUTHOR,
		isBasedOn: SOURCES.map((s) => ({
			'@type': 'Dataset',
			name: s.name,
			description: seo[s.description],
			url: s.url,
			creator: s.creator,
			license: s.license,
		})),
		creditText: SOURCES.map((s) => s.creditText).join('. '),
		distribution: [
			{
				'@type': 'DataDownload',
				encodingFormat: 'application/json',
				contentUrl: 'https://data.scintille.app/live/manifest.json',
			},
		],
	};
}

export interface Crumb {
	name: string;
	path: string;
}

export function breadcrumbs(crumbs: Crumb[]): JsonLd {
	return {
		'@context': CONTEXT,
		'@type': 'BreadcrumbList',
		itemListElement: crumbs.map((c, i) => ({
			'@type': 'ListItem',
			position: i + 1,
			name: c.name,
			item: new URL(c.path, SITE_URL).href,
		})),
	};
}

export interface StormArticle {
	headline: string;
	description: string;
	path: string;
	/** ISO 8601. */
	start: string;
	end: string;
	place: string;
	image?: string;
}

/** Storm pages: an Article about the storm, with its time span and place. */
export function stormArticle(storm: StormArticle): JsonLd {
	const url = new URL(storm.path, SITE_URL).href;
	return {
		'@context': CONTEXT,
		'@type': 'Article',
		headline: storm.headline,
		description: storm.description,
		url,
		mainEntityOfPage: url,
		datePublished: storm.end,
		image: storm.image ? new URL(storm.image, SITE_URL).href : undefined,
		author: AUTHOR,
		about: {
			'@type': 'Event',
			name: storm.headline,
			startDate: storm.start,
			endDate: storm.end,
			location: { '@type': 'Place', name: storm.place },
		},
	};
}

/** Serializes for a `<script type="application/ld+json">`, safe against `</script>` in strings. */
export function serialize(nodes: JsonLd | JsonLd[]): string {
	return JSON.stringify(nodes).replace(/</g, '\\u003c');
}
