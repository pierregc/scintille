import { Buffer } from 'node:buffer';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestHarness } from 'wrangler';
import { clockOf } from '../src/countries/clock.ts';
import { CITIES, COUNTRIES } from './countries.mjs';

const WEB = join(import.meta.dirname, '..');
const FIXTURES = join(WEB, '..', 'fixtures');
const SITE = 'https://scintille.app';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const iso = (ms) => new Date(ms).toISOString();
const startOfDay = (ms) => Math.floor(ms / DAY) * DAY;
const folder = (name) => Object.fromEntries(readdirSync(join(FIXTURES, name)).map((file) => [file.replace('.json', ''), JSON.parse(readFileSync(join(FIXTURES, name, file), 'utf8'))]));
const fixtures = folder('regions');
const cities = folder('cities');

/** The fixture of a country, or the busiest one under its code, with its last day moved to yesterday on its clock. */
function detail(code, now) {
	const source = fixtures[code] ?? { ...fixtures.BR, code };
	const clock = clockOf(COUNTRIES.find((country) => country.code === code)?.time_zone ?? 'UTC');
	const move = startOfDay(clock.shown(now)) - DAY - Date.parse(source.days.at(-1).day);
	return JSON.parse(JSON.stringify(source).replace(/\d{4}-\d{2}-\d{2}/g, (date) => iso(Date.parse(date) + move).slice(0, 10)));
}

/** The index counted `late` hours before the last one, with every satellite up to date. */
function index(now, late = 0) {
	const until = (Math.floor(now / HOUR) - late) * HOUR;
	const sources = fixtures.index.sources.map((source) => ({ ...source, last_observation_time: iso(until) }));
	return { ...fixtures.index, published_at: iso(until), until: iso(until), sources };
}

/** The nights of the fixtures, each moved to the last one that reached its midnight. */
function nights(now) {
	const until = Math.floor(now / HOUR) * HOUR;
	return {
		...fixtures.nights,
		published_at: iso(until),
		until: iso(until),
		nights: fixtures.nights.nights.map((night) => {
			const days = Math.floor((until - Date.parse(night.end) + 6 * HOUR) / DAY);
			return { ...night, start: iso(Date.parse(night.start) + days * DAY), end: iso(Date.parse(night.end) + days * DAY) };
		}),
	};
}

/** The fixture of a city, or the stormy one under its id, with its last hour counted moved to the last one over. */
function cityDetail(slug, now) {
	const city = CITIES.find((item) => item.slug === slug);
	const source = { ...(cities[slug] ?? cities.guayaquil), id: city.id };
	const move = Math.floor(now / HOUR) * HOUR - Date.parse(source.until);
	const days = startOfDay(clockOf(city.time_zone).shown(now)) - DAY - Date.parse(source.days.at(-1).day);
	const moved = JSON.stringify(source)
		.replace(/"(\d{4}-\d{2}-\d{2}T[^"]+Z)"/g, (_, stamp) => `"${iso(Date.parse(stamp) + move)}"`)
		.replace(/"(\d{4}-\d{2}-\d{2})"/g, (_, date) => `"${iso(Date.parse(date) + days).slice(0, 10)}"`);
	return JSON.parse(moved);
}

/** Names of the storms and cities in the fixtures, the same in every language. */
export const PLACES = [
	...Object.values(fixtures).flatMap(({ latest_storms = [], biggest_storms = [] }) =>
		[...latest_storms, ...biggest_storms].flatMap(({ label }) => [label, label.replace(/, [^,]+$/, '')])),
	...fixtures.nights.nights.flatMap((night) => night.cities.map(({ name }) => name)),
	...CITIES.map(({ name }) => name),
];

/** A page as it reads without any script. */
export async function readPage(worker, path) {
	const response = await worker.get(path);
	const html = await response.text();
	return { status: response.status, headers: response.headers, html, text: html.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') };
}

/** Bytes of a page with its styles and scripts, without the fonts. */
export async function weight(html) {
	const files = [...html.matchAll(/<(?:link|script)\b[^>]*\s(?:href|src)="(\/_astro\/[^"]+\.(?:css|js))"/g)].map(([, path]) => path);
	if (files.length === 0) throw new Error('no style in the page');
	return files.reduce((sum, path) => sum + readFileSync(join(WEB, 'dist', 'client', path)).length, Buffer.byteLength(html));
}

/** The built Worker on this machine, its bucket holding the figures of every country and city. */
export async function countryWorker() {
	const server = createTestHarness({ workers: [{ configPath: join(WEB, 'dist', 'server', 'wrangler.json') }] });
	await server.listen();
	const { LIVE } = await server.getWorker().getEnv();
	const now = Date.now();
	const write = (key, body) => LIVE.put(`${key}.json`, typeof body === 'string' ? body : JSON.stringify(body));
	const put = (name, body) => write(`regions/${name}`, body);
	const putCity = (slug, body) => write(`cities/${slug}`, body);
	await Promise.all([
		put('index', index(now)),
		put('nights', nights(now)),
		...COUNTRIES.map(({ code }) => put(code, detail(code, now))),
		...CITIES.map(({ slug }) => putCity(slug, cityDetail(slug, now))),
	]);
	return {
		put,
		putCity,
		remove: (name) => LIVE.delete(`regions/${name}.json`),
		removeCity: (slug) => LIVE.delete(`cities/${slug}.json`),
		index: (late) => index(now, late),
		nights: () => nights(now),
		detail: (code) => detail(code, now),
		city: (slug) => cityDetail(slug, now),
		get: (path, init) => server.fetch(SITE + path, { redirect: 'manual', ...init }),
		close: () => server.close(),
	};
}
