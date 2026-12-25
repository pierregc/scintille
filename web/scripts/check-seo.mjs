// Checks every built page has a unique title, description and canonical URL, that its JSON-LD
// parses, that no placeholder is left, and that robots.txt, llms.txt and the dated sitemap are built.
import { access, readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import process from 'node:process';

const DIST = join(import.meta.dirname, '..', 'dist', 'client');
const SITE = 'https://scintille.app/';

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

// The home page says what it is without any script, under a title search results show whole.
const home = await readFile(join(DIST, 'index.html'), 'utf8').catch(() => '');
const intro = home.match(/<section\b[^>]*\sdata-intro[\s>][\s\S]*?<\/section>/i)?.[0] ?? '';
const [, introTag, introText] = intro.match(/(<p\b[^>]*\sdata-intro-text\b[^>]*>)([\s\S]*?)<\/p>/i) ?? [];
if (!introText || introText.trim().split(/\s+/).length < 15) errors.push('index.html: the introduction text is missing');
else if ([intro.slice(0, intro.indexOf('>') + 1), introTag].some((tag) => /\shidden[\s=>]/i.test(tag))) errors.push('index.html: the introduction is hidden');
const [homeTitle = ''] = extract(home).title;
if (homeTitle.length > 60) errors.push(`index.html: title has ${homeTitle.length} characters, at most 60`);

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

function checkPlaceholders(name, text) {
	if (text.includes('TO COMPLETE')) errors.push(`${name}: "TO COMPLETE" is still there`);
}

for (const file of files) {
	const page = relative(DIST, file);
	const html = await readFile(file, 'utf8');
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
const pages = await readFile(join(DIST, 'sitemap-0.xml'), 'utf8').catch(() => null);
if (pages === null) errors.push('sitemap-0.xml is missing');
for (const [url] of pages?.matchAll(/<url>.*?<\/url>/gs) ?? []) {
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
