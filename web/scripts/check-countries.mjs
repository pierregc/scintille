// Asks the built Worker for country pages in every case ADR 0005 lists. Runs after `pnpm build`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { countryWorker } from './country-worker.mjs';

const DIST = join(import.meta.dirname, '..', 'dist', 'client');
const HOUR = 3_600_000;

const worker = await countryWorker();
after(() => worker.close());

/** A page as it reads without any script. */
async function page(path) {
	const response = await worker.get(path);
	const html = await response.text();
	return { status: response.status, headers: response.headers, html, text: html.replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

const cacheControl = ({ headers }) => headers.get('cache-control');

test('gives every figure of a country with its period and hour, in the HTML', async () => {
	const { status, headers, text } = await page('/live/brazil/');
	assert.equal(status, 200);
	assert.equal(headers.get('cache-control'), 'public, max-age=60');
	assert.match(headers.get('content-security-policy'), /default-src/);
	const count = /[\d,]+/.source;
	const dates = /\d+ (?:\w+ )?– \d+ \w+/.source;
	for (const figure of [
		`(?:Last night|Tonight so far) Flashes ${dates}, \\d\\d:00 to \\d\\d:00 UTC−3 14,486`,
		'Flashes within 25 km of Manaus 812 Belém 394',
		`Last hour \\d\\d:00–\\d\\d:00 UTC−3 ${count}`,
		`Last 24 hours since \\d\\d:00 UTC−3, \\d+ \\w+ ${count}`,
		`Yesterday \\d+ \\w+ ${count}`,
		`7 days \\d+ [^:]+ ${count}`,
		`30 days \\d+ [^:]+ ${count}`,
		'Counted to \\d\\d:00 UTC−3, \\d+ \\w+ \\d{4}\\.',
	]) assert.match(text, new RegExp(figure));
	assert.doesNotMatch(text, /No lightning seen/);
});

test('answers 404 for a country it does not list, or a language it does not have', async () => {
	for (const path of ['/live/atlantis/', '/live/japan/', '/fr/live/atlantis/', '/en/live/france/', '/xx/live/france/']) {
		const answer = await page(path);
		assert.equal(answer.status, 404, path);
		assert.equal(cacheControl(answer), 'public, max-age=60');
	}
});

test('redirects an address without its final slash', async () => {
	for (const path of ['/live/france', '/fr/live/france']) {
		const { status, headers } = await page(path);
		assert.equal(status, 301);
		assert.equal(headers.get('location'), `${path}/`);
	}
});

test('says that no lightning was seen, and when', async () => {
	const { status, text } = await page('/live/iceland/');
	assert.equal(status, 200);
	assert.match(text, /No lightning seen from 18:00 to \d\d:00 UTC, /);
	assert.match(text, /No lightning seen in the 24 hours to \d\d:00 UTC, \d+ \w+ \d{4}\./);
});

test('says what the satellites do not see of a country', async () => {
	const { status, text } = await page('/live/india/');
	assert.equal(status, 200);
	assert.match(text, /Satellites see about \d+% of the country\./);
});

test('gives the last figures with a warning when a satellite is down or the count is late, never "no lightning"', async () => {
	const index = worker.index();
	await worker.put('index', { ...index, sources: index.sources.map((source) => ({ ...source, last_observation_time: new Date(Date.parse(index.until) - 30 * HOUR).toISOString() })) });
	const nights = worker.nights();
	await worker.put('nights', { ...nights, nights: nights.nights.map((night) => ({ ...night, completeness: 0 })) });
	const down = await page('/fr/live/iceland/');
	await worker.put('index', worker.index(5));
	const late = await page('/live/faroe-islands/');
	await worker.put('index', index);
	await worker.put('nights', nights);
	for (const { status, text } of [down, late]) {
		assert.equal(status, 200);
		assert.doesNotMatch(text, /No lightning|Aucun éclair/);
	}
	assert.match(down.text, /Pas de données de Meteosat depuis \d\d:00 UTC/);
	assert.match(down.text, /La nuit dernière Éclairs [^:]+:00 à \d\d:00 UTC données absentes/);
	assert.match(late.text, /These stop at \d\d:00 UTC/);
});

test('says when part of a night is missing, and does without the nights', async () => {
	const { text } = await page('/live/nigeria/');
	assert.match(text, /UTC\+1 at least 8,141/);
	await worker.remove('nights');
	const without = await page('/live/ghana/');
	await worker.put('nights', worker.nights());
	assert.equal(without.status, 200);
	assert.doesNotMatch(without.text, /Last night|Tonight/);
	assert.doesNotMatch((await page('/live/new-zealand/')).text, /Last night|Tonight/);
});

test('answers 503 when a file is missing or unreadable, and keeps none of it', async () => {
	await worker.remove('ES');
	await worker.put('PT', '{"schema_version": "2.');
	for (const path of ['/live/spain/', '/live/portugal/']) {
		const answer = await page(path);
		assert.equal(answer.status, 503, path);
		assert.equal(cacheControl(answer), 'no-store');
		assert.match(answer.text, /The figures are unavailable for now\./);
	}
	await worker.put('ES', worker.detail('ES'));
	assert.equal((await page('/live/spain/')).status, 200);
});

test('serves a page again from the cache, whatever the query', async () => {
	const { html } = await page('/live/germany/');
	await worker.remove('DE');
	const again = await page('/live/germany/?utm_source=x');
	assert.equal(again.status, 200);
	assert.equal(again.html, html);
	assert.equal(cacheControl(again), 'public, max-age=60');
});

test('weighs less than 50 kB without the fonts', async () => {
	const { html } = await page('/fr/live/brazil/');
	const files = [...html.matchAll(/<(?:link|script)\b[^>]*\s(?:href|src)="(\/_astro\/[^"]+\.(?:css|js))"/g)].map(([, path]) => path);
	assert.ok(files.length > 0);
	const sizes = await Promise.all(files.map(async (path) => (await readFile(join(DIST, path))).length));
	const total = sizes.reduce((sum, size) => sum + size, Buffer.byteLength(html));
	assert.ok(total < 50_000, `${total} bytes`);
});
