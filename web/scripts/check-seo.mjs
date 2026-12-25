// Checks every built page has a unique title, description and canonical URL, that its JSON-LD
// parses, that no placeholder is left, that the versions of a page in each language answer each
// other and hold no English text, and that robots.txt, llms.txt and the dated sitemap are built.
import { access, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import process from 'node:process';
import { DEFAULT_LANG, LANGS } from './languages.mjs';

const DIST = join(import.meta.dirname, '..', 'dist', 'client');
const SITE = 'https://scintille.app/';
/** Names and credits, the same in every language. */
const NAMES = [
	'Scintille', 'English', 'Français', 'Español', 'Português', 'Italiano', 'Deutsch', 'Pierre Gunet-Caplain',
	'GLM data courtesy of NOAA. Contains modified EUMETSAT data', 'NOAA GOES Geostationary Lightning Mapper (GLM) L2 LCFA',
	'EUMETSAT MTG Lightning Imager (LI) Level 2', 'GOES GLM', 'MTG Lightning Imager',
];
/** Words a language spells as English does. */
const SHARED = {
	de: ['Live', 'live', 'Status', 'Wind'],
	fr: ['Cyclone', 'Date', 'Globe', 'Horizon', 'Pause', 'Sources', 'Surface'],
	pt: ['Status'],
};
/** Keys of the data in a page that hold no text to read. */
const SETTINGS = /^(@.*|url|contentUrl|sameAs|encodingFormat|names)$/;

async function htmlFiles(dir) {
	const entries = await readdir(dir, { withFileTypes: true });
	const nested = await Promise.all(
		entries.map((e) => {
			const path = join(dir, e.name);
			if (e.isDirectory()) return htmlFiles(path);
			return e.name.endsWith('.html') ? [path] : [];
		}),
	);
	return nested.flat();
}

function attr(tag, name) {
	return tag.match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i'))?.[1];
}

function extract(html) {
	const titles = [...html.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/gi)].map((m) => m[1].trim());
	const tags = html.match(/<(meta|link)\b[^>]*>/gi) ?? [];
	const descriptions = tags.filter((t) => attr(t, 'name') === 'description').map((t) => attr(t, 'content')?.trim());
	const canonicals = tags.filter((t) => attr(t, 'rel') === 'canonical').map((t) => attr(t, 'href')?.trim());
	return { title: titles, description: descriptions, canonical: canonicals };
}

const files = await htmlFiles(DIST);
const errors = [];
const seen = { title: new Map(), description: new Map(), canonical: new Map() };

if (files.length === 0) errors.push(`no HTML files found in ${DIST}`);

// The home page of each language says what it is without any script, under a title search results show whole.
for (const page of LANGS.map((lang) => (lang === DEFAULT_LANG ? 'index.html' : `${lang}/index.html`))) {
	const home = await readFile(join(DIST, page), 'utf8').catch(() => '');
	const intro = home.match(/<section\b[^>]*\sdata-intro[\s>][\s\S]*?<\/section>/i)?.[0] ?? '';
	const [, introTag, introText] = intro.match(/(<p\b[^>]*\sdata-intro-text\b[^>]*>)([\s\S]*?)<\/p>/i) ?? [];
	if (!introText || introText.trim().split(/\s+/).length < 15) errors.push(`${page}: the introduction text is missing`);
	else if ([intro.slice(0, intro.indexOf('>') + 1), introTag].some((tag) => /\shidden[\s=>]/i.test(tag))) errors.push(`${page}: the introduction is hidden`);
	const [title = ''] = extract(home).title;
	if (title.length > 60) errors.push(`${page}: title has ${title.length} characters, at most 60`);
}

function checkJsonLd(page, html) {
	for (const [, body] of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
		let nodes;
		try {
			nodes = [JSON.parse(body)].flat();
		} catch (error) {
			errors.push(`${page}: JSON-LD does not parse (${error.message})`);
			continue;
		}
		for (const node of nodes) {
			if (node['@context'] !== 'https://schema.org' || typeof node['@type'] !== 'string') {
				errors.push(`${page}: JSON-LD node without schema.org @context or @type`);
			}
		}
	}
}

/** Texts a page shows, announces or hands to its scripts and to search engines. */
function texts(html) {
	const leaves = (value) => {
		if (typeof value === 'string') return [value];
		return Object.entries(value ?? {}).flatMap(([key, item]) => (SETTINGS.test(key) ? [] : leaves(item)));
	};
	const data = [...html.matchAll(/<script type="application\/(?:ld\+)?json"[^>]*>([\s\S]*?)<\/script>/g)].flatMap(([, body]) => leaves(JSON.parse(body)));
	const markup = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '');
	const attributes = [...markup.matchAll(/\s(?:aria-label|title|alt)="([^"]*)"|:?(?:description|title|alt)" content="([^"]*)"/g)].map((match) => match[1] ?? match[2]);
	const nodes = markup.split(/<[^>]*>/);
	return [...data, ...attributes, ...nodes].map((text) => text.trim()).filter((text) => /\p{L}{2}/u.test(text.replace(/\{\w+\}/g, '')));
}

const pageOf = (url) => join(url.slice(SITE.length), 'index.html');

/** The versions of a page name each other the same way, in its head and in the sitemap, and speak their own language. */
function checkLanguages(pages, sitemap) {
	const versions = (html) => (html.match(/<(?:link|xhtml:link)\b[^>]*\shreflang=[^>]*>/g) ?? []).map((tag) => `${attr(tag, 'hreflang')} ${attr(tag, 'href')}`).sort();
	const listed = new Map([...sitemap.matchAll(/<url>.*?<\/url>/gs)].map(([entry]) => [entry.match(/<loc>(.*?)<\/loc>/)?.[1], versions(entry).join()]));
	for (const [page, html] of pages) {
		const lang = attr(html.match(/<html\b[^>]*>/)?.[0] ?? '', 'lang');
		const [canonical] = extract(html).canonical;
		if (canonical && !/^(404|render)/.test(page) && pageOf(canonical) !== page) errors.push(`${page}: canonical "${canonical}" is another page`);
		const own = versions(html);
		if (own.length === 0) {
			if (page === 'index.html') errors.push(`${page}: no hreflang links`);
			continue;
		}
		const links = new Map(own.map((version) => version.split(' ')));
		const missing = [...LANGS, 'x-default'].filter((code) => !links.has(code));
		if (missing.length > 0 || own.length !== LANGS.length + 1) errors.push(`${page}: hreflang links do not list every language once (${missing.join(', ')})`);
		if (links.get(lang) !== canonical) errors.push(`${page}: hreflang "${lang}" is not its own address`);
		if (links.get('x-default') !== links.get(DEFAULT_LANG)) errors.push(`${page}: x-default is not the English page`);
		if (listed.get(canonical) !== own.join()) errors.push(`${page}: the sitemap lists other languages`);
		for (const url of links.values()) {
			const other = pages.get(pageOf(url));
			if (!other || versions(other).join() !== own.join()) errors.push(`${page}: ${url} does not answer its hreflang link`);
		}
		if (lang === DEFAULT_LANG) continue;
		const english = new Set(texts(pages.get(pageOf(links.get(DEFAULT_LANG))) ?? ''));
		const kept = new Set([...NAMES, ...(SHARED[lang] ?? [])]);
		const left = new Set(texts(html).filter((text) => english.has(text) && !kept.has(text)));
		if (left.size > 0) errors.push(`${page}: still in English: ${[...left].map((text) => `"${text}"`).join(', ')}`);
	}
}

function checkPlaceholders(name, text) {
	if (text.includes('TO COMPLETE')) errors.push(`${name}: "TO COMPLETE" is still there`);
}

const pages = new Map();
for (const file of files) {
	const page = relative(DIST, file);
	const html = await readFile(file, 'utf8');
	pages.set(page, html);
	checkJsonLd(page, html);
	checkPlaceholders(page, html);
	const fields = extract(html);
	for (const [field, values] of Object.entries(fields)) {
		if (values.length !== 1 || !values[0]) {
			errors.push(`${page}: expected exactly one non-empty ${field}, found ${values.length}`);
			continue;
		}
		const value = values[0];
		if (field === 'canonical' && !value.startsWith(SITE)) {
			errors.push(`${page}: canonical "${value}" is not an absolute URL on ${SITE}`);
		}
		const other = seen[field].get(value);
		if (other) errors.push(`${page}: ${field} "${value}" duplicates ${other}`);
		else seen[field].set(value, page);
	}
}

const SITEMAP = 'sitemap-index.xml';
await access(join(DIST, SITEMAP)).catch(() => errors.push(`${SITEMAP} is missing`));
const llms = await readFile(join(DIST, 'llms.txt'), 'utf8').catch(() => null);
if (llms === null) errors.push('llms.txt is missing');
else checkPlaceholders('llms.txt', llms);
const sitemap = await readFile(join(DIST, 'sitemap-0.xml'), 'utf8').catch(() => null);
if (sitemap === null) errors.push('sitemap-0.xml is missing');
else checkLanguages(pages, sitemap);
for (const [url] of sitemap?.matchAll(/<url>.*?<\/url>/gs) ?? []) {
	if (!/<lastmod>\d{4}-\d{2}-\d{2}/.test(url)) errors.push(`sitemap-0.xml: no lastmod in ${url}`);
}
const robots = await readFile(join(DIST, 'robots.txt'), 'utf8').catch(() => null);
if (robots === null) errors.push('robots.txt is missing');
else if (robots.match(/^sitemap:.*$/gim)?.join() !== `Sitemap: ${SITE}${SITEMAP}`) {
	errors.push(`robots.txt does not name ${SITE}${SITEMAP} alone`);
}

if (errors.length > 0) {
	process.stderr.write(`SEO check failed:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
	process.exitCode = 1;
} else {
	process.stdout.write(`SEO check passed for ${files.length} page(s).\n`);
}
