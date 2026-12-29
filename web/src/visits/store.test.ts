import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { type Counter, POSITIONS } from './dictionary';
import type { Families } from './device';
import { type Batch, encodeMask, type Message, parseMessage, utcDay } from './message';
import { receiveVisit, type VisitsEnv } from './receive';
import { addVisit, RESERVED_ROWS, runNightly, type VisitsDatabase } from './store';
import { token } from './testing';

const NOW = Date.parse('2026-12-29T18:00:00Z');
const DAY = 86_400_000;
const ROWS = 35_000;
const PHONE: Families = { device: 'phone', browser: 'safari' };
const TABLES = ['counters', 'receipts', 'days', 'months', 'deploys'];

interface Prepared { all<T>(): Promise<{ results: T[] }> }
let proxy: Awaited<ReturnType<typeof getPlatformProxy>>;
let db: VisitsDatabase;
const all = async <T = Record<string, unknown>>(sql: string) => (await (db.prepare(sql) as unknown as Prepared).all<T>()).results;
const run = (...statements: string[]) => db.batch(statements.map((sql) => db.prepare(sql)));

beforeAll(async () => {
	proxy = await getPlatformProxy({ configPath: join(import.meta.dirname, '../../wrangler.jsonc'), persist: false });
	db = (proxy.env as { VISITS: VisitsDatabase }).VISITS;
	const sql = readFileSync(join(import.meta.dirname, '../../migrations/visits/0001_counters.sql'), 'utf8').replace(/^--.*$/gm, '');
	await run(...sql.split(';').filter((statement) => statement.trim()));
}, 60_000);
afterAll(() => proxy?.dispose());
beforeEach(() => run(...TABLES.map((table) => `DELETE FROM ${table}`)));

const batch = (...counters: Counter[]): Batch => ({ token: token(), positions: counters.map((counter) => POSITIONS[counter]) });
const message = (batches: Batch[], day = '2026-12-29'): Message => ({ version: 1, day, batches });
/** The visit of 97 s of the specification: a turn, a zoom, the wind, a storm, then 35 s of quiet time. */
const visit97 = (): Batch[] => [
	batch('opened'),
	batch('shown', 'start_medium'),
	batch('smooth', 'foreground_10s', 'foreground_30s', 'visible_30s', 'active_at_30s', 'first_gesture_5_15s', 'turn', 'zoom'),
	batch('foreground_60s', 'visible_60s', 'wind_tried', 'wind_worked', 'live_storm_tried', 'live_storm_worked', 'features_1', 'features_2', 'several_features_at_60s', 'fluid_60s'),
	batch('foreground_90s', 'report_received', 'quiet_20s', 'quiet_with_action'),
];
const totals = () => all('SELECT position, slice, pages FROM counters ORDER BY position, slice');
const written = async () => (await all<{ written: number }>(`SELECT written FROM days WHERE day = '2026-12-29'`))[0]?.written ?? 0;

describe('addVisit', () => {
	it('gives the same totals with lost answers, repeats and any order', async () => {
		const visit = visit97();
		for (const one of visit) await addVisit(db, message([one]), PHONE, NOW, ROWS);
		const expected = await totals();
		const cost = await written();
		expect(expected.filter(({ slice }) => slice === 'phone')).toEqual(['opened', 'shown', 'smooth', 'start_medium'].map((name) => ({ position: POSITIONS[name as Counter], slice: 'phone', pages: 1 })));
		expect(expected.every(({ pages }) => pages === 1)).toBe(true);

		await run(...TABLES.map((table) => `DELETE FROM ${table}`));
		for (let sent = 1; sent <= visit.length; sent++) await addVisit(db, message(visit.slice(0, sent)), PHONE, NOW, ROWS);
		expect(await totals()).toEqual(expected);
		expect(await written()).toBe(cost);

		await run(...TABLES.map((table) => `DELETE FROM ${table}`));
		await Promise.all([[4, 2], [2], [0, 1, 2, 3, 4], [3], [1, 0]].map((order) => addVisit(db, message(order.map((i) => visit[i])), PHONE, NOW, ROWS)));
		expect(await totals()).toEqual(expected);
	});

	it('pays for exactly the rows D1 writes', async () => {
		let real = 0;
		const metered: VisitsDatabase = {
			prepare: (sql) => db.prepare(sql),
			batch: async (statements) => {
				const results = await db.batch(statements);
				real += results.reduce((sum, { meta }) => sum + meta.rows_written, 0);
				return results as never;
			},
		};
		const visit = visit97();
		for (const one of visit) await addVisit(metered, message([one]), PHONE, NOW, ROWS);
		expect(real).toBe(await written());
		// The nightly job deletes the five receipts later.
		expect(real + visit.length).toBe(44);
		await addVisit(metered, message(visit), PHONE, NOW, ROWS);
		expect(real + visit.length).toBe(44);
	});

	it('counts a page opened before midnight on its opening day', async () => {
		await addVisit(db, message([batch('foreground_60s')], '2026-12-28'), PHONE, Date.parse('2026-12-29T00:00:30Z'), ROWS);
		expect(await all('SELECT day, pages FROM counters')).toEqual([{ day: '2026-12-28', pages: 1 }]);
		expect(await all('SELECT day, written FROM days')).toEqual([{ day: '2026-12-29', written: 3 }]);
	});

	it('never passes the budget with twelve visits at once', async () => {
		const limit = 100;
		const outcomes = await Promise.all(Array.from({ length: 12 }, () => addVisit(db, message(visit97()), PHONE, NOW, RESERVED_ROWS + limit)));
		const counted = outcomes.filter((outcome) => outcome === 'counted').length;
		expect(counted).toBe(2);
		const [opened] = await all<{ pages: number }>(`SELECT pages FROM counters WHERE position = 0 AND slice = 'phone'`);
		expect(opened.pages).toBe(counted);
		expect(await all('SELECT count(*) AS n FROM receipts')).toEqual([{ n: 5 * counted }]);
		expect(await all('SELECT day, gap FROM days')).toEqual([{ day: '2026-12-29', gap: 'full' }]);
		expect(await written()).toBeLessThanOrEqual(limit + 1);
	});

	it('marks the opening day too when the day of the message is full, and writes nothing else', async () => {
		expect(await addVisit(db, message([batch('opened')], '2026-12-28'), PHONE, NOW, RESERVED_ROWS + 3)).toBe('full');
		expect(await all('SELECT day, gap FROM days')).toEqual([{ day: '2026-12-28', gap: 'full' }, { day: '2026-12-29', gap: 'full' }]);
		expect(await totals()).toEqual([]);
	});
});

describe('runNightly', () => {
	const add = (day: string, now = Date.parse(`${day}T12:00:00Z`)) => addVisit(db, message([batch('opened', 'turn')], day), PHONE, now, ROWS);

	it('deletes the receipts nobody can repeat', async () => {
		for (const day of ['2026-12-27', '2026-12-28', '2026-12-29']) await add(day);
		await runNightly(db, Date.parse('2026-12-29T00:10:00Z'), ROWS, true);
		expect(await all('SELECT DISTINCT day FROM receipts')).toEqual([{ day: '2026-12-28' }, { day: '2026-12-29' }]);
	});

	it('moves day 91 to its month, keeps day 90 and leaves incomplete days out', async () => {
		const [day90, day91, day92] = [90, 91, 92].map((age) => utcDay(NOW - age * DAY));
		for (const day of [day90, day91, day91, day92]) await add(day);
		await run(`UPDATE days SET gap = 'tests' WHERE day = '${day92}'`);
		await runNightly(db, NOW, ROWS, true);
		expect(await all('SELECT DISTINCT day FROM counters')).toEqual([{ day: day90 }]);
		const expected = [{ month: '2026-09', position: 0, pages: 2 }, { month: '2026-09', position: POSITIONS.turn, pages: 2 }];
		expect(await all('SELECT month, position, pages FROM months')).toEqual(expected);
		await runNightly(db, NOW, ROWS, true);
		expect(await all('SELECT month, position, pages FROM months')).toEqual(expected);
	});

	it('keeps thirteen months', async () => {
		await run(
			`INSERT INTO months VALUES ('2025-10', 1, 0, 5), ('2025-11', 1, 0, 6)`,
			`INSERT INTO days (day) VALUES ('2025-10-31'), ('2025-11-01')`,
			`INSERT INTO deploys VALUES ('2025-10-31', 'a'), ('2025-11-01', 'b')`,
		);
		await runNightly(db, NOW, ROWS, true);
		expect(await all('SELECT month FROM months')).toEqual([{ month: '2025-11' }]);
		expect(await all('SELECT build FROM deploys')).toEqual([{ build: 'b' }]);
		expect(await all('SELECT day FROM days')).toEqual([{ day: '2025-11-01' }, { day: '2026-12-29' }]);
	});

	it('stays in its budget with the largest days possible', async () => {
		const slices = `WITH RECURSIVE p(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM p WHERE n < 82), s AS (SELECT value AS slice FROM json_each('["phone","tablet","computer","chrome","edge","firefox","safari","samsung","other"]'))`;
		for (const age of [91, 92, 93]) {
			await run(`INSERT INTO counters ${slices} SELECT '${utcDay(NOW - age * DAY)}', 1, n, slice, 1 FROM p, s WHERE n <= 26 UNION ALL SELECT '${utcDay(NOW - age * DAY)}', 1, n, '', 1 FROM (SELECT n FROM p WHERE n > 26)`);
		}
		await runNightly(db, NOW, ROWS, true);
		expect(await written()).toBeLessThan(RESERVED_ROWS);
		expect(await all('SELECT DISTINCT day FROM counters')).toEqual([{ day: utcDay(NOW - 91 * DAY) }]);
	});

	it('purges no more receipts than the budget left', async () => {
		await run(`INSERT INTO receipts VALUES ('2026-12-20', 'a'), ('2026-12-20', 'b'), ('2026-12-20', 'c')`);
		await runNightly(db, NOW, RESERVED_ROWS + 2, true);
		expect(await all('SELECT count(*) AS n FROM receipts')).toEqual([{ n: 1 }]);
	});

	it('leaves no row for a day the collection is closed', async () => {
		await runNightly(db, NOW, ROWS, false);
		expect(await all('SELECT * FROM days')).toEqual([]);
	});
});

describe('receiveVisit', () => {
	const SITE = 'https://scintille.app';
	const HEADERS = { Origin: SITE, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/143.0.0.0 Safari/537.36' };
	const body = (over: object = {}) => JSON.stringify({ v: 1, d: '2026-12-29', b: [[token(), encodeMask(['opened'])]], ...over });
	const env = (over: Partial<VisitsEnv> = {}): VisitsEnv => ({ VISITS: db, VISITS_COLLECTION: 'open', VISITS_ORIGIN: SITE, VISITS_ROWS: ROWS, ...over });
	const send = (text: string, headers: Record<string, string> = {}, url = `${SITE}/api/visit`) => new Request(url, { method: 'POST', body: text, headers: { ...HEADERS, ...headers } });
	const status = async (request: Request, over?: Partial<VisitsEnv>) => (await receiveVisit(request, env(over), NOW)).status;
	const empty = async () => expect((await Promise.all(TABLES.map((table) => all(`SELECT * FROM ${table}`)))).flat()).toEqual([]);

	it('counts a valid message', async () => {
		expect(await status(send(body()))).toBe(204);
		expect(await totals()).toEqual([{ position: 0, slice: 'chrome', pages: 1 }, { position: 0, slice: 'computer', pages: 1 }]);
	});

	it('writes nothing when the message or its origin is wrong', async () => {
		const unused = `${'A'.repeat(14)}CA`;
		expect(await status(send(body({ x: 1 })))).toBe(400);
		expect(await status(send(body({ b: [[token(), unused]] })))).toBe(400);
		expect(await status(send(body() + ' '.repeat(1024)))).toBe(400);
		expect(await status(send(body(), { 'Content-Type': 'text/plain' }))).toBe(400);
		expect(await status(send(body(), { Origin: 'https://example.com' }))).toBe(403);
		expect(await status(send(body(), {}, 'https://abc-scintille.example.workers.dev/api/visit'))).toBe(403);
		expect(await status(send(body(), { 'Sec-GPC': '1' }))).toBe(403);
		expect(await status(send(body(), { 'User-Agent': 'Googlebot/2.1' }))).toBe(403);
		expect(await status(new Request(`${SITE}/api/visit`, { headers: HEADERS }))).toBe(405);
		await empty();
	});

	it('writes nothing until the variable opens it', async () => {
		for (const value of [undefined, 'closed', 'true']) expect(await status(send(body()), { VISITS_COLLECTION: value })).toBe(403);
		await empty();
	});

	it('answers on the origin of a Preview', async () => {
		const preview = 'https://pr-1-scintille.example.workers.dev';
		expect(await status(send(body(), { Origin: preview }, `${preview}/api/visit`), { VISITS_ORIGIN: undefined })).toBe(204);
	});

	it('asks to stop when the day is full, to try later when D1 fails', async () => {
		expect(await status(send(body()), { VISITS_ROWS: RESERVED_ROWS })).toBe(429);
		const broken = { prepare: () => ({ bind: () => ({}) }), batch: () => Promise.reject(new Error('D1_ERROR: overloaded')) } as unknown as VisitsDatabase;
		expect(await status(send(body()), { VISITS: broken })).toBe(503);
	});

	it('reads the messages it stores', () => {
		const visit = parseMessage(JSON.stringify({ v: 1, d: '2026-12-29', b: [[token(), encodeMask(['opened', 'rough_60s'])]] }), NOW);
		expect(visit?.batches[0].positions).toEqual([0, 82]);
	});
});
