import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestHarness } from 'wrangler';
import { COUNTRIES } from './countries.mjs';

const WEB = join(import.meta.dirname, '..');
const FIXTURES = join(WEB, '..', 'fixtures', 'regions');
const SITE = 'https://scintille.app';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const iso = (ms) => new Date(ms).toISOString();
const startOfDay = (ms) => Math.floor(ms / DAY) * DAY;
const fixtures = Object.fromEntries(readdirSync(FIXTURES).map((file) => [file.replace('.json', ''), JSON.parse(readFileSync(join(FIXTURES, file), 'utf8'))]));

/** The fixture of a country, or the busiest one under its code, with its last day moved to yesterday. */
function detail(code, now) {
	const source = fixtures[code] ?? { ...fixtures.BR, code };
	const move = startOfDay(now) - DAY - Date.parse(source.days.at(-1).day);
	return JSON.parse(JSON.stringify(source).replace(/\d{4}-\d{2}-\d{2}/g, (date) => iso(Date.parse(date) + move).slice(0, 10)));
}

/** The index counted `late` hours before the last one, with every satellite up to date. */
function index(now, late = 0) {
	const until = (Math.floor(now / HOUR) - late) * HOUR;
	const sources = fixtures.index.sources.map((source) => ({ ...source, last_observation_time: iso(until) }));
	return { ...fixtures.index, published_at: iso(until), until: iso(until), sources };
}

/** Names of the storms in the fixtures, the same in every language. */
export const STORM_PLACES = Object.values(fixtures).flatMap(({ latest_storms = [], biggest_storms = [] }) =>
	[...latest_storms, ...biggest_storms].flatMap(({ label }) => [label, label.replace(/, [^,]+$/, '')]));

/** The built Worker on this machine, its bucket holding the figures of every country. */
export async function countryWorker() {
	const server = createTestHarness({ workers: [{ configPath: join(WEB, 'dist', 'server', 'wrangler.json') }] });
	await server.listen();
	const { LIVE } = await server.getWorker().getEnv();
	const now = Date.now();
	const put = (name, body) => LIVE.put(`regions/${name}.json`, typeof body === 'string' ? body : JSON.stringify(body));
	await Promise.all([put('index', index(now)), ...COUNTRIES.map(({ code }) => put(code, detail(code, now)))]);
	return {
		put,
		remove: (name) => LIVE.delete(`regions/${name}.json`),
		index: (late) => index(now, late),
		detail: (code) => detail(code, now),
		get: (path, init) => server.fetch(SITE + path, { redirect: 'manual', ...init }),
		close: () => server.close(),
	};
}
